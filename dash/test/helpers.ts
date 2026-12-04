import bcrypt from 'bcryptjs';
import {env, SELF} from 'cloudflare:test';
import {generate, generateSecret} from 'otplib';
import {encrypt} from '../src/crypto';

// Shared by the tests of the signed-in API.

export const ORIGIN = 'https://dash.example.com';

export async function clearDb() {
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

export function apiJson(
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

export async function seedUserWithSession(opts: {
  id: string;
  username: string;
  role: 'user' | 'mod' | 'admin';
  totpEnabled: boolean;
}) {
  const hash = await bcrypt.hash('password123', 10);
  const plainSecret = opts.totpEnabled ? generateSecret() : null;
  const encSecret = plainSecret
    ? await encrypt(plainSecret, env.ENCRYPTION_KEY)
    : null;

  await env.DB.prepare(
    `INSERT INTO users
       (id, username, email, email_verified, password_hash, role, totp_secret, totp_enabled, disabled, created_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, 0, ?)`,
  )
    .bind(
      opts.id,
      opts.username,
      `${opts.username}@example.com`,
      hash,
      opts.role,
      encSecret,
      opts.totpEnabled ? 1 : 0,
      Date.now(),
    )
    .run();

  const step1 = await apiJson('/api/auth/login', 'POST', {
    identifier: opts.username,
    password: 'password123',
  });
  let finalRes = step1;
  if (opts.totpEnabled && plainSecret) {
    const body = (await step1.json()) as {ticket: string};
    const code = await generate({
      secret: plainSecret,
      algorithm: 'sha1',
      digits: 6,
      period: 30,
    });
    finalRes = await apiJson('/api/auth/login/2fa', 'POST', {
      ticket: body.ticket,
      code,
    });
  }
  const setCookie = finalRes.headers.get('Set-Cookie') ?? '';
  const m = setCookie.match(/__Host-session=([^;]+)/);
  if (!m) {
    throw new Error('Failed to get session cookie');
  }
  return `__Host-session=${m[1]}`;
}
