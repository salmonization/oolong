// Shared helpers for the conformance tests and the load test.
// Node built-ins only (PLAN.md B).

import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);

export const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BASE = (process.env.BENCH_URL ?? 'http://localhost:8787').replace(
  /\/$/,
  '',
);
export const SITE_NAME = 'oolong bench';
const WRANGLER = path.join(BENCH_DIR, '../dash/node_modules/.bin/wrangler');
const STATE = path.join(BENCH_DIR, '.state');

export const agentToken = n => `bench-agent-token-${n}`;
export const subToken = n => `benchsub${String(n).padStart(40, '0')}`;
export const uid = n => `02${String(n).padStart(3, '0')}`;
export const uuid = n =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// The nodes in seed.sql.
export const NODES = {
  'a1-vless': {
    agent: 1,
    protocol: 'vless',
    label: 'A1 VLESS',
    status: 'on',
    address: '203.0.113.1',
    port: 443,
    revision: 3,
    publicKey: '0o73HfYmUvBHBJMlrBB-YcSRJvm7HF7onMsmC43Jp18',
    vless: {
      listen: null,
      server_names: ['www.example.com', 'example.com'],
      dest: '127.0.0.1:8443',
      xver: 1,
      short_ids: ['6ba85179e30d4fc2', 'a1'],
      accept_proxy_protocol: false,
    },
  },
  'a1-tuic': {
    agent: 1,
    protocol: 'tuic',
    label: 'A1 TUIC',
    status: 'on',
    address: '203.0.113.1',
    port: 8443,
    revision: 2,
    cert: 'ca1f6647c54fd536b842bcfe43c5ebfe97be06f176e58af2808b9ac19899969a',
    tuic: {
      listen: null,
      server_name: 'tuic1.example.com',
      congestion_control: 'bbr',
    },
  },
  'a2-vless': {
    agent: 2,
    protocol: 'vless',
    label: 'A2 test VLESS',
    status: 'test',
    address: '203.0.113.2',
    port: 443,
    revision: 1,
    publicKey: 'DzNrXcoF1ihYgO4SNuGNTPtpsazhfZLIMuGDJxw6fDE',
    vless: {
      listen: '127.0.0.1:10443',
      server_names: ['test.example.com'],
      dest: '127.0.0.1:8443',
      xver: 0,
      short_ids: ['b2'],
      accept_proxy_protocol: true,
    },
  },
  'a2-tuic': {
    agent: 2,
    protocol: 'tuic',
    label: 'A2 off TUIC',
    status: 'off',
    address: '203.0.113.2',
    port: 443,
    revision: 1,
    cert: 'd64d0e70bdd57f04c9e4459df420c5e510119fb3feb4c3686cfc7683fa7c9241',
  },
  'a3-vless': {
    agent: 3,
    protocol: 'vless',
    label: 'A3 no public key',
    status: 'on',
    revision: 1,
  },
  'a3-tuic': {
    agent: 3,
    protocol: 'tuic',
    label: 'A3 no address',
    status: 'on',
    revision: 1,
    cert: 'eb43e85c107e176ac613abbeffbace5d74d6077ed4d6b5ee50d793c738c25b3d',
  },
  'a4-vless': {
    agent: 4,
    protocol: 'vless',
    label: 'A4 "q" \ninjected-key: pwned',
    status: 'on',
    address: '203.0.113.4',
    port: 443,
    revision: 1,
    publicKey: 'k3caPQqjrGmb0sopUVyFclR7WcKTCgH6N94tb2weuEA',
    vless: {server_names: ['a4.example.com'], short_ids: ['d4']},
  },
  'a4-tuic': {
    agent: 4,
    protocol: 'tuic',
    label: 'A4 IPv6 TUIC ✓',
    status: 'on',
    address: '2001:db8::4',
    port: 443,
    revision: 1,
    cert: '22fefbb4de77ce9aeab624e6f1c6f6665993ac8ebbd465a0107e5c58976fb6b1',
    tuic: {server_name: 'tuic4.example.com', congestion_control: 'new_reno'},
  },
  'a5-vless': {
    agent: 5,
    protocol: 'vless',
    label: 'A5 VLESS',
    status: 'on',
    address: '203.0.113.5',
    port: 443,
    revision: 1,
    publicKey: '23f4f2VwPl5CCcO_SuH-3yRoeof0R4TCRJQthzoXpOs',
    vless: {server_names: ['a5.example.com'], short_ids: ['e5']},
  },
  'a5-tuic': {
    agent: 5,
    protocol: 'tuic',
    label: 'A5 TUIC',
    status: 'on',
    address: '203.0.113.5',
    port: 443,
    revision: 1,
    cert: 'e9dd97ef05227fd61f34d070c500244017ccc0050229124c64e9db60897af504',
    tuic: {server_name: 'tuic5.example.com', congestion_control: 'bbr'},
  },
};

// What an agent reports for its own nodes when nothing has changed.
export function nodeReports(agent) {
  return Object.entries(NODES)
    .filter(([, n]) => n.agent === agent)
    .map(([id, n]) => ({
      id,
      protocol: n.protocol,
      ...(n.publicKey ? {public_key: n.publicKey} : {}),
      ...(n.cert ? {cert_sha256: n.cert} : {}),
      applied_revision: n.revision,
      error: null,
    }));
}

export const VERSIONS = {agent: '0.1.0', xray: '26.11.9', singbox: '1.14.7'};

export async function request(method, urlPath, {headers = {}, body} = {}) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    method,
    urlPath,
    status: res.status,
    headers: res.headers,
    text,
    json,
  };
}

export function sync(agent, body, headers = {}) {
  return request('POST', '/api/agent/v1/sync', {
    headers: {
      authorization: `Bearer ${agentToken(agent)}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: {versions: VERSIONS, nodes: nodeReports(agent), ...body},
  });
}

export function sub(urlPath, userAgent) {
  return request('GET', urlPath, {
    headers: userAgent === undefined ? {} : {'user-agent': userAgent},
  });
}

// The first assertion of every test, so that against the 501 stubs each
// test fails on the endpoint it covers (PLAN.md B).
export function expectStatus(res, want) {
  assert.equal(
    res.status,
    want,
    `${res.method} ${res.urlPath}: expected ${want}, got ${res.status}: ` +
      res.text.slice(0, 300),
  );
}

// Runs SQL on the local bench D1 and returns the rows of each statement.
export async function d1(sql) {
  const {stdout} = await run(
    WRANGLER,
    [
      'd1',
      'execute',
      'oolong-bench',
      '--local',
      '--persist-to',
      STATE,
      '--json',
      '--command',
      sql,
    ],
    {cwd: BENCH_DIR, maxBuffer: 16 * 1024 * 1024},
  );
  return JSON.parse(stdout).map(r => r.results);
}

export async function seed() {
  await run(
    WRANGLER,
    [
      'd1',
      'execute',
      'oolong-bench',
      '--local',
      '--persist-to',
      STATE,
      '--file',
      path.join(BENCH_DIR, 'seed.sql'),
    ],
    {cwd: BENCH_DIR},
  );
}

export function currentPeriod(now = new Date()) {
  return now.toISOString().slice(0, 7);
}

export function currentDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}
