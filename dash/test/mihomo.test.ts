import {env, SELF} from 'cloudflare:test';
import {beforeEach, describe, expect, it} from 'vitest';
import TEMPLATE from '../templates/mihomo.yaml';
import {ORIGIN, apiJson, clearDb, seedUserWithSession} from './helpers';

const SUB_TOKEN = 'mihomosub'.padEnd(48, '0');

async function seedSubscriber() {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, role, created_at)
       VALUES ('u_sub', 'subscriber', NULL, 'user', ?)`,
    ).bind(now),
    env.DB.prepare(
      `INSERT INTO proxy_users (user_id, uuid, sub_token, period, created_at)
       VALUES ('u_sub', '11111111-1111-4111-8111-111111111111', ?, '2000-01', ?)`,
    ).bind(SUB_TOKEN, now),
  ]);
}

const subscription = async () =>
  (await SELF.fetch(`${ORIGIN}/sub/${SUB_TOKEN}/mihomo`)).text();

async function audit() {
  const {results} = await env.DB.prepare(
    'SELECT actor_id, action, target, detail FROM audit_log ORDER BY id',
  ).all<{actor_id: string; action: string; target: string; detail: string}>();
  return results.map(r => ({...r, detail: JSON.parse(r.detail)}));
}

describe('mihomo template and rules editors (§6.5)', () => {
  let admin: string;
  let mod: string;

  beforeEach(async () => {
    await clearDb();
    await seedSubscriber();
    admin = await seedUserWithSession({
      id: 'u_admin',
      username: 'admin1',
      role: 'admin',
      totpEnabled: true,
    });
    mod = await seedUserWithSession({
      id: 'u_mod',
      username: 'mod1',
      role: 'mod',
      totpEnabled: true,
    });
  });

  it('lets an admin replace the template and go back to the default', async () => {
    const got = await apiJson('/api/admin/template', 'GET', undefined, admin);
    expect(await got.json()).toEqual({template: TEMPLATE, is_default: true});

    const custom =
      'proxies:\n  {{proxies}}\nrules:\n  {{rules}}\n  - MATCH,DIRECT\n';
    const put = await apiJson(
      '/api/admin/template',
      'PUT',
      {template: custom},
      admin,
    );
    expect(put.status).toBe(200);
    expect(await subscription()).toBe('proxies:\nrules:\n  - MATCH,DIRECT\n');

    const reset = await apiJson(
      '/api/admin/template',
      'DELETE',
      undefined,
      admin,
    );
    expect(reset.status).toBe(200);
    expect(await subscription()).toMatch(/^proxy-groups:/m);

    expect(await audit()).toEqual([
      {
        actor_id: 'u_admin',
        action: 'mihomo.template',
        target: 'mihomo_template',
        detail: {before: null, after: custom},
      },
      {
        actor_id: 'u_admin',
        action: 'mihomo.template.reset',
        target: 'mihomo_template',
        detail: {before: custom, after: null},
      },
    ]);
  });

  it('refuses a template without exactly one of each placeholder', async () => {
    for (const template of [
      'rules:\n  {{rules}}\n',
      'proxies:\n  {{proxies}}\n',
      'proxies:\n  {{proxies}}\n  {{proxies}}\nrules:\n  {{rules}}\n',
      'proxies: {{proxies}}\nrules:\n  {{rules}}\n',
      `proxies:\n  {{proxies}}\nrules:\n  {{rules}}\n#${'x'.repeat(65536)}`,
    ]) {
      const res = await apiJson(
        '/api/admin/template',
        'PUT',
        {template},
        admin,
      );
      expect(res.status, template.slice(0, 40)).toBe(400);
    }
    expect(await audit()).toEqual([]);
  });

  it('keeps the template from mods and users', async () => {
    for (const cookie of [mod]) {
      for (const [method, body] of [
        ['GET', undefined],
        ['PUT', {template: TEMPLATE}],
        ['DELETE', undefined],
      ] as const) {
        const res = await apiJson('/api/admin/template', method, body, cookie);
        expect(res.status, method).toBe(403);
      }
    }
  });

  it('lets a mod edit the rules, which stay one string per line', async () => {
    const rules =
      'DOMAIN-SUFFIX,example.com,Proxy\n\n  DOMAIN,x.com,DIRECT,  \n' +
      'DOMAIN,"a": {b: c},DIRECT\n';
    const put = await apiJson('/api/mod/rules', 'PUT', {rules}, mod);
    expect(put.status).toBe(200);

    const yaml = await subscription();
    expect(yaml).toContain(
      'rules:\n' +
        '  - "DOMAIN-SUFFIX,example.com,Proxy"\n' +
        '  - "DOMAIN,x.com,DIRECT,"\n' +
        '  - "DOMAIN,\\"a\\": {b: c},DIRECT"\n' +
        '  # === Claude ===\n',
    );

    const got = await apiJson('/api/mod/rules', 'GET', undefined, mod);
    expect(await got.json()).toEqual({rules});
    expect(await audit()).toEqual([
      {
        actor_id: 'u_mod',
        action: 'mihomo.rules',
        target: 'mihomo_rules',
        detail: {before: null, after: rules},
      },
    ]);
  });

  it('refuses malformed rules', async () => {
    for (const rules of [
      'DOMAIN,x.com',
      'DOMAIN,x.com,DIRECT\u0007',
      Array(2001).fill('DOMAIN,x.com,DIRECT').join('\n'),
    ]) {
      const res = await apiJson('/api/mod/rules', 'PUT', {rules}, mod);
      expect(res.status).toBe(400);
    }
  });

  it('keeps the rules from users and from admins and mods without 2FA', async () => {
    const user = await seedUserWithSession({
      id: 'u_plain',
      username: 'plain1',
      role: 'user',
      totpEnabled: true,
    });
    const no2fa = await seedUserWithSession({
      id: 'u_mod2',
      username: 'mod2',
      role: 'mod',
      totpEnabled: false,
    });
    for (const cookie of [user, no2fa]) {
      const res = await apiJson('/api/mod/rules', 'PUT', {rules: ''}, cookie);
      expect(res.status).toBe(403);
    }
    const ok = await apiJson('/api/mod/rules', 'PUT', {rules: ''}, admin);
    expect(ok.status).toBe(200);
  });

  it('previews without saving', async () => {
    const res = await apiJson(
      '/api/mod/rules/preview',
      'POST',
      {rules: 'DOMAIN,preview.example,DIRECT'},
      mod,
    );
    const {yaml} = (await res.json()) as {yaml: string};
    expect(yaml).toContain('  - "DOMAIN,preview.example,DIRECT"\n');

    const tpl = await apiJson(
      '/api/admin/template/preview',
      'POST',
      {template: 'proxies:\n  {{proxies}}\nrules:\n  {{rules}}\n'},
      admin,
    );
    expect(((await tpl.json()) as {yaml: string}).yaml).toBe(
      'proxies:\nrules:\n',
    );

    expect(await subscription()).not.toContain('preview.example');
    expect(await audit()).toEqual([]);
  });
});
