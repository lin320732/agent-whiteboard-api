import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { FILES_SCHEMA, rewriteHtmlForCn } from '../src/files.js';
import { FILE_ALIAS_SLUG_RE, parsePublicAliasPath } from '../src/public-file-path.js';
import { fixture } from './helpers.mjs';

const REPORT_HTML_CSP = "default-src 'none'; base-uri 'none'; sandbox allow-scripts allow-forms allow-popups allow-downloads allow-popups-to-escape-sandbox; script-src 'unsafe-inline' 'unsafe-eval' https: blob:; style-src 'unsafe-inline' https:; img-src * data: blob:; font-src * data:; media-src * data: blob:; connect-src https:; frame-src https:;";
const SANDBOX_KEYWORDS = ['allow-scripts', 'allow-forms', 'allow-popups', 'allow-downloads', 'allow-popups-to-escape-sandbox'];
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
// 报告页现在会追加「图墙 · 足迹」入口；本文件关注别名解析本身，比较正文时先去掉这个固定块。
const withoutWallEntry = html => String(html).replace(/<details data-wall-entry[\s\S]*?<\/details>/, '');

// 新库 schema 可以比历史迁移多列（0025 给 file_aliases 加了密码列），其余 DDL 必须原样存在。
function schemaIncludes(schemaSql, statement) {
  if (schemaSql.includes(statement)) return true;
  const table = /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\w+)\s*\(([\s\S]*)\)\s*;$/i.exec(statement);
  if (!table) return false;
  const target = new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${table[1]}\\s*\\(([\\s\\S]*?)\\);`, 'i').exec(schemaSql);
  if (!target) return false;
  const columns = inner => new Set([...inner.matchAll(/(?:^|,)\s*(\w+)\s+/g)].map(match => match[1]));
  const wanted = columns(table[2]);
  const found = columns(target[1]);
  return [...wanted].every(name => found.has(name));
}

async function createHuman(f, username, role) {
  const created = await f.request('POST', '/api/admin/users', { username, name: username, role }, f.admin);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const login = await f.request('POST', '/api/auth/login', { username, password: created.data.password });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  return {
    ...created.data,
    session: { Cookie: login.cookie.split(';')[0], Origin: 'https://board.test' },
    bearer: created.data.muse_token ? { Authorization: `Bearer ${created.data.muse_token}` } : null,
  };
}

test('parsePublicAliasPath and FILE_ALIAS_SLUG_RE enforce strict allowlisted slugs', () => {
  assert.equal(FILE_ALIAS_SLUG_RE.test('hengdian'), true);
  assert.equal(FILE_ALIAS_SLUG_RE.test('a'), true);
  assert.equal(FILE_ALIAS_SLUG_RE.test('trip_2026-v1'), true);
  assert.equal(FILE_ALIAS_SLUG_RE.test('a'.repeat(64)), true);
  assert.equal(FILE_ALIAS_SLUG_RE.test('a'.repeat(65)), false);
  assert.equal(FILE_ALIAS_SLUG_RE.test('Hengdian'), false);
  assert.equal(FILE_ALIAS_SLUG_RE.test('-leading'), false);
  assert.equal(FILE_ALIAS_SLUG_RE.test('_leading'), false);
  assert.equal(FILE_ALIAS_SLUG_RE.test('has.dot'), false);

  assert.deepEqual(parsePublicAliasPath('/s/hengdian'), { slug: 'hengdian', invalid: false, invalidEncoding: false });
  assert.deepEqual(parsePublicAliasPath('/s/hengdian/'), { slug: 'hengdian', invalid: false, invalidEncoding: false });
  assert.equal(parsePublicAliasPath('/s'), null);
  assert.equal(parsePublicAliasPath('/s/'), null);
  assert.equal(parsePublicAliasPath('/s/hengdian//'), null);
  assert.equal(parsePublicAliasPath('/s/hengdian/extra'), null);
  assert.equal(parsePublicAliasPath('/api/file-aliases/hengdian'), null);
  assert.deepEqual(parsePublicAliasPath('/s/UPPER'), { slug: null, invalid: true, invalidEncoding: false });
  assert.deepEqual(parsePublicAliasPath('/s/a%2Fb'), { slug: null, invalid: true, invalidEncoding: false });
  assert.deepEqual(parsePublicAliasPath('/s/%E0%A4%A'), { slug: null, invalid: true, invalidEncoding: true });
});

test('migration 0024-file-aliases.sql is repeatable, D1 line-compatible, and matches schema.sql and FILES_SCHEMA', async () => {
  const f = await fixture();
  const migrationSql = readFileSync(new URL('../migrations/0024-file-aliases.sql', import.meta.url), 'utf8');
  const schemaSql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

  const statements = migrationSql
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('--'));
  assert.ok(statements.length >= 2, 'migration should contain single-line DDL statements');
  for (const stmt of statements) {
    assert.ok(stmt.endsWith(';'), `DDL line must end with semicolon: ${stmt}`);
    assert.match(stmt, /^CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\s+/i);
    assert.ok(!/hengdian/i.test(stmt), 'migration must not hardcode personal business rows');
    // 0025 给 file_aliases 追加了密码列，所以新库建表语句是 0024 的超集而不再逐字节相同。
    assert.ok(schemaIncludes(schemaSql, stmt), `schema.sql must contain: ${stmt}`);
    assert.ok(schemaIncludes(FILES_SCHEMA, stmt), `FILES_SCHEMA must contain: ${stmt}`);
  }

  // Repeatable execution on live SQLite DB
  f.DB.sqlite.exec(migrationSql);
  f.DB.sqlite.exec(migrationSql);

  // Also test standalone additive migration over 0013-stored-files.sql twice
  const standalone = new DatabaseSync(':memory:');
  standalone.exec(readFileSync(new URL('../migrations/0013-stored-files.sql', import.meta.url), 'utf8'));
  standalone.exec(migrationSql);
  standalone.exec(migrationSql);
  const cols = standalone.prepare('PRAGMA table_info(file_aliases)').all().map(c => c.name);
  assert.deepEqual(cols, [
    'slug', 'file_id', 'filename_prefix', 'filename_suffix',
    'task_id', 'scope', 'rewrite_for_cn', 'created_by', 'created_at', 'updated_at',
  ]);
  const indexes = [
    ...standalone.prepare('PRAGMA index_list(file_aliases)').all(),
    ...standalone.prepare('PRAGMA index_list(stored_files)').all(),
  ].map(i => i.name);
  assert.ok(indexes.includes('file_aliases_updated'));
  assert.ok(indexes.includes('stored_files_created'));

  // Cold schemaReady detects missing file_aliases table and stored_files_created index and repairs them
  const sqlite = f.DB.sqlite;
  const coldDb = {
    sqlite,
    exec: async sql => sqlite.exec(sql),
    batch(stmts) {
      sqlite.exec('BEGIN');
      try { const res = stmts.map(s => s.execute()); sqlite.exec('COMMIT'); return res; }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
    prepare(sql) {
      let args = [];
      return {
        execute() {
          const s = sqlite.prepare(sql);
          if (s.columns().length) return { results: s.all(...args) };
          const r = s.run(...args);
          return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
        },
        bind(...v) { args = v; return this; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
      };
    },
  };
  sqlite.exec('DROP TABLE file_aliases; DROP INDEX stored_files_created;');
  const repairRes = await worker.fetch(new Request('https://board.test/s/missing-after-repair'), {
    DB: coldDb,
    FILES: f.FILES,
    BOARD_ORIGIN: 'https://board.test',
  }, {});
  assert.equal(repairRes.status, 404);
  assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='file_aliases'").get());
  assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='stored_files_created'").get());

  // Missing DB or R2 on /s/:slug fails closed with 503 no-store
  const noR2 = await worker.fetch(new Request('https://board.test/s/demo'), { ...f.env, FILES: null }, {});
  assert.equal(noR2.status, 503);
  assert.equal(noR2.headers.get('Cache-Control'), 'no-store');
  const noDb = await worker.fetch(new Request('https://board.test/s/demo'), { ...f.env, DB: null }, {});
  assert.equal(noDb.status, 503);
  assert.equal(noDb.headers.get('Cache-Control'), 'no-store');
});

test('migration 0025 adds alias password columns, fresh schema matches, and the ALTER migration is one-shot', async () => {
  const f = await fixture();
  const migrationSql = readFileSync(new URL('../migrations/0025-file-alias-password.sql', import.meta.url), 'utf8');
  const schemaSql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const passwordColumns = ['password_hash', 'password_salt', 'password_iterations', 'password_updated_at'];

  const statements = migrationSql
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('--'));
  assert.deepEqual(statements.map(stmt => stmt.replace(/^ALTER TABLE file_aliases ADD COLUMN /, '').split(' ')[0]), passwordColumns);
  for (const stmt of statements) {
    assert.ok(stmt.endsWith(';'), `DDL line must end with semicolon: ${stmt}`);
    assert.match(stmt, /^ALTER\s+TABLE\s+file_aliases\s+ADD\s+COLUMN\s+\w+\s+(?:TEXT|INTEGER)\s+NOT NULL DEFAULT\s+(?:''|0);$/i);
    assert.ok(!/hengdian/i.test(stmt), 'migration must not hardcode personal business rows');
  }

  // 新库：schema.sql 与 FILES_SCHEMA 直接带密码列，默认值与 0025 一致
  for (const schema of [schemaSql, FILES_SCHEMA]) {
    for (const column of passwordColumns) assert.ok(schema.includes(column), `schema must declare ${column}`);
  }
  const fresh = f.DB.sqlite.prepare('PRAGMA table_info(file_aliases)').all();
  for (const column of passwordColumns) {
    const info = fresh.find(entry => entry.name === column);
    assert.ok(info, `fresh fixture must have ${column}`);
    assert.equal(info.notnull, 1, `${column} NOT NULL`);
    assert.equal(info.dflt_value, column === 'password_iterations' ? '0' : "''", `${column} default`);
  }

  // 旧库：0013 → 0024 → 0025 后列与默认值到位，重复执行只会报 duplicate column name
  const standalone = new DatabaseSync(':memory:');
  standalone.exec(readFileSync(new URL('../migrations/0013-stored-files.sql', import.meta.url), 'utf8'));
  standalone.exec(readFileSync(new URL('../migrations/0024-file-aliases.sql', import.meta.url), 'utf8'));
  standalone.exec(migrationSql);
  assert.deepEqual(standalone.prepare('PRAGMA table_info(file_aliases)').all().map(column => column.name), [
    'slug', 'file_id', 'filename_prefix', 'filename_suffix', 'task_id', 'scope',
    'rewrite_for_cn', 'created_by', 'created_at', 'updated_at', ...passwordColumns,
  ]);
  assert.throws(() => standalone.exec(migrationSql), /duplicate column name/i);
});

test('file-aliases admin API enforces strict RBAC, Origin checks, CRUD, and input validation', async () => {
  const f = await fixture();
  const viewer = await createHuman(f, 'viewer1', 'viewer');
  const publisher = await createHuman(f, 'pub1', 'publisher');
  // Create a second admin via DB? No, check owner bearer (muse_token) from bootstrap/publisher
  const admin2 = await createHuman(f, 'admin2', 'admin');

  const sampleFile = await f.request('POST', '/api/files', {
    filename: 'sample-guide-v1.html',
    html: '<html><body>v1</body></html>',
  }, f.worker.auth);
  assert.equal(sampleFile.status, 201);

  const payload = { slug: 'demo', filename_prefix: 'sample-guide-', filename_suffix: '.html' };

  // 1. Unauthenticated -> 401
  assert.equal((await f.request('GET', '/api/file-aliases')).status, 401);
  assert.equal((await f.request('POST', '/api/file-aliases', payload)).status, 401);
  assert.equal((await f.request('PUT', '/api/file-aliases/demo', payload)).status, 401);
  assert.equal((await f.request('DELETE', '/api/file-aliases/demo')).status, 401);

  // 2. Non-admin principals (agent, viewer, publisher session, publisher bearer, admin bearer, legacy key) -> 403
  const forbiddenAuths = [
    ['agent', f.worker.auth],
    ['viewer session', viewer.session],
    ['publisher session', publisher.session],
    ['publisher bearer', publisher.bearer],
    ['admin bearer', admin2.bearer],
    ['legacy key', { Authorization: 'Bearer test-legacy' }],
  ];
  for (const [label, auth] of forbiddenAuths) {
    assert.equal((await f.request('GET', '/api/file-aliases', undefined, auth)).status, 403, `${label} GET`);
    assert.equal((await f.request('POST', '/api/file-aliases', payload, auth)).status, 403, `${label} POST`);
    assert.equal((await f.request('PUT', '/api/file-aliases/demo', payload, auth)).status, 403, `${label} PUT`);
    assert.equal((await f.request('DELETE', '/api/file-aliases/demo', undefined, auth)).status, 403, `${label} DELETE`);
  }

  // 3. Admin session with wrong/missing Origin -> 403 on mutations, allowed on GET
  const badOriginAdmin = { Cookie: f.admin.Cookie, Origin: 'https://evil.example' };
  const noOriginAdmin = { Cookie: f.admin.Cookie };
  assert.equal((await f.request('GET', '/api/file-aliases', undefined, noOriginAdmin)).status, 200);
  assert.equal((await f.request('POST', '/api/file-aliases', payload, badOriginAdmin)).status, 403);
  assert.equal((await f.request('POST', '/api/file-aliases', payload, noOriginAdmin)).status, 403);
  assert.equal((await f.request('PUT', '/api/file-aliases/demo', payload, badOriginAdmin)).status, 403);
  assert.equal((await f.request('DELETE', '/api/file-aliases/demo', undefined, badOriginAdmin)).status, 403);

  // 4. Validation errors (anti-wildcard, invalid slug, invalid file_id, bad patterns)
  for (const [label, body, expectedStatus] of [
    ['empty rule', { slug: 'empty' }, 400],
    ['whitespace prefix without file_id', { slug: 'ws', filename_prefix: '   ' }, 400],
    ['uppercase slug', { slug: 'BadSlug', filename_prefix: 'a' }, 400],
    ['leading dash slug', { slug: '-bad', filename_prefix: 'a' }, 400],
    ['bad file_id format', { slug: 'badfid', file_id: 'not-a-file-id' }, 400],
    ['nonexistent file_id', { slug: 'missingfid', file_id: 'f_1234567890abcdef12345678' }, 404],
    ['slash in prefix', { slug: 'slash', filename_prefix: 'a/b' }, 400],
    ['backslash in suffix', { slug: 'bslash', filename_prefix: 'a', filename_suffix: 'a\\b' }, 400],
    ['control char in prefix', { slug: 'ctrl', filename_prefix: 'a\nb' }, 400],
    ['overlong suffix', { slug: 'longsuf', filename_prefix: 'a', filename_suffix: 'x'.repeat(41) }, 400],
    ['invalid task_id', { slug: 'badtask', filename_prefix: 'a', task_id: -3 }, 400],
    ['invalid scope', { slug: 'badscope', filename_prefix: 'a', scope: 'Bad Scope!' }, 400],
    ['invalid rewrite_for_cn', { slug: 'badcn', filename_prefix: 'a', rewrite_for_cn: 'yes' }, 400],
  ]) {
    const res = await f.request('POST', '/api/file-aliases', body, f.admin);
    assert.equal(res.status, expectedStatus, `${label}: ${JSON.stringify(res.data)}`);
  }

  // PUT body slug mismatch -> 400
  const mismatch = await f.request('PUT', '/api/file-aliases/demo', { slug: 'other', filename_prefix: 'sample-' }, f.admin);
  assert.equal(mismatch.status, 400);

  // 5. Full CRUD lifecycle
  const created = await f.request('POST', '/api/file-aliases', payload, f.admin);
  assert.equal(created.status, 201);
  assert.equal(created.data.alias.slug, 'demo');
  assert.equal(created.data.alias.path, '/s/demo');
  assert.equal(created.data.alias.url, 'https://board.test/s/demo');
  assert.equal(created.data.alias.rewrite_for_cn, true);
  assert.equal(created.data.alias.resolved_file.id, sampleFile.data.id);
  assert.equal(created.data.alias.resolved_file.filename, 'sample-guide-v1.html');

  // POST upsert existing -> 200
  const upserted = await f.request('POST', '/api/file-aliases', {
    ...payload,
    rewrite_for_cn: false,
  }, f.admin);
  assert.equal(upserted.status, 200);
  assert.equal(upserted.data.alias.rewrite_for_cn, false);
  assert.equal(upserted.data.alias.created_at, created.data.alias.created_at);

  // PUT create second alias -> 201, then update -> 200
  const putNew = await f.request('PUT', '/api/file-aliases/pinned', {
    file_id: sampleFile.data.id,
    rewrite_for_cn: 1,
  }, f.admin);
  assert.equal(putNew.status, 201);
  assert.equal(putNew.data.alias.file_id, sampleFile.data.id);
  assert.equal(putNew.data.alias.rewrite_for_cn, true);

  // GET single & 404
  const one = await f.request('GET', '/api/file-aliases/demo', undefined, f.admin);
  assert.equal(one.status, 200);
  assert.equal(one.data.alias.slug, 'demo');
  assert.equal((await f.request('GET', '/api/file-aliases/no-such-slug', undefined, f.admin)).status, 404);

  // GET list ordered by updated_at DESC, slug ASC
  const list = await f.request('GET', '/api/file-aliases', undefined, f.admin);
  assert.equal(list.status, 200);
  assert.equal(list.data.aliases.length, 2);
  assert.deepEqual(list.data.aliases.map(a => a.slug).sort(), ['demo', 'pinned']);

  // DELETE & 404 on repeat
  const del = await f.request('DELETE', '/api/file-aliases/demo', undefined, f.admin);
  assert.equal(del.status, 200);
  assert.deepEqual(del.data, { ok: true, deleted: 'demo' });
  assert.equal((await f.request('DELETE', '/api/file-aliases/demo', undefined, f.admin)).status, 404);
});

test('public /s/:slug handles allowlist 404, 405, anonymous read with ALLOW_PUBLIC_READ=false, and ignores ?format=json', async () => {
  const f = await fixture();
  f.env.ALLOW_PUBLIC_READ = 'false';

  const uploaded = await f.request('POST', '/api/files', {
    filename: 'public-note-v1.html',
    html: '<!DOCTYPE html><html><body><h1>Public Note</h1></body></html>',
  }, f.worker.auth);
  assert.equal(uploaded.status, 201);
  const created = await f.request('POST', '/api/file-aliases', {
    slug: 'note',
    filename_prefix: 'public-note-',
    filename_suffix: '.html',
  }, f.admin);
  assert.equal(created.status, 201);

  // Invalid / unregistered paths -> 404 no-store
  for (const badPath of ['/s', '/s/', '/s/unregistered', '/s/UPPER', '/s/note/extra', '/s/note//', '/s/%E0%A4%A']) {
    const res = await worker.fetch(new Request(`https://board.test${badPath}`, {
      headers: { 'X-Whiteboard-Require-Auth': '1' },
    }), f.env, {});
    assert.equal(res.status, 404, badPath);
    assert.equal(res.headers.get('Cache-Control'), 'no-store', badPath);
  }

  // Non-GET/HEAD -> 405 no-store
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await worker.fetch(new Request('https://board.test/s/note', { method }), f.env, {});
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('Cache-Control'), 'no-store', method);
  }

  // Anonymous GET works even with ALLOW_PUBLIC_READ=false & X-Whiteboard-Require-Auth=1, and ignores ?format=json
  const visitsBefore = f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_visits').get().n;
  const res = await worker.fetch(new Request('https://board.test/s/note/?format=json', {
    headers: { 'X-Whiteboard-Require-Auth': '1', ...f.worker.auth },
  }), f.env, {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('Cache-Control'), 'no-cache');
  assert.equal(res.headers.get('Content-Security-Policy'), REPORT_HTML_CSP);
  const sandboxKeywords = /sandbox ([^;]*);/.exec(res.headers.get('Content-Security-Policy'))[1].trim().split(/\s+/);
  for (const keyword of SANDBOX_KEYWORDS) {
    assert.ok(sandboxKeywords.includes(keyword), `sandbox must keep ${keyword}`);
  }
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(await res.text(), /Public Note/);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_visits').get().n, visitsBefore);

  // ?download=1 switches disposition to attachment
  const dlRes = await worker.fetch(new Request('https://board.test/s/note?download=1'), f.env, {});
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('Content-Disposition'), /^attachment;/);
});

test('latest version resolution handles v18->v19 across/same timestamps, LIKE escaping, overlap, scope/task_id, and pinned file_id', async () => {
  const f = await fixture();

  const upload = async (filename, bodyText, extra = {}) => {
    const field = filename.endsWith('.html') ? { html: bodyText } : { content: bodyText };
    const res = await f.request('POST', '/api/files', { filename, ...field, ...extra }, f.worker.auth);
    assert.equal(res.status, 201, `${filename}: ${JSON.stringify(res.data)}`);
    return res.data;
  };

  // Upload v18, noise files (dirty prefix, .html.bak, .txt, wrong case, different task/scope)
  const v18 = await upload('enjoy-ai-2026-hengdian-trip-final-guide-v18.html', '<h1>V18</h1>', { scope: 'standalone', task_id: 1 });
  await upload('dirty-enjoy-ai-2026-hengdian-trip-final-guide-v99.html', '<h1>DIRTY</h1>', { scope: 'standalone', task_id: 1 });
  const bakPlaceholder = await upload('enjoy-ai-2026-hengdian-trip-final-guide-v99-bak.txt', 'BAK', { scope: 'standalone', task_id: 1 });
  f.DB.sqlite.prepare('UPDATE stored_files SET filename=?, created_at=? WHERE id=?').run(
    'enjoy-ai-2026-hengdian-trip-final-guide-v99.html.bak',
    '2099-01-01T00:00:00.000Z',
    bakPlaceholder.id,
  );
  await upload('enjoy-ai-2026-hengdian-trip-final-guide-v99.txt', 'TXT', { scope: 'standalone', task_id: 1 });
  await upload('ENJOY-AI-2026-hengdian-trip-final-guide-v99.html', '<h1>UPPER</h1>', { scope: 'standalone', task_id: 1 });
  await upload('enjoy-ai-2026-hengdian-trip-final-guide-v98.html', '<h1>WRONG-SCOPE</h1>', { scope: 'media', task_id: 1 });
  await upload('enjoy-ai-2026-hengdian-trip-final-guide-v97.html', '<h1>WRONG-TASK</h1>', { scope: 'standalone', task_id: 2 });

  const createAlias = await f.request('POST', '/api/file-aliases', {
    slug: 'hengdian',
    filename_prefix: 'enjoy-ai-2026-hengdian-trip-final-guide-',
    filename_suffix: '.html',
    task_id: 1,
    scope: 'standalone',
  }, f.admin);
  assert.equal(createAlias.status, 201);

  // Resolves to v18
  let res = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {});
  assert.equal(res.status, 200);
  assert.equal(withoutWallEntry(await res.text()), '<h1>V18</h1>');

  const v18Html = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {}).then(r => r.text());
  assert.match(v18Html, /<a href="\/s\/hengdian\/wall" target="_blank" rel="noopener"/);
  assert.match(v18Html, /图墙 · 足迹/);

  // Upload v19 and force identical created_at timestamp as v18 to verify rowid DESC ordering
  const v19 = await upload('enjoy-ai-2026-hengdian-trip-final-guide-v19.html', '<h1>V19</h1>', { scope: 'standalone', task_id: 1 });
  f.DB.sqlite.prepare('UPDATE stored_files SET created_at=? WHERE id=?').run(v18.created_at, v19.id);

  res = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {});
  assert.equal(res.status, 200);
  assert.equal(withoutWallEntry(await res.text()), '<h1>V19</h1>');
  assert.ok(res.headers.get('ETag').includes(v19.id));

  // Upload v20 with a later timestamp
  const v20 = await upload('enjoy-ai-2026-hengdian-trip-final-guide-v20.html', '<h1>V20</h1>', { scope: 'standalone', task_id: 1 });
  f.DB.sqlite.prepare('UPDATE stored_files SET created_at=? WHERE id=?').run('2099-01-01T00:00:00.000Z', v20.id);
  res = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {});
  assert.equal(withoutWallEntry(await res.text()), '<h1>V20</h1>');

  // LIKE wildcard escaping (_ and %) + prefix/suffix overlap rejection
  const wildOverlap = await upload('a_b_c.html', '<h1>OVERLAP</h1>');
  const wildWrong = await upload('aXbZ_c.html', '<h1>WILDCARD-MATCH</h1>');
  const wildExact = await upload('a_b__c.html', '<h1>EXACT-WILD</h1>');
  assert.ok(wildOverlap.id && wildWrong.id && wildExact.id);
  const wildAlias = await f.request('POST', '/api/file-aliases', {
    slug: 'wild',
    filename_prefix: 'a_b_',
    filename_suffix: '_c.html',
  }, f.admin);
  assert.equal(wildAlias.status, 201);
  // Force wildOverlap and wildWrong to have newer timestamps so only exact non-overlapping match wins
  f.DB.sqlite.prepare('UPDATE stored_files SET created_at=? WHERE id IN (?, ?)').run('2099-12-31T00:00:00.000Z', wildOverlap.id, wildWrong.id);
  const wildRes = await worker.fetch(new Request('https://board.test/s/wild'), f.env, {});
  assert.equal(wildRes.status, 200);
  assert.equal(withoutWallEntry(await wildRes.text()), '<h1>EXACT-WILD</h1>');

  // Also test % character escaping in prefix directly in DB (sanitizeFilename strips % on upload, so test LIKE guard against literal % in DB)
  const pctRow = await upload('pct-placeholder.html', '<h1>PCT-BASE</h1>');
  const pctWrong = await upload('p123-other.html', '<h1>PCT-WRONG</h1>');
  f.DB.sqlite.prepare('UPDATE stored_files SET filename=? WHERE id=?').run('p%1-real.html', pctRow.id);
  f.DB.sqlite.prepare('UPDATE stored_files SET created_at=? WHERE id=?').run('2099-12-31T00:00:00.000Z', pctWrong.id);
  const pctAlias = await f.request('POST', '/api/file-aliases', {
    slug: 'pct',
    filename_prefix: 'p%1-',
    filename_suffix: '.html',
  }, f.admin);
  assert.equal(pctAlias.status, 201);
  const pctRes = await worker.fetch(new Request('https://board.test/s/pct'), f.env, {});
  assert.equal(pctRes.status, 200);
  assert.equal(withoutWallEntry(await pctRes.text()), '<h1>PCT-BASE</h1>');

  // Pinning file_id overrides dynamic prefix matching
  const pinRes = await f.request('PUT', '/api/file-aliases/hengdian', {
    file_id: v18.id,
    filename_prefix: 'enjoy-ai-2026-hengdian-trip-final-guide-',
    filename_suffix: '.html',
    task_id: 1,
    scope: 'standalone',
  }, f.admin);
  assert.equal(pinRes.status, 200);
  res = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {});
  assert.equal(withoutWallEntry(await res.text()), '<h1>V18</h1>');

  // Deleting pinned file returns 404 (no silent fallback to v20)
  assert.equal((await f.request('DELETE', `/api/files/${v18.id}`, undefined, f.admin)).status, 200);
  const deletedPinRes = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {});
  assert.equal(deletedPinRes.status, 404);
  assert.equal(deletedPinRes.headers.get('Cache-Control'), 'no-store');

  // Clearing file_id restores automatic prefix resolution to latest (v20)
  const unpinRes = await f.request('PUT', '/api/file-aliases/hengdian', {
    file_id: null,
    filename_prefix: 'enjoy-ai-2026-hengdian-trip-final-guide-',
    filename_suffix: '.html',
    task_id: 1,
    scope: 'standalone',
  }, f.admin);
  assert.equal(unpinRes.status, 200);
  res = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {});
  assert.equal(res.status, 200);
  assert.equal(withoutWallEntry(await res.text()), '<h1>V20</h1>');
});

test('rewriteHtmlForCn rewrites workers.dev and PUBLIC_API_ORIGIN file links and removes Google Fonts without harming other tags', () => {
  const sampleHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <link rel="icon" href="/favicon.ico">
  <link rel="canonical" href="https://example.com/?ref=fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="dns-prefetch" href="//fonts.googleapis.com">
  <link
    href='http://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;700&display=swap'
    rel='stylesheet'
  />
  <link rel=stylesheet href=https://fonts.googleapis.com/css?family=Roboto/>
  <link rel="stylesheet" href="https://cdn.example.com/safe.css">
  <style>
    @import url("https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;700&display=swap");
    @import 'https://fonts.gstatic.com/s/test.css' screen;
    @import url("https://cdn.example.com/keep.css");
    .hero { background-image: url("https://agent-whiteboard-api.penzibdc.workers.dev/api/files/f_1111111111111111/hero.png"); }
  </style>
</head>
<body>
  <a class="dl" href="https://agent-whiteboard-api.penzibdc.workers.dev/api/files/f_aaaaaaaaaaaaaaaa/handbook.pdf">手册 PDF</a>
  <a class="dl" href="HTTPS://AGENT-WHITEBOARD-API.PENZIBDC.WORKERS.DEV/api/files/f_bbbbbbbbbbbbbbbb/map.pdf">地图 PDF</a>
  <a class="dl" href="https://custom-api.example.test/api/files/f_cccccccccccccccc/schedule.pdf">日程 PDF</a>
  <a href="https://agent-whiteboard-api.penzibdc.workers.dev/api/tasks">任务接口不改写</a>
  <script>
    const pdfUrl = "https://agent-whiteboard-api.penzibdc.workers.dev/api/files/f_dddddddddddddddd/inline.pdf";
    const keepStr = "<link rel='stylesheet' href='https://fonts.googleapis.com/css2?family=Inter'>";
  </script>
</body>
</html>`;

  const rewritten = rewriteHtmlForCn(sampleHtml, { PUBLIC_API_ORIGIN: 'https://custom-api.example.test/' });

  // R2 file links rewritten in attributes, CSS url(), inline script, and custom PUBLIC_API_ORIGIN
  assert.match(rewritten, /href="\/api\/files\/f_aaaaaaaaaaaaaaaa\/handbook\.pdf"/);
  assert.match(rewritten, /href="\/api\/files\/f_bbbbbbbbbbbbbbbb\/map\.pdf"/);
  assert.match(rewritten, /href="\/api\/files\/f_cccccccccccccccc\/schedule\.pdf"/);
  assert.match(rewritten, /url\("\/api\/files\/f_1111111111111111\/hero\.png"\)/);
  assert.match(rewritten, /const pdfUrl = "\/api\/files\/f_dddddddddddddddd\/inline\.pdf";/);
  assert.doesNotMatch(rewritten, /workers\.dev\/api\/files\//i);
  assert.doesNotMatch(rewritten, /custom-api\.example\.test\/api\/files\//i);

  // Non-/api/files/ URL untouched
  assert.match(rewritten, /href="https:\/\/agent-whiteboard-api\.penzibdc\.workers\.dev\/api\/tasks"/);

  // Google Fonts <link> and <style> @import removed from <head>
  const headHtml = rewritten.match(/<head>([\s\S]*?)<\/head>/i)[1];
  assert.doesNotMatch(headHtml, /href\s*=\s*["']?(?:https?:)?\/\/fonts\.(?:googleapis|gstatic)\.com/i);
  assert.doesNotMatch(headHtml, /fonts\.gstatic\.com/i);
  assert.doesNotMatch(headHtml, /@import[^;\n]*fonts\.(?:googleapis|gstatic)\.com/i);

  // Non-Google links, styles, and scripts preserved
  assert.match(rewritten, /<link rel="icon" href="\/favicon\.ico">/);
  assert.match(rewritten, /<link rel="canonical" href="https:\/\/example\.com\/\?ref=fonts\.googleapis\.com">/);
  assert.match(rewritten, /<link rel="stylesheet" href="https:\/\/cdn\.example\.com\/safe\.css">/);
  assert.match(rewritten, /@import url\("https:\/\/cdn\.example\.com\/keep\.css"\);/);
  assert.match(rewritten, /const keepStr = "<link rel='stylesheet' href='https:\/\/fonts\.googleapis\.com\/css2\?family=Inter'>";/);
});

test('rewriteHtmlForCn strips download flags from /api/files/ anchors and leaves every other byte alone', () => {
  const sampleHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>横店行程指南</title></head>
<body>
  <a class="dl" href="/api/files/f_aaaa/download-me.pdf" download>指南 PDF</a>
  <a class="dl" href="/api/files/f_bbbb/bb.pdf" download="活動章程.pdf">章程 PDF</a>
  <a class="dl" href="/api/files/f_cccc/cc.pdf?download=1" target="_blank" rel="noopener">通知 PDF</a>
  <a class="dl" href="/api/files/f_dddd/dd.pdf?download=true&amp;lang=zh" target="_blank">带其他参数</a>
  <a class="dl" href="https://agent-whiteboard-api.penzibdc.workers.dev/api/files/f_eeee/ee.pdf?download=1&amp;x=1">workers.dev 链接</a>
  <a class="dl" href="/api/files/f_ffff/%E6%B4%BB%E5%8B%95%E7%AB%A0%E7%A8%8B.pdf?download=1#page=2">编码文件名</a>
  <a class="dl" href="/api/files/f_gggg/gg.pdf?download=0">download=0 保留</a>
  <a href="https://example.com/file.pdf" download>其他站点下载不改</a>
  <a href="/api/tasks?download=1">非文件链接不改</a>
  <script>
    const legacy = '<a class="dl" href="/api/files/f_hhhh/hh.pdf?download=1" download>下载</a>';
  </script>
  <style>
    /* a[download] { color: red } */
  </style>
  <!-- <a class="dl" href="/api/files/f_iiii/ii.pdf?download=1" download>注释不改</a> -->
</body>
</html>`;

  const rewritten = rewriteHtmlForCn(sampleHtml);

  // download 属性（含 download="x"）与 ?download=1 / ?download=true 只从 /api/files/ 链接移除，
  // 其余属性、参数与目标标签保持原样
  assert.match(rewritten, /<a class="dl" href="\/api\/files\/f_aaaa\/download-me\.pdf">指南 PDF<\/a>/);
  assert.match(rewritten, /<a class="dl" href="\/api\/files\/f_bbbb\/bb\.pdf">章程 PDF<\/a>/);
  assert.match(rewritten, /<a class="dl" href="\/api\/files\/f_cccc\/cc\.pdf" target="_blank" rel="noopener">通知 PDF<\/a>/);
  assert.match(rewritten, /<a class="dl" href="\/api\/files\/f_dddd\/dd\.pdf\?lang=zh" target="_blank">带其他参数<\/a>/);
  assert.match(rewritten, /<a class="dl" href="\/api\/files\/f_eeee\/ee\.pdf\?x=1">workers\.dev 链接<\/a>/);
  assert.match(rewritten, /<a class="dl" href="\/api\/files\/f_ffff\/%E6%B4%BB%E5%8B%95%E7%AB%A0%E7%A8%8B\.pdf#page=2">编码文件名<\/a>/);

  // 非下载标志、非 /api/files/ 链接与外部站点一律不动
  assert.match(rewritten, /<a class="dl" href="\/api\/files\/f_gggg\/gg\.pdf\?download=0">download=0 保留<\/a>/);
  assert.match(rewritten, /<a href="https:\/\/example\.com\/file\.pdf" download>其他站点下载不改<\/a>/);
  assert.match(rewritten, /<a href="\/api\/tasks\?download=1">非文件链接不改<\/a>/);

  // <script>、<style> 与注释中的同名标记保持原样
  assert.match(rewritten, /const legacy = '<a class="dl" href="\/api\/files\/f_hhhh\/hh\.pdf\?download=1" download>下载<\/a>';/);
  assert.match(rewritten, /\/\* a\[download\] \{ color: red \} \*\//);
  assert.match(rewritten, /<!-- <a class="dl" href="\/api\/files\/f_iiii\/ii\.pdf\?download=1" download>注释不改<\/a> -->/);

  // 除目标锚点外文档结构不变，且重复改写幂等
  assert.match(rewritten, /^<!DOCTYPE html>\n<html lang="zh-CN">\n<head><meta charset="utf-8"><title>横店行程指南<\/title><\/head>\n<body>/);
  assert.ok(rewritten.endsWith('</body>\n</html>'));
  assert.equal(rewriteHtmlForCn(rewritten), rewritten);
});

test('alias HTML drops legacy download links and advertises the downloadable sandbox CSP', async () => {
  const f = await fixture();
  const reportHtml = `<!DOCTYPE html><html><head><title>v20</title></head><body>
<h1>横店指南 v20</h1>
<a class="dl" href="https://agent-whiteboard-api.penzibdc.workers.dev/api/files/f_17acf07e8a080070055737c59f8d915657c3/guide.pdf?download=1" download>指南 PDF</a>
<a class="dl" href="/api/files/f_a74cdc854b20d3a9818774abe5fc5674d860/charter.pdf" download="charter.pdf" target="_blank">章程 PDF</a>
</body></html>`;
  const upload = await f.request('POST', '/api/files', {
    filename: 'enjoy-ai-2026-hengdian-trip-final-guide-v20.html',
    html: reportHtml,
    scope: 'standalone',
    task_id: 1,
  }, f.worker.auth);
  assert.equal(upload.status, 201, JSON.stringify(upload.data));

  assert.equal((await f.request('POST', '/api/file-aliases', {
    slug: 'hengdian',
    filename_prefix: 'enjoy-ai-2026-hengdian-trip-final-guide-',
    filename_suffix: '.html',
    task_id: 1,
    scope: 'standalone',
  }, f.admin)).status, 201);

  const res = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-cache');
  const csp = res.headers.get('Content-Security-Policy');
  assert.equal(csp, REPORT_HTML_CSP);
  const sandboxKeywords = /sandbox ([^;]*);/.exec(csp)[1].trim().split(/\s+/);
  for (const keyword of SANDBOX_KEYWORDS) {
    assert.ok(sandboxKeywords.includes(keyword), `sandbox must keep ${keyword}`);
  }

  const body = await res.text();
  assert.doesNotMatch(body, /<a[^>]*\bdownload\b/i);
  assert.doesNotMatch(body, /download=(?:1|true)/i);
  assert.match(body, /<a class="dl" href="\/api\/files\/f_17acf07e8a080070055737c59f8d915657c3\/guide\.pdf">指南 PDF<\/a>/);
  assert.match(body, /<a class="dl" href="\/api\/files\/f_a74cdc854b20d3a9818774abe5fc5674d860\/charter\.pdf" target="_blank">章程 PDF<\/a>/);

  // 同内容重复请求 / HEAD / 304 复用同一 ETag
  const again = await worker.fetch(new Request('https://board.test/s/hengdian'), f.env, {});
  assert.equal(again.headers.get('ETag'), res.headers.get('ETag'));
  const head = await worker.fetch(new Request('https://board.test/s/hengdian', { method: 'HEAD' }), f.env, {});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('ETag'), res.headers.get('ETag'));
  const notModified = await worker.fetch(new Request('https://board.test/s/hengdian', {
    headers: { 'If-None-Match': res.headers.get('ETag') },
  }), f.env, {});
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get('ETag'), res.headers.get('ETag'));

  // ETag 已离开旧的 'alias-v1'/'cn1' 种子：同样的 ID 与 R2 httpEtag 不再得到旧值
  const row = f.DB.sqlite.prepare('SELECT id, r2_key FROM stored_files WHERE id=?').get(upload.data.id);
  const stored = f.FILES.store.get(row.r2_key);
  const legacySeed = ['alias-v1', row.id, stored.httpEtag, 'cn1', 'https://agent-whiteboard-api.penzibdc.workers.dev'].join('\0');
  const legacyEtag = `"s-${row.id}-${createHash('sha256').update(legacySeed).digest('hex').slice(0, 16)}"`;
  assert.notEqual(res.headers.get('ETag'), legacyEtag);
});

test('ETag, 304 head-only fast path, HEAD Content-Length, Range, rewrite toggle, and non-HTML passthrough', async () => {
  const f = await fixture();

  const rawHtml = `<!DOCTYPE html><html><head>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;700">
</head><body><h1>横店指南 V18</h1><a class="dl" href="https://agent-whiteboard-api.penzibdc.workers.dev/api/files/f_1234567890abcdef/a.pdf">下载</a></body></html>`;

  // Chinese filename ensures memory R2 httpEtag has non-ASCII, proving alias ETag stays pure ASCII
  const v18 = await f.request('POST', '/api/files', {
    filename: '横店指南-v18.html',
    html: rawHtml,
  }, f.worker.auth);
  assert.equal(v18.status, 201);

  assert.equal((await f.request('POST', '/api/file-aliases', {
    slug: 'cn-guide',
    filename_prefix: '横店指南-',
    filename_suffix: '.html',
    rewrite_for_cn: true,
  }, f.admin)).status, 201);

  // GET rewritten HTML
  const get1 = await worker.fetch(new Request('https://board.test/s/cn-guide'), f.env, {});
  assert.equal(get1.status, 200);
  assert.equal(get1.headers.get('Cache-Control'), 'no-cache');
  assert.equal(get1.headers.get('Accept-Ranges'), 'none');
  const etag1 = get1.headers.get('ETag');
  assert.ok(/^[\x20-\x7e]+$/.test(etag1), `ETag must be pure ASCII: ${etag1}`);
  assert.ok(etag1.includes(v18.data.id));
  const body1 = await get1.text();
  const body1Bytes = new TextEncoder().encode(body1).byteLength;
  assert.equal(Number(get1.headers.get('Content-Length')), body1Bytes);
  assert.doesNotMatch(body1, /fonts\.googleapis\.com/);
  assert.match(body1, /href="\/api\/files\/f_1234567890abcdef\/a\.pdf"/);

  // HEAD matches rewritten GET Content-Length exactly
  const head1 = await worker.fetch(new Request('https://board.test/s/cn-guide', { method: 'HEAD' }), f.env, {});
  assert.equal(head1.status, 200);
  assert.equal(head1.headers.get('Cache-Control'), 'no-cache');
  assert.equal(head1.headers.get('Accept-Ranges'), 'none');
  assert.equal(head1.headers.get('ETag'), etag1);
  assert.equal(Number(head1.headers.get('Content-Length')), body1Bytes);
  assert.equal(await head1.text(), '');

  // If-None-Match (exact and weak W/) returns 304 without reading R2 body (0 get calls)
  const getCallsBefore304 = f.FILES.stats.getCalls;
  const headCallsBefore304 = f.FILES.stats.headCalls;
  for (const inm of [etag1, `W/${etag1}`]) {
    const res304 = await worker.fetch(new Request('https://board.test/s/cn-guide', {
      headers: { 'If-None-Match': inm, Range: 'bytes=0-10' },
    }), f.env, {});
    assert.equal(res304.status, 304, inm);
    assert.equal(res304.headers.get('Cache-Control'), 'no-cache');
    assert.equal(res304.headers.get('ETag'), etag1);
    assert.equal(await res304.text(), '');
  }
  assert.equal(f.FILES.stats.getCalls, getCallsBefore304, '304 must not read R2 body');
  assert.equal(f.FILES.stats.headCalls, headCallsBefore304 + 2);

  // Toggling rewrite_for_cn=false changes ETag: CN 改写停止，但「图墙 · 足迹」入口仍然注入
  assert.equal((await f.request('PUT', '/api/file-aliases/cn-guide', {
    filename_prefix: '横店指南-',
    filename_suffix: '.html',
    rewrite_for_cn: false,
  }, f.admin)).status, 200);

  const getRaw = await worker.fetch(new Request('https://board.test/s/cn-guide', {
    headers: { 'If-None-Match': etag1 },
  }), f.env, {});
  assert.equal(getRaw.status, 200);
  const etagRaw = getRaw.headers.get('ETag');
  assert.notEqual(etagRaw, etag1);
  assert.equal(getRaw.headers.get('Accept-Ranges'), 'none');
  const rawServed = await getRaw.text();
  assert.match(rawServed, /data-wall-entry/);
  assert.match(rawServed, /<\/body><\/html>$/);
  assert.equal(withoutWallEntry(rawServed), rawHtml);
  const rawServedBytes = new TextEncoder().encode(rawServed).byteLength;

  // 注入后的正文与 R2 对象不同，HEAD 需要读一次正文才能给出准确 Content-Length
  const getsBeforeHead = f.FILES.stats.getCalls;
  const headRaw = await worker.fetch(new Request('https://board.test/s/cn-guide', { method: 'HEAD' }), f.env, {});
  assert.equal(headRaw.status, 200);
  assert.equal(Number(headRaw.headers.get('Content-Length')), rawServedBytes);
  assert.equal(headRaw.headers.get('Accept-Ranges'), 'none');
  assert.equal(f.FILES.stats.getCalls, getsBeforeHead + 1);

  // Upload v19 -> old ETag returns 200 with new v19 content
  const v19 = await f.request('POST', '/api/files', {
    filename: '横店指南-v19.html',
    html: '<!DOCTYPE html><html><body><h1>横店指南 V19</h1></body></html>',
  }, f.worker.auth);
  assert.equal(v19.status, 201);
  const getV19 = await worker.fetch(new Request('https://board.test/s/cn-guide', {
    headers: { 'If-None-Match': etagRaw },
  }), f.env, {});
  assert.equal(getV19.status, 200);
  assert.ok(getV19.headers.get('ETag').includes(v19.data.id));
  assert.match(await getV19.text(), /V19/);

  // Non-HTML file (PDF) with rewrite_for_cn=true is returned byte-for-byte with Range 206/416 support
  const pdfBytes = Buffer.from('%PDF-1.4\n%fake-pdf-content-0123456789\n%%EOF\n');
  const pdfUpload = await f.request('POST', '/api/files', {
    filename: 'guide-pack-v1.pdf',
    content_type: 'application/pdf',
    base64: pdfBytes.toString('base64'),
  }, f.worker.auth);
  assert.equal(pdfUpload.status, 201);
  assert.equal((await f.request('POST', '/api/file-aliases', {
    slug: 'guide-pdf',
    filename_prefix: 'guide-pack-',
    filename_suffix: '.pdf',
    rewrite_for_cn: true,
  }, f.admin)).status, 201);

  const pdfRes = await worker.fetch(new Request('https://board.test/s/guide-pdf'), f.env, {});
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('Content-Type'), 'application/pdf');
  assert.equal(pdfRes.headers.get('Cache-Control'), 'no-cache');
  assert.equal(pdfRes.headers.get('Accept-Ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await pdfRes.arrayBuffer()), pdfBytes);

  const rangeRes = await worker.fetch(new Request('https://board.test/s/guide-pdf', {
    headers: { Range: 'bytes=0-7' },
  }), f.env, {});
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('Cache-Control'), 'no-cache');
  assert.equal(rangeRes.headers.get('Content-Range'), `bytes 0-7/${pdfBytes.length}`);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), pdfBytes.subarray(0, 8));

  const badRange = await worker.fetch(new Request('https://board.test/s/guide-pdf', {
    headers: { Range: 'bytes=9999-10000' },
  }), f.env, {});
  assert.equal(badRange.status, 416);
  assert.equal(badRange.headers.get('Cache-Control'), 'no-store');

  // Regression: /api/files/:id/:filename keeps 0-D1-read fast path and immutable cache
  const origPrepare = f.DB.prepare.bind(f.DB);
  let dbCalls = 0;
  f.DB.prepare = sql => { dbCalls++; return origPrepare(sql); };
  try {
    const directRes = await worker.fetch(new Request(pdfUpload.data.url), f.env, {});
    assert.equal(directRes.status, 200);
    assert.equal(directRes.headers.get('Cache-Control'), IMMUTABLE_CACHE);
    assert.deepEqual(Buffer.from(await directRes.arrayBuffer()), pdfBytes);
    assert.equal(dbCalls, 0, '/api/files/:id/:filename fast path must still incur 0 D1 reads');
  } finally {
    f.DB.prepare = origPrepare;
  }
});
