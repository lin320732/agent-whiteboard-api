# 图墙附件与钥匙：0028 升级

0028 为 `wall_posts` 增加 `attachments TEXT NOT NULL DEFAULT '[]'` 与 `author_kind TEXT NOT NULL DEFAULT 'human'`，并创建 `wall_agent_keys` 表及 `wall_agent_keys_slug`、`wall_agent_keys_hash` 索引。新库的 `schema.sql` 与 `src/files.js` 的 `FILES_SCHEMA` 已包含这些结构，本轮不改变字段定义。

## 可重复执行的入口

在仓库根目录使用 `scripts/migrate-wall-attachments.mjs`，明确选择 `--local` 或 `--remote`，在 `--` 后传入实际使用的 Wrangler 命令及其前缀参数。默认数据库名为 `agent-whiteboard`；可指定 `--config FILE`、`--database NAME`，本地可指定 `--persist-to DIR`。

```bash
# 本地；和本地 dev 使用同一份配置与 persistence 目录
node scripts/migrate-wall-attachments.mjs --local -- npx wrangler

# 隔离本地状态；所有操作应使用同一目录
node scripts/migrate-wall-attachments.mjs --local --persist-to /tmp/whiteboard-0028-test -- npx wrangler

node scripts/migrate-wall-attachments.mjs --help
```

旧库须先完成 0026 与 0027，即已经有 `wall_posts` 及 `parent_id`。缺少前置结构时，入口非零退出，且不执行升级文件。全新空库应先按项目正常初始化流程建表；`FILES_SCHEMA` 与 `schema.sql` 的图墙建表段均已包含 0028（及后续 0029）字段。不要通过重跑完整 `schema.sql` 升级旧库，其历史任务表迁移不属于此入口的处理范围。

脚本先读 `PRAGMA table_info(wall_posts)`，分别决定是否执行两条 `ALTER TABLE`，随后始终执行 SQL 文件中 `CREATE ... IF NOT EXISTS` 的钥匙表和索引，最后回查两列。它不依赖 `d1_migrations` 账本，支持：

- 0027 旧库首次升级，连续重跑。
- 全新库先初始化后升级，或旧库先升级再初始化。
- 旧库先经过 `initFilesSchema` 建表，再补齐旧表缺列；初始化本身不替代已有库的增量迁移。
- 只有 `attachments` 或 `author_kind` 一列，另一列尚缺。
- 两列均已有，但钥匙表或某个索引缺失。
- 0029 已完成的库重跑 0028，保留归属列、白名单及已有钥匙。

升级不重建表、不写业务行、不重置自增序列。已有附件 JSON、作者类型、主帖/回复、钥匙哈希和撤销状态均保留；真正新增的列在旧行上使用默认值。钥匙明文不属于迁移数据，入口不读取或输出凭据。

同一数据库的结构升级须串行执行，并避免与 Worker 同时补列；顺序重跑的保证不等于两个升级进程竞争时都成功。子进程非零退出、SQL 错误、无效 JSON、缺失成功标志或任一批次 `success:false` 均使入口失败。失败时 SQL 可能已部分执行；确认原因后通过同一入口串行重跑，不忽略所有重复列或批次错误。

与 0029 公共入口一样，此入口仅兼容 Wrangler 4.152.0 的远程 `--file --json` 输出在开头附加的精确两行 `├ Checking if file needs uploading\n│\n`：退出码必须为 0，余下整体须为完整 JSON，且所有批次 `success:true`，确认后才把进度移到 stderr。纯 JSON 正常处理；未知或变形前缀、重复前缀、前后噪音、本地文件或 `--command` 中出现该前缀均失败。无需仓库外输出适配器。

`migrations/0028-wall-attachments.sql` 保留给已确认两列均不存在、0027 已完成的一次性 SQL 或迁移账本。**裸 SQL 本身不是可重复入口**；新库初始化、部分升级或曾执行过它的库直接重跑仍会报重复列错误，并可能来不及创建缺失表/索引。当前直接 `d1 execute --file` 升级应使用公共脚本。

## 钥匙管理与页面访问

`GET /api/file-aliases/:slug/agent-keys` 始终要求管理员会话。应用收到的 Origin 缺省或精确匹配 `BOARD_ORIGIN` 时允许读取；未配置时沿用项目默认 Board 来源。应用实际收到明确异源、字符串 `null`、空字符串或畸形 Origin 时返回 403，错误文案仍为 `仅管理员可管理图墙钥匙`。正常同源 GET 可能没有 Origin，保留这条兼容通路。

客户端发送的空头若在传输中被省略，应用收到的是无 Origin，应按缺省兼容处理；本地 `Headers` 中的空值拒绝测试不能替代生产逐跳验证。`POST`、`DELETE`、`OPTIONS` 和其他管理接口的既有来源策略保持原约定。

Board 图墙页面 `GET/HEAD /s/:slug/wall`（含末尾斜杠）用同一短链的 `/wall/session` 验证门禁。页面门禁会转发非空 `X-Wall-Agent-Key`，与已有的 Authorization 一起交由 API 判断；有效 `read`/`reply` 钥匙可替代密码，撤销、无效或跨 slug 的钥匙仍不能解锁。`wba_*` Cookie 过滤及普通短链的既有 Authorization/备用头转发规则保留；没有扩大到静态页面或新增其他路径凭据转发。

## 后续获准发布时的顺序

以下仅为操作说明，本轮只做本地修复和复验。

1. 核对实际线上源码与待发布提交，保留 D1 备份或 Time Travel 书签。
2. 确认 0026–0027 前置完成，串行执行 0028 公共入口；如还需 0029，再按[白名单升级说明](WALL_AGENT_GRANTS_UPGRADE.md)执行 0029。使用既有凭据包装时：

   ```bash
   CFCM=/Users/linus/CODE/cf-credential-manager/bin/cfcm.mjs
   node scripts/migrate-wall-attachments.mjs --remote -- node "$CFCM" wrangler a4a41234 --
   ```

3. 确认退出码为 0，回查列、钥匙表和两个索引，比较帖子、附件、钥匙、授权及自增序列。
4. 按实际源码差异先发布 API，再构建并发布 Board；检查钥匙管理来源矩阵、两种钥匙头、密码门禁及旧附件读取。保留旧哈希静态资源兼容流程。

回退应用时保留新增列、表和索引；不通过删除列或业务数据回退。此次修复不新增 Worker secret。

## 本地检查

```bash
node --test test/wall-attachments-migration.test.mjs
node --test test/wall-agent-keys.test.mjs test/wall-agent-keys-origin.test.mjs test/wall-agent-key-page.test.mjs
npm test
npm run build:board
```

迁移测试通过公共 CLI、子进程和临时 SQL 文件调用仓库测试内的离线 SQLite 驱动，覆盖首次、重跑、部分结构、初始化顺序、数据与序列保留、失败传播和严格输出解析。测试内的 `--remote` 只是本地输出契约模拟，不连接远程 D1。直连 API/Board 的处理函数链测试使用本地 SQLite 和内存 R2，不能称作真实浏览器或生产 Service Binding 验证。另用实际 Wrangler 的本地 D1 复验时，须使用隔离配置和 persistence 目录。
