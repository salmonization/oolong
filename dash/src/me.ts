import bcrypt from 'bcryptjs';
import {Context, Hono} from 'hono';
import {generateSecret, generateURI} from 'otplib';
import QRCode from 'qrcode';
import {
  isValidEmail,
  isValidPassword,
  twoFactorLockedResponse,
  verifyUserTwoFactor,
} from './auth';
import {
  decrypt,
  encrypt,
  generateRecoveryCodes,
  randomHex,
  sha256,
  verifyTotpCode,
} from './crypto';
import {
  computeUserQuota,
  currentPeriod,
  getSettings,
  nextResetIso,
  twelveMonthsAgoFirstDay,
} from './db';
import {getSiteName, renderEmailChangeEmail, sendEmail} from './mail';
import {authMiddleware} from './middleware';
import {
  AppEnv,
  ProxyUserRow,
  SessionRow,
  UsageDailyRow,
  UserRow,
} from './types';

const EMAIL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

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

const me = new Hono<AppEnv>();

me.use('*', authMiddleware);

// GET /api/me
me.get('/', c => {
  const user = c.get('user');
  return c.json({
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      email_verified: Boolean(user.email_verified),
      role: user.role,
      totp_enabled: Boolean(user.totp_enabled),
      created_at: user.created_at,
    },
  });
});

// POST /api/me/password
me.post('/password', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const currentPassword =
    typeof body.current_password === 'string' ? body.current_password : '';
  const newPassword =
    typeof body.new_password === 'string' ? body.new_password : '';

  if (!currentPassword || !newPassword) {
    return c.json(
      {error: 'current_password and new_password are required'},
      400,
    );
  }
  if (!isValidPassword(newPassword)) {
    return c.json({error: 'New password must be 8-72 characters'}, 400);
  }

  const authUser = c.get('user');
  const row = await c.env.DB.prepare(
    'SELECT password_hash FROM users WHERE id = ?',
  )
    .bind(authUser.id)
    .first<Pick<UserRow, 'password_hash'>>();
  if (!row || !row.password_hash) {
    return c.json({error: 'Password login is not configured'}, 400);
  }

  const ok = await bcrypt.compare(currentPassword, row.password_hash);
  if (!ok) {
    return c.json({error: 'Current password is incorrect'}, 400);
  }

  const newHash = await bcrypt.hash(newPassword, 10);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(
      newHash,
      authUser.id,
    ),
    c.env.DB.prepare(
      'DELETE FROM sessions WHERE user_id = ? AND id_hash != ?',
    ).bind(authUser.id, authUser.session_id_hash),
  ]);

  return c.json({ok: true});
});

// POST /api/me/email
me.post('/email', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!isValidEmail(email)) {
    return c.json({error: 'Invalid email address'}, 400);
  }

  const authUser = c.get('user');
  const current = await c.env.DB.prepare(
    'SELECT email, email_verified, password_hash FROM users WHERE id = ?',
  )
    .bind(authUser.id)
    .first<Pick<UserRow, 'email' | 'email_verified' | 'password_hash'>>();
  if (!current) {
    return c.json({error: 'User not found'}, 404);
  }

  if (current.password_hash) {
    if (!password) {
      return c.json({error: 'Password is required to change email'}, 400);
    }
    const ok = await bcrypt.compare(password, current.password_hash);
    if (!ok) {
      return c.json({error: 'Incorrect password'}, 400);
    }
  }

  const existing = await c.env.DB.prepare(
    'SELECT id FROM users WHERE email = ? AND id != ?',
  )
    .bind(email, authUser.id)
    .first<{id: string}>();
  if (existing) {
    return c.json({error: 'Email address is already in use'}, 409);
  }

  const rawToken = randomHex(32);
  const tokenHash = await sha256(rawToken);
  const now = Date.now();

  await c.env.DB.batch([
    c.env.DB.prepare(
      "DELETE FROM email_tokens WHERE purpose = 'email' AND user_id = ?",
    ).bind(authUser.id),
    c.env.DB.prepare(
      'INSERT INTO email_tokens (token_hash, purpose, user_id, email, payload, expires_at) VALUES (?, ?, ?, ?, NULL, ?)',
    ).bind(tokenHash, 'email', authUser.id, email, now + EMAIL_TOKEN_TTL_MS),
  ]);

  const origin = new URL(c.req.url).origin;
  const verifyLink = `${origin}/auth/verify?token=${rawToken}`;
  const siteName = getSiteName(c.env);
  await sendEmail(
    c.env,
    email,
    renderEmailChangeEmail(siteName, authUser.username, verifyLink),
  );

  return c.json({ok: true, message: 'Verification email sent'});
});

// POST /api/me/2fa/setup
me.post('/2fa/setup', async c => {
  const authUser = c.get('user');
  if (authUser.totp_enabled) {
    return c.json({error: '2FA is already enabled'}, 409);
  }
  if (!c.env.ENCRYPTION_KEY) {
    return c.json({error: 'Server configuration error'}, 500);
  }

  const secret = generateSecret();
  const encryptedSecret = await encrypt(secret, c.env.ENCRYPTION_KEY);
  const issuer = getSiteName(c.env);
  const otpauthUri = generateURI({
    secret,
    label: authUser.username,
    issuer,
    algorithm: 'sha1',
    digits: 6,
    period: 30,
  });

  const svg = await QRCode.toString(otpauthUri, {type: 'svg'});
  const qrCode = `data:image/svg+xml;base64,${btoa(svg)}`;

  await c.env.DB.prepare('UPDATE users SET totp_secret = ? WHERE id = ?')
    .bind(encryptedSecret, authUser.id)
    .run();

  return c.json({
    ok: true,
    secret,
    otpauth_uri: otpauthUri,
    qr_code: qrCode,
  });
});

// POST /api/me/2fa/enable
me.post('/2fa/enable', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!code) {
    return c.json({error: 'Verification code is required'}, 400);
  }

  const authUser = c.get('user');
  const row = await c.env.DB.prepare(
    'SELECT totp_secret, totp_enabled FROM users WHERE id = ?',
  )
    .bind(authUser.id)
    .first<Pick<UserRow, 'totp_secret' | 'totp_enabled'>>();

  if (!row) {
    return c.json({error: 'User not found'}, 404);
  }
  if (row.totp_enabled) {
    return c.json({error: '2FA is already enabled'}, 409);
  }
  if (!row.totp_secret) {
    return c.json({error: '2FA setup has not been started'}, 400);
  }
  if (!c.env.ENCRYPTION_KEY) {
    return c.json({error: 'Server configuration error'}, 500);
  }

  let plainSecret: string;
  try {
    plainSecret = await decrypt(row.totp_secret, c.env.ENCRYPTION_KEY);
  } catch {
    return c.json({error: 'Failed to decrypt 2FA secret'}, 500);
  }

  const valid = await verifyTotpCode(code, plainSecret);
  if (!valid) {
    return c.json({error: 'Invalid verification code'}, 400);
  }

  const {codes, hashes} = await generateRecoveryCodes(authUser.id, plainSecret);
  await c.env.DB.prepare(
    'UPDATE users SET totp_enabled = 1, recovery_codes = ?, totp_failures = 0, totp_locked_until = NULL WHERE id = ?',
  )
    .bind(JSON.stringify(hashes), authUser.id)
    .run();

  return c.json({
    ok: true,
    recovery_codes: codes,
  });
});

// POST /api/me/2fa/disable
me.post('/2fa/disable', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const password = typeof body.password === 'string' ? body.password : '';
  const code = typeof body.code === 'string' ? body.code : '';
  // A stolen session plus the password must not be enough to drop 2FA
  // (§6.4), so a TOTP or recovery code is required too.
  if (!password || !code) {
    return c.json({error: 'Password and 2FA code are required'}, 400);
  }

  const authUser = c.get('user');
  const row = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(authUser.id)
    .first<UserRow>();
  if (!row || !row.password_hash) {
    return c.json({error: 'Password verification unavailable'}, 400);
  }
  if (!row.totp_enabled) {
    return c.json({error: '2FA is not enabled'}, 409);
  }

  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok) {
    return c.json({error: 'Incorrect password'}, 400);
  }

  const verification = await verifyUserTwoFactor(c, row, code);
  if (verification.status === 'locked') {
    return twoFactorLockedResponse(c, verification.lockedUntil);
  }
  if (verification.status !== 'ok') {
    return c.json({error: 'Invalid 2FA code'}, 400);
  }

  await c.env.DB.prepare(
    'UPDATE users SET totp_enabled = 0, totp_secret = NULL, recovery_codes = NULL, totp_failures = 0, totp_locked_until = NULL WHERE id = ?',
  )
    .bind(authUser.id)
    .run();

  return c.json({ok: true});
});

// GET /api/me/sessions
me.get('/sessions', async c => {
  const authUser = c.get('user');
  const now = Date.now();
  await c.env.DB.prepare(
    'DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?',
  )
    .bind(authUser.id, now)
    .run();

  const {results} = await c.env.DB.prepare(
    'SELECT id_hash, ip, user_agent, created_at, expires_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC',
  )
    .bind(authUser.id)
    .all<Omit<SessionRow, 'user_id'>>();

  const sessions = results.map(s => ({
    id: s.id_hash,
    ip: s.ip,
    user_agent: s.user_agent,
    created_at: s.created_at,
    expires_at: s.expires_at,
    is_current: s.id_hash === authUser.session_id_hash,
  }));

  return c.json({sessions});
});

// DELETE /api/me/sessions (?id=<id_hash> or ?others=1)
me.delete('/sessions', async c => {
  const authUser = c.get('user');
  const others = c.req.query('others');
  if (others === '1' || others === 'true') {
    await c.env.DB.prepare(
      'DELETE FROM sessions WHERE user_id = ? AND id_hash != ?',
    )
      .bind(authUser.id, authUser.session_id_hash)
      .run();
    return c.json({ok: true});
  }

  const id = c.req.query('id')?.trim();
  if (!id) {
    return c.json({error: 'Missing session id or others=1'}, 400);
  }
  await c.env.DB.prepare(
    'DELETE FROM sessions WHERE id_hash = ? AND user_id = ?',
  )
    .bind(id, authUser.id)
    .run();
  return c.json({ok: true});
});

// DELETE /api/me/sessions/:id
me.delete('/sessions/:id', async c => {
  const authUser = c.get('user');
  const id = c.req.param('id');
  if (id === 'others') {
    await c.env.DB.prepare(
      'DELETE FROM sessions WHERE user_id = ? AND id_hash != ?',
    )
      .bind(authUser.id, authUser.session_id_hash)
      .run();
    return c.json({ok: true});
  }
  await c.env.DB.prepare(
    'DELETE FROM sessions WHERE id_hash = ? AND user_id = ?',
  )
    .bind(id, authUser.id)
    .run();
  return c.json({ok: true});
});

// GET /api/me/proxy
me.get('/proxy', async c => {
  const authUser = c.get('user');
  const now = new Date();
  const period = currentPeriod(now);

  const [proxyRow, settings] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM proxy_users WHERE user_id = ?')
      .bind(authUser.id)
      .first<ProxyUserRow>(),
    getSettings(c.env.DB),
  ]);

  let ranking:
    | Array<{
        username: string;
        used_bytes: number;
        quota_bytes: number | null;
      }>
    | undefined;

  if (settings.show_ranking) {
    const {results} = await c.env.DB.prepare(
      `SELECT u.username, pu.quota_bytes,
              CASE WHEN pu.period = ? THEN pu.up_bytes + pu.down_bytes ELSE 0 END AS used_bytes
       FROM proxy_users pu
       JOIN users u ON u.id = pu.user_id
       WHERE u.disabled = 0
       ORDER BY used_bytes DESC, u.username ASC
       LIMIT 50`,
    )
      .bind(period)
      .all<{
        username: string;
        quota_bytes: number | null;
        used_bytes: number;
      }>();
    ranking = results;
  }

  if (!proxyRow) {
    return c.json({
      activated: false,
      proxy: null,
      notice: settings.notice,
      show_ranking: settings.show_ranking,
      ...(ranking !== undefined ? {ranking} : {}),
    });
  }

  const quota = computeUserQuota(proxyRow, period);
  return c.json({
    activated: true,
    proxy: {
      uuid: proxyRow.uuid,
      sub_token: proxyRow.sub_token,
      blocked: Boolean(proxyRow.blocked),
      created_at: proxyRow.created_at,
      next_reset_at: nextResetIso(now),
      ...quota,
    },
    notice: settings.notice,
    show_ranking: settings.show_ranking,
    ...(ranking !== undefined ? {ranking} : {}),
  });
});

// POST /api/me/proxy/activate
me.post('/proxy/activate', async c => {
  const authUser = c.get('user');
  const existing = await c.env.DB.prepare(
    'SELECT user_id FROM proxy_users WHERE user_id = ?',
  )
    .bind(authUser.id)
    .first<{user_id: string}>();
  if (existing) {
    return c.json({error: 'Proxy is already activated'}, 409);
  }

  const settings = await getSettings(c.env.DB);
  const nowDate = new Date();
  const now = nowDate.getTime();
  const period = currentPeriod(nowDate);
  const uuid = crypto.randomUUID();
  const subToken = randomHex(24); // 192 bits (§6.9)

  await c.env.DB.prepare(
    `INSERT INTO proxy_users (user_id, uuid, sub_token, quota_bytes, period, up_bytes, down_bytes, blocked, created_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?)`,
  )
    .bind(
      authUser.id,
      uuid,
      subToken,
      settings.default_quota_bytes,
      period,
      now,
    )
    .run();

  const quota = computeUserQuota(
    {
      period,
      up_bytes: 0,
      down_bytes: 0,
      quota_bytes: settings.default_quota_bytes,
    },
    period,
  );

  return c.json(
    {
      ok: true,
      proxy: {
        uuid,
        sub_token: subToken,
        blocked: false,
        created_at: now,
        next_reset_at: nextResetIso(nowDate),
        ...quota,
      },
    },
    201,
  );
});

// POST /api/me/proxy/reset-token
me.post('/proxy/reset-token', async c => {
  const authUser = c.get('user');
  const existing = await c.env.DB.prepare(
    'SELECT user_id FROM proxy_users WHERE user_id = ?',
  )
    .bind(authUser.id)
    .first<{user_id: string}>();
  if (!existing) {
    return c.json({error: 'Proxy is not activated'}, 404);
  }

  const subToken = randomHex(24); // 192 bits (§6.9)
  await c.env.DB.prepare(
    'UPDATE proxy_users SET sub_token = ? WHERE user_id = ?',
  )
    .bind(subToken, authUser.id)
    .run();

  return c.json({ok: true, sub_token: subToken});
});

// GET /api/me/usage
me.get('/usage', async c => {
  const authUser = c.get('user');
  const now = new Date();
  const period = currentPeriod(now);
  const monthPrefix = `${period}-`;
  const sinceDay = twelveMonthsAgoFirstDay(now);

  const [dailyRes, monthlyRes] = await Promise.all([
    c.env.DB.prepare(
      'SELECT day, up, down FROM usage_daily WHERE user_id = ? AND day >= ? AND day <= ? ORDER BY day ASC',
    )
      .bind(authUser.id, `${monthPrefix}01`, `${monthPrefix}31`)
      .all<Omit<UsageDailyRow, 'user_id'>>(),
    c.env.DB.prepare(
      `SELECT substr(day, 1, 7) AS period, SUM(up) AS up, SUM(down) AS down
       FROM usage_daily
       WHERE user_id = ? AND day >= ?
       GROUP BY period
       ORDER BY period DESC`,
    )
      .bind(authUser.id, sinceDay)
      .all<{period: string; up: number; down: number}>(),
  ]);

  return c.json({
    period,
    daily: dailyRes.results,
    monthly: monthlyRes.results,
  });
});

export default me;
