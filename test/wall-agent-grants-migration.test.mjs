import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { FILES_SCHEMA } from '../src/files.js';

const entry = fileURLToPath(new URL('../scripts/migrate-wall-agent-grants.mjs', import.meta.url));
const migration = readFileSync(new URL('../migrations/0029-wall-agent-grants.sql', import.meta.url), 'utf8');
const oldSql = ['0026-wall-posts.sql', '0027-wall-replies.sql', '0028-wall-attachments.sql']
  .map(name => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8')).join('\n');
const schemaWallSql = [...readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
  .matchAll(/^CREATE (?:TABLE|INDEX) IF NOT EXISTS wall_\w+[^;\n]*;/gm)].map(match => match[0]).join('\n');
const uploadPrefix = '├ Checking if file needs uploading\n│\n';

// Exercise the public CLI, including child-process arguments, JSON handling and
// generated --file SQL, against a real persistent SQLite database. Actual Wrangler
// local-D1 smoke checks are separate from this deterministic, offline test adapter.
// Even with --remote, the injected command only opens this fixture's local SQLite.
function localDatabase(t, sql = oldSql) {
  const directory = mkdtempSync(join(tmpdir(), 'wall migration test '));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, 'database.sqlite');
  const trace = join(directory, 'commands.jsonl');
  const driver = join(directory, 'wrangler adapter.mjs');
  writeFileSync(driver, String.raw`
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [database, trace, ...args] = process.argv.slice(2);
if (args[0] !== 'd1' || args[1] !== 'execute' || !args.includes('--json') || !args.includes('--yes')
  || args.includes('--local') === args.includes('--remote')
  || args.includes('--file') === args.includes('--command')) process.exit(2);
const command = args[args.indexOf('--command') + 1];
const file = args.includes('--file') ? args[args.indexOf('--file') + 1] : null;
const sql = file ? readFileSync(file, 'utf8') : command;
const fixture = JSON.parse(process.env.WALL_MIGRATION_TEST_DRIVER || '{}');
const invocation = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').length + 1 : 1;
const inject = (!fixture.target || fixture.target === (file ? 'file' : 'command'))
  && (fixture.invocation === undefined || fixture.invocation === invocation);
const record = { args, sql, file };
const db = new DatabaseSync(database);
try {
  if (file) db.exec(sql);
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
  const commands = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const run = (options = {}) => spawnSync(process.execPath, [
    entry, ...(options.flags || ['--local', '--persist-to', join(directory, 'local state')]),
    '--', process.execPath, driver, database, trace,
  ], {
    encoding: 'utf8',
    env: { ...process.env, WALL_MIGRATION_TEST_DRIVER: JSON.stringify(options.driver || {}) },
  });
  return { db, run, commands };
}

function seedPost(db) {
  db.prepare(`INSERT INTO wall_posts (id, slug, name, text, images, created_at, status, parent_id, attachments, author_kind)
    VALUES (41, 'legacy', '旧昵称', '保留原帖', '[]', '2026-12-01T00:00:00.000Z', 'visible', 0, '[]', 'human')`).run();
}
function posts(db) {
  return db.prepare('SELECT * FROM wall_posts ORDER BY id').all().map(row => ({ ...row }));
}
function seedGrant(db) {
  db.exec(`INSERT INTO wall_agent_grants (slug, principal_id, can_reply, can_post, created_at)
    VALUES ('legacy', 7, 1, 0, '2026-12-02T00:00:00.000Z')`);
}
function assertReady(db) {
  const columns = db.prepare('PRAGMA table_info(wall_posts)').all().map(row => row.name);
  assert.equal(columns.filter(name => name === 'agent_principal_id').length, 1);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='wall_agent_grants_principal'").get());
}
function assertSuccess(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /0029 升级成功/);
  assert.doesNotMatch(result.stderr, /duplicate column/i);
}
function assertTemporaryFilesCleaned(commands) {
  const applied = commands.filter(command => command.file);
  assert.ok(applied.length > 0, 'at least one SQL file was executed');
  for (const { file } of applied) {
    assert.equal(existsSync(file), false, 'temporary SQL is cleaned up');
    assert.equal(existsSync(dirname(file)), false, 'temporary SQL directory is cleaned up');
  }
}
function assertRejected(result) {
  assert.equal(result.status, 1, result.stderr || result.error?.message);
  assert.doesNotMatch(result.stdout, /升级成功/);
}
function assertFileOutputRejected(t, output, flags = ['--remote']) {
  const { run, commands } = localDatabase(t);
  const result = run({ flags, driver: { ...output, target: 'file' } });
  assertRejected(result);
  assert.equal(result.stderr.includes(uploadPrefix), false, 'unconfirmed file results do not replay progress');
  const executed = commands();
  assert.equal(executed.length, 2, 'stop after the file result, before postflight');
  assert.equal(executed[0].file, null, 'preflight returned ordinary JSON');
  assert.equal(executed[0].exitCode, 0);
  assert.ok(executed[1].file, 'the injected output came from --file');
  assert.ok(executed[1].args.includes('--json'));
  assert.equal(executed[1].args.includes('--remote'), flags.includes('--remote'));
  assert.equal(executed[1].stdout, `${output.prefix ?? ''}${output.payload ?? '[{"success":true,"results":[]}]'}${output.suffix ?? ''}\n`);
  assert.equal(executed[1].exitCode, output.exitCode ?? 0);
  assertTemporaryFilesCleaned(executed);
}

test('0029 deployment CLI reruns successfully, preserves posts and grants, and repairs a missing index without a ledger', t => {
  const { db, run, commands } = localDatabase(t);
  seedPost(db);
  const original = posts(db);
  assertSuccess(run());
  assertReady(db);
  const upgraded = posts(db);
  assert.deepEqual(upgraded, original.map(row => ({ ...row, agent_principal_id: null })));
  seedGrant(db);
  const grants = db.prepare('SELECT * FROM wall_agent_grants').all();
  assertSuccess(run());
  db.exec('DROP INDEX wall_agent_grants_principal');
  assertSuccess(run());
  assertReady(db);
  assert.deepEqual(posts(db), upgraded);
  assert.deepEqual(db.prepare('SELECT * FROM wall_agent_grants').all(), grants);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='d1_migrations'").get(), undefined);
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='wall_posts'").get().seq, 41);
  const applied = commands().filter(command => command.file);
  assert.equal(applied.length, 3);
  assert.equal(applied.filter(command => /ALTER TABLE wall_posts/.test(command.sql)).length, 1);
  for (const command of applied) {
    assert.ok(command.args.includes('--local'));
    assert.ok(command.args.includes('--persist-to'));
  }
  assertTemporaryFilesCleaned(applied);
});

test('0029 deployment CLI remote adapter reruns with pure JSON or the exact upload prefix and preserves posts, grants and sequences', async t => {
  for (const [name, output] of [
    ['pure JSON', {}],
    ['exact upload prefix', { prefix: uploadPrefix }],
    ['exact upload prefix with JSON whitespace and successful batches', {
      prefix: uploadPrefix,
      payload: '\n[\n  {"success":true,"results":[]},\n  {"success":true,"results":[]}\n]\t ',
    }],
  ]) {
    await t.test(name, t => {
      const { db, run, commands } = localDatabase(t);
      seedPost(db);
      db.exec(`INSERT INTO wall_posts (id, slug, name, text, created_at, parent_id, attachments, author_kind)
        VALUES (42, 'legacy', '旧助手', '保留回复', '2026-12-01T01:00:00.000Z', 41, '[{"kind":"link","url":"https://example.invalid"}]', 'agent');
        INSERT INTO wall_posts (id, slug, created_at) VALUES (97, 'deleted', '2026-12-01T02:00:00.000Z');
        DELETE FROM wall_posts WHERE id=97;`);
      const original = posts(db);
      const sequences = db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all();
      const remote = () => {
        const result = run({ flags: ['--remote'], driver: { ...output, target: 'file' } });
        assertSuccess(result);
        assert.equal(result.stderr, output.prefix ?? '', 'only confirmed progress is moved to stderr');
        assert.doesNotMatch(result.stdout, /Checking if file needs uploading/);
      };
      remote();
      assertReady(db);
      assert.deepEqual(posts(db), original.map(row => ({ ...row, agent_principal_id: null })));
      seedGrant(db);
      db.exec(`INSERT INTO wall_agent_grants (slug, principal_id, can_reply, can_post, created_at)
        VALUES ('other', 9, 0, 1, '2026-12-02T01:00:00.000Z');
        UPDATE wall_posts SET agent_principal_id=7 WHERE id=42;`);
      const upgraded = posts(db);
      const grants = db.prepare('SELECT * FROM wall_agent_grants ORDER BY slug, principal_id').all();
      for (let rerun = 0; rerun < 2; rerun++) {
        remote();
        assertReady(db);
        assert.deepEqual(posts(db), upgraded);
        assert.deepEqual(db.prepare('SELECT * FROM wall_agent_grants ORDER BY slug, principal_id').all(), grants);
        assert.deepEqual(db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all(), sequences);
      }
      assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='d1_migrations'").get(), undefined);
      assert.equal(db.prepare("INSERT INTO wall_posts (slug, created_at) VALUES ('next', '2026-12-03T00:00:00.000Z')").run().lastInsertRowid, 98);
      const executed = commands();
      assert.equal(executed.length, 9, 'three runs each perform preflight, file execution and postflight');
      assert.deepEqual(executed.map(command => Boolean(command.file)), [false, true, false, false, true, false, false, true, false]);
      const applied = executed.filter(command => command.file);
      assert.equal(applied.filter(command => /ALTER TABLE wall_posts/.test(command.sql)).length, 1);
      for (const command of executed) {
        assert.ok(command.args.includes('--remote'));
        assert.ok(command.args.includes('--json'));
        assert.ok(command.args.includes('--yes'));
        assert.equal(command.args.includes('--local'), false);
        assert.equal(command.args.includes('--persist-to'), false);
        assert.equal(command.exitCode, 0);
        if (command.file) {
          assert.equal(command.stdout, `${output.prefix ?? ''}${output.payload ?? '[{"success":true,"results":[]}]'}\n`);
        } else {
          assert.equal(command.stdout, JSON.stringify(JSON.parse(command.stdout)) + '\n', 'remote command output remains pure JSON');
        }
      }
      assertTemporaryFilesCleaned(executed);
    });
  }
});

test('0029 deployment CLI rejects unknown, changed, repeated or misplaced remote file progress and trailing output', async t => {
  for (const [name, output] of [
    ['unknown progress', { prefix: '├ Upload complete\n│\n' }],
    ['changed progress text', { prefix: '├ Checking if file needs uploading...\n│\n' }],
    ['changed branch character', { prefix: '└ Checking if file needs uploading\n│\n' }],
    ['changed spacer line', { prefix: '├ Checking if file needs uploading\n│ \n' }],
    ['missing spacer line', { prefix: '├ Checking if file needs uploading\n' }],
    ['missing final newline', { prefix: '├ Checking if file needs uploading\n│' }],
    ['CRLF progress', { prefix: '├ Checking if file needs uploading\r\n│\r\n' }],
    ['repeated progress', { prefix: uploadPrefix.repeat(2) }],
    ['leading noise before JSON', { prefix: 'warning: offline fixture\n' }],
    ['JSON-looking leading noise', { prefix: 'warning: {"success":true}\n' }],
    ['leading noise before known progress', { prefix: `warning: offline fixture\n${uploadPrefix}` }],
    ['leading newline before known progress', { prefix: `\n${uploadPrefix}` }],
    ['leading space before known progress', { prefix: ` ${uploadPrefix}` }],
    ['trailing noise after pure JSON', { suffix: '\nwarning: offline fixture' }],
    ['trailing noise after prefixed JSON', { prefix: uploadPrefix, suffix: '\nwarning: offline fixture' }],
    ['second JSON document after pure JSON', { suffix: '\n[{"success":true,"results":[]}]' }],
    ['second JSON document after prefixed JSON', { prefix: uploadPrefix, suffix: '\n[{"success":true,"results":[]}]' }],
  ]) {
    await t.test(name, t => assertFileOutputRejected(t, output));
  }
});

test('0029 deployment CLI requires complete JSON and success true for every remote file batch with or without progress', async t => {
  for (const [name, payload] of [
    ['empty output', ''],
    ['invalid JSON', 'not JSON'],
    ['truncated JSON', '[{"success":true,"results":[]}'],
    ['invalid JSON with a valid inner object', '[{"success":true,"results":[]},]'],
    ['empty batch', '[]'],
    ['non-array success object', '{"success":true,"results":[]}'],
    ['null document', 'null'],
    ['missing success', '[{"results":[]}]'],
    ['string success', '[{"success":"true","results":[]}]'],
    ['numeric success', '[{"success":1,"results":[]}]'],
    ['success false', '[{"success":false,"results":[]}]'],
    ['failed first batch', '[{"success":false,"results":[]},{"success":true,"results":[]}]'],
    ['failed last batch', '[{"success":true,"results":[]},{"success":false,"results":[]}]'],
    ['failed middle batch', '[{"success":true,"results":[]},{"success":false,"results":[]},{"success":true,"results":[]}]'],
  ]) {
    for (const prefix of ['', uploadPrefix]) {
      await t.test(`${prefix ? 'prefixed' : 'pure'}: ${name}`, t => assertFileOutputRejected(t, { prefix, payload }));
    }
  }
});

test('0029 deployment CLI rejects upload progress outside remote file execution', async t => {
  await t.test('local file', t => {
    assertFileOutputRejected(t, { prefix: uploadPrefix }, ['--local']);
  });
  for (const flags of [['--local'], ['--remote']]) {
    await t.test(`${flags[0]} command preflight`, t => {
      const { db, run, commands } = localDatabase(t);
      seedPost(db);
      const original = posts(db);
      const result = run({ flags, driver: { target: 'command', prefix: uploadPrefix } });
      assertRejected(result);
      const executed = commands();
      assert.equal(executed.length, 1, 'preflight failure never executes a file');
      assert.equal(executed[0].file, null);
      assert.ok(executed[0].stdout.startsWith(uploadPrefix));
      assert.deepEqual(posts(db), original);
      assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='wall_agent_grants'").get(), undefined);
    });
  }
  await t.test('remote command postflight', t => {
    const { db, run, commands } = localDatabase(t);
    const result = run({ flags: ['--remote'], driver: { target: 'command', invocation: 3, prefix: uploadPrefix } });
    assertRejected(result);
    assertReady(db);
    const executed = commands();
    assert.equal(executed.length, 3);
    assert.equal(executed[2].file, null);
    assert.ok(executed[2].stdout.startsWith(uploadPrefix));
    assertTemporaryFilesCleaned(executed);
  });
});

test('0029 deployment CLI rejects nonzero driver exits even with valid successful JSON', async t => {
  await t.test('local file pure JSON', t => {
    assertFileOutputRejected(t, { exitCode: 23 }, ['--local']);
  });
  for (const prefix of ['', uploadPrefix]) {
    await t.test(`remote file ${prefix ? 'prefixed' : 'pure'} JSON`, t => {
      assertFileOutputRejected(t, { prefix, exitCode: 23 });
    });
  }
  for (const flags of [['--local'], ['--remote']]) {
    for (const invocation of [1, 3]) {
      await t.test(`${flags[0]} command ${invocation === 1 ? 'preflight' : 'postflight'}`, t => {
        const { db, run, commands } = localDatabase(t);
        seedPost(db);
        const original = posts(db);
        assertRejected(run({ flags, driver: { target: 'command', invocation, exitCode: 23 } }));
        const executed = commands();
        assert.equal(executed.length, invocation);
        const failed = executed.at(-1);
        assert.equal(failed.file, null);
        assert.equal(failed.exitCode, 23);
        assert.equal(JSON.parse(failed.stdout)[0].success, true);
        if (invocation === 1) {
          assert.deepEqual(posts(db), original);
        } else {
          assertReady(db);
          assert.deepEqual(posts(db), original.map(row => ({ ...row, agent_principal_id: null })));
          assertTemporaryFilesCleaned(executed);
        }
      });
    }
  }
});

test('0029 deployment CLI handles initialization before or after migration and pre-existing columns without markers', async t => {
  for (const [name, initialize] of [['FILES_SCHEMA', FILES_SCHEMA], ['schema.sql wall DDL', schemaWallSql]]) {
    assert.match(initialize, /CREATE TABLE IF NOT EXISTS wall_posts/);
    for (const order of ['new-first', 'old-init-first', 'upgrade-first', 'bare-sql-first']) {
      await t.test(`${name}: ${order}`, t => {
        const { db, run } = localDatabase(t, order === 'new-first' ? initialize : oldSql);
        seedPost(db);
        if (order === 'old-init-first') db.exec(initialize);
        if (order === 'bare-sql-first') db.exec(migration);
        if (order === 'new-first' || order === 'bare-sql-first') seedGrant(db);
        const original = posts(db);
        const grantsBefore = db.prepare("SELECT name FROM sqlite_master WHERE name='wall_agent_grants'").get()
          ? db.prepare('SELECT * FROM wall_agent_grants').all() : [];
        assertSuccess(run());
        db.exec(initialize);
        assertSuccess(run());
        assertReady(db);
        assert.deepEqual(posts(db), original.map(row => ({ ...row, agent_principal_id: row.agent_principal_id ?? null })));
        assert.deepEqual(db.prepare('SELECT * FROM wall_agent_grants').all(), grantsBefore);
      });
    }
  }
});

test('0029 deployment CLI rejects missing prerequisites and propagates SQL or malformed driver failures', async t => {
  await t.test('missing prerequisites', t => {
    const { db, run, commands } = localDatabase(t, '');
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /先完成 0026–0028/);
    assert.equal(commands().length, 1, 'preflight only');
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(), []);
  });
  for (const [output, payload] of [['invalid', 'not JSON'], ['failure', '[{"success":false}]']]) {
    await t.test(`driver JSON ${output}`, t => {
      const { db, run, commands } = localDatabase(t);
      seedPost(db);
      const original = posts(db);
      const result = run({ driver: { payload } });
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stdout, /升级成功/);
      assert.equal(commands().length, 1);
      assert.deepEqual(posts(db), original);
    });
  }
  await t.test('real SQL failure', t => {
    const { db, run, commands } = localDatabase(t);
    db.exec('CREATE VIEW wall_agent_grants AS SELECT 1 AS principal_id');
    seedPost(db);
    const original = posts(db);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /view.*indexed|views may not be indexed/i);
    assert.deepEqual(posts(db), original);
    assertTemporaryFilesCleaned(commands());
  });
});

test('0029 deployment CLI requires an explicit target and validates options before invoking Wrangler', t => {
  const { run, commands } = localDatabase(t);
  for (const flags of [[], ['--local', '--remote'], ['--remote', '--persist-to', 'state'], ['--local', '--database', '']]) {
    const result = run({ flags });
    assert.equal(result.status, 1, JSON.stringify(flags));
  }
  assert.deepEqual(commands(), []);
  const help = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--local/);
});
