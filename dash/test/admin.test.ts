import bcrypt from 'bcryptjs';
import {env, SELF} from 'cloudflare:test';
import {generate, generateSecret} from 'otplib';
import {beforeEach, describe, expect, it} from 'vitest';
import {encrypt, sha256} from '../src/crypto';

const ORIGIN = 'https://dash.example.com';

async function clearDb() {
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

function apiJson(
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

async function seedUserWithSession(opts: {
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

describe('/api/admin endpoints, 2FA guard, validation, and audit log', () => {
  beforeEach(async () => {
    await clearDb();
  });

  it('requires role=admin AND totp_enabled=1 for /api/admin/* (§6.4)', async () => {
    const userCookie = await seedUserWithSession({
      id: 'u_reg',
      username: 'regular1',
      role: 'user',
      totpEnabled: true,
    });
    const opNo2faCookie = await seedUserWithSession({
      id: 'u_op_no2fa',
      username: 'opno2fa',
      role: 'admin',
      totpEnabled: false,
    });
    const opCookie = await seedUserWithSession({
      id: 'u_op_ok',
      username: 'opvalid',
      role: 'admin',
      totpEnabled: true,
    });

    const modCookie = await seedUserWithSession({
      id: 'u_mod',
      username: 'mod1',
      role: 'mod',
      totpEnabled: true,
    });
    expect(
      (
        await SELF.fetch(`${ORIGIN}/api/admin/settings`, {
          headers: {Cookie: modCookie},
        })
      ).status,
      'a mod is not an admin',
    ).toBe(403);

    // An admin can make a user a mod; unknown roles are refused
    for (const [role, status] of [
      ['mod', 200],
      ['operator', 400],
    ] as const) {
      const res = await SELF.fetch(`${ORIGIN}/api/admin/users/u_reg`, {
        method: 'PATCH',
        headers: {
          Cookie: opCookie,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({role}),
      });
      expect(res.status, role).toBe(status);
    }
    const promoted = await env.DB.prepare(
      "SELECT role FROM users WHERE id = 'u_reg'",
    ).first<string>('role');
    expect(promoted).toBe('mod');

    // Regular user forbidden
    expect(
      (
        await SELF.fetch(`${ORIGIN}/api/admin/settings`, {
          headers: {Cookie: userCookie},
        })
      ).status,
    ).toBe(403);

    // Admin without 2FA gets 403 with code=2fa_required
    const no2faRes = await SELF.fetch(`${ORIGIN}/api/admin/settings`, {
      headers: {Cookie: opNo2faCookie},
    });
    expect(no2faRes.status).toBe(403);
    const no2faBody = (await no2faRes.json()) as {code: string};
    expect(no2faBody.code).toBe('2fa_required');

    // Admin with 2FA succeeds
    const okRes = await SELF.fetch(`${ORIGIN}/api/admin/settings`, {
      headers: {Cookie: opCookie},
    });
    expect(okRes.status).toBe(200);
  });

  it('manages agents, nodes, validation rules, revisions, and writes atomic audit logs', async () => {
    const opCookie = await seedUserWithSession({
      id: 'u_op1',
      username: 'admin1',
      role: 'admin',
      totpEnabled: true,
    });

    // Create agent -> returns token once, stores sha256
    const createAgent = await apiJson(
      '/api/admin/agents',
      'POST',
      {name: 'oregon'},
      opCookie,
    );
    expect(createAgent.status).toBe(201);
    const agentBody = (await createAgent.json()) as {
      agent: {id: string; name: string};
      token: string;
    };
    expect(agentBody.token).toMatch(/^[0-9a-f]{64}$/);
    const agentRow = await env.DB.prepare(
      'SELECT token_hash FROM agents WHERE id = ?',
    )
      .bind(agentBody.agent.id)
      .first<{token_hash: string}>();
    expect(agentRow?.token_hash).toBe(await sha256(agentBody.token));

    // Rotate agent token updates token_hash
    const rotateRes = await apiJson(
      `/api/admin/agents/${agentBody.agent.id}/rotate`,
      'POST',
      {},
      opCookie,
    );
    expect(rotateRes.status).toBe(200);
    const rotateBody = (await rotateRes.json()) as {token: string};
    expect(rotateBody.token).not.toBe(agentBody.token);

    // Reject invalid node id
    const badId = await apiJson(
      '/api/admin/nodes',
      'POST',
      {
        id: 'INVALID_ID',
        agent_id: agentBody.agent.id,
        protocol: 'vless',
        port: 443,
      },
      opCookie,
    );
    expect(badId.status).toBe(400);

    // Reject invalid port
    const badPort = await apiJson(
      '/api/admin/nodes',
      'POST',
      {
        id: 'us-oregon-stable',
        agent_id: agentBody.agent.id,
        protocol: 'vless',
        port: 70000,
      },
      opCookie,
    );
    expect(badPort.status).toBe(400);

    // Reject enabling vless node without server_names and dest (§5)
    const missingReq = await apiJson(
      '/api/admin/nodes',
      'POST',
      {
        id: 'us-oregon-stable',
        agent_id: agentBody.agent.id,
        protocol: 'vless',
        port: 443,
        status: 'on',
      },
      opCookie,
    );
    expect(missingReq.status).toBe(400);

    // Create vless node in 'off' status succeeds with generated short_id
    const createVless = await apiJson(
      '/api/admin/nodes',
      'POST',
      {
        id: 'us-oregon-stable',
        agent_id: agentBody.agent.id,
        protocol: 'vless',
        port: 443,
      },
      opCookie,
    );
    expect(createVless.status).toBe(201);
    const vlessBody = (await createVless.json()) as {
      node: {revision: number; settings: {short_ids: string[]}};
    };
    expect(vlessBody.node.revision).toBe(1);
    expect(vlessBody.node.settings.short_ids[0]).toMatch(/^[0-9a-f]{16}$/);

    // Second vless node on same agent rejected
    const dupProto = await apiJson(
      '/api/admin/nodes',
      'POST',
      {
        id: 'us-oregon-vless2',
        agent_id: agentBody.agent.id,
        protocol: 'vless',
        port: 8443,
      },
      opCookie,
    );
    expect(dupProto.status).toBe(409);

    // Patching status to 'test' without server_names/dest still rejected
    const badEnable = await apiJson(
      '/api/admin/nodes/us-oregon-stable',
      'PATCH',
      {status: 'test'},
      opCookie,
    );
    expect(badEnable.status).toBe(400);

    // Invalid xver rejected
    const badXver = await apiJson(
      '/api/admin/nodes/us-oregon-stable',
      'PATCH',
      {settings: {xver: 5}},
      opCookie,
    );
    expect(badXver.status).toBe(400);

    // Valid update sets status=on, increments revision, regenerates short_id
    const okPatch = await apiJson(
      '/api/admin/nodes/us-oregon-stable',
      'PATCH',
      {
        label: 'US Oregon Stable',
        status: 'on',
        address: '203.0.113.10',
        regenerate_short_id: true,
        settings: {
          server_names: ['example.com'],
          dest: '127.0.0.1:8443',
          xver: 1,
        },
      },
      opCookie,
    );
    expect(okPatch.status).toBe(200);
    const patchedBody = (await okPatch.json()) as {
      node: {revision: number; status: string; settings: {short_ids: string[]}};
    };
    expect(patchedBody.node.revision).toBe(2);
    expect(patchedBody.node.status).toBe('on');
    expect(patchedBody.node.settings.short_ids[0]).not.toBe(
      vlessBody.node.settings.short_ids[0],
    );

    // TUIC node requires server_name before status='on'
    const badTuic = await apiJson(
      '/api/admin/nodes',
      'POST',
      {
        id: 'us-oregon-fast',
        agent_id: agentBody.agent.id,
        protocol: 'tuic',
        port: 8443,
        status: 'on',
      },
      opCookie,
    );
    expect(badTuic.status).toBe(400);

    const okTuic = await apiJson(
      '/api/admin/nodes',
      'POST',
      {
        id: 'us-oregon-fast',
        agent_id: agentBody.agent.id,
        protocol: 'tuic',
        port: 8443,
        status: 'on',
        settings: {server_name: 'example.com', congestion_control: 'bbr'},
      },
      opCookie,
    );
    expect(okTuic.status).toBe(201);

    // Verify audit log recorded all writes and leaked NO agent tokens
    const auditRes = await SELF.fetch(`${ORIGIN}/api/admin/audit`, {
      headers: {Cookie: opCookie},
    });
    expect(auditRes.status).toBe(200);
    const auditText = await auditRes.text();
    expect(auditText).not.toContain(agentBody.token);
    expect(auditText).not.toContain(rotateBody.token);
    const auditBody = JSON.parse(auditText) as {
      entries: Array<{action: string}>;
    };
    const actions = auditBody.entries.map(e => e.action);
    expect(actions).toContain('agent.create');
    expect(actions).toContain('agent.rotate');
    expect(actions).toContain('node.create');
    expect(actions).toContain('node.update');

    // Delete single node then delete agent (cascading remaining node)
    const delNode = await apiJson(
      '/api/admin/nodes/us-oregon-fast',
      'DELETE',
      undefined,
      opCookie,
    );
    expect(delNode.status).toBe(200);

    const delAgent = await apiJson(
      `/api/admin/agents/${agentBody.agent.id}`,
      'DELETE',
      undefined,
      opCookie,
    );
    expect(delAgent.status).toBe(200);

    const remNodes = await env.DB.prepare(
      'SELECT COUNT(*) AS c FROM nodes',
    ).first<{c: number}>();
    expect(remNodes?.c).toBe(0);
  });

  it('manages users, invites, and settings with audit logging', async () => {
    const opCookie = await seedUserWithSession({
      id: 'u_op2',
      username: 'admin2',
      role: 'admin',
      totpEnabled: true,
    });
    const targetCookie = await seedUserWithSession({
      id: 'u_target',
      username: 'targetuser',
      role: 'user',
      totpEnabled: false,
    });

    // Activate proxy on behalf of target user + set quota
    const patchUser = await apiJson(
      '/api/admin/users/u_target',
      'PATCH',
      {activate: true, quota_bytes: 10737418240, blocked: false},
      opCookie,
    );
    expect(patchUser.status).toBe(200);

    // Reset target user's sub token
    const resetTok = await apiJson(
      '/api/admin/users/u_target/reset-token',
      'POST',
      {},
      opCookie,
    );
    expect(resetTok.status).toBe(200);

    // Disable target user revokes their session
    const disableRes = await apiJson(
      '/api/admin/users/u_target',
      'PATCH',
      {disabled: true},
      opCookie,
    );
    expect(disableRes.status).toBe(200);
    expect(
      (await SELF.fetch(`${ORIGIN}/api/me`, {headers: {Cookie: targetCookie}}))
        .status,
    ).toBe(401);

    // Admin cannot disable themselves
    const selfDis = await apiJson(
      '/api/admin/users/u_op2',
      'PATCH',
      {disabled: true},
      opCookie,
    );
    expect(selfDis.status).toBe(400);

    // Create & delete invite
    const invCreate = await apiJson(
      '/api/admin/invites',
      'POST',
      {count: 2},
      opCookie,
    );
    expect(invCreate.status).toBe(201);
    const invBody = (await invCreate.json()) as {codes: string[]};
    expect(invBody.codes).toHaveLength(2);

    const invDel = await apiJson(
      `/api/admin/invites/${invBody.codes[0]}`,
      'DELETE',
      undefined,
      opCookie,
    );
    expect(invDel.status).toBe(200);

    // Update settings
    const badSettings = await apiJson(
      '/api/admin/settings',
      'PUT',
      {sync_interval: 10},
      opCookie,
    );
    expect(badSettings.status).toBe(400);

    const okSettings = await apiJson(
      '/api/admin/settings',
      'PUT',
      {
        signup_mode: 'open',
        default_quota_bytes: 21474836480,
        notice: 'Welcome to oolong',
        show_ranking: true,
        sync_interval: 600,
      },
      opCookie,
    );
    expect(okSettings.status).toBe(200);
    const settingsBody = (await okSettings.json()) as {
      settings: {sync_interval: number; signup_mode: string};
    };
    expect(settingsBody.settings.sync_interval).toBe(600);
    expect(settingsBody.settings.signup_mode).toBe('open');
  });
});
