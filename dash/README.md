# oolong dash

Cloudflare Worker + D1 control plane for oolong.

## Setup & Commands

```sh
cd dash
npm ci
cp wrangler.toml.example wrangler.toml
# Fill in database_id and [vars] in wrangler.toml.
```

Local secrets (`.dev.vars`, gitignored):

```dotenv
ENCRYPTION_KEY=replace-with-random-secret
# Omit RESEND_API_KEY in development to log emails to the console.
# RESEND_API_KEY=re_...
# TURNSTILE_SECRET_KEY=...
```

Common commands:

| Task                           | Command                                           |
| ------------------------------ | ------------------------------------------------- |
| Apply D1 migrations locally    | `npx wrangler d1 migrations apply oolong --local` |
| Start local dev server         | `npm run dev` (`npx wrangler dev`)                |
| Type check                     | `npm run typecheck` (`tsc --noEmit`)              |
| Lint (Google TypeScript Style) | `npm run lint` (`gts lint`)                       |
| Auto-fix formatting & lint     | `npm run fix` (`gts fix`)                         |
| Check formatting (repo root)   | `npx prettier --check dash`                       |
| Run unit & Worker tests        | `npm test` (`vitest run`)                         |
| Deploy to Cloudflare           | `npm run deploy` (`npx wrangler deploy`)          |

Note: `npm test` runs in Miniflare (`@cloudflare/vitest-plugin`) with an isolated in-memory D1 database and does not require a `wrangler.toml` file.

## Frontend Conventions (for T4)

- **CSRF**: Every `POST`, `PUT`, `PATCH`, and `DELETE` request under `/api/*` (except `/api/agent/v1/*`) must send `Content-Type: application/json` and a same-origin `Origin` header. Send `body: '{}'` or `Content-Type: application/json` even for empty `POST`/`DELETE` requests.
- **Session cookie**: `__Host-session` (`HttpOnly; Secure; SameSite=Lax; Path=/`, 7-day TTL).
- **CSP**: `default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'` (plus `script-src`/`frame-src` for `https://challenges.cloudflare.com` when `TURNSTILE_SITE_KEY` is configured). No inline scripts or inline event handlers.
- **Error shape**: JSON errors return `{ "error": "<message>" }` with an appropriate HTTP status code. Admin endpoints return `403` with `{ "error": "...", "code": "2fa_required" }` when an operator has not enabled 2FA yet.
- **Verification & reset links**:
  - Email verification links point to `GET /auth/verify?token=<token>` (returns HTML by default, or JSON if `Accept: application/json`).
  - Password reset links point to `/reset.html?token=<token>` (the page extracts `token` from the query string and calls `POST /api/auth/reset`).

## API Reference

### Public & Auth

| Method & Path                | Auth                   | Request JSON                                                                    | Response JSON                                                                                                             |
| ---------------------------- | ---------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/config`            | None                   | —                                                                               | `{ site_name, source_url, turnstile_site_key, signup_mode }`                                                              |
| `POST /api/auth/signup`      | Turnstile (if enabled) | `{ username, email, password, invite_code?, turnstile_token? }`                 | `200 { ok: true, message }`                                                                                               |
| `GET /auth/verify?token=...` | Email token            | —                                                                               | `200` HTML (or `{ ok: true, purpose, ... }` if `Accept: application/json`)                                                |
| `POST /api/auth/login`       | Turnstile (if enabled) | `{ identifier, password, turnstile_token? }` (`identifier` = username or email) | `200 { ok: true, totp_required: false, user }` (sets `__Host-session`) or `200 { ok: true, totp_required: true, ticket }` |
| `POST /api/auth/login/2fa`   | 2FA ticket             | `{ ticket, code }` (`code` = 6-digit TOTP or `xxxxx-xxxxx` recovery code)       | `200 { ok: true, used_recovery_code, user }` (sets `__Host-session`)                                                      |
| `POST /api/auth/logout`      | Optional session       | `{}`                                                                            | `200 { ok: true }` (clears `__Host-session`)                                                                              |
| `POST /api/auth/forgot`      | Turnstile (if enabled) | `{ email, turnstile_token? }`                                                   | `200 { ok: true, message }`                                                                                               |
| `POST /api/auth/reset`       | Reset token            | `{ token, password, code? }` (`code` required when 2FA enabled)                 | `200 { ok: true }` (revokes all sessions)                                                                                 |

Validation rules:

- `username`: 4–16 chars matching `^[a-zA-Z0-9_]{4,16}$`, must contain at least one ASCII letter.
- `password`: 8–72 characters (for signup, password change, and password reset).
- 2FA lockout: 5 consecutive failed TOTP/recovery code attempts across `/api/auth/login/2fa` and `/api/auth/reset` lock 2FA verification for 15 minutes (`429 Too Many Requests` with `Retry-After` header).

### User (`/api/me`, requires `__Host-session`)

| Method & Path                      | Request JSON                                 | Response JSON                                                                                                                                                                                               |
| ---------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/me`                      | —                                            | `{ user: { id, username, email, email_verified, role, totp_enabled, created_at } }`                                                                                                                         |
| `POST /api/me/password`            | `{ current_password, new_password }`         | `200 { ok: true }` (revokes other sessions)                                                                                                                                                                 |
| `POST /api/me/email`               | `{ email, password? }`                       | `200 { ok: true, message }` (sends verification link)                                                                                                                                                       |
| `POST /api/me/2fa/setup`           | `{}`                                         | `200 { ok: true, secret, otpauth_uri, qr_code }` (`qr_code` is `data:image/svg+xml;base64,...`)                                                                                                             |
| `POST /api/me/2fa/enable`          | `{ code }`                                   | `200 { ok: true, recovery_codes: string[] }` (10 codes, shown once)                                                                                                                                         |
| `POST /api/me/2fa/disable`         | `{ password, code }` (TOTP or recovery code) | `200 { ok: true }`                                                                                                                                                                                          |
| `GET /api/me/sessions`             | —                                            | `{ sessions: [{ id, ip, user_agent, created_at, expires_at, is_current }] }`                                                                                                                                |
| `DELETE /api/me/sessions?id=<id>`  | — (header `Content-Type: application/json`)  | `200 { ok: true }` (also supports `DELETE /api/me/sessions/:id`)                                                                                                                                            |
| `DELETE /api/me/sessions?others=1` | — (header `Content-Type: application/json`)  | `200 { ok: true }` (also supports `DELETE /api/me/sessions/others`)                                                                                                                                         |
| `GET /api/me/proxy`                | —                                            | `{ activated, proxy: { uuid, sub_token, blocked, created_at, period, up_bytes, down_bytes, used_bytes, quota_bytes, remaining_bytes, over_quota, next_reset_at } \| null, notice, show_ranking, ranking? }` |
| `POST /api/me/proxy/activate`      | `{}`                                         | `201 { ok: true, proxy }`                                                                                                                                                                                   |
| `POST /api/me/proxy/reset-token`   | `{}`                                         | `200 { ok: true, sub_token }`                                                                                                                                                                               |
| `GET /api/me/usage`                | —                                            | `{ period, daily: [{ day, up, down }], monthly: [{ period, up, down }] }`                                                                                                                                   |

### Admin (`/api/admin`, requires `__Host-session` + `role = 'admin'` + `totp_enabled = true`)

All write operations record an entry in `audit_log` atomically in the same D1 batch.

| Method & Path                           | Request JSON                                                                                                                     | Response JSON                                                                                                                                                                                                  |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/users`                  | —                                                                                                                                | `{ users: [{ id, username, email, email_verified, role, totp_enabled, disabled, created_at, proxy }] }`                                                                                                        |
| `PATCH /api/admin/users/:id`            | `{ quota_bytes?: number \| null, blocked?: boolean, disabled?: boolean, role?: 'user' \| 'mod' \| 'admin', activate?: boolean }` | `200 { ok: true }`                                                                                                                                                                                             |
| `POST /api/admin/users/:id/reset-token` | `{}`                                                                                                                             | `200 { ok: true }`                                                                                                                                                                                             |
| `GET /api/admin/invites`                | —                                                                                                                                | `{ invites: [{ code, created_by, created_by_username, used_by, used_by_username, created_at, used_at }] }`                                                                                                     |
| `POST /api/admin/invites`               | `{ count?: 1..20 }`                                                                                                              | `201 { ok: true, codes: string[] }`                                                                                                                                                                            |
| `DELETE /api/admin/invites/:code`       | — (`?code=...` also supported)                                                                                                   | `200 { ok: true }`                                                                                                                                                                                             |
| `GET /api/admin/agents`                 | —                                                                                                                                | `{ agents: [{ id, name, last_seq, last_seen_at, last_ip, versions, created_at, online, nodes }], sync_interval }`                                                                                              |
| `POST /api/admin/agents`                | `{ name }`                                                                                                                       | `201 { ok: true, agent, token }` (`token` shown once)                                                                                                                                                          |
| `POST /api/admin/agents/:id/rotate`     | `{}`                                                                                                                             | `200 { ok: true, token }` (`token` shown once)                                                                                                                                                                 |
| `DELETE /api/admin/agents/:id`          | — (`?id=...` also supported)                                                                                                     | `200 { ok: true }`                                                                                                                                                                                             |
| `GET /api/admin/nodes`                  | —                                                                                                                                | `{ nodes: [{ id, agent_id, protocol, label, status, address, port, settings, sort, revision, public_key, cert_sha256, applied_revision, last_error, sync_state, period, up_bytes, down_bytes, updated_at }] }` |
| `POST /api/admin/nodes`                 | `{ id, agent_id, protocol, label?, status?, address?, port, sort?, settings? }`                                                  | `201 { ok: true, node }`                                                                                                                                                                                       |
| `PATCH /api/admin/nodes/:id`            | `{ label?, status?, address?, port?, sort?, settings?, regenerate_short_id?: boolean }`                                          | `200 { ok: true, node }` (increments `revision`)                                                                                                                                                               |
| `DELETE /api/admin/nodes/:id`           | —                                                                                                                                | `200 { ok: true }`                                                                                                                                                                                             |
| `GET /api/admin/settings`               | —                                                                                                                                | `{ settings: { signup_mode, default_quota_bytes, notice, show_ranking, sync_interval } }`                                                                                                                      |
| `PUT /api/admin/settings`               | Partial `{ signup_mode, default_quota_bytes, notice, show_ranking, sync_interval }`                                              | `200 { ok: true, settings }`                                                                                                                                                                                   |
| `GET /api/admin/audit`                  | —                                                                                                                                | `{ entries: [{ id, actor_id, actor_username, action, target, detail, created_at }] }` (latest 200)                                                                                                             |
| `GET /api/admin/template`               | —                                                                                                                                | `200 { template, is_default }`                                                                                                                                                                                 |
| `PUT /api/admin/template`               | `{ template }`: one line each holding only `{{proxies}}` and `{{rules}}`, at most 64 KiB                                         | `200 { ok: true }`; audited with the full text before and after                                                                                                                                                |
| `DELETE /api/admin/template`            | —                                                                                                                                | `200 { ok: true }`; back to `templates/mihomo.yaml`                                                                                                                                                            |
| `POST /api/admin/template/preview`      | `{ template }`                                                                                                                   | `200 { yaml }`: your own subscription, nothing saved                                                                                                                                                           |

### Mod (`/api/mod`, requires `role = 'mod'` or `'admin'` + `totp_enabled = true`)

| Endpoint                      | Body                                                                         | Response                                                        |
| ----------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `GET /api/mod/rules`          | —                                                                            | `200 { rules }`                                                 |
| `PUT /api/mod/rules`          | `{ rules }`: one `TYPE,value,target` per line, at most 2000 rules and 64 KiB | `200 { ok: true }`; audited with the full text before and after |
| `POST /api/mod/rules/preview` | `{ rules }`                                                                  | `200 { yaml }`: your own subscription, nothing saved            |

### Agent and subscriptions

- `POST /api/agent/v1/sync` (`src/agent.ts`): DESIGN.md §5.
- `GET /sub/:token[/mihomo|uri|shadowrocket]` (`src/sub.ts`): DESIGN.md §6.5.
