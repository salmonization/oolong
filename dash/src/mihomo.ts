import {Context, Hono} from 'hono';
import {auditStmt} from './db';
import {authMiddleware, requireRole} from './middleware';
import {loadSubscription, parseRules, PLACEHOLDERS, renderMihomo} from './sub';
import {AppEnv} from './types';

// Editing the mihomo template (admins) and the routing rules (mods and
// admins) in the dash (DESIGN.md §6.5).

const MAX_BYTES = 64 * 1024;
const MAX_RULES = 2000;
// Placeholder used in previews for a caller with no proxy account.
const PREVIEW_UUID = '00000000-0000-0000-0000-000000000000';

async function bodyString(
  c: Context<AppEnv>,
  key: string,
): Promise<string | null> {
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    return typeof body?.[key] === 'string' ? (body[key] as string) : null;
  } catch {
    return null;
  }
}

const bytes = (s: string) => new TextEncoder().encode(s).length;
const placeholderLines = (template: string, placeholder: string) =>
  template.split('\n').filter(l => l.trim() === placeholder).length;

// The Worker has no YAML parser, so only what the expansion relies on is
// checked; the preview is how an admin catches a YAML mistake.
export function templateError(template: string): string | null {
  if (bytes(template) > MAX_BYTES) {
    return 'template must be at most 64 KiB';
  }
  for (const p of [PLACEHOLDERS.proxies, PLACEHOLDERS.rules]) {
    if (placeholderLines(template, p) !== 1) {
      return `template must have exactly one line holding only ${p}`;
    }
  }
  return null;
}

// Rules become JSON strings in the YAML, so they cannot inject structure
// whatever they hold; these checks only catch obvious mistakes.
export function rulesError(rules: string): string | null {
  if (bytes(rules) > MAX_BYTES) {
    return 'rules must be at most 64 KiB';
  }
  const lines = rules.split('\n').map(l => l.trim());
  if (lines.filter(l => l !== '').length > MAX_RULES) {
    return `at most ${MAX_RULES} rules`;
  }
  for (const [i, line] of lines.entries()) {
    if (line === '') continue;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(line)) {
      return `line ${i + 1}: control characters are not allowed`;
    }
    if (line.split(',').length < 3) {
      return `line ${i + 1}: a rule is TYPE,value,target`;
    }
  }
  return null;
}

// Renders the caller's own subscription with the given template or rules.
async function preview(
  c: Context<AppEnv>,
  change: {template?: string; rules?: string[]},
) {
  const user = c.get('user');
  const [parts, uuid] = await Promise.all([
    loadSubscription(c.env.DB, user.role),
    c.env.DB.prepare('SELECT uuid FROM proxy_users WHERE user_id = ?')
      .bind(user.id)
      .first<string>('uuid'),
  ]);
  const yaml = renderMihomo(
    change.template ?? parts.template,
    parts.nodes,
    uuid ?? PREVIEW_UUID,
    change.rules ?? parts.rules,
  );
  return c.json({yaml});
}

async function storedValue(db: D1Database, key: string) {
  return db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first<string>('value');
}

function saveStmts(
  c: Context<AppEnv>,
  key: string,
  value: string | null,
  action: string,
  before: string | null,
) {
  const db = c.env.DB;
  const write =
    value === null
      ? db.prepare('DELETE FROM settings WHERE key = ?').bind(key)
      : db
          .prepare(
            `INSERT INTO settings (key, value) VALUES (?, ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          )
          .bind(key, value);
  // The full text before and after, so a bad edit can be undone from the
  // audit log (§6.5).
  return [
    write,
    auditStmt(db, c.get('user').id, action, key, {before, after: value}),
  ];
}

// ─── Template: admins only ───────────────────────────────────────────────────

export const template = new Hono<AppEnv>();
template.use('*', authMiddleware, requireRole('admin'));

template.get('/', async c => {
  const parts = await loadSubscription(c.env.DB, 'user');
  return c.json({
    template: parts.template,
    is_default: parts.isDefaultTemplate,
  });
});

template.put('/', async c => {
  const text = await bodyString(c, 'template');
  if (text === null) {
    return c.json({error: 'template must be a string'}, 400);
  }
  const error = templateError(text);
  if (error) {
    return c.json({error}, 400);
  }
  const before = await storedValue(c.env.DB, 'mihomo_template');
  await c.env.DB.batch(
    saveStmts(c, 'mihomo_template', text, 'mihomo.template', before),
  );
  return c.json({ok: true});
});

// Back to the bundled template.
template.delete('/', async c => {
  const before = await storedValue(c.env.DB, 'mihomo_template');
  if (before !== null) {
    await c.env.DB.batch(
      saveStmts(c, 'mihomo_template', null, 'mihomo.template.reset', before),
    );
  }
  return c.json({ok: true});
});

template.post('/preview', async c => {
  const text = await bodyString(c, 'template');
  if (text === null) {
    return c.json({error: 'template must be a string'}, 400);
  }
  const error = templateError(text);
  if (error) {
    return c.json({error}, 400);
  }
  return preview(c, {template: text});
});

// ─── Rules: mods and admins ──────────────────────────────────────────────────

export const rules = new Hono<AppEnv>();
rules.use('*', authMiddleware, requireRole('mod', 'admin'));

rules.get('/', async c => {
  return c.json({rules: (await storedValue(c.env.DB, 'mihomo_rules')) ?? ''});
});

rules.put('/', async c => {
  const text = await bodyString(c, 'rules');
  if (text === null) {
    return c.json({error: 'rules must be a string'}, 400);
  }
  const error = rulesError(text);
  if (error) {
    return c.json({error}, 400);
  }
  const before = await storedValue(c.env.DB, 'mihomo_rules');
  await c.env.DB.batch(
    saveStmts(c, 'mihomo_rules', text, 'mihomo.rules', before),
  );
  return c.json({ok: true});
});

rules.post('/preview', async c => {
  const text = await bodyString(c, 'rules');
  if (text === null) {
    return c.json({error: 'rules must be a string'}, 400);
  }
  const error = rulesError(text);
  if (error) {
    return c.json({error}, 400);
  }
  return preview(c, {rules: parseRules(text)});
});
