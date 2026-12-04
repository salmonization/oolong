CREATE TABLE users (
  id             TEXT PRIMARY KEY,   -- migrated: chatroom uid; new: 'u' + 10 random base32
  username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email          TEXT UNIQUE COLLATE NOCASE,
  email_verified INTEGER NOT NULL DEFAULT 0,
  password_hash  TEXT,               -- bcrypt; NULL = cannot log in
  role           TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'mod', 'admin')),
  totp_secret    TEXT,               -- AES-GCM(ENCRYPTION_KEY), chatroom format
  totp_enabled   INTEGER NOT NULL DEFAULT 0,
  recovery_codes TEXT,               -- JSON array of sha256(code + id + secret)
  disabled       INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);

CREATE TABLE sessions (
  id_hash    TEXT PRIMARY KEY,       -- sha256 of the cookie value
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip         TEXT,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Signup, email change and password reset links share one table.
CREATE TABLE email_tokens (
  token_hash TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL CHECK (purpose IN ('signup', 'email', 'reset')),
  user_id    TEXT,                   -- NULL for signup
  email      TEXT NOT NULL,
  payload    TEXT,                   -- signup: JSON {username, password_hash, invite}
  expires_at INTEGER NOT NULL
);

CREATE TABLE invites (
  code       TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  used_by    TEXT,
  created_at INTEGER NOT NULL,
  used_at    INTEGER
);

CREATE TABLE proxy_users (
  user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  uuid        TEXT NOT NULL UNIQUE,
  sub_token   TEXT NOT NULL UNIQUE,
  quota_bytes INTEGER,               -- NULL = unlimited
  period      TEXT NOT NULL,         -- 'YYYY-MM' that up/down_bytes belong to
  up_bytes    INTEGER NOT NULL DEFAULT 0,
  down_bytes  INTEGER NOT NULL DEFAULT 0,
  blocked     INTEGER NOT NULL DEFAULT 0,  -- manual block only; quota block is derived
  created_at  INTEGER NOT NULL
);

CREATE TABLE agents (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  last_seq     INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER,
  last_ip      TEXT,
  versions     TEXT,                 -- JSON {agent, xray, singbox}
  created_at   INTEGER NOT NULL
);

-- A replayed or reordered usage batch must abort the whole D1 batch.
CREATE TRIGGER agents_seq_monotonic
BEFORE UPDATE OF last_seq ON agents
WHEN NEW.last_seq <= OLD.last_seq
BEGIN
  SELECT RAISE(ABORT, 'stale_seq');
END;

CREATE TABLE nodes (
  id               TEXT PRIMARY KEY, -- 'us-oregon-stable', immutable
  agent_id         TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  protocol         TEXT NOT NULL CHECK (protocol IN ('vless', 'tuic')),
  label            TEXT NOT NULL,    -- name shown in clients
  status           TEXT NOT NULL DEFAULT 'off' CHECK (status IN ('off', 'test', 'on')),
  address          TEXT,             -- host clients dial; NULL until known
  port             INTEGER NOT NULL,
  settings         TEXT NOT NULL,    -- JSON, protocol-specific (see §5)
  sort             INTEGER NOT NULL DEFAULT 0,
  revision         INTEGER NOT NULL DEFAULT 1,
  public_key       TEXT,             -- reported by agent (vless)
  cert_sha256      TEXT,             -- reported by agent (tuic)
  applied_revision INTEGER,
  last_error       TEXT,
  -- Monthly node totals, rolled over like proxy_users (§6.3). VPS
  -- providers meter traffic per server, so admins need this even
  -- though usage_daily is per user only.
  period           TEXT,
  up_bytes         INTEGER NOT NULL DEFAULT 0,
  down_bytes       INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL
);

-- Per user, not per node: one written row per active user per sync.
-- No secondary index, so each write costs one row (§6.10).
CREATE TABLE usage_daily (
  user_id TEXT NOT NULL,
  day     TEXT NOT NULL,             -- 'YYYY-MM-DD', UTC
  up      INTEGER NOT NULL DEFAULT 0,
  down    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
) WITHOUT ROWID;

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY,
  actor_id   TEXT NOT NULL,
  action     TEXT NOT NULL,          -- 'node.update', 'user.quota', 'agent.rotate', ...
  target     TEXT,
  detail     TEXT,                   -- JSON before/after
  created_at INTEGER NOT NULL
);
