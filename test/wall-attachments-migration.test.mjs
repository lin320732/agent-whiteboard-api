import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { FILES_SCHEMA, initFilesSchema } from '../src/files.js';

const entry = fileURLToPath(new URL('../scripts/migrate-wall-attachments.mjs', import.meta.url));
const migration = readFileSync(new URL('../migrations/0028-wall-attachments.sql', import.meta.url), 'utf8');
const oldSql = ['0026-wall-posts.sql', '0027-wall-replies.sql']
  .map(name => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8')).join('\n');
const schemaWallSql = [...readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
  .matchAll(/^CREATE (?:TABLE|INDEX) IF NOT EXISTS wall_\w+[^;\n]*;/gm)].map(match => match[0]).join('\n');
const storedSql = FILES_SCHEMA.match(/CREATE TABLE IF NOT EXISTS stored_files[^;]+;/)[0];
const progress = '├ Checking if file needs uploading\n│\n';

// The public entry starts a real subprocess and applies generated --file SQL to
// persistent SQLite. This offline driver also models Wrangler output failures;
// --remote here never contacts Cloudflare. Real local-D1 smoke is independent.
function localDatabase(t, sql = oldSql) {
  const directory = mkdtempSync(join(tmpdir(), 'wall attachments migration '));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, 'database.sqlite');
  const trace = join(directory, 'trace.jsonl');
  const driver = join(directory, 'wrangler driver.mjs');
  writeFileSync(driver, String.raw`
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [database, trace, ...args] = process.argv.slice(2);
if (args[0] !== 'd1' || args[1] !== 'execute' || !args.includes('--json') || !args.includes('--yes')
  || args.includes('--local') === args.includes('--remote')
  || args.includes('--file') === args.includes('--command')) process.exit(2);
const file = args.includes('--file') ? args[args.indexOf('--file') + 1] : null;
const sql = file ? readFileSync(file, 'utf8') : args[args.indexOf('--command') + 1];
const fixture = JSON.parse(process.env.WALL_ATTACHMENTS_TEST_DRIVER || '{}');
const invocation = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').length + 1 : 1;
const inject = (!fixture.target || fixture.target === (file ? 'file' : 'command'))
  && (fixture.invocation === undefined || fixture.invocation === invocation);
const record = { args, file, sql };
const db = new DatabaseSync(database);
try {
  if (file && !(inject && fixture.skipSql)) db.exec(sql);
  const results = file ? [] : db.prepare(sql).all();
  const json = JSON.stringify([{ success: true, results }]);
  record.stdout = inject
    ? (fixture.prefix ?? '') + (fixture.payload ?? json) + (fixture.suffix ?? '') + '\n'
    : json + '\n';
  record.exitCode = inject ? (fixture.exitCode ?? 0) : 0;
  process.stdout.write(record.stdout);
  process.exitCode = record.exitCode;
} catch (error) {
  console.error(error.message);
  record.exitCode = process.exitCode = 1;
} finally {
  appendFileSync(trace, JSON.stringify(record) + '\n');
  db.close();
}
`);
  const db = new DatabaseSync(database);
  db.exec(sql);
  t.after(() => db.close());
  const commands = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const run = (options = {}) => spawnSync(process.execPath, [
    entry, ...(options.flags || ['--local', '--persist-to', join(directory, 'local state')]),
    '--', process.execPath, driver, database, trace,
  ], {
    encoding: 'utf8',
    env: { ...process.env, WALL_ATTACHMENTS_TEST_DRIVER: JSON.stringify(options.driver || {}) },
  });
  return { db, run, commands };
}

function columns(db) {
  return db.prepare('PRAGMA table_info(wall_posts)').all().map(row => row.name);
}
function seedPosts(db) {
  db.exec(`INSERT INTO wall_posts (id, slug, name, text, images, created_at, author_token_hash, ip_hash, parent_id)
    VALUES (41, 'legacy', '原作者', '旧帖', '["f_image"]', '2026-12-01T00:00:00Z', 'author-hash', 'ip-hash', 0),
           (42, 'legacy', '原回复者', '旧回复', '[]', '2026-12-01T01:00:00Z', 'reply-hash', 'ip-hash', 41),
           (97, 'deleted', '', '', '[]', '2026-12-01T02:00:00Z', '', '', 0);
    DELETE FROM wall_posts WHERE id=97;`);
  if (columns(db).includes('attachments')) db.exec(`UPDATE wall_posts
    SET attachments='[{"kind":"file","id":"f_existing"},{"kind":"link","url":"https://example.invalid"}]' WHERE id=42`);
  if (columns(db).includes('author_kind')) db.exec("UPDATE wall_posts SET author_kind='agent' WHERE id=42");
  db.exec(storedSql);
  db.exec(`INSERT INTO stored_files (id, r2_key, filename, content_type, size, uploader_id, scope, created_at)
    VALUES ('f_existing', 'wall/legacy/existing', 'notes.markdown', 'text/markdown', 123, 1, 'wall', '2026-12-01T00:00:00Z')`);
}
function seedKeys(db) {
  db.exec(`INSERT INTO wall_agent_keys (id, slug, name, key_hash, scopes, created_at, revoked_at, last_used_at)
    VALUES (17, 'legacy', '旧钥匙', 'fixture-hash-only', '["read","reply"]', '2026-12-02', '', '2026-12-03'),
           (18, 'legacy', '已撤销', 'fixture-revoked-hash', '["read"]', '2026-12-02', '2026-12-03', ''),
           (85, 'deleted', '已删除', 'fixture-deleted-hash', '["read"]', '2026-12-02', '', '');
    DELETE FROM wall_agent_keys WHERE id=85;`);
}
function rows(db, name) {
  return db.prepare(`SELECT * FROM ${name} ORDER BY id`).all().map(row => ({ ...row }));
}
function sequences(db) {
  return db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all();
}
function ready(db) {
  const info = db.prepare('PRAGMA table_info(wall_posts)').all();
  for (const [name, defaultValue] of [['attachments', "'[]'"], ['author_kind', "'human'"]]) {
    const found = info.filter(column => column.name === name);
    assert.equal(found.length, 1);
    assert.equal(found[0].type, 'TEXT');
    assert.equal(found[0].notnull, 1);
    assert.equal(found[0].dflt_value, defaultValue);
  }
  assert.deepEqual(db.prepare('PRAGMA table_info(wall_agent_keys)').all().map(row => row.name),
    ['id', 'slug', 'name', 'key_hash', 'scopes', 'created_at', 'revoked_at', 'last_used_at']);
  for (const [name, column] of [['wall_agent_keys_slug', 'slug'], ['wall_agent_keys_hash', 'key_hash']]) {
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='wall_agent_keys' AND name=?").get(name));
    assert.deepEqual(db.prepare(`PRAGMA index_info(${name})`).all().map(row => row.name), [column]);
  }
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
}
function success(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /0028 升级成功/);
  assert.doesNotMatch(result.stderr, /duplicate column/i);
}
function rejected(result) {
  assert.equal(result.status, 1, result.stderr || result.error?.message);
  assert.doesNotMatch(result.stdout, /升级成功/);
}
function cleaned(commands) {
  const files = commands.filter(command => command.file);
  assert.ok(files.length > 0);
  for (const { file } of files) {
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(dirname(file)), false);
  }
}

test('0028 public CLI upgrades 0027, reruns and repairs indexes while retaining posts, attachment rows, keys and sequences', t => {
  const { db, run, commands } = localDatabase(t);
  seedPosts(db);
  const original = rows(db, 'wall_posts');
  const files = rows(db, 'stored_files');
  success(run());
  ready(db);
  assert.deepEqual(rows(db, 'wall_posts'), original.map(row => ({ ...row, attachments: '[]', author_kind: 'human' })));
  seedKeys(db);
  db.exec(`UPDATE wall_posts SET attachments='[{"kind":"file","id":"f_existing"}]', author_kind='agent' WHERE id=42`);
  const posts = rows(db, 'wall_posts');
  const keys = rows(db, 'wall_agent_keys');
  const seq = sequences(db);
  success(run());
  db.exec('DROP INDEX wall_agent_keys_slug; DROP INDEX wall_agent_keys_hash');
  success(run());
  ready(db);
  assert.deepEqual(rows(db, 'wall_posts'), posts);
  assert.deepEqual(rows(db, 'stored_files'), files);
  assert.deepEqual(rows(db, 'wall_agent_keys'), keys);
  assert.deepEqual(sequences(db), seq);
  assert.equal(db.prepare("INSERT INTO wall_posts (slug, created_at) VALUES ('next', '2026-12-05')").run().lastInsertRowid, 98);
  assert.equal(db.prepare("INSERT INTO wall_agent_keys (slug, name, key_hash, scopes, created_at) VALUES ('next','next','new-fixture-hash','[\"read\"]','2026-12-05')").run().lastInsertRowid, 86);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='d1_migrations'").get(), undefined);
  const filesRun = commands().filter(command => command.file);
  assert.equal(filesRun.length, 3);
  assert.equal(filesRun.filter(command => /ALTER TABLE wall_posts ADD COLUMN attachments/.test(command.sql)).length, 1);
  assert.equal(filesRun.filter(command => /ALTER TABLE wall_posts ADD COLUMN author_kind/.test(command.sql)).length, 1);
  cleaned(commands());
});

test('0028 public CLI handles either existing column and always creates missing key structures', async t => {
  for (const present of [[], ['attachments'], ['author_kind'], ['attachments', 'author_kind']]) {
    await t.test(`existing columns: ${present.join(',') || 'none'}`, t => {
      const { db, run } = localDatabase(t);
      for (const name of present) db.exec(name === 'attachments'
        ? "ALTER TABLE wall_posts ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'"
        : "ALTER TABLE wall_posts ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'human'");
      seedPosts(db);
      const before = rows(db, 'wall_posts');
      const files = rows(db, 'stored_files');
      success(run());
      ready(db);
      assert.deepEqual(rows(db, 'wall_posts'), before.map(row => ({
        attachments: '[]', author_kind: 'human', ...row,
      })));
      assert.deepEqual(rows(db, 'stored_files'), files);
      const posts = rows(db, 'wall_posts');
      success(run());
      assert.deepEqual(rows(db, 'wall_posts'), posts);
    });
  }
});

test('0028 public CLI supports initialization before or after upgrade, bare SQL first, and already upgraded 0029 databases', async t => {
  for (const [name, initialize] of [
    ['initFilesSchema', db => initFilesSchema({ exec: async sql => db.exec(sql) })],
    ['schema.sql wall DDL', db => db.exec(schemaWallSql)],
  ]) {
    for (const order of ['new-first', 'old-init-first', 'upgrade-first', 'bare-sql-first']) {
      await t.test(`${name}: ${order}`, async t => {
        const { db, run } = localDatabase(t, order === 'new-first' ? '' : oldSql);
        if (order === 'new-first') await initialize(db);
        if (order === 'bare-sql-first') db.exec(migration);
        seedPosts(db);
        const before = rows(db, 'wall_posts');
        const files = rows(db, 'stored_files');
        if (order === 'old-init-first') await initialize(db);
        success(run());
        await initialize(db);
        // CREATE IF NOT EXISTS does not add 0029's column to an older table.
        if (!columns(db).includes('agent_principal_id')) {
          db.exec(readFileSync(new URL('../migrations/0029-wall-agent-grants.sql', import.meta.url), 'utf8'));
        }
        // Preserve later 0029 attribution, grants and non-default attachments.
        db.exec(`UPDATE wall_posts SET agent_principal_id=7, author_kind='agent' WHERE id=42;
          INSERT INTO wall_agent_grants (slug, principal_id, can_reply, can_post, created_at)
          VALUES ('legacy',7,1,0,'2026-12-04')`);
        seedKeys(db);
        const after = rows(db, 'wall_posts');
        for (const row of before) {
          const actual = after.find(item => item.id === row.id);
          for (const [key, value] of Object.entries(row)) {
            if (row.id === 42 && ['agent_principal_id', 'author_kind'].includes(key)) continue;
            assert.deepEqual(actual[key], value);
          }
        }
        const keys = rows(db, 'wall_agent_keys');
        const grants = db.prepare('SELECT * FROM wall_agent_grants').all();
        const seq = sequences(db);
        success(run());
        await initialize(db);
        ready(db);
        assert.deepEqual(rows(db, 'wall_posts'), after);
        assert.deepEqual(rows(db, 'stored_files'), files);
        assert.deepEqual(rows(db, 'wall_agent_keys'), keys);
        assert.deepEqual(db.prepare('SELECT * FROM wall_agent_grants').all(), grants);
        assert.deepEqual(sequences(db), seq);
      });
    }
  }
});

test('0028 CLI strictly parses successful local/remote output and forwards config/database arguments', async t => {
  for (const [name, flags, driver] of [
    ['local pure JSON', ['--local', '--config', 'path with spaces.toml', '--database', 'test-db', '--persist-to', 'state directory'], {}],
    ['remote pure JSON', ['--remote'], {}],
    ['remote known progress', ['--remote'], { prefix: progress }],
    ['remote known progress with complete multi-batch JSON', ['--remote'], {
      prefix: progress, payload: ' \n[{"success":true,"results":[]},{"success":true,"results":[]}]\t ',
    }],
  ]) {
    await t.test(name, t => {
      const { db, run, commands } = localDatabase(t);
      success(run({ flags, driver: { target: 'file', ...driver } }));
      ready(db);
      const args = commands()[0].args;
      for (const flag of flags.filter(flag => flag !== '--database')) assert.ok(args.includes(flag), flag);
      assert.equal(args[2], flags.includes('--database') ? 'test-db' : 'agent-whiteboard');
      assert.equal(args.includes('--remote'), flags.includes('--remote'));
      assert.equal(args.includes('--local'), flags.includes('--local'));
      cleaned(commands());
    });
  }
});

test('0028 CLI rejects noisy output, malformed JSON, failed batches and nonzero exits even after SQL executes', async t => {
  const outputs = [
    ['empty', { payload: '' }],
    ['invalid', { payload: 'not JSON' }],
    ['truncated', { payload: '[{"success":true}' }],
    ['object', { payload: '{"success":true}' }],
    ['empty array', { payload: '[]' }],
    ['null', { payload: 'null' }],
    ['null batch', { payload: '[null]' }],
    ['missing success', { payload: '[{"results":[]}]' }],
    ['string success', { payload: '[{"success":"true"}]' }],
    ['failed first', { payload: '[{"success":false},{"success":true}]' }],
    ['failed last', { payload: '[{"success":true},{"success":false}]' }],
    ['failed middle', { payload: '[{"success":true},{"success":false},{"success":true}]' }],
    ['nonzero', { exitCode: 23 }],
  ];
  for (const [name, output] of outputs) {
    for (const prefix of ['', progress]) {
      await t.test(`${name}: ${prefix ? 'progress' : 'pure'}`, t => {
        const { run, commands } = localDatabase(t);
        const result = run({ flags: ['--remote'], driver: { target: 'file', prefix, ...output } });
        rejected(result);
        assert.equal(result.stderr.includes(progress), false, 'unconfirmed progress is not replayed');
        assert.equal(commands().length, 2, 'stop before postflight');
        cleaned(commands());
      });
    }
  }
  for (const output of [
    { prefix: 'warning\n' }, { prefix: `warning\n${progress}` }, { prefix: `\n${progress}` },
    { prefix: progress.repeat(2) }, { prefix: progress.replace('\n', '\r\n') },
    { prefix: '├ Checking if file needs uploading...\n│\n' },
    { suffix: '\nwarning' }, { prefix: progress, suffix: '\nwarning' },
    { suffix: '\n[{"success":true}]' },
  ]) {
    await t.test(`reject noise ${JSON.stringify(output)}`, t => {
      const { run, commands } = localDatabase(t);
      rejected(run({ flags: ['--remote'], driver: { target: 'file', ...output } }));
      cleaned(commands());
    });
  }
});

test('0028 CLI restricts progress compatibility to remote files and propagates preflight/postflight failures', async t => {
  await t.test('local file progress', t => {
    const { run, commands } = localDatabase(t);
    rejected(run({ driver: { target: 'file', prefix: progress } }));
    cleaned(commands());
  });
  for (const flags of [['--local'], ['--remote']]) {
    for (const invocation of [1, 3]) {
      for (const output of [{ prefix: progress }, { exitCode: 23 }, { payload: '[{"success":false}]' }]) {
        await t.test(`${flags[0]} command ${invocation} ${JSON.stringify(output)}`, t => {
          const { db, run, commands } = localDatabase(t);
          seedPosts(db);
          const before = rows(db, 'wall_posts');
          rejected(run({ flags, driver: { target: 'command', invocation, ...output } }));
          assert.equal(commands().length, invocation);
          if (invocation === 1) {
            assert.deepEqual(rows(db, 'wall_posts'), before);
            assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='wall_agent_keys'").get(), undefined);
          } else {
            ready(db);
            cleaned(commands());
          }
        });
      }
    }
  }
  await t.test('file claims success but columns were not added', t => {
    const { run, commands } = localDatabase(t);
    const result = run({ driver: { target: 'file', skipSql: true } });
    rejected(result);
    assert.match(result.stderr, /仍缺少 attachments/);
    cleaned(commands());
  });
});

test('0028 CLI refuses missing prerequisites, real SQL errors and invalid targets without swallowing errors', async t => {
  for (const sql of ['', readFileSync(new URL('../migrations/0026-wall-posts.sql', import.meta.url), 'utf8')]) {
    await t.test(sql ? '0026 without 0027' : 'empty database', t => {
      const { db, run, commands } = localDatabase(t, sql);
      const before = db.prepare('SELECT * FROM sqlite_master ORDER BY name').all();
      const result = run();
      rejected(result);
      assert.match(result.stderr, /先完成 0026–0027/);
      assert.equal(commands().length, 1);
      assert.deepEqual(db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(), before);
    });
  }
  await t.test('SQL index failure is fatal, and the same CLI can recover after the cause is fixed', t => {
    const { db, run, commands } = localDatabase(t);
    seedPosts(db);
    const before = rows(db, 'wall_posts');
    db.exec('CREATE VIEW wall_agent_keys AS SELECT 1 AS slug');
    const result = run();
    rejected(result);
    assert.match(result.stderr, /view.*indexed|views may not be indexed/i);
    // SQLite may have applied columns before the failure; rows still retain data.
    for (const [index, row] of rows(db, 'wall_posts').entries()) {
      for (const [key, value] of Object.entries(before[index])) assert.deepEqual(row[key], value);
    }
    cleaned(commands());
    db.exec('DROP VIEW wall_agent_keys');
    success(run());
    ready(db);
  });
  await t.test('options and help', t => {
    const { run, commands } = localDatabase(t);
    for (const flags of [[], ['--local', '--remote'], ['--remote', '--persist-to', 'state'], ['--local', '--database', ''], ['--local', '--database=-bad']]) {
      rejected(run({ flags }));
    }
    assert.deepEqual(commands(), []);
    const help = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /0026–0027/);
  });
});
