// Conformance tests for POST /api/agent/v1/sync (DESIGN.md §4.4, §5,
// §6.3, §6.9). The tests run in order and share one seeded database.

import assert from 'node:assert/strict';
import {isIP} from 'node:net';
import {before, test} from 'node:test';
import {
  NODES,
  currentDay,
  currentPeriod,
  d1,
  expectStatus,
  nodeReports,
  request,
  seed,
  sync,
  uid,
  uuid,
} from './lib.mjs';

before(seed);

const usage = (node, n, up, down) => ({node, uid: uid(n), up, down});

async function lastSeq(agent) {
  const [[row]] = await d1(
    `SELECT last_seq FROM agents WHERE id = 'bench-a${agent}'`,
  );
  return row.last_seq;
}

test('rejects a missing or unknown token with 401', async () => {
  const none = await request('POST', '/api/agent/v1/sync', {
    headers: {'content-type': 'application/json'},
    body: {versions: {agent: '0.1.0'}, nodes: []},
  });
  expectStatus(none, 401);
  const wrong = await request('POST', '/api/agent/v1/sync', {
    headers: {
      authorization: 'Bearer bench-agent-token-x',
      'content-type': 'application/json',
    },
    body: {versions: {agent: '0.1.0'}, nodes: []},
  });
  expectStatus(wrong, 401);
});

test('rejects an agent older than min_agent_version with 426', async () => {
  await d1(
    "INSERT INTO settings (key, value) VALUES ('min_agent_version', '0.2.0')",
  );
  try {
    const old = await sync(4, {versions: {agent: '0.1.9'}});
    expectStatus(old, 426);
    const equal = await sync(4, {versions: {agent: '0.2.0'}});
    expectStatus(equal, 200);
    const newer = await sync(4, {versions: {agent: '0.10.0'}});
    expectStatus(newer, 200);
  } finally {
    await d1("DELETE FROM settings WHERE key = 'min_agent_version'");
  }
});

test('returns every node of the agent, off ones included', async () => {
  const res = await sync(2, {});
  expectStatus(res, 200);
  assert.equal(res.json.interval, 300);
  const byId = Object.fromEntries(res.json.nodes.map(n => [n.id, n]));
  assert.deepEqual(Object.keys(byId).sort(), ['a2-tuic', 'a2-vless']);

  const v = byId['a2-vless'];
  const want = NODES['a2-vless'];
  assert.deepEqual(
    {id: v.id, status: v.status, revision: v.revision, port: v.port},
    {id: 'a2-vless', status: 'test', revision: 1, port: 443},
  );
  assert.deepEqual(v.vless, want.vless);
  assert.equal(byId['a2-tuic'].status, 'off');
});

test('returns the allowed users with their remaining bytes', async () => {
  const res = await sync(1, {});
  expectStatus(res, 200);
  const users = Object.fromEntries(res.json.users.map(u => [u.uid, u]));

  // 02002 is disabled, 02003 blocked, 02004 over quota, 02006 has no
  // proxy account.
  const want = [];
  for (let n = 1; n <= 100; n++) {
    if (![2, 3, 4, 6].includes(n)) want.push(uid(n));
  }
  assert.deepEqual(Object.keys(users).sort(), want);

  assert.equal(users['02007'].uuid, uuid(7));
  assert.equal(users['02001'].remaining, null);
  assert.equal(users['02005'].remaining, 1000, 'an old month counts as 0');
  assert.equal(users['02012'].remaining, 1000000 - 123 - 456);
  assert.equal(users['02007'].remaining, 107374182400);
});

test('claims an unknown node id for the agent, as off', async () => {
  const cert = 'ab'.repeat(32);
  const res = await sync(5, {
    nodes: [
      ...nodeReports(5),
      {
        id: 'a5-new',
        protocol: 'tuic',
        cert_sha256: cert,
        applied_revision: null,
        error: null,
      },
    ],
  });
  expectStatus(res, 200);
  const claimed = res.json.nodes.find(n => n.id === 'a5-new');
  assert.ok(claimed, 'the claimed node is in the response');
  assert.equal(claimed.status, 'off');

  const [[row]] = await d1(
    "SELECT agent_id, protocol, label, status, cert_sha256 FROM nodes WHERE id = 'a5-new'",
  );
  assert.deepEqual(row, {
    agent_id: 'bench-a5',
    protocol: 'tuic',
    label: 'a5-new',
    status: 'off',
    cert_sha256: cert,
  });
});

test('does not hand out or change a node of another agent', async () => {
  const res = await sync(5, {
    nodes: [
      ...nodeReports(5),
      {
        id: 'a1-vless',
        protocol: 'vless',
        public_key: 'stolen-key',
        applied_revision: 9,
        error: null,
      },
    ],
  });
  expectStatus(res, 200);
  assert.ok(!res.json.nodes.some(n => n.id === 'a1-vless'));
  assert.ok(
    Array.isArray(res.json.errors) &&
      res.json.errors.some(e => e.includes('a1-vless')),
    `errors names a1-vless: ${JSON.stringify(res.json.errors)}`,
  );

  const [[row]] = await d1(
    "SELECT agent_id, public_key, applied_revision FROM nodes WHERE id = 'a1-vless'",
  );
  assert.equal(row.agent_id, 'bench-a1');
  assert.equal(row.public_key, NODES['a1-vless'].publicKey);
  assert.notEqual(row.applied_revision, 9);
});

test('accounts a new seq: users, one daily row per user, nodes', async () => {
  const res = await sync(1, {
    batch: {
      seq: 1,
      usage: [
        usage('a1-vless', 7, 100, 200),
        usage('a1-tuic', 7, 10, 20),
        usage('a1-vless', 8, 5, 6),
      ],
    },
  });
  expectStatus(res, 200);
  assert.equal(res.json.ack_seq, 1);

  const [users, daily, nodes, agents] = await d1(`
    SELECT user_id, period, up_bytes, down_bytes FROM proxy_users
      WHERE user_id IN ('02007', '02008') ORDER BY user_id;
    SELECT user_id, day, up, down FROM usage_daily ORDER BY user_id;
    SELECT id, period, up_bytes, down_bytes FROM nodes
      WHERE id IN ('a1-tuic', 'a1-vless') ORDER BY id;
    SELECT last_seq FROM agents WHERE id = 'bench-a1';
  `);
  const period = currentPeriod();
  const day = currentDay();
  assert.deepEqual(users, [
    {user_id: '02007', period, up_bytes: 110, down_bytes: 220},
    {user_id: '02008', period, up_bytes: 5, down_bytes: 6},
  ]);
  assert.deepEqual(daily, [
    {user_id: '02007', day, up: 110, down: 220},
    {user_id: '02008', day, up: 5, down: 6},
  ]);
  // a1-tuic held 5000/5000 from an old month; it starts again at zero.
  assert.deepEqual(nodes, [
    {id: 'a1-tuic', period, up_bytes: 10, down_bytes: 20},
    {id: 'a1-vless', period, up_bytes: 105, down_bytes: 206},
  ]);
  assert.equal(agents[0].last_seq, 1);
});

test('acks a resent seq without counting it again', async () => {
  const res = await sync(1, {
    batch: {
      seq: 1,
      usage: [
        usage('a1-vless', 7, 100, 200),
        usage('a1-tuic', 7, 10, 20),
        usage('a1-vless', 8, 5, 6),
      ],
    },
  });
  expectStatus(res, 200);
  assert.equal(res.json.ack_seq, 1);
  const [[row]] = await d1(
    "SELECT up_bytes, down_bytes FROM proxy_users WHERE user_id = '02007'",
  );
  assert.deepEqual(row, {up_bytes: 110, down_bytes: 220});
});

test('returns 409 and last_seq for an older seq', async () => {
  const ahead = await sync(1, {
    batch: {seq: 3, usage: [usage('a1-vless', 9, 1, 1)]},
  });
  expectStatus(ahead, 200);
  assert.equal(ahead.json.ack_seq, 3);

  const behind = await sync(1, {
    batch: {seq: 2, usage: [usage('a1-vless', 9, 1000, 1000)]},
  });
  expectStatus(behind, 409);
  assert.equal(behind.json.last_seq, 3);
  const [[row]] = await d1(
    "SELECT up_bytes, down_bytes FROM proxy_users WHERE user_id = '02009'",
  );
  assert.deepEqual(row, {up_bytes: 1, down_bytes: 1});
});

test('counts a batch sent twice at once only once, and acks both', async () => {
  // A 409 here would make the agent renumber the batch and send the same
  // usage again under a new seq (§4.4).
  const body = {batch: {seq: 4, usage: [usage('a1-vless', 13, 50, 50)]}};
  const [first, second] = await Promise.all([sync(1, body), sync(1, body)]);
  expectStatus(first, 200);
  expectStatus(second, 200);
  assert.equal(first.json.ack_seq, 4);
  assert.equal(second.json.ack_seq, 4);
  const [[row]] = await d1(
    "SELECT up_bytes, down_bytes FROM proxy_users WHERE user_id = '02013'",
  );
  assert.deepEqual(row, {up_bytes: 50, down_bytes: 50});
});

test('starts a new month from zero', async () => {
  const res = await sync(1, {
    batch: {seq: 5, usage: [usage('a1-vless', 5, 7, 8)]},
  });
  expectStatus(res, 200);
  const [[row]] = await d1(
    "SELECT period, up_bytes, down_bytes FROM proxy_users WHERE user_id = '02005'",
  );
  assert.deepEqual(row, {period: currentPeriod(), up_bytes: 7, down_bytes: 8});
});

test('ignores usage of unknown uids', async () => {
  const res = await sync(1, {
    batch: {
      seq: 6,
      usage: [
        {node: 'a1-vless', uid: 'nobody', up: 1, down: 1},
        usage('a1-vless', 14, 3, 4),
      ],
    },
  });
  expectStatus(res, 200);
  assert.equal(res.json.ack_seq, 6);
  const [daily, pu] = await d1(`
    SELECT user_id FROM usage_daily WHERE user_id = 'nobody';
    SELECT up_bytes, down_bytes FROM proxy_users WHERE user_id = '02014';
  `);
  assert.deepEqual(daily, []);
  assert.deepEqual(pu, [{up_bytes: 3, down_bytes: 4}]);
});

test('rejects invalid usage with 400 and counts nothing', async () => {
  const bad = [
    {up: -1, down: 0},
    {up: 1.5, down: 0},
    {up: '1', down: 0},
    {up: 2 ** 50, down: 0}, // 1 PiB, over the 10 TB limit
  ];
  for (const b of bad) {
    const res = await sync(1, {
      batch: {seq: 7, usage: [{node: 'a1-vless', uid: '02015', ...b}]},
    });
    expectStatus(res, 400);
  }
  assert.equal(await lastSeq(1), 6);
  const [[row]] = await d1(
    "SELECT up_bytes FROM proxy_users WHERE user_id = '02015'",
  );
  assert.equal(row.up_bytes, 0);
});

test('drops a user who goes over quota from the same response', async () => {
  const res = await sync(1, {
    batch: {
      seq: 7,
      usage: [usage('a1-vless', 10, 600, 500), usage('a1-tuic', 11, 100, 100)],
    },
  });
  expectStatus(res, 200);
  const users = Object.fromEntries(res.json.users.map(u => [u.uid, u]));
  assert.ok(!('02010' in users), '02010 used 1100 of 1000');
  assert.equal(users['02011'].remaining, 800);
});

test('writes node state only when it changes', async () => {
  await d1(`
    CREATE TABLE IF NOT EXISTS bench_writes (n INTEGER NOT NULL);
    DELETE FROM bench_writes;
    INSERT INTO bench_writes VALUES (0);
    CREATE TRIGGER IF NOT EXISTS bench_nodes_written AFTER UPDATE ON nodes
    BEGIN UPDATE bench_writes SET n = n + 1; END;
  `);
  const writes = async () => (await d1('SELECT n FROM bench_writes'))[0][0].n;
  const reports = error => [
    {
      id: 'a3-vless',
      protocol: 'vless',
      public_key: 'zQ4KBcfH6Z2fUHYwu8BQuuibosCEmH1Sf2bdxe1mpkE',
      applied_revision: 1,
      error: null,
    },
    {
      id: 'a3-tuic',
      protocol: 'tuic',
      cert_sha256: NODES['a3-tuic'].cert,
      applied_revision: 1,
      error,
    },
  ];
  try {
    const first = await sync(3, {nodes: reports(null)});
    expectStatus(first, 200);

    await d1('UPDATE bench_writes SET n = 0');
    const same = await sync(3, {nodes: reports(null)});
    expectStatus(same, 200);
    assert.equal(await writes(), 0, 'nothing changed, so no node is written');

    const failed = await sync(3, {nodes: reports('sing-box: boom')});
    expectStatus(failed, 200);
    const [[row]] = await d1(
      "SELECT last_error, applied_revision FROM nodes WHERE id = 'a3-tuic'",
    );
    assert.deepEqual(row, {last_error: 'sing-box: boom', applied_revision: 1});

    const fixed = await sync(3, {nodes: reports(null)});
    expectStatus(fixed, 200);
    const [[tuic], [vless]] = await d1(`
      SELECT last_error FROM nodes WHERE id = 'a3-tuic';
      SELECT public_key FROM nodes WHERE id = 'a3-vless';
    `);
    assert.equal(tuic.last_error, null);
    assert.equal(vless.public_key, reports(null)[0].public_key);
  } finally {
    await d1(
      'DROP TRIGGER IF EXISTS bench_nodes_written; DROP TABLE IF EXISTS bench_writes',
    );
  }
});

test('fills an empty node address from CF-Connecting-IP', async () => {
  // The previous test synced bench-a3 already; check the result and sync
  // once more in case this test runs alone.
  const res = await sync(3, {}, {'cf-connecting-ip': '198.51.100.7'});
  expectStatus(res, 200);
  const [[row]] = await d1("SELECT address FROM nodes WHERE id = 'a3-tuic'");
  assert.ok(row.address && isIP(row.address), `address: ${row.address}`);
  const [[kept]] = await d1("SELECT address FROM nodes WHERE id = 'a3-vless'");
  assert.equal(kept.address, '203.0.113.3', 'a set address is kept');
});

test('records the versions and last_seen_at of the agent', async () => {
  const before = Date.now();
  const res = await sync(4, {});
  expectStatus(res, 200);
  const [[row]] = await d1(
    "SELECT versions, last_seen_at FROM agents WHERE id = 'bench-a4'",
  );
  assert.deepEqual(JSON.parse(row.versions), {
    agent: '0.1.0',
    xray: '26.11.9',
    singbox: '1.14.7',
  });
  // Like every timestamp in the schema, last_seen_at is in ms.
  assert.ok(
    row.last_seen_at >= before - 60_000 && row.last_seen_at <= Date.now(),
    `last_seen_at ${row.last_seen_at} is a recent ms timestamp`,
  );
});
