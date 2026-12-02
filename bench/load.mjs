// Load test for a staging Worker (PLAN.md B, README.md "压测").
//
//   BENCH_URL=https://oolong-bench-a.<subdomain>.workers.dev \
//   BENCH_ENV=a node bench/load.mjs
//
// Needs a freshly seeded D1 and a logged-in wrangler: D1 row counts come
// from `wrangler d1 info`, which reads Cloudflare's analytics.

import {execFile} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import path from 'node:path';
import {
  BASE,
  BENCH_DIR,
  nodeReports,
  sub,
  subToken,
  sync,
  uid,
} from './lib.mjs';

const ENV = process.env.BENCH_ENV;
if (ENV !== 'a' && ENV !== 'b') {
  console.error('set BENCH_ENV to a or b');
  process.exit(1);
}
const DB = `oolong-bench-${ENV}`;

const AGENTS = [1, 2, 3, 4, 5];
const SYNCS = 60; // per agent
const PROBE = 2; // syncs per agent before the estimate: 10 in all
const USERS_PER_SYNC = 20;
const SUBS = 200;
// The free D1 quota is per account and shared with chatroom (§6.10).
const WRITE_LIMIT = 15000;

// 02013-02100 have 100 GiB quotas, so no one drops out mid-run.
const POOL = Array.from({length: 88}, (_, i) => 13 + i);

function usageFor(agent, seq) {
  const nodes = nodeReports(agent).map(n => n.id);
  const start = (agent * 17 + seq * USERS_PER_SYNC) % POOL.length;
  const usage = [];
  for (let i = 0; i < USERS_PER_SYNC; i++) {
    const n = POOL[(start + i) % POOL.length];
    for (const node of nodes) {
      usage.push({node, uid: uid(n), up: 1000 + seq, down: 50000 + i});
    }
  }
  return usage;
}

async function d1Rows() {
  const {stdout} = await promisify(execFile)(
    path.join(BENCH_DIR, '../dash/node_modules/.bin/wrangler'),
    ['d1', 'info', DB, '--json', '-c', 'wrangler.toml', '--env', ENV],
    {cwd: BENCH_DIR},
  );
  const info = JSON.parse(stdout);
  if (!('rows_written_24h' in info)) {
    throw new Error(`no analytics in wrangler d1 info: ${stdout}`);
  }
  return {written: info.rows_written_24h, read: info.rows_read_24h};
}

// Analytics lag behind by minutes: wait until three readings 20 s apart
// agree and differ from the previous total.
async function settledRows(previous) {
  const deadline = Date.now() + 15 * 60_000;
  let last;
  let same = 0;
  while (Date.now() < deadline) {
    await sleep(20_000);
    const now = await d1Rows();
    same =
      last && now.written === last.written && now.read === last.read
        ? same + 1
        : 0;
    last = now;
    process.stdout.write('.');
    if (same >= 2 && now.written > previous.written) {
      process.stdout.write('\n');
      return now;
    }
  }
  throw new Error('D1 analytics did not settle within 15 minutes');
}

const timings = {sync: [], sub: []};

async function timed(kind, fn) {
  const t0 = performance.now();
  const res = await fn();
  timings[kind].push(performance.now() - t0);
  if (res.status !== 200) {
    throw new Error(
      `${res.method} ${res.urlPath}: ${res.status} ${res.text.slice(0, 300)}` +
        ' (is the database freshly seeded?)',
    );
  }
}

async function syncs(fromSeq, toSeq) {
  await Promise.all(
    AGENTS.map(async agent => {
      for (let seq = fromSeq; seq <= toSeq; seq++) {
        await timed('sync', () =>
          sync(agent, {batch: {seq, usage: usageFor(agent, seq)}}),
        );
      }
    }),
  );
}

async function subs() {
  const queue = Array.from({length: SUBS}, (_, i) => i);
  const worker = async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      const token = subToken(POOL[i % POOL.length]);
      const [p, ua] = [
        [`/sub/${token}`, 'clash.meta'],
        [`/sub/${token}/mihomo`, undefined],
        [`/sub/${token}/uri`, undefined],
      ][i % 3];
      await timed('sub', () => sub(p, ua));
    }
  };
  await Promise.all(Array.from({length: 5}, worker));
}

function pct(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((p / 100) * (sorted.length - 1))].toFixed(1);
}

const stamp = () => new Date().toISOString();
const windows = {};

console.log(`target ${BASE}, database ${DB}`);
const start = await d1Rows();

windows.probe = [stamp()];
await syncs(1, PROBE);
windows.probe.push(stamp());
console.log(`${PROBE * AGENTS.length} syncs sent; waiting for D1 analytics`);
const probed = await settledRows(start);
const perSync = (probed.written - start.written) / (PROBE * AGENTS.length);
const estimate = Math.round(perSync * SYNCS * AGENTS.length);
console.log(
  `rows written per sync ${perSync.toFixed(1)}; full run ~${estimate}`,
);
if (estimate > WRITE_LIMIT) {
  console.log(`STOP: the estimate is over ${WRITE_LIMIT} rows; record this`);
  process.exit(2);
}

windows.sync = [stamp()];
await syncs(PROBE + 1, SYNCS);
windows.sync.push(stamp());
console.log('syncs done; waiting for D1 analytics');
const synced = await settledRows(probed);

windows.sub = [stamp()];
await subs();
windows.sub.push(stamp());
console.log('subscriptions done; waiting for D1 analytics');
// Subscriptions only read, so wait for reads to move.
const deadline = Date.now() + 15 * 60_000;
let fetched = await d1Rows();
while (fetched.read === synced.read && Date.now() < deadline) {
  await sleep(20_000);
  fetched = await d1Rows();
}
await sleep(60_000);
fetched = await d1Rows();

const nSyncs = SYNCS * AGENTS.length;
console.log(
  JSON.stringify(
    {
      target: BASE,
      syncs: nSyncs,
      subscriptions: SUBS,
      sync_ms: {p50: pct(timings.sync, 50), p99: pct(timings.sync, 99)},
      sub_ms: {p50: pct(timings.sub, 50), p99: pct(timings.sub, 99)},
      d1_rows_per_sync: {
        written: ((synced.written - start.written) / nSyncs).toFixed(1),
        read: ((synced.read - start.read) / nSyncs).toFixed(1),
      },
      d1_rows_per_sub: {
        written: ((fetched.written - synced.written) / SUBS).toFixed(1),
        read: ((fetched.read - synced.read) / SUBS).toFixed(1),
      },
      d1_rows_total: {
        written: fetched.written - start.written,
        read: fetched.read - start.read,
      },
      windows,
    },
    null,
    2,
  ),
);
