// Conformance tests for GET /sub/{token} (DESIGN.md §6.5).

import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {before, test} from 'node:test';
import {promisify} from 'node:util';
import {
  BENCH_DIR,
  NODES,
  SITE_NAME,
  expectStatus,
  seed,
  sub,
  subToken,
  uuid,
} from './lib.mjs';

before(seed);

const USER = 7;
const OPERATOR = 1;
const SEEN_BY_USERS = [
  'a1-tuic',
  'a1-vless',
  'a4-tuic',
  'a4-vless',
  'a5-tuic',
  'a5-vless',
];
const labelOf = id => NODES[id].label;
const idOfLabel = label =>
  Object.keys(NODES).find(id => NODES[id].label === label);

function uriLines(res) {
  const text = Buffer.from(res.text.trim(), 'base64').toString('utf8');
  return text
    .split(/\r?\n/)
    .filter(l => l.startsWith('vless://') || l.startsWith('tuic://'));
}

const uriIds = res =>
  uriLines(res)
    .map(l => idOfLabel(decodeURIComponent(new URL(l).hash.slice(1))))
    .sort();

const isYaml = res => /^proxies:/m.test(res.text);

// Matches `key: value` in block or flow style, with or without quotes.
function hasKey(yaml, key, value) {
  const v = String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(^|[\\s{,])${key}:\\s*["']?${v}["']?\\s*($|[,}])`,
    'm',
  ).test(yaml);
}

test('/uri and /shadowrocket return the same base64 URI list', async () => {
  const uri = await sub(`/sub/${subToken(USER)}/uri`);
  expectStatus(uri, 200);
  const rocket = await sub(`/sub/${subToken(USER)}/shadowrocket`);
  expectStatus(rocket, 200);
  assert.deepEqual(uriIds(uri), SEEN_BY_USERS);
  assert.deepEqual(uriIds(rocket), SEEN_BY_USERS);
});

test('/mihomo returns mihomo YAML', async () => {
  const res = await sub(`/sub/${subToken(USER)}/mihomo`);
  expectStatus(res, 200);
  assert.ok(isYaml(res), res.text.slice(0, 200));
});

test('/sub/{token} picks the format by User-Agent', async () => {
  const yamlAgents = [
    'clash.meta',
    'ClashMetaForAndroid/2.11.5.Meta',
    'mihomo/1.19.34',
    'clash-verge/v2.2.3',
    'Stash/2.4.6 Clash/1.9.0',
  ];
  const uriAgents = [
    'Shadowrocket/2.2.65',
    'v2rayN/7.10.5',
    'NekoBox/1.3.4',
    'HiddifyNext/2.5.7',
  ];
  for (const ua of yamlAgents) {
    const res = await sub(`/sub/${subToken(USER)}`, ua);
    expectStatus(res, 200);
    assert.ok(isYaml(res), `${ua} gets YAML`);
  }
  for (const ua of uriAgents) {
    const res = await sub(`/sub/${subToken(USER)}`, ua);
    expectStatus(res, 200);
    assert.deepEqual(uriIds(res), SEEN_BY_USERS, `${ua} gets URIs`);
  }
});

test('users get on nodes; the operator also gets test nodes', async () => {
  // Never: a2-tuic (off), a3-vless (no public_key), a3-tuic (no address).
  const user = await sub(`/sub/${subToken(USER)}/uri`);
  expectStatus(user, 200);
  assert.deepEqual(uriIds(user), SEEN_BY_USERS);

  const op = await sub(`/sub/${subToken(OPERATOR)}/uri`);
  expectStatus(op, 200);
  assert.deepEqual(uriIds(op), [...SEEN_BY_USERS, 'a2-vless'].sort());

  const opYaml = await sub(`/sub/${subToken(OPERATOR)}/mihomo`);
  expectStatus(opYaml, 200);
  for (const id of ['a2-vless', ...SEEN_BY_USERS]) {
    assert.ok(opYaml.text.includes(JSON.stringify(labelOf(id))), id);
  }
  for (const id of ['a2-tuic', 'a3-vless', 'a3-tuic']) {
    assert.ok(!opYaml.text.includes(JSON.stringify(labelOf(id))), id);
  }
});

test('blocked and over-quota users still get their subscription', async () => {
  for (const n of [3, 4]) {
    const res = await sub(`/sub/${subToken(n)}/uri`);
    expectStatus(res, 200);
    assert.deepEqual(uriIds(res), SEEN_BY_USERS, `user 0200${n}`);
  }
});

test('a disabled account or an unknown token gets 404', async () => {
  for (const p of [
    `/sub/${subToken(2)}`,
    `/sub/${subToken(2)}/mihomo`,
    `/sub/${subToken(2)}/uri`,
    `/sub/${subToken(999)}`,
    `/sub/${subToken(999)}/shadowrocket`,
  ]) {
    expectStatus(await sub(p), 404);
  }
});

function userinfo(res) {
  const raw = res.headers.get('subscription-userinfo') ?? '';
  return Object.fromEntries(
    raw
      .split(';')
      .map(s => s.trim().split('='))
      .filter(kv => kv.length === 2),
  );
}

test('sets the subscription headers on every path', async () => {
  for (const suffix of ['', '/mihomo', '/uri', '/shadowrocket']) {
    const res = await sub(`/sub/${subToken(12)}${suffix}`, 'clash.meta');
    expectStatus(res, 200);
    assert.deepEqual(
      userinfo(res),
      {upload: '123', download: '456', total: '1000000', expire: '0'},
      suffix,
    );
    assert.equal(res.headers.get('profile-update-interval'), '12', suffix);
    const disposition = decodeURIComponent(
      res.headers.get('content-disposition') ?? '',
    );
    assert.ok(
      disposition.startsWith('attachment') && disposition.includes(SITE_NAME),
      `${suffix}: ${disposition}`,
    );
  }
});

test('reports an unlimited quota as total=0', async () => {
  const res = await sub(`/sub/${subToken(OPERATOR)}/uri`);
  expectStatus(res, 200);
  assert.deepEqual(userinfo(res), {
    upload: '1',
    download: '2',
    total: '0',
    expire: '0',
  });
});

test('URIs carry the node settings', async () => {
  const res = await sub(`/sub/${subToken(USER)}/uri`);
  expectStatus(res, 200);
  const lines = uriLines(res);
  assert.equal(lines.length, SEEN_BY_USERS.length);
  for (const line of lines) {
    const u = new URL(line);
    const label = decodeURIComponent(u.hash.slice(1));
    const node = NODES[idOfLabel(label)];
    const q = u.searchParams;
    const host = node.address.includes(':')
      ? `[${node.address}]`
      : node.address;
    assert.equal(u.hostname, host, label);
    assert.equal(u.port, String(node.port), label);
    assert.equal(decodeURIComponent(u.username), uuid(USER), label);
    if (node.protocol === 'vless') {
      assert.equal(u.protocol, 'vless:');
      assert.equal(q.get('security'), 'reality', label);
      assert.equal(q.get('encryption'), 'none', label);
      assert.equal(q.get('type'), 'tcp', label);
      assert.equal(q.get('flow'), 'xtls-rprx-vision', label);
      assert.equal(q.get('fp'), 'chrome', label);
      assert.equal(q.get('pbk'), node.publicKey, label);
      assert.ok(node.vless.server_names.includes(q.get('sni')), label);
      assert.ok(node.vless.short_ids.includes(q.get('sid')), label);
    } else {
      assert.equal(u.protocol, 'tuic:');
      assert.equal(decodeURIComponent(u.password), uuid(USER), label);
      assert.equal(q.get('sni'), node.tuic.server_name, label);
      assert.equal(
        q.get('congestion_control'),
        node.tuic.congestion_control,
        label,
      );
      assert.equal(q.get('alpn'), 'h3', label);
      assert.equal(q.get('allow_insecure'), '1', label);
    }
  }
});

test('mihomo YAML carries the node settings', async () => {
  const res = await sub(`/sub/${subToken(USER)}/mihomo`);
  expectStatus(res, 200);
  const yaml = res.text;
  for (const id of SEEN_BY_USERS) {
    const node = NODES[id];
    assert.ok(yaml.includes(JSON.stringify(node.label)), `${id} name`);
    assert.ok(hasKey(yaml, 'server', node.address), `${id} server`);
    assert.ok(hasKey(yaml, 'port', node.port), `${id} port`);
    if (node.protocol === 'vless') {
      assert.ok(hasKey(yaml, 'public-key', node.publicKey), `${id} key`);
      assert.ok(
        node.vless.short_ids.some(s => hasKey(yaml, 'short-id', s)),
        `${id} short-id`,
      );
      assert.ok(
        node.vless.server_names.some(s => hasKey(yaml, 'servername', s)),
        `${id} servername`,
      );
    } else {
      assert.ok(hasKey(yaml, 'fingerprint', node.cert), `${id} fingerprint`);
      assert.ok(hasKey(yaml, 'sni', node.tuic.server_name), `${id} sni`);
    }
  }
  assert.ok(hasKey(yaml, 'uuid', uuid(USER)));
  assert.ok(hasKey(yaml, 'password', uuid(USER)));
  assert.ok(hasKey(yaml, 'flow', 'xtls-rprx-vision'));
  assert.ok(hasKey(yaml, 'client-fingerprint', 'chrome'));
  assert.ok(hasKey(yaml, 'packet-encoding', 'xudp'));
  // TUIC pins the certificate instead of skipping verification.
  assert.ok(!hasKey(yaml, 'skip-cert-verify', 'true'));
});

test('a label cannot inject YAML or break a URI', async () => {
  const label = labelOf('a4-vless');
  const yaml = await sub(`/sub/${subToken(USER)}/mihomo`);
  expectStatus(yaml, 200);
  assert.ok(yaml.text.includes(JSON.stringify(label)));
  assert.doesNotMatch(yaml.text, /^\s*injected-key:/m);

  const uri = await sub(`/sub/${subToken(USER)}/uri`);
  expectStatus(uri, 200);
  const labels = uriLines(uri).map(l =>
    decodeURIComponent(new URL(l).hash.slice(1)),
  );
  assert.ok(labels.includes(label));
  assert.ok(labels.includes(labelOf('a4-tuic')));
});

const MIHOMO_BIN = process.env.MIHOMO_BIN;

test(
  'mihomo -t accepts the YAML',
  {skip: MIHOMO_BIN ? false : 'set MIHOMO_BIN to run'},
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oolong-bench-'));
    for (const n of [USER, OPERATOR]) {
      const res = await sub(`/sub/${subToken(n)}/mihomo`);
      expectStatus(res, 200);
      const file = path.join(dir, `${n}.yaml`);
      await writeFile(file, res.text);
      // -d keeps the geo databases mihomo downloads between runs.
      const {stdout} = await promisify(execFile)(
        MIHOMO_BIN,
        ['-t', '-d', path.join(BENCH_DIR, '.mihomo'), '-f', file],
        {timeout: 180_000},
      );
      assert.match(stdout, /test is successful/);
    }
  },
);
