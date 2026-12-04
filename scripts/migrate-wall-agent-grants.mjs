#!/usr/bin/env node
// Repeatable 0029 upgrade through the same Wrangler command (or credential wrapper)
// used for deployment. Inspect the live schema rather than assuming a migration ledger.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

// Wrangler 4.152.0's remote file-upload spinner writes these exact two lines
// before its JSON result, even with --json. Do not search arbitrary output for JSON.
const remoteFileProgress = '├ Checking if file needs uploading\n│\n';

const usage = `用法：
  node scripts/migrate-wall-agent-grants.mjs --local [--persist-to DIR] [--config FILE] [--database NAME] -- <Wrangler 命令及前缀参数>
  node scripts/migrate-wall-agent-grants.mjs --remote [--config FILE] [--database NAME] -- <Wrangler 命令及前缀参数>

示例：
  node scripts/migrate-wall-agent-grants.mjs --local -- npx wrangler
  node scripts/migrate-wall-agent-grants.mjs --remote -- node "$CFCM" wrangler a4a41234 --

已有库须先完成 0026–0028；0029 可重复运行，不重建表、不改写帖子或授权数据。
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
      // execFileSync has already required exit 0. Only this known prefix in the
      // remote --file --json call may precede an otherwise complete JSON document.
      results = JSON.parse(hasFileProgress ? stdout.slice(remoteFileProgress.length) : stdout);
    } catch {
      throw new Error('Wrangler 未返回有效 JSON；迁移未确认成功');
    }
    if (!Array.isArray(results) || !results.length || results.some(result => result.success !== true)) {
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
  for (const name of ['id', 'slug', 'parent_id', 'attachments', 'author_kind']) {
    if (!before.includes(name)) throw new Error(`wall_posts 缺少 ${name}；请先完成 0026–0028`);
  }
  const hasColumn = before.includes('agent_principal_id');
  const alter = 'ALTER TABLE wall_posts ADD COLUMN agent_principal_id INTEGER;';
  const source = readFileSync(new URL('../migrations/0029-wall-agent-grants.sql', import.meta.url), 'utf8');
  if (source.split(alter).length !== 2) throw new Error('0029 SQL 结构变化，须同步升级入口');
  // The CREATE IF NOT EXISTS statements always run, including when initialization
  // or an interrupted/manual upgrade has already added the nullable column.
  const sql = hasColumn ? source.replace(alter, '') : source;
  const directory = mkdtempSync(join(tmpdir(), 'wall-agent-grants-0029-'));
  try {
    const file = join(directory, '0029.sql');
    writeFileSync(file, sql, { mode: 0o600 });
    execute(['--file', file]);
    if (!columns().includes('agent_principal_id')) throw new Error('0029 执行后仍缺少 agent_principal_id');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  console.log(`0029 升级成功（${values.local ? 'local' : 'remote'}）：${hasColumn ? '保留已有' : '新增'} agent_principal_id，白名单表与索引已就绪；可重复执行。`);
}

try {
  main();
} catch (error) {
  // Commands contain only schema SQL, never credentials or business row contents.
  console.error(error.stderr?.toString().trim() || error.message);
  process.exitCode = 1;
}
