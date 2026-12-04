import {Context, Hono} from 'hono';
import DEFAULT_TEMPLATE from '../templates/mihomo.yaml';
import {computeUserQuota, parseNodeSettings} from './db';
import {
  AppEnv,
  NodeRow,
  ProxyUserRow,
  TuicSettings,
  VlessSettings,
} from './types';

// Subscriptions (DESIGN.md §6.5), mounted at /sub.
const sub = new Hono<AppEnv>();

export interface SubNode {
  label: string;
  server: string;
  port: number;
  vless?: {publicKey: string; sni: string; shortId: string};
  tuic?: {certSha256: string; sni: string; congestionControl: string};
}

// Nodes a client can dial: §6.5 skips any node missing what the client
// needs, so a half-configured node never breaks a whole subscription.
function subNodes(rows: NodeRow[]): SubNode[] {
  const out: SubNode[] = [];
  for (const row of rows) {
    if (!row.address) continue;
    const base = {label: row.label, server: row.address, port: row.port};
    if (row.protocol === 'vless') {
      const s = parseNodeSettings('vless', row.settings) as VlessSettings;
      if (!row.public_key || !s.server_names.length || !s.short_ids.length) {
        continue;
      }
      out.push({
        ...base,
        vless: {
          publicKey: row.public_key,
          sni: s.server_names[0],
          shortId: s.short_ids[0],
        },
      });
    } else {
      const s = parseNodeSettings('tuic', row.settings) as TuicSettings;
      if (!row.cert_sha256 || !s.server_name) continue;
      out.push({
        ...base,
        tuic: {
          certSha256: row.cert_sha256,
          sni: s.server_name,
          congestionControl: s.congestion_control,
        },
      });
    }
  }
  return out;
}

// JSON strings are valid YAML double-quoted scalars, so no value can
// break out of its line (§6.5).
const q = JSON.stringify;

function yamlProxy(n: SubNode, uuid: string): string[] {
  const head = [`- name: ${q(n.label)}`];
  const common = [`server: ${q(n.server)}`, `port: ${n.port}`];
  if (n.vless) {
    return [
      ...head,
      '  type: vless',
      ...common.map(l => '  ' + l),
      `  uuid: ${q(uuid)}`,
      '  udp: true',
      '  packet-encoding: xudp',
      '  tls: true',
      '  flow: xtls-rprx-vision',
      `  servername: ${q(n.vless.sni)}`,
      '  network: tcp',
      '  reality-opts:',
      `    public-key: ${q(n.vless.publicKey)}`,
      `    short-id: ${q(n.vless.shortId)}`,
      '  client-fingerprint: chrome',
    ];
  }
  const t = n.tuic!;
  return [
    ...head,
    '  type: tuic',
    ...common.map(l => '  ' + l),
    `  uuid: ${q(uuid)}`,
    `  password: ${q(uuid)}`,
    `  sni: ${q(t.sni)}`,
    // Pins the agent's self-signed certificate instead of skipping
    // verification (§6.5).
    `  fingerprint: ${q(t.certSha256)}`,
    '  alpn:',
    '    - h3',
    '  udp-relay-mode: native',
    `  congestion-controller: ${q(t.congestionControl)}`,
  ];
}

export const PLACEHOLDERS = {
  proxies: '{{proxies}}',
  nodeNames: '{{node-names}}',
  rules: '{{rules}}',
};

// Expands the placeholder lines of a template. A placeholder must be the
// only thing on its line; its indentation is applied to every line it
// expands to.
export function renderMihomo(
  template: string,
  nodes: SubNode[],
  uuid: string,
  rules: string[],
): string {
  const expand: Record<string, string[]> = {
    [PLACEHOLDERS.proxies]: nodes.flatMap(n => yamlProxy(n, uuid)),
    [PLACEHOLDERS.nodeNames]: nodes.map(n => `- ${q(n.label)}`),
    [PLACEHOLDERS.rules]: rules.map(r => `- ${q(r)}`),
  };
  const out: string[] = [];
  for (const line of template.split('\n')) {
    const lines = expand[line.trim()];
    if (!lines) {
      out.push(line);
      continue;
    }
    const indent = line.slice(0, line.length - line.trimStart().length);
    for (const l of lines) out.push(indent + l);
  }
  return out.join('\n');
}

function host(address: string): string {
  return address.includes(':') ? `[${address}]` : address;
}

function uriLine(n: SubNode, uuid: string): string {
  const at = `${host(n.server)}:${n.port}`;
  const name = encodeURIComponent(n.label);
  if (n.vless) {
    const p = new URLSearchParams({
      security: 'reality',
      encryption: 'none',
      pbk: n.vless.publicKey,
      headerType: 'none',
      fp: 'chrome',
      type: 'tcp',
      flow: 'xtls-rprx-vision',
      sni: n.vless.sni,
      sid: n.vless.shortId,
    });
    return `vless://${uuid}@${at}?${p}#${name}`;
  }
  const t = n.tuic!;
  // The URI format has no field to pin a certificate (§6.5).
  const p = new URLSearchParams({
    sni: t.sni,
    congestion_control: t.congestionControl,
    udp_relay_mode: 'native',
    alpn: 'h3',
    allow_insecure: '1',
  });
  return `tuic://${uuid}:${uuid}@${at}?${p}#${name}`;
}

// btoa only takes Latin-1, and labels may hold any Unicode.
function base64Utf8(text: string): string {
  let binary = '';
  for (const b of new TextEncoder().encode(text)) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

export function parseRules(raw: string | null | undefined): string[] {
  return (raw ?? '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '');
}

export interface SubscriptionParts {
  nodes: SubNode[];
  /** The stored template, or the bundled default when none is stored. */
  template: string;
  isDefaultTemplate: boolean;
  rules: string[];
}

// What a subscription is made of, for a user of the given role. The
// template and rules editors preview with this too.
export async function loadSubscription(
  db: D1Database,
  role: string,
): Promise<SubscriptionParts> {
  const statuses = role === 'admin' ? "('on', 'test')" : "('on')";
  const [nodes, settings] = await db.batch([
    db.prepare(
      `SELECT * FROM nodes WHERE status IN ${statuses} ORDER BY sort, id`,
    ),
    db.prepare(
      "SELECT key, value FROM settings WHERE key IN ('mihomo_template', 'mihomo_rules')",
    ),
  ]);
  const kv = new Map(
    (settings.results as {key: string; value: string}[]).map(r => [
      r.key,
      r.value,
    ]),
  );
  const stored = kv.get('mihomo_template');
  return {
    nodes: subNodes(nodes.results as NodeRow[]),
    template: stored ?? DEFAULT_TEMPLATE,
    isDefaultTemplate: stored === undefined,
    rules: parseRules(kv.get('mihomo_rules')),
  };
}

type Format = 'mihomo' | 'uri';

async function serve(c: Context<AppEnv>, format: Format) {
  const token = c.req.param('token') ?? '';
  const db = c.env.DB;
  const user = await db
    .prepare(
      `SELECT pu.uuid, pu.quota_bytes, pu.period, pu.up_bytes, pu.down_bytes,
              u.role, u.disabled
         FROM proxy_users pu JOIN users u ON u.id = pu.user_id
        WHERE pu.sub_token = ?`,
    )
    .bind(token)
    .first<
      Pick<
        ProxyUserRow,
        'uuid' | 'quota_bytes' | 'period' | 'up_bytes' | 'down_bytes'
      > & {role: string; disabled: number}
    >();
  // Blocked and over-quota users still get their subscription, so their
  // client can show the usage; only a disabled account loses it (§6.5).
  if (!user || user.disabled) {
    return c.text('Not Found', 404);
  }

  const {nodes: list, template, rules} = await loadSubscription(db, user.role);
  const site = c.env.SITE_NAME ?? 'oolong';

  const quota = computeUserQuota(user);
  const headers: Record<string, string> = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Subscription-Userinfo':
      `upload=${quota.up_bytes}; download=${quota.down_bytes}; ` +
      `total=${user.quota_bytes ?? 0}; expire=0`,
    'Profile-Update-Interval': '12',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(site)}`,
    'Cache-Control': 'no-store',
  };

  if (format === 'mihomo') {
    const body = renderMihomo(template, list, user.uuid, rules);
    return c.body(body, 200, headers);
  }
  // REMARKS names the subscription in Shadowrocket.
  const lines = [`REMARKS=${site}`, ...list.map(n => uriLine(n, user.uuid))];
  return c.body(base64Utf8(lines.join('\n')), 200, headers);
}

const YAML_CLIENTS = /clash|mihomo|stash/i;

sub.get('/:token', c =>
  serve(
    c,
    YAML_CLIENTS.test(c.req.header('User-Agent') ?? '') ? 'mihomo' : 'uri',
  ),
);
sub.get('/:token/mihomo', c => serve(c, 'mihomo'));
sub.get('/:token/uri', c => serve(c, 'uri'));
sub.get('/:token/shadowrocket', c => serve(c, 'uri'));

export default sub;
