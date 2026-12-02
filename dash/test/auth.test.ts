import bcrypt from 'bcryptjs';
import {env, SELF} from 'cloudflare:test';
import {generate, generateSecret} from 'otplib';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {sha256} from '../src/crypto';

const ORIGIN = 'https://dash.example.com';

async function clearDb() {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM audit_log'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM usage_daily'),
    env.DB.prepare('DELETE FROM nodes'),
    env.DB.prepare('DELETE FROM agents'),
    env.DB.prepare('DELETE FROM proxy_users'),
    env.DB.prepare('DELETE FROM invites'),
    env.DB.prepare('DELETE FROM email_tokens'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM users'),
  ]);
}

function apiJson(
  path: string,
  method: string,
  body?: unknown,
  cookie?: string,
) {
  const headers: Record<string, string> = {
    Origin: ORIGIN,
    'Content-Type': 'application/json',
  };
  if (cookie) {
    headers.Cookie = cookie;
  }
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  const match = setCookie.match(/__Host-session=([^;]+)/);
  if (!match) {
    throw new Error(`Missing __Host-session cookie in: ${setCookie}`);
  }
  return `__Host-session=${match[1]}`;
}

async function chatroomEncrypt(plaintext: string, encryptionKey: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const keyHash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(encryptionKey),
  );
  const key = await crypto.subtle.importKey(
    'raw',
    keyHash,
    {name: 'AES-GCM'},
    false,
    ['encrypt'],
  );
  const cipher = await crypto.subtle.encrypt(
    {name: 'AES-GCM', iv},
    key,
    new TextEncoder().encode(plaintext),
  );
  const toHex = (arr: Uint8Array) =>
    Array.from(arr)
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  return `${toHex(iv)}:${toHex(new Uint8Array(cipher))}`;
}

describe('auth flows and chatroom migration compatibility', () => {
  beforeEach(async () => {
    await clearDb();
  });

  it('completes invite signup -> email verify -> login -> logout', async () => {
    const now = Date.now();
    await env.DB.prepare(
      'INSERT INTO invites (code, created_by, used_by, created_at) VALUES (?, ?, NULL, ?)',
    )
      .bind('inv-test-001', 'u_admin', now)
      .run();

    // Missing invite rejected in default invite mode
    const noInv = await apiJson('/api/auth/signup', 'POST', {
      username: 'alice1',
      email: 'alice@example.com',
      password: 'password123',
    });
    expect(noInv.status).toBe(400);

    // Invalid invite rejected
    const badInv = await apiJson('/api/auth/signup', 'POST', {
      username: 'alice1',
      email: 'alice@example.com',
      password: 'password123',
      invite_code: 'does-not-exist',
    });
    expect(badInv.status).toBe(400);

    // Capture verification link from dev console log
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const signupRes = await apiJson('/api/auth/signup', 'POST', {
        username: 'alice1',
        email: 'alice@example.com',
        password: 'password123',
        invite_code: 'inv-test-001',
      });
      expect(signupRes.status).toBe(200);

      const logOutput = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
      const linkMatch = logOutput.match(/\/auth\/verify\?token=([0-9a-f]+)/);
      expect(linkMatch).not.toBeNull();

      const verifyRes = await SELF.fetch(`${ORIGIN}${linkMatch![0]}`, {
        headers: {Accept: 'application/json'},
      });
      expect(verifyRes.status).toBe(200);
      const verifyBody = (await verifyRes.json()) as {
        ok: boolean;
        username: string;
        user_id: string;
      };
      expect(verifyBody.ok).toBe(true);
      expect(verifyBody.username).toBe('alice1');
      expect(verifyBody.user_id).toMatch(/^u[a-z2-7]{10}$/);

      // Token cannot be reused
      const reuseRes = await SELF.fetch(`${ORIGIN}${linkMatch![0]}`, {
        headers: {Accept: 'application/json'},
      });
      expect(reuseRes.status).toBe(400);

      // Invite is now marked used
      const invRow = await env.DB.prepare(
        'SELECT used_by FROM invites WHERE code = ?',
      )
        .bind('inv-test-001')
        .first<{used_by: string | null}>();
      expect(invRow?.used_by).toBe(verifyBody.user_id);
    } finally {
      logSpy.mockRestore();
    }

    // Login by email (case-insensitive)
    const loginRes = await apiJson('/api/auth/login', 'POST', {
      identifier: 'ALICE@example.com',
      password: 'password123',
    });
    expect(loginRes.status).toBe(200);
    const setCookieHeader = loginRes.headers.get('Set-Cookie') ?? '';
    expect(setCookieHeader).toContain('__Host-session=');
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('Secure');
    expect(setCookieHeader).toContain('SameSite=Lax');

    const cookie = extractSessionCookie(loginRes);

    // /api/me works with session cookie
    const meRes = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: {Cookie: cookie},
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as {user: {username: string}};
    expect(meBody.user.username).toBe('alice1');

    // Logout revokes session
    const logoutRes = await apiJson('/api/auth/logout', 'POST', {}, cookie);
    expect(logoutRes.status).toBe(200);

    const afterLogout = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: {Cookie: cookie},
    });
    expect(afterLogout.status).toBe(401);
  });

  it('respects signup_mode closed and open, and enforces case-insensitive uniqueness', async () => {
    await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .bind('signup_mode', 'closed')
      .run();

    const closedRes = await apiJson('/api/auth/signup', 'POST', {
      username: 'bob01',
      email: 'bob@example.com',
      password: 'password123',
    });
    expect(closedRes.status).toBe(403);

    await env.DB.prepare(
      "UPDATE settings SET value = 'open' WHERE key = 'signup_mode'",
    ).run();

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const openRes = await apiJson('/api/auth/signup', 'POST', {
        username: 'Bob01',
        email: 'bob@example.com',
        password: 'password123',
      });
      expect(openRes.status).toBe(200);
      const logOutput = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
      const linkMatch = logOutput.match(/\/auth\/verify\?token=([0-9a-f]+)/);
      expect(linkMatch).not.toBeNull();
      const vRes = await SELF.fetch(`${ORIGIN}${linkMatch![0]}`);
      expect(vRes.status).toBe(200);
    } finally {
      logSpy.mockRestore();
    }

    // Duplicate username differing only in case rejected
    const dupUser = await apiJson('/api/auth/signup', 'POST', {
      username: 'bob01',
      email: 'other@example.com',
      password: 'password123',
    });
    expect(dupUser.status).toBe(409);

    // Duplicate email differing only in case rejected
    const dupEmail = await apiJson('/api/auth/signup', 'POST', {
      username: 'bob02',
      email: 'BOB@example.com',
      password: 'password123',
    });
    expect(dupEmail.status).toBe(409);
  });

  it('logs in a chatroom-migrated user using TOTP and recovery code (§6.4)', async () => {
    const migratedUid = '02001';
    const plainSecret = generateSecret();
    const encryptedTotp = await chatroomEncrypt(
      plainSecret,
      env.ENCRYPTION_KEY,
    );
    const recoveryCode1 = 'a1b2c-d3e4f';
    const recoveryCode2 = '12345-67890';
    const recoveryHashes = [
      await sha256(recoveryCode1 + migratedUid + plainSecret),
      await sha256(recoveryCode2 + migratedUid + plainSecret),
    ];
    const passwordHash = await bcrypt.hash('legacy-pass', 10);

    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, totp_secret, totp_enabled, recovery_codes, disabled, created_at)
       VALUES (?, ?, ?, 1, ?, 'user', ?, 1, ?, 0, ?)`,
    )
      .bind(
        migratedUid,
        'migrated_user',
        'migrated@example.com',
        passwordHash,
        encryptedTotp,
        JSON.stringify(recoveryHashes),
        Date.now(),
      )
      .run();

    // Step 1: password login returns 2FA ticket
    const step1 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'migrated_user',
      password: 'legacy-pass',
    });
    expect(step1.status).toBe(200);
    const step1Body = (await step1.json()) as {
      totp_required: boolean;
      ticket: string;
    };
    expect(step1Body.totp_required).toBe(true);
    expect(step1Body.ticket).toBeTruthy();

    // Step 2a: wrong code rejected
    const bad2fa = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket: step1Body.ticket,
      code: '000000',
    });
    expect(bad2fa.status).toBe(401);

    // Step 2b: valid TOTP code succeeds
    const validTotp = await generate({
      secret: plainSecret,
      algorithm: 'sha1',
      digits: 6,
      period: 30,
    });
    const okTotp = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket: step1Body.ticket,
      code: validTotp,
    });
    expect(okTotp.status).toBe(200);
    const okTotpBody = (await okTotp.json()) as {
      ok: boolean;
      used_recovery_code: boolean;
    };
    expect(okTotpBody.used_recovery_code).toBe(false);
    expect(extractSessionCookie(okTotp)).toContain('__Host-session=');

    // Step 2c: chatroom recovery code succeeds once and is consumed
    const okRec = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket: step1Body.ticket,
      code: recoveryCode1,
    });
    expect(okRec.status).toBe(200);
    const okRecBody = (await okRec.json()) as {
      ok: boolean;
      used_recovery_code: boolean;
    };
    expect(okRecBody.used_recovery_code).toBe(true);

    // Reusing consumed recovery code fails
    const reuseRec = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket: step1Body.ticket,
      code: recoveryCode1,
    });
    expect(reuseRec.status).toBe(401);

    // Remaining recovery code count is 1
    const row = await env.DB.prepare(
      'SELECT recovery_codes FROM users WHERE id = ?',
    )
      .bind(migratedUid)
      .first<{recovery_codes: string}>();
    expect(JSON.parse(row!.recovery_codes)).toHaveLength(1);
  });

  it('rejects legacy pseudo-users with NULL password_hash and disabled users', async () => {
    const hash = await bcrypt.hash('password123', 10);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id, username, email, email_verified, password_hash, role, disabled, created_at) VALUES ('legacy-1', 'legacy1', NULL, 0, NULL, 'user', 0, ?)",
      ).bind(Date.now()),
      env.DB.prepare(
        "INSERT INTO users (id, username, email, email_verified, password_hash, role, disabled, created_at) VALUES ('u_dis', 'disabled1', 'dis@example.com', 1, ?, 'user', 1, ?)",
      ).bind(hash, Date.now()),
    ]);

    const r1 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'legacy1',
      password: 'password123',
    });
    expect(r1.status).toBe(401);

    const r2 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'disabled1',
      password: 'password123',
    });
    expect(r2.status).toBe(403);
  });

  it('handles forgot password and reset password (including 2FA check and session revocation)', async () => {
    const hash = await bcrypt.hash('oldpassword1', 10);
    const plainSecret = generateSecret();
    const encSecret = await chatroomEncrypt(plainSecret, env.ENCRYPTION_KEY);

    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, totp_secret, totp_enabled, disabled, created_at)
       VALUES ('u_rst1', 'resetuser', 'reset@example.com', 1, ?, 'user', ?, 1, 0, ?)`,
    )
      .bind(hash, encSecret, Date.now())
      .run();

    // Seed an active session to confirm reset revokes it
    await env.DB.prepare(
      'INSERT INTO sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    )
      .bind('sess-before-reset', 'u_rst1', Date.now(), Date.now() + 60_000)
      .run();

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let resetToken = '';
    try {
      const forgotRes = await apiJson('/api/auth/forgot', 'POST', {
        email: 'reset@example.com',
      });
      expect(forgotRes.status).toBe(200);
      const logOutput = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
      const m = logOutput.match(/reset\.html\?token=([0-9a-f]+)/);
      expect(m).not.toBeNull();
      resetToken = m![1];
    } finally {
      logSpy.mockRestore();
    }

    // Missing 2FA code rejected for 2FA-enabled user
    const no2fa = await apiJson('/api/auth/reset', 'POST', {
      token: resetToken,
      password: 'newpassword1',
    });
    expect(no2fa.status).toBe(400);

    // Valid TOTP succeeds
    const code = await generate({
      secret: plainSecret,
      algorithm: 'sha1',
      digits: 6,
      period: 30,
    });
    const okReset = await apiJson('/api/auth/reset', 'POST', {
      token: resetToken,
      password: 'newpassword1',
      code,
    });
    expect(okReset.status).toBe(200);

    // Old sessions revoked
    const sessCount = await env.DB.prepare(
      'SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?',
    )
      .bind('u_rst1')
      .first<{c: number}>();
    expect(sessCount?.c).toBe(0);

    // Can login with new password (hits 2FA step)
    const loginNew = await apiJson('/api/auth/login', 'POST', {
      identifier: 'resetuser',
      password: 'newpassword1',
    });
    expect(loginNew.status).toBe(200);
  });

  it('runs Turnstile verification before bcrypt on login/signup/forgot when configured (§6.4, §6.10)', async () => {
    const {default: app} = await import('../src/index');
    const compareSpy = vi.spyOn(bcrypt, 'compare');
    const hashSpy = vi.spyOn(bcrypt, 'hash');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({success: false}), {status: 200}),
      );

    try {
      const envWithTurnstile = {
        ...env,
        TURNSTILE_SECRET_KEY: 'test-turnstile-secret',
      };
      const req = new Request(`${ORIGIN}/api/auth/login`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          identifier: 'alice',
          password: 'password123',
          turnstile_token: 'bad-token',
        }),
      });
      const res = await app.fetch(req, envWithTurnstile);
      expect(res.status).toBe(403);
      expect(compareSpy).not.toHaveBeenCalled();

      const signupReq = new Request(`${ORIGIN}/api/auth/signup`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: 'alice2',
          email: 'alice2@example.com',
          password: 'password123',
          turnstile_token: 'bad-token',
        }),
      });
      const signupRes = await app.fetch(signupReq, envWithTurnstile);
      expect(signupRes.status).toBe(403);
      expect(hashSpy).not.toHaveBeenCalled();

      const forgotReq = new Request(`${ORIGIN}/api/auth/forgot`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: 'alice2@example.com',
          turnstile_token: 'bad-token',
        }),
      });
      const forgotRes = await app.fetch(forgotReq, envWithTurnstile);
      expect(forgotRes.status).toBe(403);
    } finally {
      fetchSpy.mockRestore();
      compareSpy.mockRestore();
      hashSpy.mockRestore();
    }
  });

  it('reserves 2FA attempts before verifying, locks for 15 minutes after 5 failures across login/2fa and reset (§6.4)', async () => {
    const {default: app} = await import('../src/index');
    const userId = 'u_lock1';
    const plainSecret = generateSecret();
    const encSecret = await chatroomEncrypt(plainSecret, env.ENCRYPTION_KEY);
    const recoveryCode = 'abcde-12345';
    const recoveryHashes = [await sha256(recoveryCode + userId + plainSecret)];
    const passwordHash = await bcrypt.hash('password123', 10);

    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, totp_secret, totp_enabled, recovery_codes, disabled, created_at)
       VALUES (?, 'lockuser', 'lock@example.com', 1, ?, 'user', ?, 1, ?, 0, ?)`,
    )
      .bind(
        userId,
        passwordHash,
        encSecret,
        JSON.stringify(recoveryHashes),
        Date.now(),
      )
      .run();

    // Seed a valid password reset token so we can test shared failure counting
    const rawResetToken = 'aa'.repeat(32);
    await env.DB.prepare(
      "INSERT INTO email_tokens (token_hash, purpose, user_id, email, payload, expires_at) VALUES (?, 'reset', ?, 'lock@example.com', NULL, ?)",
    )
      .bind(await sha256(rawResetToken), userId, Date.now() + 15 * 60 * 1000)
      .run();

    const step1 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'lockuser',
      password: 'password123',
    });
    const {ticket} = (await step1.json()) as {ticket: string};

    const validTotp = async () =>
      generate({
        secret: plainSecret,
        algorithm: 'sha1',
        digits: 6,
        period: 30,
      });

    // Helper to count UPDATE users executions and total modified rows per request
    const runCountingUserWrites = async (
      path: string,
      body: Record<string, unknown>,
    ) => {
      let userUpdateCalls = 0;
      let userRowsChanged = 0;
      const wrappedDb = new Proxy(env.DB, {
        get(target, prop, receiver) {
          if (prop === 'prepare') {
            return (sql: string) => {
              const stmt = target.prepare(sql);
              if (!/^\s*UPDATE\s+users\b/i.test(sql)) {
                return stmt;
              }
              const wrapStmt = (s: D1PreparedStatement): D1PreparedStatement =>
                new Proxy(s, {
                  get(sTarget, sProp, sReceiver) {
                    if (sProp === 'bind') {
                      return (...args: unknown[]) =>
                        wrapStmt(sTarget.bind(...args));
                    }
                    if (sProp === 'run') {
                      return async () => {
                        userUpdateCalls++;
                        const result = await sTarget.run();
                        userRowsChanged += result.meta.changes ?? 0;
                        return result;
                      };
                    }
                    const v = Reflect.get(sTarget, sProp, sReceiver);
                    return typeof v === 'function' ? v.bind(sTarget) : v;
                  },
                });
              return wrapStmt(stmt);
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      const req = new Request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      const res = await app.fetch(req, {...env, DB: wrappedDb});
      return {res, userUpdateCalls, userRowsChanged};
    };

    // Valid TOTP login writes users twice: 1 reserve + 1 clear on success (§6.4)
    const cleanOk = await runCountingUserWrites('/api/auth/login/2fa', {
      ticket,
      code: await validTotp(),
    });
    expect(cleanOk.res.status).toBe(200);
    expect(cleanOk.userUpdateCalls).toBe(2);
    expect(cleanOk.userRowsChanged).toBe(2);

    // 4 failures (1 write each, no write on failure) then 5th valid TOTP still succeeds and unlocks
    for (let i = 0; i < 4; i++) {
      const fail = await runCountingUserWrites('/api/auth/login/2fa', {
        ticket,
        code: '000000',
      });
      expect(fail.res.status).toBe(401);
      expect(fail.userUpdateCalls).toBe(1);
      expect(fail.userRowsChanged).toBe(1);
    }
    const rowAfter4 = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{totp_failures: number; totp_locked_until: number | null}>();
    expect(rowAfter4).toEqual({totp_failures: 4, totp_locked_until: null});

    // 5th attempt sets lock on reserve, verifies code, succeeds and clears count + lock
    const fifthOk = await runCountingUserWrites('/api/auth/login/2fa', {
      ticket,
      code: await validTotp(),
    });
    expect(fifthOk.res.status).toBe(200);
    expect(fifthOk.userUpdateCalls).toBe(2);
    expect(fifthOk.userRowsChanged).toBe(2);
    const rowAfterFifthOk = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{totp_failures: number; totp_locked_until: number | null}>();
    expect(rowAfterFifthOk).toEqual({
      totp_failures: 0,
      totp_locked_until: null,
    });

    // 3 failures on login/2fa + 2 failures on password reset = 5 -> locked for 15m
    const beforeLock = Date.now();
    for (let i = 0; i < 3; i++) {
      const r = await apiJson('/api/auth/login/2fa', 'POST', {
        ticket,
        code: '000000',
      });
      expect(r.status).toBe(401);
    }
    for (let i = 0; i < 2; i++) {
      const r = await apiJson('/api/auth/reset', 'POST', {
        token: rawResetToken,
        password: 'newpassword1',
        code: '000000',
      });
      expect(r.status).toBe(401);
    }

    const lockedRow = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{totp_failures: number; totp_locked_until: number | null}>();
    expect(lockedRow?.totp_failures).toBe(5);
    expect(lockedRow?.totp_locked_until).not.toBeNull();
    expect(lockedRow!.totp_locked_until!).toBeGreaterThanOrEqual(
      beforeLock + 15 * 60 * 1000,
    );

    // During lockout: valid TOTP rejected with 429 and 0 user rows modified
    const lockedTotp = await runCountingUserWrites('/api/auth/login/2fa', {
      ticket,
      code: await validTotp(),
    });
    expect(lockedTotp.res.status).toBe(429);
    expect(lockedTotp.res.headers.get('Retry-After')).toBeTruthy();
    expect(lockedTotp.userRowsChanged).toBe(0);

    // During lockout: valid recovery code rejected with 429 and NOT consumed
    const lockedRec = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket,
      code: recoveryCode,
    });
    expect(lockedRec.status).toBe(429);
    const recStillIntact = await env.DB.prepare(
      'SELECT recovery_codes FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{recovery_codes: string}>();
    expect(JSON.parse(recStillIntact!.recovery_codes)).toHaveLength(1);

    // During lockout: password reset with valid TOTP also rejected with 429
    const lockedReset = await apiJson('/api/auth/reset', 'POST', {
      token: rawResetToken,
      password: 'newpassword1',
      code: await validTotp(),
    });
    expect(lockedReset.status).toBe(429);

    // Simulate lockout expiry -> valid TOTP succeeds and clears totp_locked_until
    await env.DB.prepare('UPDATE users SET totp_locked_until = ? WHERE id = ?')
      .bind(Date.now() - 1000, userId)
      .run();

    const afterExpiry = await runCountingUserWrites('/api/auth/login/2fa', {
      ticket,
      code: await validTotp(),
    });
    expect(afterExpiry.res.status).toBe(200);
    expect(afterExpiry.userUpdateCalls).toBe(2);
    expect(afterExpiry.userRowsChanged).toBe(2);

    const clearedRow = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{totp_failures: number; totp_locked_until: number | null}>();
    expect(clearedRow).toEqual({totp_failures: 0, totp_locked_until: null});
  });

  it('rejects requests with an expired session and removes it', async () => {
    const hash = await bcrypt.hash('password123', 10);
    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, disabled, created_at)
       VALUES ('u_exp1', 'expuser', 'exp@example.com', 1, ?, 'user', 0, ?)`,
    )
      .bind(hash, Date.now())
      .run();

    const loginRes = await apiJson('/api/auth/login', 'POST', {
      identifier: 'expuser',
      password: 'password123',
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);

    // Expire the session in D1
    await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE user_id = ?')
      .bind(Date.now() - 1000, 'u_exp1')
      .run();

    const meRes = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: {Cookie: cookie},
    });
    expect(meRes.status).toBe(401);

    const remaining = await env.DB.prepare(
      'SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?',
    )
      .bind('u_exp1')
      .first<{c: number}>();
    expect(remaining?.c).toBe(0);
  });

  it('rejects an existing valid session after the account is disabled', async () => {
    const hash = await bcrypt.hash('password123', 10);
    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, disabled, created_at)
       VALUES ('u_dis_sess', 'dissessuser', 'dissess@example.com', 1, ?, 'user', 0, ?)`,
    )
      .bind(hash, Date.now())
      .run();

    const loginRes = await apiJson('/api/auth/login', 'POST', {
      identifier: 'dissessuser',
      password: 'password123',
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);

    // Disable account directly in DB while its unexpired session row still exists
    await env.DB.prepare('UPDATE users SET disabled = 1 WHERE id = ?')
      .bind('u_dis_sess')
      .run();

    const meRes = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: {Cookie: cookie},
    });
    expect(meRes.status).toBe(403);
  });

  it('rejects a disabled user on 2FA login step 2 even with a valid ticket and TOTP code', async () => {
    const userId = 'u_dis_2fa';
    const plainSecret = generateSecret();
    const encSecret = await chatroomEncrypt(plainSecret, env.ENCRYPTION_KEY);
    const hash = await bcrypt.hash('password123', 10);

    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, totp_secret, totp_enabled, disabled, created_at)
       VALUES (?, 'dis2fauser', 'dis2fa@example.com', 1, ?, 'user', ?, 1, 0, ?)`,
    )
      .bind(userId, hash, encSecret, Date.now())
      .run();

    // Obtain a valid 2FA ticket while account is active
    const step1 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'dis2fauser',
      password: 'password123',
    });
    expect(step1.status).toBe(200);
    const {ticket} = (await step1.json()) as {ticket: string};

    // Account gets disabled before step 2 completes
    await env.DB.prepare('UPDATE users SET disabled = 1 WHERE id = ?')
      .bind(userId)
      .run();

    const validCode = await generate({
      secret: plainSecret,
      algorithm: 'sha1',
      digits: 6,
      period: 30,
    });
    const step2 = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket,
      code: validCode,
    });
    expect(step2.status).toBe(401);
    expect(step2.headers.get('Set-Cookie')).toBeNull();

    const sessCount = await env.DB.prepare(
      'SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?',
    )
      .bind(userId)
      .first<{c: number}>();
    expect(sessCount?.c).toBe(0);
  });

  it('keeps 2FA locked after concurrent wrong codes and rejects a valid code with 429', async () => {
    const userId = 'u_conc_2fa';
    const plainSecret = generateSecret();
    const encSecret = await chatroomEncrypt(plainSecret, env.ENCRYPTION_KEY);
    const hash = await bcrypt.hash('password123', 10);

    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, totp_secret, totp_enabled, disabled, created_at)
       VALUES (?, 'concuser', 'conc@example.com', 1, ?, 'user', ?, 1, 0, ?)`,
    )
      .bind(userId, hash, encSecret, Date.now())
      .run();

    const step1 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'concuser',
      password: 'password123',
    });
    expect(step1.status).toBe(200);
    const {ticket} = (await step1.json()) as {ticket: string};

    const validCode = await generate({
      secret: plainSecret,
      algorithm: 'sha1',
      digits: 6,
      period: 30,
    });

    // Submit 30 concurrent wrong 2FA codes with the same ticket
    const totalAttempts = 30;
    const responses = await Promise.all(
      Array.from({length: totalAttempts}, (_, i) => {
        const wrong = String((Number(validCode) + i + 1) % 1_000_000).padStart(
          6,
          '0',
        );
        return apiJson('/api/auth/login/2fa', 'POST', {ticket, code: wrong});
      }),
    );

    const statusCounts = responses.reduce<Record<number, number>>((acc, r) => {
      acc[r.status] = (acc[r.status] ?? 0) + 1;
      return acc;
    }, {});
    expect(statusCounts[401]).toBe(5);
    expect(statusCounts[429]).toBe(totalAttempts - 5);

    const row = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{totp_failures: number; totp_locked_until: number | null}>();
    expect(row?.totp_failures).toBe(5);
    expect(row?.totp_locked_until).not.toBeNull();
    expect(row!.totp_locked_until!).toBeGreaterThan(Date.now());

    // A subsequent valid code is still rejected with 429
    const validRes = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket,
      code: validCode,
    });
    expect(validRes.status).toBe(429);
    expect(validRes.headers.get('Set-Cookie')).toBeNull();
  });

  it('resets 2FA failure counter and lock after a valid recovery code', async () => {
    const userId = 'u_rec_reset';
    const plainSecret = generateSecret();
    const encSecret = await chatroomEncrypt(plainSecret, env.ENCRYPTION_KEY);
    const recoveryCode = '11223-aabb4';
    const recoveryHashes = [await sha256(recoveryCode + userId + plainSecret)];
    const hash = await bcrypt.hash('password123', 10);

    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, totp_secret, totp_enabled, recovery_codes, disabled, created_at)
       VALUES (?, 'recresetuser', 'recreset@example.com', 1, ?, 'user', ?, 1, ?, 0, ?)`,
    )
      .bind(userId, hash, encSecret, JSON.stringify(recoveryHashes), Date.now())
      .run();

    const step1 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'recresetuser',
      password: 'password123',
    });
    expect(step1.status).toBe(200);
    const {ticket} = (await step1.json()) as {ticket: string};

    // 4 wrong codes accumulate totp_failures = 4
    for (let i = 0; i < 4; i++) {
      const fail = await apiJson('/api/auth/login/2fa', 'POST', {
        ticket,
        code: '000000',
      });
      expect(fail.status).toBe(401);
    }

    // 5th attempt uses a valid recovery code -> succeeds, consumes code, and resets counter + lock
    const recRes = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket,
      code: recoveryCode,
    });
    expect(recRes.status).toBe(200);
    const recBody = (await recRes.json()) as {
      ok: boolean;
      used_recovery_code: boolean;
    };
    expect(recBody.used_recovery_code).toBe(true);

    const afterRec = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until, recovery_codes FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{
        totp_failures: number;
        totp_locked_until: number | null;
        recovery_codes: string;
      }>();
    expect(afterRec?.totp_failures).toBe(0);
    expect(afterRec?.totp_locked_until).toBeNull();
    expect(JSON.parse(afterRec!.recovery_codes)).toHaveLength(0);

    // Next wrong code starts from 1 (not locked)
    const nextFail = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket,
      code: '000000',
    });
    expect(nextFail.status).toBe(401);
    const afterNextFail = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{totp_failures: number; totp_locked_until: number | null}>();
    expect(afterNextFail).toEqual({totp_failures: 1, totp_locked_until: null});
  });

  it('restarts 2FA failure count from 1 after lockout expires without staying locked', async () => {
    const userId = 'u_lock_exp';
    const plainSecret = generateSecret();
    const encSecret = await chatroomEncrypt(plainSecret, env.ENCRYPTION_KEY);
    const hash = await bcrypt.hash('password123', 10);

    await env.DB.prepare(
      `INSERT INTO users
         (id, username, email, email_verified, password_hash, role, totp_secret, totp_enabled, disabled, created_at)
       VALUES (?, 'lockexpuser', 'lockexp@example.com', 1, ?, 'user', ?, 1, 0, ?)`,
    )
      .bind(userId, hash, encSecret, Date.now())
      .run();

    const step1 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'lockexpuser',
      password: 'password123',
    });
    expect(step1.status).toBe(200);
    const {ticket} = (await step1.json()) as {ticket: string};

    // 5 failures trigger lockout (totp_failures = 5, totp_locked_until > now)
    for (let i = 0; i < 5; i++) {
      const r = await apiJson('/api/auth/login/2fa', 'POST', {
        ticket,
        code: '000000',
      });
      expect(r.status).toBe(401);
    }

    // Expire the lockout while totp_failures is still 5
    await env.DB.prepare('UPDATE users SET totp_locked_until = ? WHERE id = ?')
      .bind(Date.now() - 1000, userId)
      .run();

    // First wrong code after expiry restarts count at 1 and clears the lock
    const firstAfter = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket,
      code: '000000',
    });
    expect(firstAfter.status).toBe(401);
    const rowAfterFirst = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{totp_failures: number; totp_locked_until: number | null}>();
    expect(rowAfterFirst).toEqual({totp_failures: 1, totp_locked_until: null});

    // Next 3 wrong codes are still allowed (total 4 after expiry) and do not lock yet
    for (let i = 0; i < 3; i++) {
      const r = await apiJson('/api/auth/login/2fa', 'POST', {
        ticket,
        code: '000000',
      });
      expect(r.status).toBe(401);
    }
    const rowAfterFour = await env.DB.prepare(
      'SELECT totp_failures, totp_locked_until FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<{totp_failures: number; totp_locked_until: number | null}>();
    expect(rowAfterFour).toEqual({totp_failures: 4, totp_locked_until: null});

    // 5th wrong code locks again, and 6th returns 429
    const fifthAfter = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket,
      code: '000000',
    });
    expect(fifthAfter.status).toBe(401);
    const sixthAfter = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket,
      code: '000000',
    });
    expect(sixthAfter.status).toBe(429);
  });
});
