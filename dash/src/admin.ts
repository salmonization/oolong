import {Context, Hono} from 'hono';
import {generateAgentId, randomBase32, randomHex, sha256} from './crypto';
import {
  auditStmt,
  computeUserQuota,
  currentPeriod,
  defaultNodeSettings,
  formatNodeForApi,
  getSettings,
  isValidAddress,
  isValidNodeId,
  isValidPort,
  parseNodeSettings,
  validateAndMergeNodeSettings,
  validateNodeStatusRequirements,
} from './db';
import {authMiddleware, requireRole} from './middleware';
import {
  AgentRow,
  AppEnv,
  AuditLogRow,
  NodeProtocol,
  NodeRow,
  NodeStatus,
  ProxyUserRow,
  SignupMode,
  UserRow,
} from './types';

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

const admin = new Hono<AppEnv>();

admin.use('*', authMiddleware, requireRole('admin'));

// ─── Users ───────────────────────────────────────────────────────────────────

interface OpUserJoinRow {
  id: string;
  username: string;
  email: string | null;
  email_verified: number;
  role: 'user' | 'mod' | 'admin';
  totp_enabled: number;
  disabled: number;
  created_at: number;
  proxy_user_id: string | null;
  quota_bytes: number | null;
  period: string | null;
  up_bytes: number | null;
  down_bytes: number | null;
  blocked: number | null;
  proxy_created_at: number | null;
}

// GET /api/admin/users
admin.get('/users', async c => {
  const period = currentPeriod();
  const {results} = await c.env.DB.prepare(
    `SELECT u.id, u.username, u.email, u.email_verified, u.role,
            u.totp_enabled, u.disabled, u.created_at,
            pu.user_id AS proxy_user_id, pu.quota_bytes, pu.period,
            pu.up_bytes, pu.down_bytes, pu.blocked, pu.created_at AS proxy_created_at
     FROM users u
     LEFT JOIN proxy_users pu ON pu.user_id = u.id
     ORDER BY u.created_at DESC`,
  ).all<OpUserJoinRow>();

  const users = results.map(r => {
    const activated = r.proxy_user_id !== null;
    const quota = activated
      ? computeUserQuota(
          {
            period: r.period ?? '',
            up_bytes: r.up_bytes ?? 0,
            down_bytes: r.down_bytes ?? 0,
            quota_bytes: r.quota_bytes,
          },
          period,
        )
      : null;

    return {
      id: r.id,
      username: r.username,
      email: r.email,
      email_verified: Boolean(r.email_verified),
      role: r.role,
      totp_enabled: Boolean(r.totp_enabled),
      disabled: Boolean(r.disabled),
      created_at: r.created_at,
      proxy: activated
        ? {
            blocked: Boolean(r.blocked),
            created_at: r.proxy_created_at,
            ...quota,
          }
        : null,
    };
  });

  return c.json({users});
});

// PATCH /api/admin/users/:id
admin.patch('/users/:id', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const targetId = c.req.param('id');
  const actor = c.get('user');

  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(targetId)
    .first<UserRow>();
  if (!user) {
    return c.json({error: 'User not found'}, 404);
  }

  const proxyUser = await c.env.DB.prepare(
    'SELECT * FROM proxy_users WHERE user_id = ?',
  )
    .bind(targetId)
    .first<ProxyUserRow>();

  const now = Date.now();
  const period = currentPeriod(new Date(now));
  const stmts: D1PreparedStatement[] = [];
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};

  // Update user.disabled
  if ('disabled' in body) {
    if (typeof body.disabled !== 'boolean') {
      return c.json({error: 'disabled must be a boolean'}, 400);
    }
    if (body.disabled && targetId === actor.id) {
      return c.json({error: 'Cannot disable your own account'}, 400);
    }
    const val = body.disabled ? 1 : 0;
    before.disabled = Boolean(user.disabled);
    after.disabled = body.disabled;
    stmts.push(
      c.env.DB.prepare('UPDATE users SET disabled = ? WHERE id = ?').bind(
        val,
        targetId,
      ),
    );
    if (body.disabled) {
      stmts.push(
        c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(
          targetId,
        ),
      );
    }
  }

  // Update user.role
  if ('role' in body) {
    if (body.role !== 'user' && body.role !== 'mod' && body.role !== 'admin') {
      return c.json({error: 'role must be user, mod or admin'}, 400);
    }
    if (targetId === actor.id && body.role !== 'admin') {
      return c.json({error: 'Cannot demote your own account'}, 400);
    }
    before.role = user.role;
    after.role = body.role;
    stmts.push(
      c.env.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(
        body.role,
        targetId,
      ),
    );
  }

  // Validate proxy fields
  const hasQuota = 'quota_bytes' in body;
  const hasBlocked = 'blocked' in body;
  const wantActivate = body.activate === true;

  if (hasQuota) {
    if (
      body.quota_bytes !== null &&
      (typeof body.quota_bytes !== 'number' ||
        !Number.isInteger(body.quota_bytes) ||
        body.quota_bytes < 0)
    ) {
      return c.json(
        {error: 'quota_bytes must be a non-negative integer or null'},
        400,
      );
    }
  }
  if (hasBlocked && typeof body.blocked !== 'boolean') {
    return c.json({error: 'blocked must be a boolean'}, 400);
  }

  if (wantActivate && !proxyUser) {
    const settings = await getSettings(c.env.DB);
    const initialQuota = hasQuota
      ? (body.quota_bytes as number | null)
      : settings.default_quota_bytes;
    const initialBlocked = hasBlocked ? (body.blocked ? 1 : 0) : 0;
    const uuid = crypto.randomUUID();
    const subToken = randomHex(24);
    before.activated = false;
    after.activated = true;
    after.quota_bytes = initialQuota;
    after.blocked = Boolean(initialBlocked);
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO proxy_users (user_id, uuid, sub_token, quota_bytes, period, up_bytes, down_bytes, blocked, created_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      ).bind(
        targetId,
        uuid,
        subToken,
        initialQuota,
        period,
        initialBlocked,
        now,
      ),
    );
  } else if (hasQuota || hasBlocked) {
    if (!proxyUser) {
      return c.json(
        {
          error:
            'User has not activated proxy; pass activate: true to activate',
        },
        400,
      );
    }
    const nextQuota = hasQuota
      ? (body.quota_bytes as number | null)
      : proxyUser.quota_bytes;
    const nextBlocked = hasBlocked ? (body.blocked ? 1 : 0) : proxyUser.blocked;
    if (hasQuota) {
      before.quota_bytes = proxyUser.quota_bytes;
      after.quota_bytes = nextQuota;
    }
    if (hasBlocked) {
      before.blocked = Boolean(proxyUser.blocked);
      after.blocked = Boolean(nextBlocked);
    }
    stmts.push(
      c.env.DB.prepare(
        'UPDATE proxy_users SET quota_bytes = ?, blocked = ? WHERE user_id = ?',
      ).bind(nextQuota, nextBlocked, targetId),
    );
  }

  if (stmts.length === 0) {
    return c.json({error: 'No valid fields provided to update'}, 400);
  }

  stmts.push(
    auditStmt(
      c.env.DB,
      actor.id,
      'user.update',
      targetId,
      {before, after},
      now,
    ),
  );
  await c.env.DB.batch(stmts);

  return c.json({ok: true});
});

// POST /api/admin/users/:id/reset-token
admin.post('/users/:id/reset-token', async c => {
  const targetId = c.req.param('id');
  const actor = c.get('user');

  const existing = await c.env.DB.prepare(
    'SELECT user_id FROM proxy_users WHERE user_id = ?',
  )
    .bind(targetId)
    .first<{user_id: string}>();
  if (!existing) {
    return c.json({error: 'Proxy user not found'}, 404);
  }

  const newToken = randomHex(24);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      'UPDATE proxy_users SET sub_token = ? WHERE user_id = ?',
    ).bind(newToken, targetId),
    auditStmt(
      c.env.DB,
      actor.id,
      'user.reset_token',
      targetId,
      {reset: true},
      now,
    ),
  ]);

  return c.json({ok: true});
});

// ─── Invites ─────────────────────────────────────────────────────────────────

interface InviteListRow {
  code: string;
  created_by: string;
  created_by_username: string | null;
  used_by: string | null;
  used_by_username: string | null;
  created_at: number;
  used_at: number | null;
}

// GET /api/admin/invites
admin.get('/invites', async c => {
  const {results} = await c.env.DB.prepare(
    `SELECT i.code, i.created_by, c_u.username AS created_by_username,
            i.used_by, u_u.username AS used_by_username,
            i.created_at, i.used_at
     FROM invites i
     LEFT JOIN users c_u ON c_u.id = i.created_by
     LEFT JOIN users u_u ON u_u.id = i.used_by
     ORDER BY i.created_at DESC`,
  ).all<InviteListRow>();

  return c.json({invites: results});
});

// POST /api/admin/invites
admin.post('/invites', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  let count = 1;
  if ('count' in body) {
    if (
      typeof body.count !== 'number' ||
      !Number.isInteger(body.count) ||
      body.count < 1 ||
      body.count > 20
    ) {
      return c.json({error: 'count must be an integer between 1 and 20'}, 400);
    }
    count = body.count;
  }

  const actor = c.get('user');
  const now = Date.now();
  const codes: string[] = [];
  const stmts: D1PreparedStatement[] = [];

  for (let i = 0; i < count; i++) {
    const code = randomBase32(12);
    codes.push(code);
    stmts.push(
      c.env.DB.prepare(
        'INSERT INTO invites (code, created_by, used_by, created_at, used_at) VALUES (?, ?, NULL, ?, NULL)',
      ).bind(code, actor.id, now),
    );
  }

  stmts.push(
    auditStmt(c.env.DB, actor.id, 'invite.create', null, {codes}, now),
  );
  await c.env.DB.batch(stmts);

  return c.json({ok: true, codes}, 201);
});

async function handleDeleteInvite(c: Context<AppEnv>, code: string) {
  const actor = c.get('user');
  const existing = await c.env.DB.prepare(
    'SELECT code, used_by FROM invites WHERE code = ?',
  )
    .bind(code)
    .first<{code: string; used_by: string | null}>();
  if (!existing) {
    return c.json({error: 'Invite not found'}, 404);
  }
  if (existing.used_by !== null) {
    return c.json({error: 'Cannot revoke an already used invite'}, 409);
  }

  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      'DELETE FROM invites WHERE code = ? AND used_by IS NULL',
    ).bind(code),
    auditStmt(c.env.DB, actor.id, 'invite.delete', code, {code}, now),
  ]);

  return c.json({ok: true});
}

// DELETE /api/admin/invites?code=...
admin.delete('/invites', async c => {
  const code = c.req.query('code')?.trim();
  if (!code) {
    return c.json({error: 'Missing invite code'}, 400);
  }
  return handleDeleteInvite(c, code);
});

// DELETE /api/admin/invites/:code
admin.delete('/invites/:code', async c => {
  return handleDeleteInvite(c, c.req.param('code'));
});

// ─── Agents ──────────────────────────────────────────────────────────────────

// GET /api/admin/agents
admin.get('/agents', async c => {
  const now = Date.now();
  const period = currentPeriod(new Date(now));
  const [settings, agentsRes, nodesRes] = await Promise.all([
    getSettings(c.env.DB),
    c.env.DB.prepare(
      'SELECT id, name, last_seq, last_seen_at, last_ip, versions, created_at FROM agents ORDER BY created_at ASC',
    ).all<Omit<AgentRow, 'token_hash'>>(),
    c.env.DB.prepare(
      'SELECT * FROM nodes ORDER BY sort ASC, id ASC',
    ).all<NodeRow>(),
  ]);

  const nodesByAgent = new Map<string, ReturnType<typeof formatNodeForApi>[]>();
  for (const node of nodesRes.results) {
    const list = nodesByAgent.get(node.agent_id) ?? [];
    list.push(formatNodeForApi(node, period));
    nodesByAgent.set(node.agent_id, list);
  }

  const onlineThresholdMs = 3 * settings.sync_interval * 1000;
  const agents = agentsRes.results.map(a => {
    let versions: Record<string, string> | null = null;
    if (a.versions) {
      try {
        versions = JSON.parse(a.versions) as Record<string, string>;
      } catch {
        versions = null;
      }
    }
    return {
      id: a.id,
      name: a.name,
      last_seq: a.last_seq,
      last_seen_at: a.last_seen_at,
      last_ip: a.last_ip,
      versions,
      created_at: a.created_at,
      online:
        a.last_seen_at !== null && now - a.last_seen_at < onlineThresholdMs,
      nodes: nodesByAgent.get(a.id) ?? [],
    };
  });

  return c.json({agents, sync_interval: settings.sync_interval});
});

// POST /api/admin/agents
admin.post('/agents', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 64) {
    return c.json({error: 'Agent name must be 1-64 characters'}, 400);
  }

  const actor = c.get('user');
  const id = generateAgentId();
  const rawToken = randomHex(32);
  const tokenHash = await sha256(rawToken);
  const now = Date.now();

  await c.env.DB.batch([
    c.env.DB.prepare(
      'INSERT INTO agents (id, name, token_hash, last_seq, created_at) VALUES (?, ?, ?, 0, ?)',
    ).bind(id, name, tokenHash, now),
    auditStmt(c.env.DB, actor.id, 'agent.create', id, {name}, now),
  ]);

  return c.json(
    {
      ok: true,
      agent: {
        id,
        name,
        last_seq: 0,
        last_seen_at: null,
        last_ip: null,
        versions: null,
        created_at: now,
        online: false,
        nodes: [],
      },
      token: rawToken,
    },
    201,
  );
});

// POST /api/admin/agents/:id/rotate
admin.post('/agents/:id/rotate', async c => {
  const agentId = c.req.param('id');
  const actor = c.get('user');

  const existing = await c.env.DB.prepare(
    'SELECT id, name FROM agents WHERE id = ?',
  )
    .bind(agentId)
    .first<Pick<AgentRow, 'id' | 'name'>>();
  if (!existing) {
    return c.json({error: 'Agent not found'}, 404);
  }

  const rawToken = randomHex(32);
  const tokenHash = await sha256(rawToken);
  const now = Date.now();

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE agents SET token_hash = ? WHERE id = ?').bind(
      tokenHash,
      agentId,
    ),
    auditStmt(
      c.env.DB,
      actor.id,
      'agent.rotate',
      agentId,
      {name: existing.name},
      now,
    ),
  ]);

  return c.json({ok: true, token: rawToken});
});

async function handleDeleteAgent(c: Context<AppEnv>, agentId: string) {
  const actor = c.get('user');
  const existing = await c.env.DB.prepare(
    'SELECT id, name FROM agents WHERE id = ?',
  )
    .bind(agentId)
    .first<Pick<AgentRow, 'id' | 'name'>>();
  if (!existing) {
    return c.json({error: 'Agent not found'}, 404);
  }

  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM nodes WHERE agent_id = ?').bind(agentId),
    c.env.DB.prepare('DELETE FROM agents WHERE id = ?').bind(agentId),
    auditStmt(
      c.env.DB,
      actor.id,
      'agent.delete',
      agentId,
      {name: existing.name},
      now,
    ),
  ]);

  return c.json({ok: true});
}

// DELETE /api/admin/agents?id=...
admin.delete('/agents', async c => {
  const id = c.req.query('id')?.trim();
  if (!id) {
    return c.json({error: 'Missing agent id'}, 400);
  }
  return handleDeleteAgent(c, id);
});

// DELETE /api/admin/agents/:id
admin.delete('/agents/:id', async c => {
  return handleDeleteAgent(c, c.req.param('id'));
});

// ─── Nodes ───────────────────────────────────────────────────────────────────

// GET /api/admin/nodes
admin.get('/nodes', async c => {
  const period = currentPeriod();
  const {results} = await c.env.DB.prepare(
    'SELECT * FROM nodes ORDER BY sort ASC, id ASC',
  ).all<NodeRow>();

  return c.json({nodes: results.map(n => formatNodeForApi(n, period))});
});

// POST /api/admin/nodes
admin.post('/nodes', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const id = typeof body.id === 'string' ? body.id.trim() : '';
  const agentId = typeof body.agent_id === 'string' ? body.agent_id.trim() : '';
  const protocol = body.protocol as NodeProtocol;
  const label =
    typeof body.label === 'string' && body.label.trim()
      ? body.label.trim()
      : id;
  const status: NodeStatus =
    body.status === undefined ? 'off' : (body.status as NodeStatus);
  const port = body.port;
  const sort = body.sort === undefined ? 0 : body.sort;

  if (!isValidNodeId(id)) {
    return c.json({error: 'Node id must match ^[a-z0-9][a-z0-9-]{1,62}$'}, 400);
  }
  if (!agentId) {
    return c.json({error: 'agent_id is required'}, 400);
  }
  if (protocol !== 'vless' && protocol !== 'tuic') {
    return c.json({error: 'protocol must be vless or tuic'}, 400);
  }
  if (status !== 'off' && status !== 'test' && status !== 'on') {
    return c.json({error: 'status must be off, test, or on'}, 400);
  }
  if (!isValidPort(port)) {
    return c.json({error: 'port must be an integer between 1 and 65535'}, 400);
  }
  if (label.length > 100) {
    return c.json({error: 'label must be at most 100 characters'}, 400);
  }
  if (typeof sort !== 'number' || !Number.isInteger(sort)) {
    return c.json({error: 'sort must be an integer'}, 400);
  }

  let address: string | null = null;
  if ('address' in body && body.address !== null && body.address !== '') {
    if (
      typeof body.address !== 'string' ||
      !isValidAddress(body.address.trim())
    ) {
      return c.json({error: 'Invalid address (domain or IP required)'}, 400);
    }
    address = body.address.trim();
  }

  const settingsInput =
    body.settings &&
    typeof body.settings === 'object' &&
    !Array.isArray(body.settings)
      ? (body.settings as Record<string, unknown>)
      : undefined;

  const merged = validateAndMergeNodeSettings(
    protocol,
    defaultNodeSettings(protocol),
    settingsInput,
  );
  if (merged.error || !merged.settings) {
    return c.json({error: merged.error ?? 'Invalid node settings'}, 400);
  }

  const reqError = validateNodeStatusRequirements(
    protocol,
    status,
    merged.settings,
  );
  if (reqError) {
    return c.json({error: reqError}, 400);
  }

  const [agent, existingNode, sameProto] = await Promise.all([
    c.env.DB.prepare('SELECT id FROM agents WHERE id = ?')
      .bind(agentId)
      .first<{id: string}>(),
    c.env.DB.prepare('SELECT id FROM nodes WHERE id = ?')
      .bind(id)
      .first<{id: string}>(),
    c.env.DB.prepare('SELECT id FROM nodes WHERE agent_id = ? AND protocol = ?')
      .bind(agentId, protocol)
      .first<{id: string}>(),
  ]);

  if (!agent) {
    return c.json({error: 'Agent not found'}, 404);
  }
  if (existingNode) {
    return c.json({error: 'Node id already exists'}, 409);
  }
  if (sameProto) {
    return c.json(
      {error: `Agent already has a ${protocol} node (${sameProto.id})`},
      409,
    );
  }

  const actor = c.get('user');
  const now = Date.now();
  const settingsJson = JSON.stringify(merged.settings);

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO nodes
         (id, agent_id, protocol, label, status, address, port, settings, sort, revision, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).bind(
      id,
      agentId,
      protocol,
      label,
      status,
      address,
      port,
      settingsJson,
      sort,
      now,
    ),
    auditStmt(
      c.env.DB,
      actor.id,
      'node.create',
      id,
      {
        agent_id: agentId,
        protocol,
        label,
        status,
        address,
        port,
        settings: merged.settings,
        sort,
      },
      now,
    ),
  ]);

  const created = await c.env.DB.prepare('SELECT * FROM nodes WHERE id = ?')
    .bind(id)
    .first<NodeRow>();

  return c.json(
    {ok: true, node: created ? formatNodeForApi(created) : null},
    201,
  );
});

// PATCH /api/admin/nodes/:id
admin.patch('/nodes/:id', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const nodeId = c.req.param('id');
  const existing = await c.env.DB.prepare('SELECT * FROM nodes WHERE id = ?')
    .bind(nodeId)
    .first<NodeRow>();
  if (!existing) {
    return c.json({error: 'Node not found'}, 404);
  }

  let label = existing.label;
  if ('label' in body) {
    if (
      typeof body.label !== 'string' ||
      !body.label.trim() ||
      body.label.trim().length > 100
    ) {
      return c.json({error: 'label must be 1-100 characters'}, 400);
    }
    label = body.label.trim();
  }

  let status = existing.status;
  if ('status' in body) {
    if (
      body.status !== 'off' &&
      body.status !== 'test' &&
      body.status !== 'on'
    ) {
      return c.json({error: 'status must be off, test, or on'}, 400);
    }
    status = body.status;
  }

  let address = existing.address;
  if ('address' in body) {
    if (body.address === null || body.address === '') {
      address = null;
    } else if (
      typeof body.address === 'string' &&
      isValidAddress(body.address.trim())
    ) {
      address = body.address.trim();
    } else {
      return c.json({error: 'Invalid address (domain or IP required)'}, 400);
    }
  }

  let port = existing.port;
  if ('port' in body) {
    if (!isValidPort(body.port)) {
      return c.json(
        {error: 'port must be an integer between 1 and 65535'},
        400,
      );
    }
    port = body.port;
  }

  let sort = existing.sort;
  if ('sort' in body) {
    if (typeof body.sort !== 'number' || !Number.isInteger(body.sort)) {
      return c.json({error: 'sort must be an integer'}, 400);
    }
    sort = body.sort;
  }

  const currentSettings = parseNodeSettings(
    existing.protocol,
    existing.settings,
  );
  const settingsPatch =
    body.settings &&
    typeof body.settings === 'object' &&
    !Array.isArray(body.settings)
      ? (body.settings as Record<string, unknown>)
      : undefined;
  const regenerateShortId = body.regenerate_short_id === true;

  const merged = validateAndMergeNodeSettings(
    existing.protocol,
    currentSettings,
    settingsPatch,
    regenerateShortId,
  );
  if (merged.error || !merged.settings) {
    return c.json({error: merged.error ?? 'Invalid node settings'}, 400);
  }

  const reqError = validateNodeStatusRequirements(
    existing.protocol,
    status,
    merged.settings,
  );
  if (reqError) {
    return c.json({error: reqError}, 400);
  }

  const actor = c.get('user');
  const now = Date.now();
  const nextRevision = existing.revision + 1;
  const nextSettingsJson = JSON.stringify(merged.settings);

  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE nodes
       SET label = ?, status = ?, address = ?, port = ?, settings = ?, sort = ?,
           revision = ?, updated_at = ?
       WHERE id = ?`,
    ).bind(
      label,
      status,
      address,
      port,
      nextSettingsJson,
      sort,
      nextRevision,
      now,
      nodeId,
    ),
    auditStmt(
      c.env.DB,
      actor.id,
      'node.update',
      nodeId,
      {
        before: {
          label: existing.label,
          status: existing.status,
          address: existing.address,
          port: existing.port,
          sort: existing.sort,
          settings: currentSettings,
          revision: existing.revision,
        },
        after: {
          label,
          status,
          address,
          port,
          sort,
          settings: merged.settings,
          revision: nextRevision,
        },
      },
      now,
    ),
  ]);

  const updated = await c.env.DB.prepare('SELECT * FROM nodes WHERE id = ?')
    .bind(nodeId)
    .first<NodeRow>();

  return c.json({ok: true, node: updated ? formatNodeForApi(updated) : null});
});

// DELETE /api/admin/nodes/:id
admin.delete('/nodes/:id', async c => {
  const nodeId = c.req.param('id');
  const actor = c.get('user');

  const existing = await c.env.DB.prepare(
    'SELECT id, agent_id, protocol, label FROM nodes WHERE id = ?',
  )
    .bind(nodeId)
    .first<Pick<NodeRow, 'id' | 'agent_id' | 'protocol' | 'label'>>();
  if (!existing) {
    return c.json({error: 'Node not found'}, 404);
  }

  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM nodes WHERE id = ?').bind(nodeId),
    auditStmt(
      c.env.DB,
      actor.id,
      'node.delete',
      nodeId,
      {
        agent_id: existing.agent_id,
        protocol: existing.protocol,
        label: existing.label,
      },
      now,
    ),
  ]);

  return c.json({ok: true});
});

// ─── Settings ────────────────────────────────────────────────────────────────

// GET /api/admin/settings
admin.get('/settings', async c => {
  const settings = await getSettings(c.env.DB);
  return c.json({settings});
});

// PUT /api/admin/settings
admin.put('/settings', async c => {
  const body = await parseJson(c);
  if (!body) {
    return c.json({error: 'Invalid JSON body'}, 400);
  }

  const before = await getSettings(c.env.DB);
  const next = {...before};
  const updates: Array<[string, string]> = [];

  if ('signup_mode' in body) {
    if (
      body.signup_mode !== 'closed' &&
      body.signup_mode !== 'invite' &&
      body.signup_mode !== 'open'
    ) {
      return c.json(
        {error: 'signup_mode must be closed, invite, or open'},
        400,
      );
    }
    next.signup_mode = body.signup_mode as SignupMode;
    updates.push(['signup_mode', next.signup_mode]);
  }

  if ('default_quota_bytes' in body) {
    if (
      body.default_quota_bytes !== null &&
      (typeof body.default_quota_bytes !== 'number' ||
        !Number.isInteger(body.default_quota_bytes) ||
        body.default_quota_bytes < 0)
    ) {
      return c.json(
        {error: 'default_quota_bytes must be a non-negative integer or null'},
        400,
      );
    }
    next.default_quota_bytes = body.default_quota_bytes as number | null;
    updates.push([
      'default_quota_bytes',
      next.default_quota_bytes === null
        ? 'null'
        : String(next.default_quota_bytes),
    ]);
  }

  if ('notice' in body) {
    if (typeof body.notice !== 'string' || body.notice.length > 4000) {
      return c.json({error: 'notice must be a string up to 4000 chars'}, 400);
    }
    next.notice = body.notice;
    updates.push(['notice', next.notice]);
  }

  if ('show_ranking' in body) {
    if (typeof body.show_ranking !== 'boolean') {
      return c.json({error: 'show_ranking must be a boolean'}, 400);
    }
    next.show_ranking = body.show_ranking;
    updates.push(['show_ranking', next.show_ranking ? 'true' : 'false']);
  }

  if ('sync_interval' in body) {
    if (
      typeof body.sync_interval !== 'number' ||
      !Number.isInteger(body.sync_interval) ||
      body.sync_interval < 60 ||
      body.sync_interval > 86400
    ) {
      return c.json(
        {error: 'sync_interval must be an integer between 60 and 86400'},
        400,
      );
    }
    next.sync_interval = body.sync_interval;
    updates.push(['sync_interval', String(next.sync_interval)]);
  }

  if (updates.length === 0) {
    return c.json({error: 'No valid settings fields provided'}, 400);
  }

  const actor = c.get('user');
  const now = Date.now();
  const stmts: D1PreparedStatement[] = updates.map(([key, value]) =>
    c.env.DB.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).bind(key, value),
  );
  stmts.push(
    auditStmt(
      c.env.DB,
      actor.id,
      'settings.update',
      null,
      {before, after: next},
      now,
    ),
  );

  await c.env.DB.batch(stmts);
  return c.json({ok: true, settings: next});
});

// ─── Audit Log ───────────────────────────────────────────────────────────────

interface AuditListRow extends AuditLogRow {
  actor_username: string | null;
}

// GET /api/admin/audit
admin.get('/audit', async c => {
  const {results} = await c.env.DB.prepare(
    `SELECT a.id, a.actor_id, u.username AS actor_username,
            a.action, a.target, a.detail, a.created_at
     FROM audit_log a
     LEFT JOIN users u ON u.id = a.actor_id
     ORDER BY a.id DESC
     LIMIT 200`,
  ).all<AuditListRow>();

  const entries = results.map(r => {
    let detail: unknown = null;
    if (r.detail) {
      try {
        detail = JSON.parse(r.detail);
      } catch {
        detail = r.detail;
      }
    }
    return {
      id: r.id,
      actor_id: r.actor_id,
      actor_username: r.actor_username,
      action: r.action,
      target: r.target,
      detail,
      created_at: r.created_at,
    };
  });

  return c.json({entries});
});

export default admin;
