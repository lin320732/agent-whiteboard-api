#!/usr/bin/env node
// Repeatable 0028 upgrade via the deployment's Wrangler command or credential
// wrapper. The schema, not a migration ledger, determines which columns to add.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

// Same narrow compatibility as the 0029 entry: Wrangler 4.152.0 remote --file
// may prepend exactly these two lines even with --json.
const remoteFileProgress = '├ Checking if file needs uploading\n│\n';
const usage = `用法：
  node scripts/migrate-wall-attachments.mjs --local [--persist-to DIR] [--config FILE] [--database NAME] -- <Wrangler 命令及前缀参数>
  node scripts/migrate-wall-attachments.mjs --remote [--config FILE] [--database NAME] -- <Wrangler 命令及前缀参数>

示例：
  node scripts/migrate-wall-attachments.mjs --local -- npx wrangler
  node scripts/migrate-wall-attachments.mjs --remote -- node "$CFCM" wrangler a4a41234 --

已有库须先完成 0026–0027；0028 可重复运行，不重建表、不改写帖子或钥匙数据。
--local / --remote 必须明确选择一个；同一数据库的结构升级请串行执行。`;

function main() {
  const args = process.argv.slice(2);
  const separator = args.indexOf('--');
  const { values } = parseArgs({
    args: separator < 0 ? args : args.slice(0, separator),
    options: {
      local: { type: 'boolean' },
      remote: { type: 'boolean' },
      'persist-to': { type: 'string' },
      config: { type: 'string' },
      database: { type: 'string', default: 'agent-whiteboard' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const prefix = separator < 0 ? [] : args.slice(separator + 1);
  if (Boolean(values.local) === Boolean(values.remote) || !prefix.length) throw new Error(usage);
  if (values['persist-to'] !== undefined && !values.local) throw new Error('--persist-to 只可与 --local 一起使用');
  if (!values.database || values.database.startsWith('-')) throw new Error('database 名称无效');

  const common = ['d1', 'execute', values.database, values.local ? '--local' : '--remote', '--json', '--yes'];
  for (const name of ['config', 'persist-to']) {
    if (values[name] !== undefined) common.push(`--${name}`, values[name]);
  }
  function execute(sqlArgs) {
    const stdout = execFileSync(prefix[0], [...prefix.slice(1), ...common, ...sqlArgs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 4 * 1024 * 1024,
      timeout: 60_000,
    });
    const hasFileProgress = values.remote && sqlArgs.length === 2 && sqlArgs[0] === '--file'
      && stdout.startsWith(remoteFileProgress);
    let results;
    try {
      results = JSON.parse(hasFileProgress ? stdout.slice(remoteFileProgress.length) : stdout);
    } catch {
      throw new Error('Wrangler 未返回有效 JSON；迁移未确认成功');
    }
    if (!Array.isArray(results) || !results.length || results.some(result => result?.success !== true)) {
      throw new Error('Wrangler 未确认所有 SQL 执行成功');
    }
    if (hasFileProgress) process.stderr.write(remoteFileProgress);
    return results;
  }
  function columns() {
    const results = execute(['--command', 'PRAGMA table_info(wall_posts);']);
    if (results.length !== 1 || !Array.isArray(results[0].results)) throw new Error('无法读取 wall_posts 列信息');
    return results[0].results.map(row => row.name);
  }

  const before = columns();
  for (const name of ['id', 'slug', 'parent_id']) {
    if (!before.includes(name)) throw new Error(`wall_posts 缺少 ${name}；请先完成 0026–0027`);
  }
  const additions = [
    ['attachments', "ALTER TABLE wall_posts ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';"],
    ['author_kind', "ALTER TABLE wall_posts ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'human';"],
  ];
  let sql = readFileSync(new URL('../migrations/0028-wall-attachments.sql', import.meta.url), 'utf8');
  for (const [name, alter] of additions) {
    if (sql.split(alter).length !== 2) throw new Error('0028 SQL 结构变化，须同步升级入口');
    if (before.includes(name)) sql = sql.replace(alter, '');
  }
  // CREATE IF NOT EXISTS always runs, including after initialization or a
  // partially completed upgrade. Never swallow duplicate-column or batch errors.
  const directory = mkdtempSync(join(tmpdir(), 'wall-attachments-0028-'));
  try {
    const file = join(directory, '0028.sql');
    writeFileSync(file, sql, { mode: 0o600 });
    execute(['--file', file]);
    const after = columns();
    for (const [name] of additions) {
      if (!after.includes(name)) throw new Error(`0028 执行后仍缺少 ${name}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  console.log(`0028 升级成功（${values.local ? 'local' : 'remote'}）：附件与作者类型列、钥匙表和索引已就绪；可重复执行。`);
}

try {
  main();
} catch (error) {
  console.error(error.stderr?.toString().trim() || error.message);
  process.exitCode = 1;
}
