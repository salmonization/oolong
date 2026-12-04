import {Hono} from 'hono';
import {sha256} from './crypto';
import {
  computeUserQuota,
  currentDay,
  currentPeriod,
  defaultNodeSettings,
  getSettings,
  isValidNodeId,
  parseNodeSettings,
} from './db';
import {AgentRow, AppEnv, NodeProtocol, NodeRow, ProxyUserRow} from './types';

// Agent sync API (DESIGN.md §5), mounted at /api/agent/v1.
const agent = new Hono<AppEnv>();

const MAX_NODES = 64;
const MAX_USAGE = 20000;
const MAX_BYTES = 10_000_000_000_000; // 10 TB per entry (§6.9)
const MAX_ERROR_LEN = 1000;
const CLAIMED_PORT = 443;

interface NodeReport {
  id: string;
  protocol: NodeProtocol;
  public_key?: string;
  cert_sha256?: string;
  applied_revision: number | null;
  error: string | null;
}

interface UsageEntry {
  node: string;
  uid: string;
  up: number;
  down: number;
}

interface SyncRequest {
  versions: {agent: string; xray?: string; singbox?: string};
  batch?: {seq: number; usage: UsageEntry[]};
  nodes: NodeReport[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length <= max;
const isBytes = (v: unknown): v is number =>
  Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_BYTES;
const isRevision = (v: unknown) =>
  v === null || (Number.isSafeInteger(v) && (v as number) >= 0);

// Returns null for anything malformed: the whole request is then refused
// with nothing accounted or recorded (§6.9).
function parseRequest(body: unknown): SyncRequest | null {
  if (!isObj(body) || !isObj(body.versions) || !Array.isArray(body.nodes)) {
    return null;
  }
  const v = body.versions;
  if (
    !isStr(v.agent, 64) ||
    (v.xray !== undefined && !isStr(v.xray, 64)) ||
    (v.singbox !== undefined && !isStr(v.singbox, 64))
  ) {
    return null;
  }
  const versions: SyncRequest['versions'] = {agent: v.agent};
  if (v.xray !== undefined) versions.xray = v.xray as string;
  if (v.singbox !== undefined) versions.singbox = v.singbox as string;

  if (body.nodes.length > MAX_NODES) return null;
  const nodes: NodeReport[] = [];
  const seen = new Set<string>();
  for (const n of body.nodes) {
    if (
      !isObj(n) ||
      typeof n.id !== 'string' ||
      !isValidNodeId(n.id) ||
      seen.has(n.id) ||
      (n.protocol !== 'vless' && n.protocol !== 'tuic') ||
      (n.public_key !== undefined &&
        !(
          isStr(n.public_key, 128) && /^[A-Za-z0-9_=+/-]+$/.test(n.public_key)
        )) ||
      (n.cert_sha256 !== undefined &&
        !(
          typeof n.cert_sha256 === 'string' &&
          /^[0-9a-f]{64}$/.test(n.cert_sha256)
        )) ||
      !isRevision(n.applied_revision ?? null) ||
      !(
        n.error === undefined ||
        n.error === null ||
        typeof n.error === 'string'
      )
    ) {
      return null;
    }
    seen.add(n.id);
    nodes.push({
      id: n.id,
      protocol: n.protocol,
      public_key: n.public_key as string | undefined,
      cert_sha256: n.cert_sha256 as string | undefined,
      applied_revision: (n.applied_revision as number | null) ?? null,
      error: n.error ? (n.error as string).slice(0, MAX_ERROR_LEN) : null,
    });
  }

  let batch: SyncRequest['batch'];
  if (body.batch !== undefined) {
    const b = body.batch;
    if (
      !isObj(b) ||
      !Number.isSafeInteger(b.seq) ||
      (b.seq as number) < 1 ||
      !Array.isArray(b.usage) ||
      b.usage.length > MAX_USAGE
    ) {
      return null;
    }
    const usage: UsageEntry[] = [];
    for (const u of b.usage) {
      if (
        !isObj(u) ||
        !isStr(u.node, 64) ||
        !isStr(u.uid, 64) ||
        !isBytes(u.up) ||
        !isBytes(u.down)
      ) {
        return null;
      }
      usage.push({node: u.node, uid: u.uid, up: u.up, down: u.down});
    }
    batch = {seq: b.seq as number, usage};
  }
  return {versions, batch, nodes};
}

// x.y.z compared numerically; anything else (dev-<commit>) is not
// checked, so test builds always connect (§5).
function olderThan(version: string, min: string): boolean {
  const parse = (s: string) =>
    /^v?(\d+)\.(\d+)\.(\d+)$/.exec(s)?.slice(1).map(Number);
  const a = parse(version);
  const b = parse(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

type UserState = Pick<
  ProxyUserRow,
  | 'user_id'
  | 'uuid'
  | 'quota_bytes'
  | 'period'
  | 'up_bytes'
  | 'down_bytes'
  | 'blocked'
> & {disabled: number};

agent.post('/sync', async c => {
  const db = c.env.DB;
  const auth = c.req.header('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const row = token
    ? await db
        .prepare('SELECT * FROM agents WHERE token_hash = ?')
        .bind(await sha256(token))
        .first<AgentRow>()
    : null;
  if (!row) {
    return c.json({error: 'Unauthorized'}, 401);
  }

  const req = parseRequest(await c.req.json().catch(() => null));
  if (!req) {
    return c.json({error: 'Invalid request'}, 400);
  }

  // Refuse a stale seq before anything is written: the agent renumbers
  // and sends again (§4.4).
  const seq = req.batch?.seq;
  if (seq !== undefined && seq < row.last_seq) {
    return c.json({last_seq: row.last_seq}, 409);
  }

  const ids = JSON.stringify(req.nodes.map(n => n.id));
  const [settings, [nodeRes, userRes]] = await Promise.all([
    getSettings(db),
    db.batch([
      db
        .prepare(
          `SELECT * FROM nodes
            WHERE agent_id = ?1 OR id IN (SELECT value FROM json_each(?2))
            ORDER BY sort, id`,
        )
        .bind(row.id, ids),
      db.prepare(
        `SELECT pu.user_id, pu.uuid, pu.quota_bytes, pu.period, pu.up_bytes,
                pu.down_bytes, pu.blocked, u.disabled
           FROM proxy_users pu JOIN users u ON u.id = pu.user_id`,
      ),
    ]),
  ]);
  if (
    settings.min_agent_version &&
    olderThan(req.versions.agent, settings.min_agent_version)
  ) {
    return c.json(
      {error: `agent ${settings.min_agent_version} or newer is required`},
      426,
    );
  }

  const now = Date.now();
  const period = currentPeriod(new Date(now));
  const ip = c.req.header('CF-Connecting-IP') ?? null;
  const errors: string[] = [];

  // Node claims and node state (§5 steps 2 and 4).
  const existing = new Map((nodeRes.results as NodeRow[]).map(n => [n.id, n]));
  const mine = new Map<string, NodeRow>();
  for (const n of existing.values()) {
    if (n.agent_id === row.id) mine.set(n.id, n);
  }
  const stateStmts: D1PreparedStatement[] = [];
  for (const r of req.nodes) {
    const n = existing.get(r.id);
    if (!n) {
      const claimed: NodeRow = {
        id: r.id,
        agent_id: row.id,
        protocol: r.protocol,
        label: r.id,
        status: 'off',
        address: ip,
        port: CLAIMED_PORT,
        settings: JSON.stringify(defaultNodeSettings(r.protocol)),
        sort: 0,
        revision: 1,
        public_key: r.public_key ?? null,
        cert_sha256: r.cert_sha256 ?? null,
        applied_revision: r.applied_revision,
        last_error: r.error,
        period: null,
        up_bytes: 0,
        down_bytes: 0,
        updated_at: now,
      };
      mine.set(r.id, claimed);
      stateStmts.push(
        db
          .prepare(
            `INSERT INTO nodes (id, agent_id, protocol, label, status, address,
               port, settings, public_key, cert_sha256, applied_revision,
               last_error, updated_at)
             VALUES (?, ?, ?, ?, 'off', ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO NOTHING`,
          )
          .bind(
            r.id,
            row.id,
            r.protocol,
            r.id,
            ip,
            CLAIMED_PORT,
            claimed.settings,
            claimed.public_key,
            claimed.cert_sha256,
            r.applied_revision,
            r.error,
            now,
          ),
      );
      continue;
    }
    if (n.agent_id !== row.id) {
      errors.push(`node ${r.id} belongs to another agent`);
      continue;
    }
    if (n.protocol !== r.protocol) {
      errors.push(`node ${r.id} is ${n.protocol}, not ${r.protocol}`);
      continue;
    }
    const next = {
      public_key: r.public_key ?? n.public_key,
      cert_sha256: r.cert_sha256 ?? n.cert_sha256,
      applied_revision: r.applied_revision,
      last_error: r.error,
      address: n.address || ip,
    };
    // Write only on change: an idle sync must cost no node rows (§6.10).
    if (
      next.public_key !== n.public_key ||
      next.cert_sha256 !== n.cert_sha256 ||
      next.applied_revision !== n.applied_revision ||
      next.last_error !== n.last_error ||
      next.address !== n.address
    ) {
      stateStmts.push(
        db
          .prepare(
            `UPDATE nodes SET public_key = ?, cert_sha256 = ?,
               applied_revision = ?, last_error = ?, address = ?
             WHERE id = ? AND agent_id = ?`,
          )
          .bind(
            next.public_key,
            next.cert_sha256,
            next.applied_revision,
            next.last_error,
            next.address,
            n.id,
            row.id,
          ),
      );
    }
  }

  const users = userRes.results as UserState[];
  const byId = new Map(users.map(u => [u.user_id, u]));
  const versions = JSON.stringify(req.versions);

  // Accounting (§5 step 3): one statement per user, per daily row and per
  // node, all in the batch that moves last_seq.
  const accountStmts: D1PreparedStatement[] = [];
  const userTotals = new Map<string, {up: number; down: number}>();
  if (seq !== undefined && seq > row.last_seq) {
    const nodeTotals = new Map<string, {up: number; down: number}>();
    for (const u of req.batch!.usage) {
      if (!byId.has(u.uid)) continue; // unknown uids are ignored (§6.9)
      const t = userTotals.get(u.uid) ?? {up: 0, down: 0};
      t.up += u.up;
      t.down += u.down;
      userTotals.set(u.uid, t);
      if (!mine.has(u.node)) continue;
      const nt = nodeTotals.get(u.node) ?? {up: 0, down: 0};
      nt.up += u.up;
      nt.down += u.down;
      nodeTotals.set(u.node, nt);
    }
    accountStmts.push(
      db
        .prepare(
          `UPDATE agents SET last_seq = ?, last_seen_at = ?, last_ip = ?,
             versions = ? WHERE id = ?`,
        )
        .bind(seq, now, ip, versions, row.id),
    );
    const day = currentDay(new Date(now));
    for (const [uid, t] of userTotals) {
      accountStmts.push(
        db
          .prepare(
            // §6.3: SET sees the old period, so a new month starts at 0.
            `UPDATE proxy_users SET
               up_bytes   = CASE WHEN period = ?1 THEN up_bytes   + ?2 ELSE ?2 END,
               down_bytes = CASE WHEN period = ?1 THEN down_bytes + ?3 ELSE ?3 END,
               period     = ?1
             WHERE user_id = ?4`,
          )
          .bind(period, t.up, t.down, uid),
        db
          .prepare(
            `INSERT INTO usage_daily (user_id, day, up, down) VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, day) DO UPDATE SET
               up = up + excluded.up, down = down + excluded.down`,
          )
          .bind(uid, day, t.up, t.down),
      );
    }
    for (const [id, t] of nodeTotals) {
      accountStmts.push(
        db
          .prepare(
            `UPDATE nodes SET
               up_bytes   = CASE WHEN period = ?1 THEN up_bytes   + ?2 ELSE ?2 END,
               down_bytes = CASE WHEN period = ?1 THEN down_bytes + ?3 ELSE ?3 END,
               period     = ?1
             WHERE id = ?4`,
          )
          .bind(period, t.up, t.down, id),
      );
    }
  }
  const seenStmt = db
    .prepare(
      'UPDATE agents SET last_seen_at = ?, last_ip = ?, versions = ? WHERE id = ?',
    )
    .bind(now, ip, versions, row.id);

  if (accountStmts.length) {
    try {
      await db.batch([...stateStmts, ...accountStmts]);
    } catch (err) {
      if (!String(err).includes('stale_seq')) throw err;
      // Another request moved last_seq first. If it carried this very
      // seq, this is a concurrent resend: ack it, or the agent would
      // send the same usage again under a new seq (§4.4).
      const last = await db
        .prepare('SELECT last_seq FROM agents WHERE id = ?')
        .bind(row.id)
        .first<number>('last_seq');
      if (last !== seq) {
        return c.json({last_seq: last}, 409);
      }
      userTotals.clear();
      await db.batch([...stateStmts, seenStmt]);
    }
  } else {
    await db.batch([...stateStmts, seenStmt]);
  }

  // Allowed users (§5), with this batch's usage already counted.
  const allowed = [];
  for (const u of users) {
    if (u.disabled || u.blocked) continue;
    const t = userTotals.get(u.user_id);
    const inPeriod = u.period === period;
    const q = computeUserQuota(
      {
        period,
        up_bytes: (inPeriod ? u.up_bytes : 0) + (t?.up ?? 0),
        down_bytes: (inPeriod ? u.down_bytes : 0) + (t?.down ?? 0),
        quota_bytes: u.quota_bytes,
      },
      period,
    );
    if (q.over_quota) continue;
    allowed.push({uid: u.user_id, uuid: u.uuid, remaining: q.remaining_bytes});
  }

  const nodes = [...mine.values()]
    .sort((a, b) => a.sort - b.sort || (a.id < b.id ? -1 : 1))
    .map(n => {
      const settings = parseNodeSettings(n.protocol, n.settings);
      return {
        id: n.id,
        status: n.status,
        revision: n.revision,
        port: n.port,
        [n.protocol]: settings,
      };
    });

  return c.json({
    ack_seq: seq ?? row.last_seq,
    interval: settings.sync_interval,
    nodes,
    users: allowed,
    errors,
  });
});

export default agent;
