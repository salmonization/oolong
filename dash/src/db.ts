import {randomHex} from './crypto';
import {
  AppSettings,
  NodeProtocol,
  NodeRow,
  NodeSettings,
  NodeStatus,
  ProxyUserRow,
  SignupMode,
  TuicSettings,
  VlessSettings,
} from './types';

export const DEFAULT_QUOTA_BYTES = 50 * 1024 * 1024 * 1024; // 50 GiB
export const DEFAULT_SYNC_INTERVAL = 300;
export const DEFAULT_SETTINGS: AppSettings = {
  signup_mode: 'invite',
  default_quota_bytes: DEFAULT_QUOTA_BYTES,
  notice: '',
  show_ranking: false,
  sync_interval: DEFAULT_SYNC_INTERVAL,
  min_agent_version: null,
};

export function currentPeriod(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function currentDay(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function nextResetIso(now = new Date()): string {
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0),
  );
  return next.toISOString();
}

export function twelveMonthsAgoFirstDay(now = new Date()): string {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1),
  );
  const year = start.getUTCFullYear();
  const month = String(start.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}-01`;
}

export interface ComputedQuota {
  period: string;
  up_bytes: number;
  down_bytes: number;
  used_bytes: number;
  quota_bytes: number | null;
  remaining_bytes: number | null;
  over_quota: boolean;
}

export function computeUserQuota(
  row: Pick<ProxyUserRow, 'period' | 'up_bytes' | 'down_bytes' | 'quota_bytes'>,
  period = currentPeriod(),
): ComputedQuota {
  const inPeriod = row.period === period;
  const up = inPeriod ? row.up_bytes : 0;
  const down = inPeriod ? row.down_bytes : 0;
  const used = up + down;
  const overQuota = row.quota_bytes !== null && used >= row.quota_bytes;
  const remaining =
    row.quota_bytes !== null ? Math.max(0, row.quota_bytes - used) : null;
  return {
    period,
    up_bytes: up,
    down_bytes: down,
    used_bytes: used,
    quota_bytes: row.quota_bytes,
    remaining_bytes: remaining,
    over_quota: overQuota,
  };
}

export async function getSettings(db: D1Database): Promise<AppSettings> {
  const {results} = await db
    .prepare('SELECT key, value FROM settings')
    .all<{key: string; value: string}>();

  const map = new Map<string, string>();
  for (const row of results) {
    map.set(row.key, row.value);
  }

  const signupRaw = map.get('signup_mode');
  const signupMode: SignupMode =
    signupRaw === 'closed' || signupRaw === 'invite' || signupRaw === 'open'
      ? signupRaw
      : DEFAULT_SETTINGS.signup_mode;

  let defaultQuota: number | null = DEFAULT_SETTINGS.default_quota_bytes;
  if (map.has('default_quota_bytes')) {
    const raw = map.get('default_quota_bytes')!;
    if (raw === '' || raw === 'null') {
      defaultQuota = null;
    } else {
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed >= 0) {
        defaultQuota = parsed;
      }
    }
  }

  const notice = map.get('notice') ?? DEFAULT_SETTINGS.notice;

  const showRankingRaw = map.get('show_ranking');
  const showRanking =
    showRankingRaw === 'true' || showRankingRaw === '1'
      ? true
      : showRankingRaw === 'false' || showRankingRaw === '0'
        ? false
        : DEFAULT_SETTINGS.show_ranking;

  let syncInterval = DEFAULT_SETTINGS.sync_interval;
  if (map.has('sync_interval')) {
    const parsed = Number(map.get('sync_interval'));
    if (Number.isInteger(parsed) && parsed >= 60 && parsed <= 86400) {
      syncInterval = parsed;
    }
  }

  return {
    signup_mode: signupMode,
    default_quota_bytes: defaultQuota,
    notice,
    show_ranking: showRanking,
    sync_interval: syncInterval,
    min_agent_version: map.get('min_agent_version') || null,
  };
}

export function auditStmt(
  db: D1Database,
  actorId: string,
  action: string,
  target: string | null,
  detail: unknown,
  now = Date.now(),
): D1PreparedStatement {
  const detailJson = detail === undefined ? null : JSON.stringify(detail);
  return db
    .prepare(
      'INSERT INTO audit_log (actor_id, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .bind(actorId, action, target, detailJson, now);
}

const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
const SHORT_ID_RE = /^[0-9a-fA-F]{0,16}$/;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6_RE = /^[0-9a-fA-F:]+$/;

export function isValidNodeId(id: string): boolean {
  return NODE_ID_RE.test(id);
}

export function isValidPort(port: unknown): port is number {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
  );
}

export function isValidDomain(domain: string): boolean {
  return DOMAIN_RE.test(domain);
}

export function isValidIpv4(host: string): boolean {
  if (!IPV4_RE.test(host)) {
    return false;
  }
  return host.split('.').every(part => {
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

export function isValidAddress(addr: string): boolean {
  if (addr.length === 0 || addr.length > 253) {
    return false;
  }
  if (isValidDomain(addr) || isValidIpv4(addr)) {
    return true;
  }
  // Allow IPv6 addresses (e.g. 2001:db8::1)
  return addr.includes(':') && IPV6_RE.test(addr);
}

export function isValidHostPort(value: string): boolean {
  if (value.length === 0 || value.length > 260) {
    return false;
  }
  let host: string;
  let portStr: string;
  if (value.startsWith('[')) {
    const closeIdx = value.indexOf(']:');
    if (closeIdx === -1) {
      return false;
    }
    host = value.slice(1, closeIdx);
    portStr = value.slice(closeIdx + 2);
    if (!host.includes(':') || !IPV6_RE.test(host)) {
      return false;
    }
  } else {
    const colonIdx = value.lastIndexOf(':');
    if (colonIdx <= 0) {
      return false;
    }
    host = value.slice(0, colonIdx);
    portStr = value.slice(colonIdx + 1);
    if (host !== 'localhost' && !isValidIpv4(host) && !isValidDomain(host)) {
      return false;
    }
  }
  if (!/^\d{1,5}$/.test(portStr)) {
    return false;
  }
  const port = Number(portStr);
  return port >= 1 && port <= 65535;
}

export function isValidShortId(value: string): boolean {
  return SHORT_ID_RE.test(value);
}

export function defaultNodeSettings(protocol: NodeProtocol): NodeSettings {
  if (protocol === 'vless') {
    return {
      listen: null,
      server_names: [],
      dest: '',
      xver: 0,
      short_ids: [randomHex(8)],
      accept_proxy_protocol: false,
    };
  }
  return {
    listen: null,
    server_name: '',
    congestion_control: 'bbr',
  };
}

export function parseNodeSettings(
  protocol: NodeProtocol,
  raw: string,
): NodeSettings {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (protocol === 'vless') {
      return {
        listen: typeof parsed.listen === 'string' ? parsed.listen : null,
        server_names: Array.isArray(parsed.server_names)
          ? parsed.server_names.filter(
              (s): s is string => typeof s === 'string',
            )
          : [],
        dest: typeof parsed.dest === 'string' ? parsed.dest : '',
        xver:
          parsed.xver === 0 || parsed.xver === 1 || parsed.xver === 2
            ? parsed.xver
            : 0,
        short_ids: Array.isArray(parsed.short_ids)
          ? parsed.short_ids.filter((s): s is string => typeof s === 'string')
          : [],
        accept_proxy_protocol: Boolean(parsed.accept_proxy_protocol),
      };
    }
    const cc = parsed.congestion_control;
    return {
      listen: typeof parsed.listen === 'string' ? parsed.listen : null,
      server_name:
        typeof parsed.server_name === 'string' ? parsed.server_name : '',
      congestion_control:
        cc === 'bbr' || cc === 'cubic' || cc === 'new_reno' ? cc : 'bbr',
    };
  } catch {
    return defaultNodeSettings(protocol);
  }
}

export function validateAndMergeNodeSettings(
  protocol: NodeProtocol,
  existing: NodeSettings,
  patch: Record<string, unknown> | undefined,
  regenerateShortId = false,
): {settings?: NodeSettings; error?: string} {
  const input = patch ?? {};

  if (protocol === 'vless') {
    const base = existing as VlessSettings;
    let listen = base.listen;
    if ('listen' in input) {
      if (input.listen === null || input.listen === '') {
        listen = null;
      } else if (
        typeof input.listen === 'string' &&
        isValidHostPort(input.listen)
      ) {
        listen = input.listen;
      } else {
        return {error: 'Invalid listen address (expected host:port or null)'};
      }
    }

    let serverNames = base.server_names;
    if ('server_names' in input) {
      if (
        !Array.isArray(input.server_names) ||
        input.server_names.length > 16 ||
        !input.server_names.every(
          s => typeof s === 'string' && isValidDomain(s),
        )
      ) {
        return {error: 'server_names must be an array of valid domain names'};
      }
      serverNames = input.server_names as string[];
    }

    let dest = base.dest;
    if ('dest' in input) {
      if (input.dest === '' || input.dest === null) {
        dest = '';
      } else if (
        typeof input.dest === 'string' &&
        isValidHostPort(input.dest)
      ) {
        dest = input.dest;
      } else {
        return {error: 'Invalid dest (expected host:port)'};
      }
    }

    let xver = base.xver;
    if ('xver' in input) {
      if (input.xver !== 0 && input.xver !== 1 && input.xver !== 2) {
        return {error: 'xver must be 0, 1, or 2'};
      }
      xver = input.xver;
    }

    let shortIds = base.short_ids;
    if ('short_ids' in input) {
      if (
        !Array.isArray(input.short_ids) ||
        input.short_ids.length === 0 ||
        input.short_ids.length > 16 ||
        !input.short_ids.every(s => typeof s === 'string' && isValidShortId(s))
      ) {
        return {
          error: 'short_ids must be a non-empty array of 0-16 hex strings',
        };
      }
      shortIds = (input.short_ids as string[]).map(s => s.toLowerCase());
    }
    if (regenerateShortId) {
      shortIds = [randomHex(8)];
    }

    let acceptProxyProtocol = base.accept_proxy_protocol;
    if ('accept_proxy_protocol' in input) {
      if (typeof input.accept_proxy_protocol !== 'boolean') {
        return {error: 'accept_proxy_protocol must be a boolean'};
      }
      acceptProxyProtocol = input.accept_proxy_protocol;
    }

    return {
      settings: {
        listen,
        server_names: serverNames,
        dest,
        xver,
        short_ids: shortIds,
        accept_proxy_protocol: acceptProxyProtocol,
      },
    };
  }

  // TUIC
  const base = existing as TuicSettings;
  let listen = base.listen;
  if ('listen' in input) {
    if (input.listen === null || input.listen === '') {
      listen = null;
    } else if (
      typeof input.listen === 'string' &&
      isValidHostPort(input.listen)
    ) {
      listen = input.listen;
    } else {
      return {error: 'Invalid listen address (expected host:port or null)'};
    }
  }

  let serverName = base.server_name;
  if ('server_name' in input) {
    if (input.server_name === '' || input.server_name === null) {
      serverName = '';
    } else if (
      typeof input.server_name === 'string' &&
      isValidDomain(input.server_name)
    ) {
      serverName = input.server_name;
    } else {
      return {error: 'Invalid server_name (expected valid domain name)'};
    }
  }

  let congestionControl = base.congestion_control;
  if ('congestion_control' in input) {
    if (
      input.congestion_control !== 'bbr' &&
      input.congestion_control !== 'cubic' &&
      input.congestion_control !== 'new_reno'
    ) {
      return {error: 'congestion_control must be bbr, cubic, or new_reno'};
    }
    congestionControl = input.congestion_control;
  }

  return {
    settings: {
      listen,
      server_name: serverName,
      congestion_control: congestionControl,
    },
  };
}

export function validateNodeStatusRequirements(
  protocol: NodeProtocol,
  status: NodeStatus,
  settings: NodeSettings,
): string | null {
  if (status === 'off') {
    return null;
  }
  if (protocol === 'vless') {
    const v = settings as VlessSettings;
    if (v.server_names.length === 0) {
      return 'vless node requires non-empty server_names before enabling';
    }
    if (!v.dest) {
      return 'vless node requires dest before enabling';
    }
  } else {
    const t = settings as TuicSettings;
    if (!t.server_name) {
      return 'tuic node requires server_name before enabling';
    }
  }
  return null;
}

export function formatNodeForApi(row: NodeRow, period = currentPeriod()) {
  const inPeriod = row.period === period;
  const syncState = row.last_error
    ? 'error'
    : row.applied_revision === row.revision
      ? 'applied'
      : 'pending';
  return {
    id: row.id,
    agent_id: row.agent_id,
    protocol: row.protocol,
    label: row.label,
    status: row.status,
    address: row.address,
    port: row.port,
    settings: parseNodeSettings(row.protocol, row.settings),
    sort: row.sort,
    revision: row.revision,
    public_key: row.public_key,
    cert_sha256: row.cert_sha256,
    applied_revision: row.applied_revision,
    last_error: row.last_error,
    sync_state: syncState,
    period,
    up_bytes: inPeriod ? row.up_bytes : 0,
    down_bytes: inPeriod ? row.down_bytes : 0,
    updated_at: row.updated_at,
  };
}
