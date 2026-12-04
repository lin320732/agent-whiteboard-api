# 图墙 Agent 白名单：0029 升级

0029 增加 `wall_agent_grants` 表、`wall_agent_grants_principal` 索引和 `wall_posts.agent_principal_id` 可空列。已有帖子保持原数据，新增归属列为 `NULL`。新库的 `schema.sql` 与 `FILES_SCHEMA` 已包含这些结构。

## 可重复执行的入口

在仓库根目录运行 `scripts/migrate-wall-agent-grants.mjs`，明确选择 `--local` 或 `--remote`，并在 `--` 后传入实际使用的 Wrangler 命令。脚本通过独立参数启动命令，兼容既有凭据管理器前缀，不读取或输出凭据，不引入新依赖。

```bash
# 本地 D1；与本地 dev 使用同一个配置和 persistence 目录
node scripts/migrate-wall-agent-grants.mjs --local -- npx wrangler

# 本地隔离验证：所有命令均须使用相同的目录
node scripts/migrate-wall-agent-grants.mjs --local --persist-to /tmp/whiteboard-d1-test -- npx wrangler

# 查看参数说明；--config FILE 和 --database NAME 可选，数据库默认 agent-whiteboard
node scripts/migrate-wall-agent-grants.mjs --help
```

前置条件是已有图墙结构已完成 0026–0028；缺表或缺少 `parent_id`、`attachments`、`author_kind` 时，入口会失败并提示先升级前置迁移。空库应先按项目的新库初始化流程建表，再运行此入口验证或补齐。

脚本先用 `PRAGMA table_info(wall_posts)` 读取实际列信息，再执行来自 `migrations/0029-wall-agent-grants.sql` 的增量：列不存在才执行 `ALTER TABLE`，列已存在就跳过该句；表和索引始终用 `IF NOT EXISTS` 补齐。最后再次确认归属列存在。它不依赖 `d1_migrations` 账本，兼容以下顺序：

- 旧库先升级 0029，再由 Worker 初始化。
- 全新库先初始化，再运行或重跑 0029 入口。
- 旧库先经过 Worker 初始化，归属列已补齐，再运行入口。
- 之前手动加列或一次性 SQL 已执行，但没有迁移标记，再运行入口。
- 已有归属列，但白名单表或索引缺失，运行入口补齐。

同一数据库的结构升级须串行执行，并在执行期间避免 Worker 同时补列。入口保证顺序重跑成功，不承诺两个升级进程竞争加列时都成功。SQL 执行失败、Wrangler 非零退出、无效 JSON 或 `success:false` 都会使脚本失败；修复原因后重跑，不以忽略重复列错误作为成功标准。

公共入口自身兼容 Wrangler 4.152.0 在远程 `--file --json` 成功输出前附加的固定两行进度，直接使用下述常规 cfcm 前缀即可，无需仓库外适配器。仅当子进程退出码为 0、调用是远程文件执行、stdout 精确以 `├ Checking if file needs uploading\n│\n` 开头，且其后整体可解析为完整 JSON 并且所有结果 `success:true` 时，入口将这两行移到 stderr。纯 JSON 输出照常处理；本地文件执行、远程 `--command`、未知或变形前缀、重复前缀、尾部噪音和 JSON 错误都不会得到这项兼容。入口不会扫描任意输出寻找 JSON，也不会将失败执行转成成功。若入口失败，SQL 可能已经执行，应查明原因后通过同一入口串行重跑。

`migrations/0029-wall-agent-grants.sql` 保留为明确尚未执行该迁移时的一次性 SQL，供已有的迁移账本使用。**裸 SQL 本身不是幂等入口**：SQLite 没有 `ADD COLUMN IF NOT EXISTS`，Worker 或新库初始化已创建该列时直接执行仍会报错。当前项目的直接 `d1 execute --file=...` 升级流程应改用上面的脚本；不要重跑全量 `schema.sql` 升级已有库。

## 白名单管理的 Origin 约定

`GET /api/file-aliases/:slug/agent-grants` 始终要求管理员登录会话。为了兼容浏览器同源 GET 可能省略 Origin 的行为，应用收到无 Origin 头的请求可以读取；有该头时必须精确匹配 `BOARD_ORIGIN`（未配置时沿用现有默认值 `https://board.a4a4.ccwu.cc`）。应用实际收到明确异源、`Origin: null`、空字符串及畸形值时均返回 403，错误仍为 `仅管理员可管理图墙 Agent 白名单`。客户端发送空头是否在传输中保留，需要另查传输边界；若到应用时已被省略，应按无 Origin GET 的兼容约定返回 200，不能为了空头防御断言关闭这条正常通路。

`PUT` 保留现有同源 Origin 和管理员限制。Board 的 `/api/` 代理原样转发 Origin；本次只收紧白名单 GET，其余管理 GET 的既有来源策略保留。图墙 `wak_` 钥匙、解锁 Cookie、Agent 白名单权限及每 principal 限速保持原接口行为。

## 远程升级的操作顺序

以下是操作说明，不表示已执行远程升级或发布。

1. 核对实际线上 API/Board 版本与待发布提交，保存可恢复的 D1 备份或 Time Travel 书签。
2. 确认 0026–0028 已存在，串行运行 0029 幂等入口。使用既有凭据包装命令时：

   ```bash
   CFCM=/Users/linus/CODE/cf-credential-manager/bin/cfcm.mjs
   node scripts/migrate-wall-agent-grants.mjs --remote -- node "$CFCM" wrangler a4a41234 --
   ```

3. 回查归属列、白名单表和索引，核对原帖、既有授权及计数；确认脚本退出码为 0。
4. 核对运行源码差异，按需先发布 API 再发布 Board；仅本地 CLI、测试或文档变化无需重复发布 Worker。用本地或获准的测试账号确认可回复/可发主帖、未授权 403、已失效凭据 401，以及管理 GET 的同源/无 Origin/异源行为。

回退应用版本时保留新增可空列、表与索引，旧代码可继续忽略它们。不要为了回退应用删除列或授权数据；需要恢复数据库时另行评估备份时间点之后的新帖和授权。此次修复不变更已存授权或密码，也不需要新增 Worker secret。

## 本地检查

```bash
node --test test/wall-agent-grants-migration.test.mjs test/wall-agent-grants-origin.test.mjs test/wall-agent-grants.test.mjs
npm test
npm run build:board
```

迁移用例通过实际公共 CLI、临时文件及子进程参数调用离线 SQLite 适配器，验证重跑、数据与序列保留、初始化顺序、修复索引和失败退出，也验证远程文件固定进度前缀的精确匹配、适用上下文及失败行为；测试里的 `--remote` 仍只访问临时 SQLite。Origin 用例通过直连 API 及 `board.fetch → worker.fetch` 本地处理链验证；这些自动化测试不等同于真实远程 D1 或浏览器交互检查。

Wrangler 参数依据 [D1 Wrangler 命令](https://developers.cloudflare.com/d1/wrangler-commands/)；交付时另用本机 Wrangler 4.152.0 的 `d1 execute --help` 与本地 D1 实跑核对。
