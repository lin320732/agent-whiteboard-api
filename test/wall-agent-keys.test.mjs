import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';
import board from '../src/board.js';
import { resetWallRateLimits } from '../src/wall.js';
import { fixture } from './helpers.mjs';

const ALIAS_PASSWORD = 'wall-keys-pqdv-7711';
const GATE_SECRET = 'test-wall-agent-key-secret';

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

async function makeAlias(f, { slug = 'keys', password = '' } = {}) {
  const upload = await f.request('POST', '/api/files', {
    filename: `${slug}-report.html`,
    html: `<!DOCTYPE html><html><head><title>钥匙图墙 ${slug}</title></head><body>ok</body></html>`,
    scope: 'standalone',
  }, f.worker.auth);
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

async function unlock(f, slug, password, next = '') {
  const body = new URLSearchParams({ password, ...(next ? { next } : {}) }).toString();
  const res = await worker.fetch(new Request(`https://board.test/s/${slug}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  }), f.env, {});
  assert.equal(res.status, 303, await res.text());
  return res.headers.get('Set-Cookie').split(';')[0];
}

async function createKey(f, slug, body = {}, auth = f.admin) {
  return call(f, 'POST', `/api/file-aliases/${slug}/agent-keys`, { body, headers: auth });
}

const bearer = token => ({ Authorization: `Bearer ${token}` });

test('admin issues, lists and revokes wall agent keys; the plaintext appears only once', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'key-admin' });

  // 未登录 401、普通 Agent 403；管理员写操作缺同源 Origin 403
  assert.equal((await call(f, 'GET', '/api/file-aliases/key-admin/agent-keys')).status, 401);
  assert.equal((await call(f, 'GET', '/api/file-aliases/key-admin/agent-keys', { headers: f.worker.auth })).status, 403);
  // GET 允许缺 Origin，明确异源拒绝；写操作必须同源。
  assert.equal((await call(f, 'GET', '/api/file-aliases/key-admin/agent-keys', {
    headers: { Cookie: f.admin.Cookie },
  })).status, 200);
  assert.equal((await call(f, 'GET', '/api/file-aliases/key-admin/agent-keys', {
    headers: { ...f.admin, Origin: 'https://foreign.invalid' },
  })).status, 403);
  assert.equal((await call(f, 'POST', '/api/file-aliases/key-admin/agent-keys', {
    body: { name: '助手' }, headers: { Cookie: f.admin.Cookie },
  })).status, 403);
  assert.equal((await createKey(f, 'missing-slug', { name: '助手' })).status, 404);

  const created = await createKey(f, 'key-admin', { name: '助手-行程' });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const token = created.data.token;
  assert.match(token, /^wak_[0-9a-f]{48}$/);
  assert.deepEqual(created.data.key.scopes, ['read', 'reply']);
  assert.equal(created.data.key.name, '助手-行程');
  assert.equal(created.data.key.revoked, false);
  assert.equal(created.data.key.last_used_at, '');

  // 库里只有 SHA-256，明文绝不落库
  const row = f.DB.sqlite.prepare('SELECT * FROM wall_agent_keys WHERE id=?').get(created.data.key.id);
  assert.equal(row.key_hash, createHash('sha256').update(token).digest('hex'));
  assert.equal(row.key_hash.length, 64);
  assert.equal(JSON.stringify(row).includes(token), false);
  assert.equal(row.slug, 'key-admin');

  const list = await call(f, 'GET', '/api/file-aliases/key-admin/agent-keys', { headers: f.admin });
  assert.equal(list.status, 200);
  assert.equal(list.data.keys.length, 1);
  assert.equal(list.data.keys[0].name, '助手-行程');
  assert.equal(JSON.stringify(list.data).includes(token), false);
  assert.equal(JSON.stringify(list.data).includes(row.key_hash), false);

  // 权限：write scopes 自动补 read；默认 read+reply；非法值 400
  const postKey = await createKey(f, 'key-admin', { name: '助手-发布', scopes: ['post'] });
  assert.equal(postKey.status, 201, JSON.stringify(postKey.data));
  assert.deepEqual(postKey.data.key.scopes, ['read', 'post']);
  const replyKey = await createKey(f, 'key-admin', { name: '助手-回复', scopes: ['reply'] });
  assert.deepEqual(replyKey.data.key.scopes, ['read', 'reply']);
  const readKey = await createKey(f, 'key-admin', { name: '助手-只读', scopes: ['read'] });
  assert.deepEqual(readKey.data.key.scopes, ['read']);

  for (const bad of [{ name: '' }, { name: '名'.repeat(21) }, { name: 'x', scopes: [] }, { name: 'x', scopes: ['write'] }, { name: 'x', scopes: 'read' }]) {
    const res = await createKey(f, 'key-admin', bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }

  // 撤销立即生效；重复撤销幂等；不存在的 id 404
  const revoked = await call(f, 'DELETE', `/api/file-aliases/key-admin/agent-keys/${created.data.key.id}`, { headers: f.admin });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  assert.equal(revoked.data.key.revoked, true);
  assert.match(revoked.data.key.revoked_at, /^\d{4}-\d{2}-\d{2}T/);
  const again = await call(f, 'DELETE', `/api/file-aliases/key-admin/agent-keys/${created.data.key.id}`, { headers: f.admin });
  assert.equal(again.status, 200);
  assert.equal(again.data.key.revoked_at, revoked.data.key.revoked_at);
  assert.equal((await call(f, 'DELETE', '/api/file-aliases/key-admin/agent-keys/9999', { headers: f.admin })).status, 404);
  assert.equal((await call(f, 'PUT', `/api/file-aliases/key-admin/agent-keys/${created.data.key.id}`, { headers: f.admin })).status, 405);
});

test('deleting the short link deletes its wall keys, so a recreated slug cannot revive an old key', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'key-recreate' });
  const issued = await createKey(f, 'key-recreate', { name: '助手-旧' });
  assert.equal(issued.status, 201, JSON.stringify(issued.data));
  assert.equal((await call(f, 'GET', '/s/key-recreate/wall/posts', { headers: bearer(issued.data.token) })).status, 200);

  const removed = await call(f, 'DELETE', '/api/file-aliases/key-recreate', { headers: f.admin });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM wall_agent_keys WHERE slug=?').get('key-recreate').n, 0);

  await makeAlias(f, { slug: 'key-recreate' });
  const revived = await call(f, 'GET', '/s/key-recreate/wall/posts', { headers: bearer(issued.data.token) });
  assert.equal(revived.status, 401);
});

test('a wall agent key replaces the alias password for this slug only, and a revoked key is 401', async () => {
  resetWallRateLimits();
  const f = await fixture();
  f.env.ALIAS_GATE_SECRET = GATE_SECRET;
  await makeAlias(f, { slug: 'key-gate', password: ALIAS_PASSWORD });
  await makeAlias(f, { slug: 'key-gate-other' });

  const issued = await createKey(f, 'key-gate', { name: '助手-读', scopes: ['read'] });
  assert.equal(issued.status, 201, JSON.stringify(issued.data));
  const token = issued.data.token;

  // 未解锁且没有钥匙：仍是密码门禁的 401
  const locked = await call(f, 'GET', '/s/key-gate/wall/posts');
  assert.equal(locked.status, 401);
  assert.deepEqual(locked.data, { ok: false, error: '需要访问密码' });
  assert.equal((await call(f, 'GET', '/s/key-gate/wall/session')).status, 401);

  // 有效钥匙：两种头部都认，session 还告诉调用方自己是谁
  const byBearer = await call(f, 'GET', '/s/key-gate/wall/posts', { headers: bearer(token) });
  assert.equal(byBearer.status, 200, JSON.stringify(byBearer.data));
  assert.deepEqual(byBearer.data.posts, []);
  const byHeader = await call(f, 'GET', '/s/key-gate/wall/session', { headers: { 'X-Wall-Agent-Key': token } });
  assert.equal(byHeader.status, 200);
  assert.deepEqual(byHeader.data.agent, { name: '助手-读', scopes: ['read'] });
  assert.equal(byHeader.data.title, 'key-gate-report');

  // 密码访问的 session 不带 agent 段
  const cookie = await unlock(f, 'key-gate', ALIAS_PASSWORD);
  const byPassword = await call(f, 'GET', '/s/key-gate/wall/session', { headers: { Cookie: cookie } });
  assert.equal(byPassword.status, 200);
  assert.equal('agent' in byPassword.data, false);

  // 别的短链用同一把钥匙：401
  assert.equal((await call(f, 'GET', '/s/key-gate-other/wall/posts', { headers: bearer(token) })).status, 401);
  // 形状对但不存在 / 形状不对：401
  assert.equal((await call(f, 'GET', '/s/key-gate/wall/posts', { headers: bearer(`wak_${'0'.repeat(48)}`) })).status, 401);
  const malformed = await call(f, 'GET', '/s/key-gate/wall/posts', { headers: bearer('wak_short') });
  assert.equal(malformed.status, 401);
  assert.match(malformed.data.error, /格式无效/);
  // 白板 Agent 令牌现在是图墙的另一种身份：没有白名单记录就 403，不会退回密码门禁
  const principalBearer = await call(f, 'GET', '/s/key-gate/wall/posts', { headers: f.worker.auth });
  assert.equal(principalBearer.status, 403);
  assert.equal(principalBearer.data.error, '该 Agent 未获准在此图墙发言');

  // 撤销后立即失效，即使同时带着有效密码 Cookie
  await call(f, 'DELETE', `/api/file-aliases/key-gate/agent-keys/${issued.data.key.id}`, { headers: f.admin });
  const revoked = await call(f, 'GET', '/s/key-gate/wall/posts', { headers: bearer(token) });
  assert.equal(revoked.status, 401);
  assert.match(revoked.data.error, /无效或已撤销/);
  const revokedWithCookie = await call(f, 'GET', '/s/key-gate/wall/posts', { headers: { ...bearer(token), Cookie: cookie } });
  assert.equal(revokedWithCookie.status, 401);
});

test('read cannot write, reply can only reply, post can start threads: the three wall key tiers', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'key-tiers' });

  const readKey = (await createKey(f, 'key-tiers', { name: '助手-只读', scopes: ['read'] })).data.token;
  const replyKey = (await createKey(f, 'key-tiers', { name: '助手-回复', scopes: ['reply'] })).data.token;
  const postKey = (await createKey(f, 'key-tiers', { name: '助手-发布', scopes: ['post'] })).data.token;

  // 主帖由 post 钥匙发出
  const main = await call(f, 'POST', '/s/key-tiers/wall/posts', {
    body: { text: '主贴' },
    headers: bearer(postKey),
  });
  assert.equal(main.status, 201, JSON.stringify(main.data));

  // read：只能读
  assert.equal((await call(f, 'GET', '/s/key-tiers/wall/posts', { headers: bearer(readKey) })).status, 200);
  const readWrite = await call(f, 'POST', '/s/key-tiers/wall/posts', {
    body: { text: '试图发帖', parent_id: main.data.post.id },
    headers: bearer(readKey),
  });
  assert.equal(readWrite.status, 403);
  assert.match(readWrite.data.error, /没有回复权限/);
  const readPost = await call(f, 'POST', '/s/key-tiers/wall/posts', { body: { text: '主帖' }, headers: bearer(readKey) });
  assert.equal(readPost.status, 403);
  assert.match(readPost.data.error, /只能回复/);

  // read：上传也拦住
  const form = new FormData();
  form.append('file', new File(['%PDF-1.7\n%%EOF\n'], 'a.pdf', { type: 'application/pdf' }));
  const readUpload = await worker.fetch(new Request('https://board.test/s/key-tiers/wall/attachments', {
    method: 'POST', body: form, headers: bearer(readKey),
  }), f.env, {});
  assert.equal(readUpload.status, 403);
  assert.match((await readUpload.json()).error, /不能上传/);

  // reply：只能回复，不能发主帖
  const reply = await call(f, 'POST', '/s/key-tiers/wall/posts', {
    body: { text: '回复内容', parent_id: main.data.post.id },
    headers: bearer(replyKey),
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.data));
  assert.equal(reply.data.post.parent_id, main.data.post.id);
  const replyMain = await call(f, 'POST', '/s/key-tiers/wall/posts', { body: { text: '主帖' }, headers: bearer(replyKey) });
  assert.equal(replyMain.status, 403);
  assert.match(replyMain.data.error, /只能回复，不能发主帖/);

  // post：主帖与回复都行
  const postReply = await call(f, 'POST', '/s/key-tiers/wall/posts', {
    body: { text: '发布钥匙也能回复', parent_id: main.data.post.id },
    headers: bearer(postKey),
  });
  assert.equal(postReply.status, 201, JSON.stringify(postReply.data));

  // 回复权限的钥匙可以带附件回复
  const uploaded = await worker.fetch(new Request('https://board.test/s/key-tiers/wall/attachments', {
    method: 'POST',
    body: (() => { const fd = new FormData(); fd.append('file', new File(['%PDF-1.7\n%%EOF\n'], 'b.pdf', { type: 'application/pdf' })); return fd; })(),
    headers: bearer(replyKey),
  }), f.env, {});
  assert.equal(uploaded.status, 201);
  const attachment = (await uploaded.json()).attachment;
  const withFile = await call(f, 'POST', '/s/key-tiers/wall/posts', {
    body: { parent_id: main.data.post.id, text: '', attachments: [{ kind: 'file', id: attachment.id }] },
    headers: bearer(replyKey),
  });
  assert.equal(withFile.status, 201, JSON.stringify(withFile.data));
  assert.equal(withFile.data.post.attachments[0].filename, 'b.pdf');
});

test('agent content is marked with author_kind=agent and the key name, and can never be deleted', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'key-content' });
  const issued = await createKey(f, 'key-content', { name: '助手-行程', scopes: ['post'] });
  const token = issued.data.token;

  const created = await call(f, 'POST', '/s/key-content/wall/posts', {
    body: { text: '行程已更新', name: '冒名的人' },
    headers: bearer(token),
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.post.name, '助手-行程', '名字固定为钥匙名，不允许冒名');
  assert.equal(created.data.post.author_kind, 'agent');
  assert.equal(created.data.post.can_delete, false);
  assert.equal('wall_token' in created.data, false, 'Agent 不发可删除令牌');

  const human = await call(f, 'POST', '/s/key-content/wall/posts', { body: { text: '本人发的', name: '本人' } });
  assert.equal(human.status, 201);
  assert.equal(human.data.post.author_kind, 'human');
  assert.equal(human.data.post.can_delete, true);

  const list = await call(f, 'GET', '/s/key-content/wall/posts', { headers: bearer(token) });
  const agentPost = list.data.posts.find(post => post.id === created.data.post.id);
  assert.equal(agentPost.author_kind, 'agent');
  assert.equal(agentPost.name, '助手-行程');
  assert.equal(agentPost.can_delete, false);
  assert.equal(list.data.posts.find(post => post.id === human.data.post.id).author_kind, 'human');

  const reply = await call(f, 'POST', '/s/key-content/wall/posts', {
    body: { parent_id: created.data.post.id, text: '我自己回复' },
    headers: bearer(token),
  });
  assert.equal(reply.status, 201);
  assert.equal(reply.data.post.author_kind, 'agent');
  const replies = await call(f, 'GET', `/s/key-content/wall/posts/${created.data.post.id}/replies`, { headers: bearer(token) });
  assert.equal(replies.data.replies[0].author_kind, 'agent');
  assert.equal(replies.data.replies[0].name, '助手-行程');

  // 自己发的也不能删（403）；管理员仍可从 /api/wall/posts/:id 删除
  const agentDelete = await call(f, 'DELETE', `/s/key-content/wall/posts/${created.data.post.id}`, { headers: bearer(token) });
  assert.equal(agentDelete.status, 403);
  assert.match(agentDelete.data.error, /不能删除/);
  assert.equal((await call(f, 'GET', '/s/key-content/wall/posts', { headers: bearer(token) })).data.posts.length, 2);

  const adminDelete = await call(f, 'DELETE', `/api/wall/posts/${created.data.post.id}`, { headers: f.admin });
  assert.equal(adminDelete.status, 200, JSON.stringify(adminDelete.data));
  assert.equal(adminDelete.data.deleted_replies, 1);
  assert.equal((await call(f, 'GET', '/s/key-content/wall/posts', { headers: bearer(token) })).data.posts.length, 1);
});

test('each key writes at most 30 posts an hour (429 with Retry-After), and other keys keep their own quota', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'key-quota' });
  const first = (await createKey(f, 'key-quota', { name: '助手一', scopes: ['post'] })).data.token;
  const second = (await createKey(f, 'key-quota', { name: '助手二', scopes: ['post'] })).data.token;

  for (let index = 0; index < 30; index++) {
    const res = await call(f, 'POST', '/s/key-quota/wall/posts', {
      body: { text: `第 ${index} 条` },
      headers: bearer(first),
    });
    assert.equal(res.status, 201, `post ${index}: ${JSON.stringify(res.data)}`);
  }
  const limited = await call(f, 'POST', '/s/key-quota/wall/posts', { body: { text: '第 31 条' }, headers: bearer(first) });
  assert.equal(limited.status, 429);
  assert.match(limited.data.error, /太频繁/);
  const retryAfter = Number(limited.headers.get('Retry-After'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 3600);

  // 另一把钥匙不受影响；读也不受限
  assert.equal((await call(f, 'POST', '/s/key-quota/wall/posts', { body: { text: '另一把' }, headers: bearer(second) })).status, 201);
  assert.equal((await call(f, 'GET', '/s/key-quota/wall/posts', { headers: bearer(first) })).status, 200);
});

test('the key records last_used_at at most once per five minutes', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'key-touch' });
  const issued = await createKey(f, 'key-touch', { name: '助手-到访' });
  const token = issued.data.token;
  const read = () => f.DB.sqlite.prepare('SELECT last_used_at FROM wall_agent_keys WHERE id=?').get(issued.data.key.id).last_used_at;

  assert.equal(read(), '');
  assert.equal((await call(f, 'GET', '/s/key-touch/wall/posts', { headers: bearer(token) })).status, 200);
  const firstUse = read();
  assert.match(firstUse, /^\d{4}-\d{2}-\d{2}T/);
  // 5 分钟内的第二次使用不写库
  assert.equal((await call(f, 'GET', '/s/key-touch/wall/posts', { headers: bearer(token) })).status, 200);
  assert.equal(read(), firstUse);

  // 把时间拨回 6 分钟前：下一次使用会刷新
  const stale = new Date(Date.now() - 6 * 60 * 1000).toISOString();
  f.DB.sqlite.prepare('UPDATE wall_agent_keys SET last_used_at=? WHERE id=?').run(stale, issued.data.key.id);
  assert.equal((await call(f, 'GET', '/s/key-touch/wall/posts', { headers: bearer(token) })).status, 200);
  assert.notEqual(read(), stale);
});

test('the board forwards wak_ keys, X-Wall-Agent-Key and wall-path Bearer tokens, and strips credentials elsewhere', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'key-board' });
  const issued = await createKey(f, 'key-board', { name: '助手-代理', scopes: ['post'] });
  const token = issued.data.token;

  const seen = [];
  const env = {
    API: {
      async fetch(request) {
        seen.push(request);
        return worker.fetch(request, f.env, {});
      },
    },
    ASSETS: { async fetch() { throw Error('wall API must not reach static assets'); } },
  };
  const boardCall = async (path, init = {}) => {
    const res = await board.fetch(new Request(`https://board.test${path}`, init), env);
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: res.status, headers: res.headers, text, data };
  };

  const list = await boardCall('/s/key-board/wall/posts', { headers: bearer(token) });
  assert.equal(list.status, 200, list.text);
  assert.equal(seen.at(-1).headers.get('Authorization'), `Bearer ${token}`);

  const post = await boardCall('/s/key-board/wall/posts', {
    method: 'POST',
    headers: { ...bearer(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '经 Board 代理发布' }),
  });
  assert.equal(post.status, 201, post.text);

  const viaHeader = await boardCall('/s/key-board/wall/posts', { headers: { 'X-Wall-Agent-Key': token } });
  assert.equal(viaHeader.status, 200);
  assert.equal(seen.at(-1).headers.get('X-Wall-Agent-Key'), token);
  assert.equal(seen.at(-1).headers.get('Authorization'), null);

  // 图墙路径上的白板 Agent 令牌会被转发给 API，由 API 按白名单判定（这里未授权 → 403）
  const agentToken = await boardCall('/s/key-board/wall/posts', { headers: f.worker.auth });
  assert.equal(agentToken.status, 403);
  assert.equal(agentToken.data.error, '该 Agent 未获准在此图墙发言');
  assert.equal(seen.at(-1).headers.get('Authorization'), f.worker.auth.Authorization);

  // 加了密码的短链：没有钥匙时仍然是 401，代理也不替客户端补凭据
  const gated = await fixture();
  gated.env.ALIAS_GATE_SECRET = GATE_SECRET;
  await makeAlias(gated, { slug: 'key-board-gated', password: ALIAS_PASSWORD });
  const issuedGated = await createKey(gated, 'key-board-gated', { name: '助手-代理' });
  const gatedSeen = [];
  const gatedEnv = {
    API: { async fetch(request) { gatedSeen.push(request); return worker.fetch(request, gated.env, {}); } },
    ASSETS: { async fetch() { throw Error('wall API must not reach static assets'); } },
  };
  const gatedCall = async (path, init = {}) => board.fetch(new Request(`https://board.test${path}`, init), gatedEnv);
  assert.equal((await gatedCall('/s/key-board-gated/wall/posts')).status, 401);
  const withKey = await gatedCall('/s/key-board-gated/wall/posts', { headers: bearer(issuedGated.data.token) });
  assert.equal(withKey.status, 200);
  await withKey.text();
});
