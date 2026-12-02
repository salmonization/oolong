import bcrypt from 'bcryptjs';
import {Context, Hono} from 'hono';
import {deleteCookie, getCookie, setCookie} from 'hono/cookie';
import {
  decrypt,
  generateUserId,
  hashRecoveryCode,
  randomHex,
  sha256,
  signTwoFactorTicket,
  verifyTotpCode,
  verifyTurnstile,
  verifyTwoFactorTicket,
} from './crypto';
import {getSettings} from './db';
import {
  escapeHtml,
  getSiteName,
  getSourceUrl,
  renderPasswordResetEmail,
  renderSignupEmail,
  sendEmail,
} from './mail';
import {SESSION_COOKIE_NAME, SESSION_TTL_SECONDS} from './middleware';
import {AppEnv, EmailTokenRow, InviteRow, UserRow} from './types';

const USERNAME_RE = /^[a-zA-Z0-9_]{4,16}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SIGNUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;

export function isValidUsername(username: string): boolean {
  return USERNAME_RE.test(username) && /[a-zA-Z]/.test(username);
}

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && EMAIL_RE.test(email);
}

export function isValidPassword(password: string): boolean {
  return password.length >= 8 && password.length <= 72;
}

export function sanitizeUser(user: UserRow) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    email_verified: Boolean(user.email_verified),
    role: user.role,
    totp_enabled: Boolean(user.totp_enabled),
    created_at: user.created_at,
  };
}

async function parseJson(
  c: Context<AppEnv>,
): Promise<Record<string, unknown> | null> {
  try {
    const body = await c.req.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

async function checkTurnstileIfConfigured(
  c: Context<AppEnv>,
  body: Record<string, unknown>,
): Promise<boolean> {
  const secret = c.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) {
    return true;
  }
  const token =
    typeof body.turnstile_token === 'string' ? body.turnstile_token : '';
  const ip = c.req.header('CF-Connecting-IP');
  return verifyTurnstile(token, secret, ip);
}

export const TOTP_MAX_FAILURES = 5;
export const TOTP_LOCKOUT_MS = 15 * 60 * 1000;

export type TwoFactorCheckResult =
  | {status: 'ok'; usedRecoveryCode: boolean}
  | {status: 'locked'; lockedUntil: number}
  | {status: 'invalid'};

/**
 * Verifies a user's TOTP or recovery code with atomic reserve-first lockout (§6.4):
 * - Reserves one attempt via a conditional UPDATE before checking the code.
 *   If totp_locked_until is in the future, 0 rows match and the attempt is rejected
 *   with 'locked' without checking any code.
 * - On reservation, an expired lock restarts totp_failures at 1; otherwise increments
 *   by 1 and sets totp_locked_until = now + 15m when reaching 5.
 * - On success (including the 5th attempt), resets totp_failures to 0 and clears the lock.
 * - On failure, does not write again.
 */
export async function verifyUserTwoFactor(
  c: Context<AppEnv>,
  user: UserRow,
  code: string,
  now = Date.now(),
): Promise<TwoFactorCheckResult> {
  if (!user.totp_secret || !c.env.ENCRYPTION_KEY) {
    return {status: 'invalid'};
  }

  const lockUntil = now + TOTP_LOCKOUT_MS;
  const reserve = await c.env.DB.prepare(
    `UPDATE users
     SET totp_failures = CASE
           WHEN totp_locked_until IS NOT NULL AND totp_locked_until <= ?1 THEN 1
           ELSE totp_failures + 1
         END,
         totp_locked_until = CASE
           WHEN totp_locked_until IS NOT NULL AND totp_locked_until <= ?1 THEN NULL
           WHEN totp_failures + 1 >= ?2 THEN ?3
           ELSE NULL
         END
     WHERE id = ?4
       AND (totp_locked_until IS NULL OR totp_locked_until <= ?1)`,
  )
    .bind(now, TOTP_MAX_FAILURES, lockUntil, user.id)
    .run();

  if (!reserve.meta.changes) {
    let currentLock = user.totp_locked_until;
    if (currentLock === null || currentLock <= now) {
      const latest = await c.env.DB.prepare(
        'SELECT totp_locked_until FROM users WHERE id = ?',
      )
        .bind(user.id)
        .first<{totp_locked_until: number | null}>();
      currentLock = latest?.totp_locked_until ?? lockUntil;
    }
    return {status: 'locked', lockedUntil: currentLock};
  }

  let plainSecret: string;
  try {
    plainSecret = await decrypt(user.totp_secret, c.env.ENCRYPTION_KEY);
  } catch {
    return {status: 'invalid'};
  }

  const trimmed = code.trim();
  if (await verifyTotpCode(trimmed, plainSecret)) {
    await c.env.DB.prepare(
      'UPDATE users SET totp_failures = 0, totp_locked_until = NULL WHERE id = ?',
    )
      .bind(user.id)
      .run();
    return {status: 'ok', usedRecoveryCode: false};
  }

  if (user.recovery_codes) {
    try {
      const hashedCodes = JSON.parse(user.recovery_codes) as string[];
      if (Array.isArray(hashedCodes)) {
        const inputHash = await hashRecoveryCode(trimmed, user.id, plainSecret);
        const index = hashedCodes.indexOf(inputHash);
        if (index !== -1) {
          hashedCodes.splice(index, 1);
          await c.env.DB.prepare(
            'UPDATE users SET recovery_codes = ?, totp_failures = 0, totp_locked_until = NULL WHERE id = ?',
          )
            .bind(JSON.stringify(hashedCodes), user.id)
            .run();
          return {status: 'ok', usedRecoveryCode: true};
        }
      }
    } catch {
      return {status: 'invalid'};
    }
  }

  return {status: 'invalid'};
}

function twoFactorLockedResponse(c: Context<AppEnv>, lockedUntil: number) {
  const retryAfter = Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000));
  c.header('Retry-After', String(retryAfter));
  return c.json(
    {
      error: 'Too many failed 2FA attempts. Try again later.',
      retry_after: retryAfter,
    },
    429,
  );
}

async function createSessionAndSetCookie(
  c: Context<AppEnv>,
  userId: string,
): Promise<void> {
  const rawToken = randomHex(32);
  const idHash = await sha256(rawToken);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_SECONDS * 1000;
  const ip = c.req.header('CF-Connecting-IP') ?? null;
  const userAgent = c.req.header('User-Agent') ?? null;

  await c.env.DB.prepare(
    'INSERT INTO sessions (id_hash, user_id, ip, user_agent, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(idHash, userId, ip, userAgent, now, expiresAt)
    .run();

  setCookie(c, SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

function renderStatusHtml(
  siteName: string,
  title: string,
  message: string,
  linkHref?: string,
  linkText?: string,
): string {
  const safeSite = escapeHtml(siteName);
  const safeTitle = escapeHtml(title);
  const safeMsg = escapeHtml(message);
  const linkPart =
    linkHref && linkText
      ? `<p><a href="${escapeHtml(linkHref)}">${escapeHtml(linkText)}</a></p>`
      : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${safeTitle} - ${safeSite}</title>
</head>
<body>
  <main>
    <h1>${safeTitle}</h1>
    <p>${safeMsg}</p>
    ${linkPart}
  </main>
</body>
</html>`;
}

const auth = new Hono<AppEnv>();

// Public deployment config for frontend pages (T4).
auth.get('/api/config', async c => {
  const settings = await getSettings(c.env.DB);
  return c.json({
    site_name: getSiteName(c.env),
    source_url: getSourceUrl(c.env),
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY?.trim() || null,
    signup_mode: settings.signup_mode,
  });
});

// POST /api/auth/signup
auth.post('/api/auth/signup', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  // Turnstile verification must run before bcrypt (§6.4, §6.10).
  if (!(await checkTurnstileIfConfigured(c, body))) {
    return c.json({error: 'Turnstile verification failed'}, 403);
  }

  const settings = await getSettings(c.env.DB);
  if (settings.signup_mode === 'closed') {
    return c.json({error: 'Signups are currently closed'}, 403);
  }

  const username =
    typeof body.username === 'string' ? body.username.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const inviteCode =
    typeof body.invite_code === 'string' ? body.invite_code.trim() : '';

  if (!isValidUsername(username)) {
    return c.json(
      {
        error:
          'Username must be 4-16 alphanumeric/underscore characters with at least one letter',
      },
      400,
    );
  }
  if (!isValidEmail(email)) {
    return c.json({error: 'Invalid email address'}, 400);
  }
  if (!isValidPassword(password)) {
    return c.json({error: 'Password must be 8-72 characters'}, 400);
  }

  if (settings.signup_mode === 'invite') {
    if (!inviteCode) {
      return c.json({error: 'Invite code is required'}, 400);
    }
    const invite = await c.env.DB.prepare(
      'SELECT code, used_by FROM invites WHERE code = ?',
    )
      .bind(inviteCode)
      .first<Pick<InviteRow, 'code' | 'used_by'>>();
    if (!invite || invite.used_by !== null) {
      return c.json({error: 'Invalid or already used invite code'}, 400);
    }
  }

  const existingUser = await c.env.DB.prepare(
    'SELECT id FROM users WHERE username = ?',
  )
    .bind(username)
    .first<{id: string}>();
  if (existingUser) {
    return c.json({error: 'Username is already taken'}, 409);
  }

  const existingEmail = await c.env.DB.prepare(
    'SELECT id FROM users WHERE email = ?',
  )
    .bind(email)
    .first<{id: string}>();
  if (existingEmail) {
    return c.json({error: 'Email is already registered'}, 409);
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const rawToken = randomHex(32);
  const tokenHash = await sha256(rawToken);
  const now = Date.now();
  const payload = JSON.stringify({
    username,
    password_hash: passwordHash,
    invite: settings.signup_mode === 'invite' ? inviteCode : null,
  });

  await c.env.DB.prepare(
    'INSERT INTO email_tokens (token_hash, purpose, user_id, email, payload, expires_at) VALUES (?, ?, NULL, ?, ?, ?)',
  )
    .bind(tokenHash, 'signup', email, payload, now + SIGNUP_TOKEN_TTL_MS)
    .run();

  const origin = new URL(c.req.url).origin;
  const verifyLink = `${origin}/auth/verify?token=${rawToken}`;
  const siteName = getSiteName(c.env);
  await sendEmail(
    c.env,
    email,
    renderSignupEmail(siteName, username, verifyLink),
  );

  return c.json({
    ok: true,
    message: 'Verification email sent. Please check your inbox.',
  });
});

// GET /auth/verify?token=...
auth.get('/auth/verify', async c => {
  const wantsJson = (c.req.header('Accept') ?? '').includes('application/json');
  const siteName = getSiteName(c.env);
  const replyError = (status: 400 | 403 | 409, msg: string) => {
    if (wantsJson) {
      return c.json({error: msg}, status);
    }
    return c.html(
      renderStatusHtml(siteName, 'Verification failed', msg),
      status,
    );
  };

  const rawToken = c.req.query('token')?.trim();
  if (!rawToken) {
    return replyError(400, 'Missing verification token.');
  }

  const tokenHash = await sha256(rawToken);
  const record = await c.env.DB.prepare(
    'SELECT token_hash, purpose, user_id, email, payload, expires_at FROM email_tokens WHERE token_hash = ?',
  )
    .bind(tokenHash)
    .first<EmailTokenRow>();

  if (!record) {
    return replyError(400, 'Invalid or expired verification link.');
  }

  const now = Date.now();
  if (record.expires_at <= now) {
    await c.env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ?')
      .bind(tokenHash)
      .run();
    return replyError(400, 'Verification link has expired.');
  }

  if (record.purpose === 'signup') {
    const settings = await getSettings(c.env.DB);
    if (settings.signup_mode === 'closed') {
      await c.env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ?')
        .bind(tokenHash)
        .run();
      return replyError(403, 'Signups are currently closed.');
    }

    let parsed: {
      username?: string;
      password_hash?: string;
      invite?: string | null;
    };
    try {
      parsed = JSON.parse(record.payload ?? '{}');
    } catch {
      return replyError(400, 'Malformed signup token.');
    }

    if (!parsed.username || !parsed.password_hash) {
      return replyError(400, 'Malformed signup token.');
    }

    if (settings.signup_mode === 'invite') {
      if (!parsed.invite) {
        return replyError(400, 'Invite code is required.');
      }
      const invite = await c.env.DB.prepare(
        'SELECT code, used_by FROM invites WHERE code = ?',
      )
        .bind(parsed.invite)
        .first<Pick<InviteRow, 'code' | 'used_by'>>();
      if (!invite || invite.used_by !== null) {
        return replyError(409, 'Invite code is no longer available.');
      }
    }

    const userId = generateUserId();
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO users (id, username, email, email_verified, password_hash, role, created_at)
         VALUES (?, ?, ?, 1, ?, 'user', ?)`,
      ).bind(userId, parsed.username, record.email, parsed.password_hash, now),
    ];

    if (parsed.invite) {
      stmts.push(
        c.env.DB.prepare(
          'UPDATE invites SET used_by = ?, used_at = ? WHERE code = ? AND used_by IS NULL',
        ).bind(userId, now, parsed.invite),
      );
    }

    stmts.push(
      c.env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ?').bind(
        tokenHash,
      ),
    );

    try {
      const results = await c.env.DB.batch(stmts);
      if (settings.signup_mode === 'invite' && parsed.invite) {
        const inviteUpdate = results[1];
        if (!inviteUpdate.meta.changes) {
          await c.env.DB.prepare('DELETE FROM users WHERE id = ?')
            .bind(userId)
            .run();
          return replyError(409, 'Invite code has already been used.');
        }
      }
    } catch {
      return replyError(
        409,
        'Username or email is already registered by another account.',
      );
    }

    if (wantsJson) {
      return c.json({
        ok: true,
        purpose: 'signup',
        user_id: userId,
        username: parsed.username,
      });
    }
    return c.html(
      renderStatusHtml(
        siteName,
        'Registration complete',
        `Your account (${parsed.username}) has been verified and created.`,
        '/login.html',
        'Go to login',
      ),
    );
  }

  if (record.purpose === 'email') {
    if (!record.user_id) {
      return replyError(400, 'Malformed email verification token.');
    }

    const conflict = await c.env.DB.prepare(
      'SELECT id FROM users WHERE email = ? AND id != ?',
    )
      .bind(record.email, record.user_id)
      .first<{id: string}>();
    if (conflict) {
      await c.env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ?')
        .bind(tokenHash)
        .run();
      return replyError(409, 'Email address is already in use.');
    }

    await c.env.DB.batch([
      c.env.DB.prepare(
        'UPDATE users SET email = ?, email_verified = 1 WHERE id = ?',
      ).bind(record.email, record.user_id),
      c.env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ?').bind(
        tokenHash,
      ),
    ]);

    if (wantsJson) {
      return c.json({ok: true, purpose: 'email', email: record.email});
    }
    return c.html(
      renderStatusHtml(
        siteName,
        'Email verified',
        `Your email address has been updated to ${record.email}.`,
        '/',
        'Return to dashboard',
      ),
    );
  }

  return replyError(400, 'Unsupported verification token.');
});

// POST /api/auth/login
auth.post('/api/auth/login', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  // Turnstile verification must run before bcrypt (§6.4, §6.10).
  if (!(await checkTurnstileIfConfigured(c, body))) {
    return c.json({error: 'Turnstile verification failed'}, 403);
  }

  const rawIdentifier =
    typeof body.identifier === 'string'
      ? body.identifier
      : typeof body.username === 'string'
        ? body.username
        : '';
  const identifier = rawIdentifier.trim();
  const password = typeof body.password === 'string' ? body.password : '';

  if (!identifier || !password) {
    return c.json({error: 'Username/email and password are required'}, 400);
  }

  const user = await c.env.DB.prepare(
    'SELECT * FROM users WHERE username = ? OR email = ?',
  )
    .bind(identifier, identifier)
    .first<UserRow>();

  if (!user || !user.password_hash) {
    return c.json({error: 'Invalid credentials'}, 401);
  }

  const validPassword = await bcrypt.compare(password, user.password_hash);
  if (!validPassword) {
    return c.json({error: 'Invalid credentials'}, 401);
  }

  if (user.disabled) {
    return c.json({error: 'Account is disabled'}, 403);
  }

  if (user.totp_enabled) {
    if (!c.env.ENCRYPTION_KEY) {
      return c.json({error: 'Server configuration error'}, 500);
    }
    const ticket = await signTwoFactorTicket(user.id, c.env.ENCRYPTION_KEY);
    return c.json({ok: true, totp_required: true, ticket});
  }

  await createSessionAndSetCookie(c, user.id);
  return c.json({
    ok: true,
    totp_required: false,
    user: sanitizeUser(user),
  });
});

// POST /api/auth/login/2fa
auth.post('/api/auth/login/2fa', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!ticket || !code) {
    return c.json({error: 'Ticket and verification code are required'}, 400);
  }

  if (!c.env.ENCRYPTION_KEY) {
    return c.json({error: 'Server configuration error'}, 500);
  }

  const payload = await verifyTwoFactorTicket(ticket, c.env.ENCRYPTION_KEY);
  if (!payload) {
    return c.json({error: 'Invalid or expired 2FA ticket'}, 401);
  }

  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(payload.uid)
    .first<UserRow>();
  if (!user || user.disabled || !user.totp_enabled) {
    return c.json({error: 'Invalid or unavailable account'}, 401);
  }

  const verification = await verifyUserTwoFactor(c, user, code);
  if (verification.status === 'locked') {
    return twoFactorLockedResponse(c, verification.lockedUntil);
  }
  if (verification.status !== 'ok') {
    return c.json({error: 'Invalid verification code'}, 401);
  }

  await createSessionAndSetCookie(c, user.id);
  return c.json({
    ok: true,
    used_recovery_code: verification.usedRecoveryCode,
    user: sanitizeUser(user),
  });
});

// POST /api/auth/logout
auth.post('/api/auth/logout', async c => {
  const sessionToken = getCookie(c, SESSION_COOKIE_NAME);
  if (sessionToken) {
    const idHash = await sha256(sessionToken);
    await c.env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?')
      .bind(idHash)
      .run();
  }
  deleteCookie(c, SESSION_COOKIE_NAME, {
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
  });
  return c.json({ok: true});
});

// POST /api/auth/forgot
auth.post('/api/auth/forgot', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  if (!(await checkTurnstileIfConfigured(c, body))) {
    return c.json({error: 'Turnstile verification failed'}, 403);
  }

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!isValidEmail(email)) {
    return c.json({error: 'Invalid email address'}, 400);
  }

  const user = await c.env.DB.prepare(
    'SELECT id, username, email FROM users WHERE email = ? AND email_verified = 1 AND disabled = 0 AND password_hash IS NOT NULL',
  )
    .bind(email)
    .first<Pick<UserRow, 'id' | 'username' | 'email'>>();

  if (user && user.email) {
    const rawToken = randomHex(32);
    const tokenHash = await sha256(rawToken);
    const now = Date.now();
    await c.env.DB.batch([
      c.env.DB.prepare(
        "DELETE FROM email_tokens WHERE purpose = 'reset' AND user_id = ?",
      ).bind(user.id),
      c.env.DB.prepare(
        'INSERT INTO email_tokens (token_hash, purpose, user_id, email, payload, expires_at) VALUES (?, ?, ?, ?, NULL, ?)',
      ).bind(tokenHash, 'reset', user.id, user.email, now + RESET_TOKEN_TTL_MS),
    ]);

    const origin = new URL(c.req.url).origin;
    const resetLink = `${origin}/reset.html?token=${rawToken}`;
    const siteName = getSiteName(c.env);
    await sendEmail(
      c.env,
      user.email,
      renderPasswordResetEmail(siteName, user.username, resetLink),
    );
  }

  return c.json({
    ok: true,
    message: 'If that email exists, a password reset link has been sent.',
  });
});

// POST /api/auth/reset
auth.post('/api/auth/reset', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';

  if (!rawToken) {
    return c.json({error: 'Reset token is required'}, 400);
  }
  if (!isValidPassword(password)) {
    return c.json({error: 'Password must be 8-72 characters'}, 400);
  }

  const tokenHash = await sha256(rawToken);
  const record = await c.env.DB.prepare(
    "SELECT token_hash, purpose, user_id, email, payload, expires_at FROM email_tokens WHERE token_hash = ? AND purpose = 'reset'",
  )
    .bind(tokenHash)
    .first<EmailTokenRow>();

  const now = Date.now();
  if (!record || !record.user_id || record.expires_at <= now) {
    if (record) {
      await c.env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ?')
        .bind(tokenHash)
        .run();
    }
    return c.json({error: 'Invalid or expired reset token'}, 400);
  }

  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(record.user_id)
    .first<UserRow>();
  if (!user || user.disabled) {
    return c.json({error: 'Account unavailable'}, 400);
  }

  if (user.totp_enabled) {
    if (!code) {
      return c.json({error: '2FA code is required', totp_required: true}, 400);
    }
    const verification = await verifyUserTwoFactor(c, user, code, now);
    if (verification.status === 'locked') {
      return twoFactorLockedResponse(c, verification.lockedUntil);
    }
    if (verification.status !== 'ok') {
      return c.json({error: 'Invalid 2FA code'}, 401);
    }
  }

  const passwordHash = await bcrypt.hash(password, 10);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(
      passwordHash,
      user.id,
    ),
    c.env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ?').bind(
      tokenHash,
    ),
    c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
  ]);

  return c.json({ok: true});
});

export default auth;
