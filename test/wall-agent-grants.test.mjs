import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import board from '../src/board.js';
import { FILES_SCHEMA } from '../src/files.js';
import { resetWallRateLimits } from '../src/wall.js';
import { fixture } from './helpers.mjs';
import { renderPost, renderReply } from '../web/wall-view.js';
import { sortAgentGrantRows } from '../web/files-ui.js';

const ALIAS_PASSWORD = 'grant-itbo-egjv-9279';
const GATE_SECRET = 'test-wall-agent-grant-secret';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44]);
const bearer = token => ({ Authorization: `Bearer ${token}` });

async function call(f, method, path, { body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await worker.fetch(new Request(`https://board.test${path}`, init), f.env, {});
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: res.status, headers: res.headers, text, data };
}

async function makeAlias(f, { slug = 'grants', password = '', auth = f.worker.auth } = {}) {
  const upload = await f.request('POST', '/api/files', {
    filename: `${slug}-report.html`,
    html: `<!DOCTYPE html><html><head><title>白名单图墙 ${slug}</title></head><body>ok</body></html>`,
    scope: 'standalone',
  }, auth);
  assert.equal(upload.status, 201, JSON.stringify(upload.data));
  const res = await f.request('POST', '/api/file-aliases', {
    slug,
    file_id: upload.data.id,
    rewrite_for_cn: false,
    ...(password ? { password } : {}),
  }, f.admin);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.alias;
}

function putGrants(f, slug, grants, auth = f.admin) {
  return call(f, 'PUT', `/api/file-aliases/${encodeURIComponent(slug)}/agent-grants`, { body: { grants }, headers: auth });
}

function getGrants(f, slug, auth = f.admin) {
  return call(f, 'GET', `/api/file-aliases/${encodeURIComponent(slug)}/agent-grants`, { headers: auth });
}

function grantOf(result, principalId) {
  return result.data.grants.find(grant => grant.principal_id === principalId);
}

test('admin lists and replaces per-slug agent grants, with validation and active-first account data', async () => {
  const f = await fixture();
  await makeAlias(f, { slug: 'grant-admin' });
  const humanId = f.DB.sqlite.prepare("SELECT id FROM principals WHERE kind='human' LIMIT 1").get().id;

  assert.equal((await getGrants(f, 'grant-admin', {})).status, 401);
  assert.equal((await getGrants(f, 'grant-admin', f.worker.auth)).status, 403);
  // 写操作必须同源（只有 Cookie、没有 Origin）
  assert.equal((await putGrants(f, 'grant-admin', [], { Cookie: f.admin.Cookie })).status, 403);
  assert.equal((await getGrants(f, 'missing-slug')).status, 404);

  const empty = await getGrants(f, 'grant-admin');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.grants, []);

  for (const body of [
    null,
    {},
    { grants: {} },
    { grants: [{ principal_id: 'x', can_reply: true }] },
    { grants: [{ principal_id: 0, can_reply: true }] },
    { grants: [{ principal_id: humanId, can_reply: true }] },
    { grants: [{ principal_id: 99999, can_reply: true }] },
    { grants: [{ principal_id: f.worker.id, can_reply: true }, { principal_id: f.worker.id, can_post: true }] },
  ]) {
    const res = await call(f, 'PUT', '/api/file-aliases/grant-admin/agent-grants', { body, headers: f.admin });
    assert.equal(res.status, 400, JSON.stringify(body));
  }

  // 两项都 false 可以保存，但使用时和没有权限一样是 403。
  const inert = await putGrants(f, 'grant-admin', [{ principal_id: f.worker.id, can_reply: 0, can_post: 0 }]);
  assert.equal(inert.status, 200, JSON.stringify(inert.data));
  assert.equal((await call(f, 'GET', '/s/grant-admin/wall/posts', {
    headers: bearer(f.worker.auth.Authorization.slice(7)),
  })).status, 403);

  const replyOnly = await putGrants(f, 'grant-admin', [{ principal_id: f.worker.id, can_reply: 1, can_post: 0 }]);
  assert.equal(replyOnly.status, 200, JSON.stringify(replyOnly.data));
  assert.equal(replyOnly.data.grants.length, 1);
  const grant = grantOf(replyOnly, f.worker.id);
  assert.deepEqual(Object.keys(grant).sort(), ['can_post', 'can_reply', 'created_at', 'name', 'principal_id', 'username']);
  assert.equal(grant.name, 'Worker');
  assert.equal(grant.username, 'worker');
  assert.equal(grant.can_reply, 1);
  assert.equal(grant.can_post, 0);
  assert.match(grant.created_at, /^\d{4}-\d{2}-\d{2}T/);
  const createdAt = grant.created_at;
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM wall_agent_grants WHERE slug=?').get('grant-admin').n, 1);

  // 整体替换：旧记录被删、新记录写入；未变化的行保留 created_at。
  const replaced = await putGrants(f, 'grant-admin', [
    { principal_id: f.worker.id, can_reply: true, can_post: true },
    { principal_id: f.host.id, can_reply: true, can_post: false },
  ]);
  assert.equal(replaced.status, 200, JSON.stringify(replaced.data));
  assert.equal(replaced.data.grants.length, 2);
  assert.equal(grantOf(replaced, f.worker.id).can_post, 1);
  assert.equal(grantOf(replaced, f.worker.id).created_at, createdAt);
  assert.equal(grantOf(replaced, f.host.id).name, 'Host');
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM wall_agent_grants WHERE slug=?').get('grant-admin').n, 2);

  const cleared = await putGrants(f, 'grant-admin', []);
  assert.deepEqual(cleared.data.grants, []);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM wall_agent_grants WHERE slug=?').get('grant-admin').n, 0);

  // 最小只读账号接口：只给管理员，有 id/username/name/active。
  const agents = await call(f, 'GET', '/api/admin/agents', { headers: f.admin });
  assert.equal(agents.status, 200);
  const workerRow = agents.data.accounts.find(account => account.id === f.worker.id);
  assert.equal(workerRow.name, 'Worker');
  assert.equal(workerRow.username, 'worker');
  assert.equal(workerRow.active, 1);
  assert.equal((await call(f, 'GET', '/api/admin/agents', { headers: f.worker.auth })).status, 403);

  // 删除短链时白名单一起清掉：重建同名短链不会让旧授权复活。
  await putGrants(f, 'grant-admin', [{ principal_id: f.worker.id, can_post: true }]);
  assert.equal((await call(f, 'DELETE', '/api/file-aliases/grant-admin', { headers: f.admin })).status, 200);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM wall_agent_grants WHERE slug=?').get('grant-admin').n, 0);
  await makeAlias(f, { slug: 'grant-admin' });
  assert.deepEqual((await getGrants(f, 'grant-admin')).data.grants, []);
  assert.equal((await call(f, 'GET', '/s/grant-admin/wall/posts', { headers: bearer(f.worker.auth.Authorization.slice(7)) })).status, 403);
});

test('a principal agent token reads, replies with can_reply, and only starts threads with can_post', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'grant-auth' });
  const token = f.worker.auth.Authorization.slice(7);

  // 没有白名单记录：明确 403，不退化成密码/匿名通路。
  const denied = await call(f, 'GET', '/s/grant-auth/wall/posts', { headers: bearer(token) });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error, '该 Agent 未获准在此图墙发言');
  assert.equal((await call(f, 'GET', '/s/grant-auth/wall/session', { headers: bearer(token) })).status, 403);

  await putGrants(f, 'grant-auth', [{ principal_id: f.worker.id, can_reply: true }]);
  const read = await call(f, 'GET', '/s/grant-auth/wall/posts', { headers: bearer(token) });
  assert.equal(read.status, 200, JSON.stringify(read.data));
  const session = await call(f, 'GET', '/s/grant-auth/wall/session', { headers: bearer(token) });
  assert.equal(session.status, 200);
  assert.deepEqual(session.data.agent, { name: 'Worker', scopes: ['read', 'reply'] });

  const humanMain = await call(f, 'POST', '/s/grant-auth/wall/posts', { body: { text: '主贴', name: '本人' } });
  assert.equal(humanMain.status, 201, JSON.stringify(humanMain.data));

  // 回复档：附件上传、回复可以，主帖 403。
  const form = new FormData();
  form.append('file', new File(['%PDF-1.7\n%%EOF\n'], 'a.pdf', { type: 'application/pdf' }));
  const upload = await worker.fetch(new Request('https://board.test/s/grant-auth/wall/attachments', {
    method: 'POST', body: form, headers: bearer(token),
  }), f.env, {});
  assert.equal(upload.status, 201, await upload.clone().text());
  const attachment = (await upload.json()).attachment;

  const imageForm = new FormData();
  imageForm.append('file', new File([PNG_BYTES], 'pixel.png', { type: 'image/png' }));
  const imageUpload = await worker.fetch(new Request('https://board.test/s/grant-auth/wall/images', {
    method: 'POST', body: imageForm, headers: bearer(token),
  }), f.env, {});
  assert.equal(imageUpload.status, 201, await imageUpload.clone().text());
  const image = (await imageUpload.json()).image;

  const reply = await call(f, 'POST', '/s/grant-auth/wall/posts', {
    body: {
      parent_id: humanMain.data.post.id,
      text: '账号回复',
      name: '冒名的人',
      image_ids: [image.id],
      attachments: [{ kind: 'file', id: attachment.id }],
    },
    headers: bearer(token),
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.data));
  assert.equal(reply.data.post.name, 'Worker', '显示名固定为账号名');
  assert.equal(reply.data.post.author_kind, 'agent');
  assert.equal(reply.data.post.agent_principal_id, f.worker.id);
  assert.equal(reply.data.post.can_delete, false);
  assert.equal('wall_token' in reply.data, false);
  assert.equal(reply.data.post.images[0].id, image.id);
  assert.equal(reply.data.post.attachments[0].filename, 'a.pdf');
  assert.equal(f.DB.sqlite.prepare('SELECT author_kind, agent_principal_id FROM wall_posts WHERE id=?').get(reply.data.post.id).agent_principal_id, f.worker.id);

  const mainDenied = await call(f, 'POST', '/s/grant-auth/wall/posts', { body: { text: '主帖' }, headers: bearer(token) });
  assert.equal(mainDenied.status, 403);
  assert.match(mainDenied.data.error, /只能回复，不能发主帖/);

  // 主帖档：可以发主帖（也仍可回复）。
  await putGrants(f, 'grant-auth', [{ principal_id: f.worker.id, can_reply: true, can_post: true }]);
  const main = await call(f, 'POST', '/s/grant-auth/wall/posts', { body: { text: '账号主帖' }, headers: bearer(token) });
  assert.equal(main.status, 201, JSON.stringify(main.data));
  assert.equal(main.data.post.author_kind, 'agent');
  assert.equal(main.data.post.agent_principal_id, f.worker.id);
  assert.equal(main.data.post.name, 'Worker');

  const list = await call(f, 'GET', '/s/grant-auth/wall/posts', { headers: bearer(token) });
  const listedReply = list.data.posts.find(post => post.id === humanMain.data.post.id).replies.find(item => item.id === reply.data.post.id);
  assert.equal(listedReply.agent_principal_id, f.worker.id);
  assert.equal(listedReply.name, 'Worker');
  assert.equal(listedReply.author_kind, 'agent');
  const listedMain = list.data.posts.find(post => post.id === main.data.post.id);
  assert.equal(listedMain.agent_principal_id, f.worker.id);

  const replies = await call(f, 'GET', `/s/grant-auth/wall/posts/${humanMain.data.post.id}/replies`, { headers: bearer(token) });
  assert.equal(replies.data.replies[0].agent_principal_id, f.worker.id);

  // 白板会话不等于 Agent 身份：带 wb_session 在开放短链发言仍是 human，密码门禁也不认会话。
  const viaSession = await call(f, 'POST', '/s/grant-auth/wall/posts', {
    body: { text: '会话发帖', name: '本人' }, headers: { Cookie: f.admin.Cookie },
  });
  assert.equal(viaSession.status, 201);
  assert.equal(viaSession.data.post.author_kind, 'human');
  assert.equal(viaSession.data.post.agent_principal_id, null);

  f.env.ALIAS_GATE_SECRET = GATE_SECRET;
  await makeAlias(f, { slug: 'grant-locked', password: ALIAS_PASSWORD });  await putGrants(f, 'grant-locked', [{ principal_id: f.worker.id, can_reply: true }]);
  const sessionOnly = await call(f, 'GET', '/s/grant-locked/wall/posts', { headers: { Cookie: f.admin.Cookie } });
  assert.equal(sessionOnly.status, 401);
  assert.equal(sessionOnly.data.error, '需要访问密码');
  assert.equal((await call(f, 'GET', '/s/grant-locked/wall/posts', { headers: bearer(token) })).status, 200);
});

test('invalid, human, legacy, disabled and rotated credentials are rejected per request', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'grant-id' });
  await putGrants(f, 'grant-id', [
    { principal_id: f.worker.id, can_reply: true },
    { principal_id: f.checker.id, can_post: true },
  ]);

  const invalid = await call(f, 'GET', '/s/grant-id/wall/posts', { headers: bearer(`wba_${'0'.repeat(64)}`) });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.data.error, '图墙只接受有效的 Agent 令牌');
  assert.equal((await call(f, 'GET', '/s/grant-id/wall/posts', { headers: bearer('garbage') })).status, 401);
  assert.equal((await call(f, 'GET', '/s/grant-id/wall/posts', { headers: bearer('test-legacy') })).status, 401);

  const human = await f.request('POST', '/api/admin/users', { username: 'pub', name: '人类发布者', role: 'publisher' }, f.admin);
  assert.equal(human.status, 201, JSON.stringify(human.data));
  assert.equal((await call(f, 'GET', '/s/grant-id/wall/posts', { headers: bearer(human.data.muse_token) })).status, 401);

  const checkerToken = f.checker.auth.Authorization.slice(7);
  assert.equal((await call(f, 'GET', '/s/grant-id/wall/posts', { headers: bearer(checkerToken) })).status, 200);
  const rotated = await f.request('POST', `/api/admin/agents/${f.checker.id}/rotate`, {}, f.admin);
  assert.equal(rotated.status, 200, JSON.stringify(rotated.data));
  assert.equal((await call(f, 'GET', '/s/grant-id/wall/posts', { headers: bearer(checkerToken) })).status, 401);
  assert.equal((await call(f, 'GET', '/s/grant-id/wall/posts', { headers: bearer(rotated.data.token) })).status, 200);

  // 停用账号后令牌立即失效；重新启用账号也不会让旧令牌复活（轮换已停用旧凭据）。
  const revoked = await f.request('POST', `/api/admin/agents/${f.worker.id}/revoke`, {}, f.admin);
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  assert.equal((await call(f, 'GET', '/s/grant-id/wall/posts', { headers: bearer(f.worker.auth.Authorization.slice(7)) })).status, 401);
  assert.equal(f.DB.sqlite.prepare('SELECT active FROM principals WHERE id=?').get(f.worker.id).active, 0);

  // 白名单是按短链独立的：换一个短链，同一账号仍是 403。
  await makeAlias(f, { slug: 'grant-other', auth: f.host.auth });
  const other = await call(f, 'GET', '/s/grant-other/wall/posts', { headers: bearer(rotated.data.token) });
  assert.equal(other.status, 403);
  assert.equal(other.data.error, '该 Agent 未获准在此图墙发言');
});

test('principal agent writes are limited to 30 per hour, separately from keys and other accounts', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'grant-quota' });
  await putGrants(f, 'grant-quota', [
    { principal_id: f.host.id, can_post: true },
    { principal_id: f.checker.id, can_post: true },
  ]);
  const hostToken = f.host.auth.Authorization.slice(7);
  const checkerToken = f.checker.auth.Authorization.slice(7);

  for (let index = 0; index < 30; index++) {
    const res = await call(f, 'POST', '/s/grant-quota/wall/posts', {
      body: { text: `第 ${index} 条` },
      headers: bearer(hostToken),
    });
    assert.equal(res.status, 201, `post ${index}: ${JSON.stringify(res.data)}`);
  }
  const limited = await call(f, 'POST', '/s/grant-quota/wall/posts', { body: { text: '第 31 条' }, headers: bearer(hostToken) });
  assert.equal(limited.status, 429);
  assert.match(limited.data.error, /太频繁/);
  const retryAfter = Number(limited.headers.get('Retry-After'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 3600);

  assert.equal((await call(f, 'POST', '/s/grant-quota/wall/posts', { body: { text: '另一个账号' }, headers: bearer(checkerToken) })).status, 201);
  assert.equal((await call(f, 'GET', '/s/grant-quota/wall/posts', { headers: bearer(hostToken) })).status, 200);

  // 同一短链的 wak_ 钥匙单独计额度，不受账号限速影响。
  const key = await call(f, 'POST', '/api/file-aliases/grant-quota/agent-keys', {
    body: { name: '钥匙', scopes: ['post'] }, headers: f.admin,
  });
  assert.equal(key.status, 201, JSON.stringify(key.data));
  assert.equal((await call(f, 'POST', '/s/grant-quota/wall/posts', {
    body: { text: '钥匙发帖' }, headers: bearer(key.data.token),
  })).status, 201);
});

test('the board forwards Authorization only on /s/<slug>/wall paths and keeps report pages credential-free', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'grant-board' });
  await putGrants(f, 'grant-board', [{ principal_id: f.worker.id, can_reply: true }]);
  const token = f.worker.auth.Authorization.slice(7);

  const seen = [];
  const env = {
    API: {
      async fetch(request) {
        seen.push(request);
        return worker.fetch(request, f.env, {});
      },
    },
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/wall.html') return new Response('<!DOCTYPE html><html><body>wall</body></html>', {
          status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
        throw Error(`unexpected asset ${path}`);
      },
    },
  };
  const boardCall = async (path, init = {}) => {
    const res = await board.fetch(new Request(`https://board.test${path}`, init), env);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    return { status: res.status, headers: res.headers, text, data };
  };

  const list = await boardCall('/s/grant-board/wall/posts', { headers: bearer(token) });
  assert.equal(list.status, 200, list.text);
  assert.equal(seen.at(-1).headers.get('Authorization'), `Bearer ${token}`);
  assert.equal(new URL(seen.at(-1).url).pathname, '/s/grant-board/wall/posts');

  const post = await boardCall('/s/grant-board/wall/posts', {
    method: 'POST',
    headers: { ...bearer(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '经 Board 用账号令牌发布' }),
  });
  // 只有回复档，发主帖被 API 拒绝，但授权头确实到了 API。
  assert.equal(post.status, 403);
  assert.equal(seen.at(-1).headers.get('Authorization'), `Bearer ${token}`);

  // 图墙页面本身的 gate 请求也带 Authorization，页面可以按账号白名单打开。
  const page = await boardCall('/s/grant-board/wall', { headers: bearer(token) });
  assert.equal(page.status, 200, page.text);
  assert.equal(seen.at(-1).headers.get('Authorization'), `Bearer ${token}`);
  assert.equal(new URL(seen.at(-1).url).pathname, '/s/grant-board/wall/session');

  // 报告页与其它 /s/* 路径仍然剥掉 Authorization。
  const report = await boardCall('/s/grant-board', { headers: bearer(token) });
  assert.equal(report.status, 200, report.text);
  assert.equal(seen.at(-1).headers.get('Authorization'), null);
  const other = await boardCall('/s/grant-board/extra', { headers: bearer(token) });
  assert.equal(seen.at(-1).headers.get('Authorization'), null);
  assert.notEqual(other.status, 200);

  // 没有白名单的 Agent 令牌在 Board 上仍是 403，不会被当成密码或匿名。
  const noGrant = await boardCall('/s/grant-board/wall/posts', { headers: bearer(f.checker.auth.Authorization.slice(7)) });
  assert.equal(noGrant.status, 403);
  assert.equal(noGrant.data.error, '该 Agent 未获准在此图墙发言');
});

test('one-time wall migration 0029 adds agent_principal_id and the grant table; schema stays in sync', () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0026-wall-posts.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0027-wall-replies.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0028-wall-attachments.sql', import.meta.url), 'utf8'));
  sqlite.prepare('INSERT INTO wall_posts (slug, name, text, images, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('legacy', '旧昵称', '迁移前的帖子', '[]', '2026-12-01T00:00:00.000Z');

  const migration = readFileSync(new URL('../migrations/0029-wall-agent-grants.sql', import.meta.url), 'utf8');
  sqlite.exec(migration);
  const columns = sqlite.prepare('PRAGMA table_info(wall_posts)').all().map(row => row.name);
  assert.deepEqual(columns.slice(-3), ['attachments', 'author_kind', 'agent_principal_id'], 'ALTER 追加在末尾，与新库 schema 的列顺序一致');
  assert.equal(sqlite.prepare('SELECT agent_principal_id FROM wall_posts WHERE slug=?').get('legacy').agent_principal_id, null);

  const grantColumns = sqlite.prepare('PRAGMA table_info(wall_agent_grants)').all();
  assert.deepEqual(grantColumns.map(row => row.name), ['slug', 'principal_id', 'can_reply', 'can_post', 'created_at']);
  assert.deepEqual(grantColumns.filter(row => row.pk).map(row => row.name).sort(), ['principal_id', 'slug']);
  assert.equal(grantColumns.find(row => row.name === 'can_reply').dflt_value, '1');
  assert.equal(grantColumns.find(row => row.name === 'can_post').dflt_value, '0');
  assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='wall_agent_grants_principal'").get());

  // The repeatable deployment entry is exercised by wall-agent-grants-migration.test.mjs.
  // This fixture checks the one-time SQL and new-database schema, not duplicate-column errors.
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM wall_posts').get().n, 1);

  const schemaSql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  for (const source of [schemaSql, FILES_SCHEMA]) {
    assert.match(source, /wall_posts \(id INTEGER PRIMARY KEY AUTOINCREMENT[\s\S]*?author_kind TEXT NOT NULL DEFAULT 'human', agent_principal_id INTEGER\);/);
    assert.match(source, /CREATE TABLE IF NOT EXISTS wall_agent_grants \(slug TEXT NOT NULL, principal_id INTEGER NOT NULL, can_reply INTEGER NOT NULL DEFAULT 1, can_post INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY\(slug, principal_id\)\);/);
    assert.match(source, /CREATE INDEX IF NOT EXISTS wall_agent_grants_principal ON wall_agent_grants\(principal_id\);/);
  }

  resetWallRateLimits();
  return fixture().then(async f => {
    const cols = f.DB.sqlite.prepare('PRAGMA table_info(wall_posts)').all().map(row => row.name);
    assert.equal(cols.at(-1), 'agent_principal_id');
    assert.ok(f.DB.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='wall_agent_grants'").get());
    await makeAlias(f, { slug: 'grant-schema' });
    assert.equal((await call(f, 'GET', '/s/grant-schema/wall/posts')).status, 200);
  });
});

test('principal agent posts and replies render as 助手 · 账号名, while keys keep their badge', () => {
  const principalPost = {
    id: 7, name: 'Worker', text: '账号发布', author_kind: 'agent', agent_principal_id: 3,
    created_at: new Date().toISOString(), replies: [],
  };
  const html = renderPost(principalPost, { now: Date.now() });
  assert.match(html, /助手 · Worker/);
  assert.doesNotMatch(html, /wall-agent-badge/);

  const keyPost = { ...principalPost, agent_principal_id: null, name: '钥匙名' };
  assert.match(renderPost(keyPost, { now: Date.now() }), /钥匙名<span class="wall-agent-badge">助手<\/span>/);

  const reply = renderReply({ id: 8, name: 'Worker', text: '账号回复', author_kind: 'agent', agent_principal_id: 3, created_at: new Date().toISOString() }, { now: Date.now() });
  assert.match(reply, /助手 · Worker/);
  assert.doesNotMatch(reply, /wall-agent-badge/);
});

test('agent grant rows put active accounts first and mirror the saved replies/posts flags', () => {
  const rows = sortAgentGrantRows(
    [
      { id: 3, username: 'inactive', name: '停用', active: 0 },
      { id: 2, username: 'worker', name: 'Worker', active: 1 },
      { id: 1, username: 'host', name: 'Host', active: 1 },
    ],
    [
      { principal_id: 3, can_reply: 1, can_post: 1, created_at: '2026-12-04T00:00:00.000Z' },
      { principal_id: 2, can_reply: 1, can_post: 0, created_at: '2026-12-04T00:00:00.000Z' },
    ],
  );
  assert.deepEqual(rows.map(row => row.id), [1, 2, 3]);
  assert.deepEqual(rows.map(row => [row.id, row.can_reply, row.can_post]), [[1, false, false], [2, true, false], [3, true, true]]);
  assert.equal(rows[0].active, true);
  assert.equal(rows[2].active, false);
});
