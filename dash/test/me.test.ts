import bcrypt from 'bcryptjs';
import {env, SELF} from 'cloudflare:test';
import {generate} from 'otplib';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {currentPeriod} from '../src/db';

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

async function seedAndLogin(username: string, password: string) {
  const id = `u_${username}`;
  const hash = await bcrypt.hash(password, 10);
  await env.DB.prepare(
    `INSERT INTO users (id, username, email, email_verified, password_hash, role, disabled, created_at)
     VALUES (?, ?, ?, 1, ?, 'user', 0, ?)`,
  )
    .bind(id, username, `${username}@example.com`, hash, Date.now())
    .run();

  const res = await apiJson('/api/auth/login', 'POST', {
    identifier: username,
    password,
  });
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  const match = setCookie.match(/__Host-session=([^;]+)/);
  if (!match) {
    throw new Error('Login did not set session cookie');
  }
  return {id, cookie: `__Host-session=${match[1]}`};
}

describe('/api/me endpoints', () => {
  beforeEach(async () => {
    await clearDb();
  });

  it('supports 2FA setup -> enable -> disable and verifies otpauth issuer uses SITE_NAME', async () => {
    const {cookie} = await seedAndLogin('twofauser', 'password123');

    const setupRes = await apiJson('/api/me/2fa/setup', 'POST', {}, cookie);
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as {
      ok: boolean;
      secret: string;
      otpauth_uri: string;
      qr_code: string;
    };
    expect(setup.secret).toBeTruthy();
    expect(setup.otpauth_uri).toContain('issuer=oolong');
    expect(setup.qr_code).toMatch(/^data:image\/svg\+xml;base64,/);

    // Wrong code fails enable
    const badEnable = await apiJson(
      '/api/me/2fa/enable',
      'POST',
      {code: '000000'},
      cookie,
    );
    expect(badEnable.status).toBe(400);

    // Valid TOTP enables 2FA and returns 10 recovery codes
    const code = await generate({
      secret: setup.secret,
      algorithm: 'sha1',
      digits: 6,
      period: 30,
    });
    const okEnable = await apiJson(
      '/api/me/2fa/enable',
      'POST',
      {code},
      cookie,
    );
    expect(okEnable.status).toBe(200);
    const enableBody = (await okEnable.json()) as {
      ok: boolean;
      recovery_codes: string[];
    };
    expect(enableBody.recovery_codes).toHaveLength(10);
    expect(enableBody.recovery_codes[0]).toMatch(/^[0-9a-f]{5}-[0-9a-f]{5}$/);

    // Second setup rejected while enabled
    const dupSetup = await apiJson('/api/me/2fa/setup', 'POST', {}, cookie);
    expect(dupSetup.status).toBe(409);

    // Disable requires the correct password and a 2FA code
    for (const body of [
      {password: 'wrongpass', code},
      {password: 'password123'},
      {password: 'password123', code: '000000'},
    ]) {
      const bad = await apiJson('/api/me/2fa/disable', 'POST', body, cookie);
      expect(bad.status, JSON.stringify(body)).toBe(400);
    }

    // A recovery code works as well
    const okDisable = await apiJson(
      '/api/me/2fa/disable',
      'POST',
      {password: 'password123', code: enableBody.recovery_codes[0]},
      cookie,
    );
    expect(okDisable.status).toBe(200);
  });

  it('supports password change, email change + verify, and session management', async () => {
    const {cookie: cookie1} = await seedAndLogin('acctuser', 'password123');

    // Create a second session
    const login2 = await apiJson('/api/auth/login', 'POST', {
      identifier: 'acctuser',
      password: 'password123',
    });
    const m2 = (login2.headers.get('Set-Cookie') ?? '').match(
      /__Host-session=([^;]+)/,
    );
    const cookie2 = `__Host-session=${m2![1]}`;

    // List sessions shows 2
    const listRes = await SELF.fetch(`${ORIGIN}/api/me/sessions`, {
      headers: {Cookie: cookie1},
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      sessions: Array<{id: string; is_current: boolean}>;
    };
    expect(listBody.sessions).toHaveLength(2);
    expect(listBody.sessions.filter(s => s.is_current)).toHaveLength(1);

    // Revoke other sessions
    const revOthers = await apiJson(
      '/api/me/sessions?others=1',
      'DELETE',
      undefined,
      cookie1,
    );
    expect(revOthers.status).toBe(200);

    // cookie2 is now invalid; cookie1 still works
    expect(
      (await SELF.fetch(`${ORIGIN}/api/me`, {headers: {Cookie: cookie2}}))
        .status,
    ).toBe(401);
    expect(
      (await SELF.fetch(`${ORIGIN}/api/me`, {headers: {Cookie: cookie1}}))
        .status,
    ).toBe(200);

    // Change password
    const chPass = await apiJson(
      '/api/me/password',
      'POST',
      {current_password: 'password123', new_password: 'newpassword9'},
      cookie1,
    );
    expect(chPass.status).toBe(200);

    // Change email -> verify link
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const chEmail = await apiJson(
        '/api/me/email',
        'POST',
        {email: 'newemail@example.com', password: 'newpassword9'},
        cookie1,
      );
      expect(chEmail.status).toBe(200);
      const logOutput = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
      const linkMatch = logOutput.match(/\/auth\/verify\?token=([0-9a-f]+)/);
      expect(linkMatch).not.toBeNull();
      const vRes = await SELF.fetch(`${ORIGIN}${linkMatch![0]}`, {
        headers: {Accept: 'application/json'},
      });
      expect(vRes.status).toBe(200);
    } finally {
      logSpy.mockRestore();
    }

    const meRes = await SELF.fetch(`${ORIGIN}/api/me`, {
      headers: {Cookie: cookie1},
    });
    const meBody = (await meRes.json()) as {user: {email: string}};
    expect(meBody.user.email).toBe('newemail@example.com');
  });

  it('activates proxy, resets sub token, computes quota rollover, and aggregates usage', async () => {
    const {id, cookie} = await seedAndLogin('proxyuser', 'password123');

    // Before activation
    const before = await SELF.fetch(`${ORIGIN}/api/me/proxy`, {
      headers: {Cookie: cookie},
    });
    const beforeBody = (await before.json()) as {
      activated: boolean;
      ranking?: unknown;
    };
    expect(beforeBody.activated).toBe(false);
    expect(beforeBody.ranking).toBeUndefined();

    // Activate
    const actRes = await apiJson('/api/me/proxy/activate', 'POST', {}, cookie);
    expect(actRes.status).toBe(201);
    const actBody = (await actRes.json()) as {
      proxy: {sub_token: string; uuid: string; quota_bytes: number};
    };
    expect(actBody.proxy.sub_token).toMatch(/^[0-9a-f]{48}$/); // 192 bits

    // Double activate returns 409
    expect(
      (await apiJson('/api/me/proxy/activate', 'POST', {}, cookie)).status,
    ).toBe(409);

    // Reset sub token changes token
    const resetRes = await apiJson(
      '/api/me/proxy/reset-token',
      'POST',
      {},
      cookie,
    );
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {sub_token: string};
    expect(resetBody.sub_token).toMatch(/^[0-9a-f]{48}$/);
    expect(resetBody.sub_token).not.toBe(actBody.proxy.sub_token);

    // Billing period rollover: usage from previous period reads as 0
    await env.DB.prepare(
      "UPDATE proxy_users SET period = '2020-01', up_bytes = 1000, down_bytes = 2000, quota_bytes = 2500 WHERE user_id = ?",
    )
      .bind(id)
      .run();

    const rolled = await SELF.fetch(`${ORIGIN}/api/me/proxy`, {
      headers: {Cookie: cookie},
    });
    const rolledBody = (await rolled.json()) as {
      proxy: {used_bytes: number; over_quota: boolean; remaining_bytes: number};
    };
    expect(rolledBody.proxy.used_bytes).toBe(0);
    expect(rolledBody.proxy.over_quota).toBe(false);
    expect(rolledBody.proxy.remaining_bytes).toBe(2500);

    // Current period over quota
    const curr = currentPeriod();
    await env.DB.prepare(
      'UPDATE proxy_users SET period = ?, up_bytes = 1000, down_bytes = 2000, quota_bytes = 2500 WHERE user_id = ?',
    )
      .bind(curr, id)
      .run();

    const overRes = await SELF.fetch(`${ORIGIN}/api/me/proxy`, {
      headers: {Cookie: cookie},
    });
    const overBody = (await overRes.json()) as {
      proxy: {used_bytes: number; over_quota: boolean; remaining_bytes: number};
    };
    expect(overBody.proxy.used_bytes).toBe(3000);
    expect(overBody.proxy.over_quota).toBe(true);
    expect(overBody.proxy.remaining_bytes).toBe(0);

    // Usage daily & monthly aggregation
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO usage_daily (user_id, day, up, down) VALUES (?, ?, 100, 200)',
      ).bind(id, `${curr}-01`),
      env.DB.prepare(
        'INSERT INTO usage_daily (user_id, day, up, down) VALUES (?, ?, 300, 400)',
      ).bind(id, `${curr}-02`),
    ]);

    const usageRes = await SELF.fetch(`${ORIGIN}/api/me/usage`, {
      headers: {Cookie: cookie},
    });
    expect(usageRes.status).toBe(200);
    const usageBody = (await usageRes.json()) as {
      period: string;
      daily: Array<{day: string; up: number; down: number}>;
      monthly: Array<{period: string; up: number; down: number}>;
    };
    expect(usageBody.daily).toHaveLength(2);
    expect(usageBody.monthly[0]).toEqual({period: curr, up: 400, down: 600});

    // Enable show_ranking and verify ranking is included in /api/me/proxy
    await env.DB.prepare(
      "INSERT INTO settings (key, value) VALUES ('show_ranking', 'true')",
    ).run();
    const rankRes = await SELF.fetch(`${ORIGIN}/api/me/proxy`, {
      headers: {Cookie: cookie},
    });
    const rankBody = (await rankRes.json()) as {
      show_ranking: boolean;
      ranking: Array<{username: string; used_bytes: number}>;
    };
    expect(rankBody.show_ranking).toBe(true);
    expect(rankBody.ranking).toHaveLength(1);
    expect(rankBody.ranking[0].username).toBe('proxyuser');
    expect(rankBody.ranking[0].used_bytes).toBe(3000);
  });
});
