import {env, SELF} from 'cloudflare:test';
import {describe, expect, it} from 'vitest';

const ORIGIN = 'https://dash.example.com';

describe('security headers, CSRF, stubs, and schema triggers', () => {
  it('sets CSP and security headers on responses', async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/config`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toContain(
      "default-src 'self'",
    );
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('rejects browser state-changing API requests without JSON Content-Type or matching Origin', async () => {
    // Wrong Content-Type
    const res1 = await SELF.fetch(`${ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'identifier=alice&password=password123',
    });
    expect(res1.status).toBe(415);

    // Missing Origin
    const res2 = await SELF.fetch(`${ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({identifier: 'alice', password: 'password123'}),
    });
    expect(res2.status).toBe(403);

    // Cross-site Origin
    const res3 = await SELF.fetch(`${ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({identifier: 'alice', password: 'password123'}),
    });
    expect(res3.status).toBe(403);
  });

  it('reaches /api/agent/v1 and /sub without an Origin header', async () => {
    // Agent endpoint does not require Origin header
    const syncRes = await SELF.fetch(`${ORIGIN}/api/agent/v1/sync`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    // 401 from the token check, not 403 from the CSRF check.
    expect(syncRes.status).toBe(401);

    for (const path of [
      '/sub/abc123',
      '/sub/abc123/mihomo',
      '/sub/abc123/uri',
      '/sub/abc123/shadowrocket',
    ]) {
      const subRes = await SELF.fetch(`${ORIGIN}${path}`);
      expect(subRes.status).toBe(404);
    }
  });

  it('enforces agents_seq_monotonic trigger in D1 schema', async () => {
    const now = Date.now();
    await env.DB.prepare(
      'INSERT INTO agents (id, name, token_hash, last_seq, created_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind('a_trig_test', 'trigger-agent', 'hash-trig-1', 10, now)
      .run();

    // Increasing seq succeeds
    await env.DB.prepare('UPDATE agents SET last_seq = ? WHERE id = ?')
      .bind(11, 'a_trig_test')
      .run();

    // Equal seq aborts with stale_seq
    await expect(
      env.DB.prepare('UPDATE agents SET last_seq = ? WHERE id = ?')
        .bind(11, 'a_trig_test')
        .run(),
    ).rejects.toThrow(/stale_seq/);

    // Lower seq aborts with stale_seq
    await expect(
      env.DB.prepare('UPDATE agents SET last_seq = ? WHERE id = ?')
        .bind(5, 'a_trig_test')
        .run(),
    ).rejects.toThrow(/stale_seq/);
  });
});
