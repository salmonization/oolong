export interface Bindings {
  DB: D1Database;
  ASSETS?: Fetcher;
  SITE_NAME?: string;
  MAIL_FROM?: string;
  SOURCE_URL?: string;
  TURNSTILE_SITE_KEY?: string;
  ENCRYPTION_KEY: string;
  RESEND_API_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
}

export interface AuthUser {
  id: string;
  username: string;
  email: string | null;
  email_verified: number;
  role: 'user' | 'mod' | 'admin';
  totp_enabled: number;
  disabled: number;
  created_at: number;
  session_id_hash: string;
}

export interface Variables {
  user: AuthUser;
}

export interface AppEnv {
  Bindings: Bindings;
  Variables: Variables;
}

export interface UserRow {
  id: string;
  username: string;
  email: string | null;
  email_verified: number;
  password_hash: string | null;
  role: 'user' | 'mod' | 'admin';
  totp_secret: string | null;
  totp_enabled: number;
  recovery_codes: string | null;
  totp_failures: number;
  totp_locked_until: number | null;
  disabled: number;
  created_at: number;
}

export interface SessionRow {
  id_hash: string;
  user_id: string;
  ip: string | null;
  user_agent: string | null;
  created_at: number;
  expires_at: number;
}

export interface EmailTokenRow {
  token_hash: string;
  purpose: 'signup' | 'email' | 'reset';
  user_id: string | null;
  email: string;
  payload: string | null;
  expires_at: number;
}

export interface InviteRow {
  code: string;
  created_by: string;
  used_by: string | null;
  created_at: number;
  used_at: number | null;
}

export interface ProxyUserRow {
  user_id: string;
  uuid: string;
  sub_token: string;
  quota_bytes: number | null;
  period: string;
  up_bytes: number;
  down_bytes: number;
  blocked: number;
  created_at: number;
}

export interface AgentRow {
  id: string;
  name: string;
  token_hash: string;
  last_seq: number;
  last_seen_at: number | null;
  last_ip: string | null;
  versions: string | null;
  created_at: number;
}

export type NodeProtocol = 'vless' | 'tuic';
export type NodeStatus = 'off' | 'test' | 'on';

export interface VlessSettings {
  listen: string | null;
  server_names: string[];
  dest: string;
  xver: 0 | 1 | 2;
  short_ids: string[];
  accept_proxy_protocol: boolean;
}

export interface TuicSettings {
  listen: string | null;
  server_name: string;
  congestion_control: 'bbr' | 'cubic' | 'new_reno';
}

export type NodeSettings = VlessSettings | TuicSettings;

export interface NodeRow {
  id: string;
  agent_id: string;
  protocol: NodeProtocol;
  label: string;
  status: NodeStatus;
  address: string | null;
  port: number;
  settings: string;
  sort: number;
  revision: number;
  public_key: string | null;
  cert_sha256: string | null;
  applied_revision: number | null;
  last_error: string | null;
  period: string | null;
  up_bytes: number;
  down_bytes: number;
  updated_at: number;
}

export interface UsageDailyRow {
  user_id: string;
  day: string;
  up: number;
  down: number;
}

export interface AuditLogRow {
  id: number;
  actor_id: string;
  action: string;
  target: string | null;
  detail: string | null;
  created_at: number;
}

export type SignupMode = 'closed' | 'invite' | 'open';

export interface AppSettings {
  signup_mode: SignupMode;
  default_quota_bytes: number | null;
  notice: string;
  show_ranking: boolean;
  sync_interval: number;
  min_agent_version: string | null;
}
