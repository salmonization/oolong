import {Context, Next} from 'hono';
import {getCookie} from 'hono/cookie';
import {sha256} from './crypto';
import {AppEnv, AuthUser} from './types';

export const SESSION_COOKIE_NAME = '__Host-session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function securityHeadersMiddleware(
  c: Context<AppEnv>,
  next: Next,
) {
  await next();
  const turnstileEnabled = Boolean(c.env.TURNSTILE_SITE_KEY?.trim());
  const cspParts = ["default-src 'self'", "img-src 'self' data:"];
  if (turnstileEnabled) {
    cspParts.push("script-src 'self' https://challenges.cloudflare.com");
    cspParts.push("frame-src 'self' https://challenges.cloudflare.com");
  }
  cspParts.push("object-src 'none'");
  cspParts.push("base-uri 'self'");
  cspParts.push("frame-ancestors 'none'");

  c.header('Content-Security-Policy', cspParts.join('; '));
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'same-origin');
  c.header('X-Frame-Options', 'DENY');
}

/**
 * Enforces CSRF protection for browser state-changing API endpoints (§6.9):
 * requires Content-Type: application/json and Origin matching the request origin.
 * Explicitly skips /api/agent/v1/* (which uses bearer token auth only).
 */
export async function csrfMiddleware(c: Context<AppEnv>, next: Next) {
  if (!STATE_CHANGING_METHODS.has(c.req.method)) {
    return next();
  }
  const path = new URL(c.req.url).pathname;
  if (path === '/api/agent/v1' || path.startsWith('/api/agent/v1/')) {
    return next();
  }

  const contentType = c.req.header('Content-Type') ?? '';
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return c.json({error: 'Content-Type must be application/json'}, 415);
  }

  const origin = c.req.header('Origin');
  const expectedOrigin = new URL(c.req.url).origin;
  if (!origin || origin !== expectedOrigin) {
    return c.json({error: 'Invalid or missing Origin'}, 403);
  }

  return next();
}

interface SessionUserRow {
  id: string;
  username: string;
  email: string | null;
  email_verified: number;
  role: 'user' | 'mod' | 'admin';
  totp_enabled: number;
  disabled: number;
  created_at: number;
  id_hash: string;
  expires_at: number;
}

export async function authMiddleware(c: Context<AppEnv>, next: Next) {
  const sessionToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!sessionToken) {
    return c.json({error: 'Unauthorized'}, 401);
  }

  const idHash = await sha256(sessionToken);
  const now = Date.now();
  const row = await c.env.DB.prepare(
    `SELECT u.id, u.username, u.email, u.email_verified, u.role,
            u.totp_enabled, u.disabled, u.created_at,
            s.id_hash, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = ?`,
  )
    .bind(idHash)
    .first<SessionUserRow>();

  if (!row) {
    return c.json({error: 'Unauthorized'}, 401);
  }

  if (row.expires_at <= now) {
    await c.env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?')
      .bind(idHash)
      .run();
    return c.json({error: 'Session expired'}, 401);
  }

  if (row.disabled) {
    return c.json({error: 'Account disabled'}, 403);
  }

  const user: AuthUser = {
    id: row.id,
    username: row.username,
    email: row.email,
    email_verified: row.email_verified,
    role: row.role,
    totp_enabled: row.totp_enabled,
    disabled: row.disabled,
    created_at: row.created_at,
    session_id_hash: row.id_hash,
  };
  c.set('user', user);
  return next();
}

// Admin and mod pages both need 2FA: an admin can change every node, and
// a mod's routing rules reach every user (DESIGN.md §6.4).
export function requireRole(...roles: AuthUser['role'][]) {
  return async (c: Context<AppEnv>, next: Next) => {
    const user = c.get('user');
    if (!user || !roles.includes(user.role)) {
      return c.json({error: 'Forbidden'}, 403);
    }
    if (!user.totp_enabled) {
      return c.json(
        {
          error: 'Two-factor authentication must be enabled for this page',
          code: '2fa_required',
        },
        403,
      );
    }
    return next();
  };
}
