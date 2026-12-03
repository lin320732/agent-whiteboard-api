import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import board from '../src/board.js';
import { FILES_SCHEMA, injectWallEntry, rewriteHtmlForCn } from '../src/files.js';
import { canDeletePost } from '../web/wall-view.js';
import { resetWallRateLimits } from '../src/wall.js';
import { fixture } from './helpers.mjs';

const GATE_SECRET = 'test-wall-gate-secret';
const ALIAS_PASSWORD = 'wall-test-pass-2026';
// 别名页面现在一律带「图墙 · 足迹」入口；比较报告正文时先去掉这个固定块。
const withoutWallEntry = html => String(html).replace(/<details data-wall-entry[\s\S]*?<\/details>/, '');
const GATE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'";
const REPORT_BODY = 'WALL-REPORT-BODY-SECRET';
const REPORT_HTML = `<!DOCTYPE html><html><head><title>活动报告</title></head><body><h1>${REPORT_BODY}</h1></body></html>`;

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01,
]);

async function call(f, method, path, { body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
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

async function makeAlias(f, { slug = 'activity', password = '', rewrite = true, filename = 'wall-report.html' } = {}) {
  const upload = await f.request('POST', '/api/files', { filename, html: REPORT_HTML, scope: 'standalone' }, f.worker.auth);
  assert.equal(upload.status, 201, JSON.stringify(upload.data));
  const res = await f.request('POST', '/api/file-aliases', {
    slug,
    file_id: upload.data.id,
    rewrite_for_cn: rewrite,
    ...(password ? { password } : {}),
  }, f.admin);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return { file: upload.data, alias: res.data.alias };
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

function pngFile(name = 'photo.png') {
  return new File([PNG_BYTES], name, { type: 'image/png' });
}

async function uploadImage(f, slug, { headers = {}, file = pngFile() } = {}) {
  const form = new FormData();
  form.append('file', file);
  return call(f, 'POST', `/s/${slug}/wall/images`, { body: form, headers });
}

async function postText(f, slug, text, { headers = {}, name = '', imageIds } = {}) {
  return call(f, 'POST', `/s/${slug}/wall/posts`, {
    body: { text, name, ...(imageIds ? { image_ids: imageIds } : {}) },
    headers,
  });
}

async function postReply(f, slug, parentId, text, { headers = {}, name = '', imageIds } = {}) {
  return call(f, 'POST', `/s/${slug}/wall/posts`, {
    body: { text, name, parent_id: parentId, ...(imageIds ? { image_ids: imageIds } : {}) },
    headers,
  });
}

async function adminLogin(f, username) {
  const created = await f.request('POST', '/api/admin/users', { username, name: 'Wall Admin', role: 'admin' }, f.admin);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const login = await f.request('POST', '/api/auth/login', { username, password: created.data.password });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  return login.cookie.split(';')[0];
}

const storedRows = (f, id) => f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM stored_files WHERE id=?').get(id).n;
const wallRows = (f, slug) => f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM wall_posts WHERE slug=?').get(slug).n;
const storedKey = (f, id) => f.DB.sqlite.prepare('SELECT r2_key FROM stored_files WHERE id=?').get(id)?.r2_key;

async function gatedFixture(options = {}) {
  resetWallRateLimits();
  const f = await fixture();
  f.env.ALIAS_GATE_SECRET = GATE_SECRET;
  const { alias } = await makeAlias(f, { password: ALIAS_PASSWORD, ...options });
  const cookie = await unlock(f, alias.slug, ALIAS_PASSWORD);
  return { f, alias, cookie };
}

test('locked wall serves only the password page: no posts, no image addresses, 401 on every API', async () => {
  const { f, alias, cookie } = await gatedFixture();
  const created = await postText(f, alias.slug, 'LOCKED-SECRET-TEXT', { headers: { Cookie: cookie } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const image = await uploadImage(f, alias.slug, { headers: { Cookie: cookie } });
  assert.equal(image.status, 201, JSON.stringify(image.data));

  // 页面：给密码页，带上 next，正文与图片地址一个字都不出现
  const page = await call(f, 'GET', `/s/${alias.slug}/wall`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('Content-Security-Policy'), GATE_CSP);
  assert.equal(page.headers.get('Cache-Control'), 'no-store');
  assert.match(page.text, /此图墙需要访问密码/);
  assert.match(page.text, /进入图墙/);
  assert.match(page.text, new RegExp(`<input type="hidden" name="next" value="/s/${alias.slug}/wall">`));
  assert.doesNotMatch(page.text, /LOCKED-SECRET-TEXT/);
  assert.doesNotMatch(page.text, /\/api\/files\//);
  assert.doesNotMatch(page.text, /活动报告/);

  const head = await call(f, 'HEAD', `/s/${alias.slug}/wall`);
  assert.equal(head.status, 401);
  assert.equal(head.text, '');
  assert.equal(head.headers.get('ETag'), null);

  // 接口：一律 401，不回帖子数量、不回图片地址
  for (const [method, path] of [
    ['GET', 'session'],
    ['GET', 'posts'],
    ['GET', 'posts?limit=1'],
    ['GET', `posts/${created.data.post.id}/replies`],
    ['POST', 'posts'],
    ['POST', 'images'],
    ['DELETE', 'posts/1'],
  ]) {
    const res = await call(f, method, `/s/${alias.slug}/wall/${path}`, method === 'POST' ? { body: { text: 'x' } } : {});
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.deepEqual(res.data, { ok: false, error: '需要访问密码' });
    assert.doesNotMatch(res.text, /LOCKED-SECRET-TEXT/);
    assert.doesNotMatch(res.text, new RegExp(image.data.image.id));
  }

  // 回复接口与带 parent_id 的发帖同样在门禁之后：401，不泄露回复数量或内容
  const lockedReply = await call(f, 'POST', `/s/${alias.slug}/wall/posts`, {
    body: { text: 'LOCKED-REPLY-TEXT', parent_id: created.data.post.id },
  });
  assert.equal(lockedReply.status, 401);
  assert.deepEqual(lockedReply.data, { ok: false, error: '需要访问密码' });
  assert.doesNotMatch(lockedReply.text, /LOCKED-REPLY-TEXT|reply_count/);
  const lockedReplies = await call(f, 'GET', `/s/${alias.slug}/wall/posts/${created.data.post.id}/replies`);
  assert.equal(lockedReplies.status, 401);
  assert.deepEqual(lockedReplies.data, { ok: false, error: '需要访问密码' });
  assert.doesNotMatch(lockedReplies.text, /LOCKED-SECRET-TEXT|reply_count|replies/);

  // 别的 slug 的 cookie 不算解锁
  const foreign = await call(f, 'GET', `/s/${alias.slug}/wall/posts`, { headers: { Cookie: cookie.replace(/^wba_[^=]*=/, 'wba_other=') } });
  assert.equal(foreign.status, 401);

  // 解锁后同一路径立即可读
  const unlocked = await call(f, 'GET', `/s/${alias.slug}/wall/posts`, { headers: { Cookie: cookie } });
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.data.posts[0].text, 'LOCKED-SECRET-TEXT');

  // 受密码保护但服务端缺密钥：失败关闭（503），绝不放行
  const secret = f.env.ALIAS_GATE_SECRET;
  delete f.env.ALIAS_GATE_SECRET;
  const noKey = await call(f, 'GET', `/s/${alias.slug}/wall/posts`, { headers: { Cookie: cookie } });
  assert.equal(noKey.status, 503);
  f.env.ALIAS_GATE_SECRET = secret;
});

test('unlocking with next returns to the wall page, and open aliases need no password', async () => {
  const f = await fixture();
  f.env.ALIAS_GATE_SECRET = GATE_SECRET;
  const { alias } = await makeAlias(f, { slug: 'next-target', password: ALIAS_PASSWORD });

  const gatePage = await call(f, 'GET', `/s/${alias.slug}/wall`);
  assert.equal(gatePage.status, 200);
  assert.match(gatePage.text, /name="next" value="\/s\/next-target\/wall"/);

  const cookie = await unlock(f, alias.slug, ALIAS_PASSWORD, `/s/${alias.slug}/wall`);
  assert.match(cookie, /^wba_next-target=[a-f0-9]{64}$/);
  const session = await call(f, 'GET', `/s/${alias.slug}/wall/session`, { headers: { Cookie: cookie } });
  assert.equal(session.status, 200);
  assert.equal(session.data.title, 'wall-report');

  // 开放别名（没有密码）：图墙直接可读写，页面 302 到 Board 静态页
  const open = await makeAlias(f, { slug: 'open-wall', rewrite: false, filename: 'open-report.html' });
  const opened = await call(f, 'GET', `/s/${open.alias.slug}/wall`);
  assert.equal(opened.status, 302);
  assert.equal(opened.headers.get('Location'), 'https://board.test/s/open-wall/wall');
  const created = await postText(f, open.alias.slug, '任何人都能留足迹');
  assert.equal(created.status, 201, JSON.stringify(created.data));
});

test('posts list newest first, paginate with before, and never leak author token hashes', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'timeline', rewrite: false });
  const created = [];
  for (const [index, text] of ['第一条', '第二条', '第三条'].entries()) {
    const res = await postText(f, 'timeline', text, { headers: { 'CF-Connecting-IP': `198.51.100.${10 + index}` } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    created.push(res.data.post);
  }

  const first = await call(f, 'GET', '/s/timeline/wall/posts?limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.posts.map(post => post.text), ['第三条', '第二条']);
  assert.equal(first.data.next_before, first.data.posts[1].id);
  assert.equal(JSON.stringify(first.data).includes('author_token_hash'), false);

  const second = await call(f, 'GET', `/s/timeline/wall/posts?before=${first.data.next_before}&limit=2`);
  assert.equal(second.status, 200);
  assert.deepEqual(second.data.posts.map(post => post.text), ['第一条']);
  assert.equal(second.data.next_before, null);

  // 游标不存在 / 非法：400，不返回内容
  for (const before of ['0', 'abc', '99999']) {
    const bad = await call(f, 'GET', `/s/timeline/wall/posts?before=${before}`);
    assert.equal(bad.status, 400, before);
    assert.equal(bad.data.ok, false);
  }

  // 默认分页大小、limit 上限都受限
  const huge = await call(f, 'GET', '/s/timeline/wall/posts?limit=9999');
  assert.equal(huge.status, 200);
  assert.equal(huge.data.posts.length, 3);

  // 同一秒写入的多条帖子靠 (created_at, id) 游标分页：不漏读、不重读
  f.DB.sqlite.prepare('UPDATE wall_posts SET created_at=? WHERE slug=?').run('2026-12-03T00:00:00.000Z', 'timeline');
  const sameTimeFirst = await call(f, 'GET', '/s/timeline/wall/posts?limit=2');
  assert.deepEqual(sameTimeFirst.data.posts.map(post => post.id), [created[2].id, created[1].id]);
  const sameTimeSecond = await call(f, 'GET', `/s/timeline/wall/posts?limit=2&before=${sameTimeFirst.data.next_before}`);
  assert.deepEqual(sameTimeSecond.data.posts.map(post => post.id), [created[0].id]);
  assert.equal(sameTimeSecond.data.next_before, null);
});

test('wall migration 0026 is repeatable and matches the fresh schema the worker creates', async () => {
  const migration = readFileSync(new URL('../migrations/0026-wall-posts.sql', import.meta.url), 'utf8');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(migration);
  sqlite.exec(migration); // 幂等：重复执行不报错
  const columns = sqlite.prepare('PRAGMA table_info(wall_posts)').all().map(row => row.name);
  assert.deepEqual(columns, ['id', 'slug', 'name', 'text', 'images', 'created_at', 'status', 'author_token_hash', 'ip_hash']);
  const indexSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='wall_posts_slug_created'").get()?.sql || '';
  assert.match(indexSql, /slug, created_at DESC, id DESC/);

  const schemaSql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  for (const source of [schemaSql, FILES_SCHEMA]) {
    assert.match(source, /CREATE TABLE IF NOT EXISTS wall_posts \(id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL/);
    assert.match(source, /CREATE INDEX IF NOT EXISTS wall_posts_slug_created ON wall_posts\(slug, created_at DESC, id DESC\)/);
  }

  // 运行时（库缺表时的初始化路径）也能建出同一张表并正常读写
  resetWallRateLimits();
  const f = await fixture();
  assert.ok(f.env.DB.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='wall_posts'").get());
  await makeAlias(f, { slug: 'schema-probe', rewrite: false, filename: 'probe.html' });
  assert.equal((await call(f, 'GET', '/s/schema-probe/wall/posts')).status, 200);
});

test('name/text limits, whitespace handling and image_ids validation', async () => {
  const { f, alias, cookie } = await gatedFixture({ slug: 'limits' });
  const headers = { Cookie: cookie };

  const tooLongName = await postText(f, alias.slug, '正文', { headers, name: '名'.repeat(21) });
  assert.equal(tooLongName.status, 400);
  assert.match(tooLongName.data.error, /昵称最多 20 字/);

  const tooLongText = await postText(f, alias.slug, '字'.repeat(2001), { headers });
  assert.equal(tooLongText.status, 400);
  assert.match(tooLongText.data.error, /文字最多 2000 字/);

  const blank = await postText(f, alias.slug, '   \n\t  ', { headers });
  assert.equal(blank.status, 400);
  assert.match(blank.data.error, /写点什么/);

  const boundary = await postText(f, alias.slug, '字'.repeat(2000), { headers, name: '名'.repeat(20) });
  assert.equal(boundary.status, 201, JSON.stringify(boundary.data));
  assert.equal(boundary.data.post.name, '名'.repeat(20));
  assert.equal(Array.from(boundary.data.post.text).length, 2000);

  const cleaned = await postText(f, alias.slug, '  多行\n正文  ', { headers, name: '  小\u0000 满  ' });
  assert.equal(cleaned.status, 201);
  assert.equal(cleaned.data.post.name, '小 满');
  assert.equal(cleaned.data.post.text, '多行\n正文');

  const tooMany = await postText(f, alias.slug, '正文', {
    headers,
    imageIds: Array.from({ length: 10 }, (_, index) => `f_${String(index).padStart(16, 'a')}`),
  });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.data.error, /每条最多 9 张图片/);

  const badId = await postText(f, alias.slug, '正文', { headers, imageIds: ['nope'] });
  assert.equal(badId.status, 400);

  const evilText = await postText(f, alias.slug, '<script>alert(1)</script><img src=x onerror=alert(1)>', { headers, name: '<b>坏人</b>' });
  assert.equal(evilText.status, 201);
  // 接口按原文返回 JSON（Muse 之后要读）；转义责任在渲染层，见 wall-ui 测试。
  assert.equal(evilText.data.post.text, '<script>alert(1)</script><img src=x onerror=alert(1)>');
  assert.equal(evilText.data.post.name, '<b>坏人</b>');
});

test('wall images: JPEG/PNG/WebP/HEIC only, 10 MB cap, one file per request, attachable once per slug', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'photos', rewrite: false });
  await makeAlias(f, { slug: 'other-photos', rewrite: false, filename: 'other.html' });

  const ok = await uploadImage(f, 'photos');
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.match(ok.data.image.id, /^f_[A-Za-z0-9_-]{16,}$/);
  assert.equal(ok.data.image.url, `/api/files/${ok.data.image.id}/photo.png`);

  // 公开能力地址可以匿名直接取图，类型仍是 image/png
  const served = await worker.fetch(new Request(`https://board.test${ok.data.image.url}`), f.env, {});
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), PNG_BYTES);

  const svg = await uploadImage(f, 'photos', { file: new File(['<svg onload="alert(1)"></svg>'], 'x.svg', { type: 'image/svg+xml' }) });
  assert.equal(svg.status, 415);

  const disguised = await uploadImage(f, 'photos', { file: new File(['<html>'], 'evil.html', { type: 'image/png' }) });
  assert.equal(disguised.status, 415);

  const notImage = await uploadImage(f, 'photos', { file: new File([new Uint8Array(32)], 'fake.png', { type: 'image/png' }) });
  assert.equal(notImage.status, 400);
  assert.match(notImage.data.error, /不是有效的图片/);

  const tooBig = await uploadImage(f, 'photos', {
    file: new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' }),
  });
  assert.equal(tooBig.status, 413);

  const rawBody = await call(f, 'POST', '/s/photos/wall/images', {
    body: { base64: 'x' },
  });
  assert.equal(rawBody.status, 415);

  // 图片和帖子绑定：列表里给出可直接 <img> 的地址
  const post = await postText(f, 'photos', '带图的足迹', { imageIds: [ok.data.image.id] });
  assert.equal(post.status, 201, JSON.stringify(post.data));
  assert.deepEqual(post.data.post.images, [{ id: ok.data.image.id, filename: 'photo.png', url: ok.data.image.url }]);
  const list = await call(f, 'GET', '/s/photos/wall/posts');
  assert.equal(list.data.posts[0].images[0].url, ok.data.image.url);

  // 同一张图不能重复挂到第二条帖子（删帖会连带清理图片）
  const reuse = await postText(f, 'photos', '重复用图', { imageIds: [ok.data.image.id] });
  assert.equal(reuse.status, 400);
  assert.match(reuse.data.error, /已经用过/);

  // 其它 slug 的图不能挂到这条图墙
  const foreign = await uploadImage(f, 'other-photos');
  assert.equal(foreign.status, 201);
  const wrongSlug = await postText(f, 'photos', '借用别人的图', { imageIds: [foreign.data.image.id] });
  assert.equal(wrongSlug.status, 400);
  assert.match(wrongSlug.data.error, /不属于这个图墙/);

  // 删除帖子时连带清理 R2 与 stored_files
  const removed = await call(f, 'DELETE', `/s/photos/wall/posts/${post.data.post.id}`, {
    headers: { 'X-Wall-Token': post.data.wall_token },
  });
  assert.equal(removed.status, 200);
  assert.equal(await worker.fetch(new Request(`https://board.test${ok.data.image.url}`), f.env).then(res => res.status), 404);
  assert.equal((await call(f, 'GET', '/s/photos/wall/posts')).data.posts.length, 0);
});

test('a post accepts 9 images, and the 10th is rejected with the 9-image message', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'nine-grid', rewrite: false, filename: 'nine.html' });
  const ids = [];
  for (let index = 0; index < 9; index++) {
    const uploaded = await uploadImage(f, 'nine-grid', { file: pngFile(`grid-${index}.png`) });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
    ids.push(uploaded.data.image.id);
  }

  // 页面读到的上限与后端一致
  const session = await call(f, 'GET', '/s/nine-grid/wall/session');
  assert.equal(session.data.limits.max_images, 9);
  assert.equal(session.data.limits.reply_page_size, 20);
  assert.equal(session.data.limits.recent_replies, 3);

  const created = await postText(f, 'nine-grid', '九宫格满编', { imageIds: ids });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.post.images.length, 9);
  assert.deepEqual(created.data.post.images.map(image => image.id), ids);
  const list = await call(f, 'GET', '/s/nine-grid/wall/posts');
  assert.equal(list.data.posts[0].images.length, 9);

  const tenth = await uploadImage(f, 'nine-grid', { file: pngFile('grid-9.png') });
  assert.equal(tenth.status, 201, JSON.stringify(tenth.data));
  const rejected = await postText(f, 'nine-grid', '多了一张', { imageIds: [...ids, tenth.data.image.id] });
  assert.equal(rejected.status, 400);
  assert.match(rejected.data.error, /每条最多 9 张图片/);
  // 校验在写入之前：列表里仍然只有那一条 9 图帖子
  assert.equal((await call(f, 'GET', '/s/nine-grid/wall/posts')).data.posts.length, 1);
});

test('rate limits: 5 posts and 20 images per IP per alias per 10 minutes, then 429 with Retry-After', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'busy', rewrite: false, filename: 'busy.html' });
  const ip = { 'CF-Connecting-IP': '203.0.113.9' };
  for (let i = 0; i < 5; i++) {
    const res = await postText(f, 'busy', `第 ${i} 条`, { headers: ip });
    assert.equal(res.status, 201, `post ${i}: ${JSON.stringify(res.data)}`);
  }
  const limited = await postText(f, 'busy', '第 6 条', { headers: ip });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.ok, false);
  const retryAfter = Number(limited.headers.get('Retry-After'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 600, `Retry-After=${limited.headers.get('Retry-After')}`);

  // 换 IP 或者换别名都能继续发
  assert.equal((await postText(f, 'busy', '别的 IP', { headers: { 'CF-Connecting-IP': '203.0.113.10' } })).status, 201);

  const imageIp = { 'CF-Connecting-IP': '203.0.113.11' };
  for (let i = 0; i < 20; i++) {
    const res = await uploadImage(f, 'busy', { headers: imageIp });
    assert.equal(res.status, 201, `image ${i}: ${JSON.stringify(res.data)}`);
  }
  const imageLimited = await uploadImage(f, 'busy', { headers: imageIp });
  assert.equal(imageLimited.status, 429);
  assert.ok(Number(imageLimited.headers.get('Retry-After')) > 0);
});

test('author tokens and admin sessions can delete; admins do it through the board proxy', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'delete-me', rewrite: false, filename: 'delete.html' });
  // 真正经过 Board Worker 的请求：/api/* 会转发 wb_session，/s/* 只转发 wba_*。
  const boardEnv = {
    API: { async fetch(request) { return worker.fetch(request, f.env, {}); } },
    ASSETS: { async fetch() { throw Error('wall API must not reach static assets'); } },
  };
  const boardCall = async (path, init = {}) => {
    const res = await board.fetch(new Request(`https://board.test${path}`, init), boardEnv);
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: res.status, headers: res.headers, text, data };
  };

  const first = await postText(f, 'delete-me', '作者自己的帖子');
  assert.equal(first.status, 201);
  const second = await postText(f, 'delete-me', '别人的帖子', { headers: { 'CF-Connecting-IP': '198.51.100.31' } });
  assert.equal(second.status, 201);

  // ---- 作者本人：X-Wall-Token ----
  const noToken = await boardCall(`/s/delete-me/wall/posts/${first.data.post.id}`, { method: 'DELETE' });
  assert.equal(noToken.status, 403);
  const wrongToken = await boardCall(`/s/delete-me/wall/posts/${first.data.post.id}`, {
    method: 'DELETE',
    headers: { 'X-Wall-Token': second.data.wall_token },
  });
  assert.equal(wrongToken.status, 403, '别人的 wall_token 不能删这条帖子');
  assert.equal((await boardCall('/s/delete-me/wall/posts')).data.posts.length, 2);

  const byAuthor = await boardCall(`/s/delete-me/wall/posts/${first.data.post.id}`, {
    method: 'DELETE',
    headers: { 'X-Wall-Token': first.data.wall_token },
  });
  assert.equal(byAuthor.status, 200, JSON.stringify(byAuthor.data));
  assert.equal(byAuthor.data.deleted, first.data.post.id);

  // ---- 管理员：经 Board 登录 → /api/me → /api/wall/posts/:id ----
  const adminUser = await f.request('POST', '/api/admin/users', {
    username: 'walladmin', name: 'Wall Admin', role: 'admin',
  }, f.admin);
  assert.equal(adminUser.status, 201, JSON.stringify(adminUser.data));
  const login = await boardCall('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://board.test' },
    body: JSON.stringify({ username: 'walladmin', password: adminUser.data.password }),
  });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const adminCookie = login.headers.get('Set-Cookie').split(';')[0];

  const me = await boardCall('/api/me', { headers: { Cookie: adminCookie } });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.kind, 'human');
  assert.equal(me.data.user.role, 'admin');

  // 列表经 Board 的 /s/* 读取（页面数据来源）；管理员身份由 /api/me 补上，所以页面显示删除按钮
  const listBefore = await boardCall('/s/delete-me/wall/posts', { headers: { Cookie: adminCookie } });
  assert.equal(listBefore.status, 200);
  const target = listBefore.data.posts.find(post => post.id === second.data.post.id);
  assert.ok(target, '管理员能看到别人的帖子');
  assert.equal(target.can_delete, false, '/s/* 不转发 wb_session，服务端这里只能按作者判断');
  assert.equal(canDeletePost(target, { isAdmin: true }), true, '页面按 /api/me 的管理员身份显示删除');

  // 未登录 / 非管理员调管理员删除接口：401 / 403
  const anonymous = await boardCall(`/api/wall/posts/${second.data.post.id}`, { method: 'DELETE' });
  assert.equal(anonymous.status, 401);
  const agentDelete = await boardCall(`/api/wall/posts/${second.data.post.id}`, {
    method: 'DELETE',
    headers: { ...f.worker.auth, Origin: 'https://board.test' },
  });
  assert.equal(agentDelete.status, 403);

  const byAdmin = await boardCall(`/api/wall/posts/${second.data.post.id}`, {
    method: 'DELETE',
    headers: { Cookie: adminCookie, Origin: 'https://board.test' },
  });
  assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.data));
  assert.equal(byAdmin.data.deleted, second.data.post.id);
  const listAfter = await boardCall('/s/delete-me/wall/posts', { headers: { Cookie: adminCookie } });
  assert.equal(listAfter.data.posts.some(post => post.id === second.data.post.id), false, '删除后列表里消失');

  const missing = await boardCall(`/api/wall/posts/${second.data.post.id}`, {
    method: 'DELETE',
    headers: { Cookie: adminCookie, Origin: 'https://board.test' },
  });
  assert.equal(missing.status, 404);

  // 服务端语义：直接带管理员会话读 /s/* 列表时 can_delete 如实为 true（Board 上由 /api/me 补足）
  const third = await postText(f, 'delete-me', '第三条', { headers: { 'CF-Connecting-IP': '198.51.100.32' } });
  assert.equal(third.status, 201);
  const direct = await call(f, 'GET', '/s/delete-me/wall/posts', { headers: { Cookie: adminCookie } });
  assert.equal(direct.data.posts.length, 1);
  assert.equal(direct.data.posts[0].can_delete, true);

  // 作者 can_delete 跟着自己的 wall_token 走
  const withoutToken = await call(f, 'GET', '/s/delete-me/wall/posts');
  assert.equal(withoutToken.data.posts.find(post => post.id === third.data.post.id).can_delete, false);
  const withToken = await call(f, 'GET', '/s/delete-me/wall/posts', { headers: { 'X-Wall-Token': third.data.wall_token } });
  assert.equal(withToken.data.posts.find(post => post.id === third.data.post.id).can_delete, true);
});

test('report pages get a script-free wall entry that leaves the original body untouched', async () => {
  resetWallRateLimits();
  const f = await fixture();
  const { alias } = await makeAlias(f, { slug: 'entry-report' });
  const page = await call(f, 'GET', `/s/${alias.slug}`);
  assert.equal(page.status, 200);
  assert.match(page.text, new RegExp(REPORT_BODY));
  assert.match(page.text, /图墙 · 足迹/);
  assert.match(page.text, new RegExp(`<a href="/s/${alias.slug}/wall" target="_blank" rel="noopener"`));
  assert.match(page.text, /position:fixed;right:16px;bottom:16px/);
  assert.match(page.text, /<details data-wall-entry open/);
  assert.doesNotMatch(page.text.slice(page.text.indexOf('data-wall-entry')), /<script/i);

  // 关掉 rewrite_for_cn 的别名同样要有入口：入口在别名响应阶段注入，与 CN 改写无关
  const plain = await makeAlias(f, { slug: 'entry-plain', rewrite: false, filename: 'plain-report.html' });
  const plainPage = await call(f, 'GET', `/s/${plain.alias.slug}`);
  assert.equal(plainPage.status, 200);
  assert.match(plainPage.text, new RegExp(`<a href="/s/${plain.alias.slug}/wall" target="_blank" rel="noopener"`));
  assert.ok(plainPage.text.indexOf('data-wall-entry') < plainPage.text.lastIndexOf('</body>'));
  assert.match(plainPage.text, /<\/body><\/html>$/);
  assert.equal(withoutWallEntry(plainPage.text), REPORT_HTML);

  // 纯函数：只插一处，重复应用不会叠加
  const once = rewriteHtmlForCn(REPORT_HTML, null, { slug: 'entry-report' });
  const twice = rewriteHtmlForCn(once, null, { slug: 'entry-report' });
  assert.equal(twice, once);
  assert.equal(once.match(/data-wall-entry/g).length, 1);
  assert.equal(withoutWallEntry(once), REPORT_HTML);
  // 没有 slug 时完全不动（既有调用方和缓存继续生效）
  assert.equal(rewriteHtmlForCn(REPORT_HTML), REPORT_HTML);
  // 非法 slug 不会注入
  assert.equal(rewriteHtmlForCn(REPORT_HTML, null, { slug: 'Bad Slug' }), REPORT_HTML);

  // 入口必须落在 </body> 之前；没有 body 结束标签时才追加到末尾
  assert.ok(once.indexOf('data-wall-entry') < once.lastIndexOf('</body>'));
  assert.match(once, /<\/body><\/html>$/);
  assert.equal(once.slice(once.lastIndexOf('</body>')), '</body></html>');
  const noBody = injectWallEntry('<h1>只有片段</h1>', 'entry-report');
  assert.equal(withoutWallEntry(noBody), '<h1>只有片段</h1>');
  assert.ok(noBody.indexOf('data-wall-entry') > noBody.indexOf('<h1>'));
  const upperBody = injectWallEntry('<HTML><BODY><p>x</p></BODY></HTML>', 'entry-report');
  assert.ok(upperBody.indexOf('data-wall-entry') < upperBody.lastIndexOf('</BODY>'));
});

test('board serves the static wall page only after the API confirms the alias is unlocked', async () => {
  const { f, alias, cookie } = await gatedFixture({ slug: 'board-wall' });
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
        assert.equal(new URL(request.url).pathname, '/wall.html');
        return new Response('<!DOCTYPE html><html><body>wall-shell</body></html>', {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    },
  };

  const locked = await board.fetch(new Request('https://board.example.test/s/board-wall/wall'), env);
  assert.equal(locked.status, 302);
  assert.equal(locked.headers.get('Location'), '/s/board-wall?next=/s/board-wall/wall');
  assert.equal(locked.headers.get('Cache-Control'), 'no-store');

  const unlocked = await board.fetch(new Request('https://board.example.test/s/board-wall/wall', {
    headers: { Cookie: `wb_session=not-forwarded; ${cookie}` },
  }), env);
  assert.equal(unlocked.status, 200);
  assert.match(unlocked.headers.get('Content-Security-Policy'), /script-src 'self'/);
  assert.equal(unlocked.headers.get('Cache-Control'), 'no-store');
  assert.match(await unlocked.text(), /wall-shell/);

  // 只转发 wba_ 密码 Cookie，管理台会话不出白板域
  assert.equal(seen.at(-1).headers.get('Cookie'), cookie);
  assert.equal(new URL(seen.at(-1).url).pathname, '/s/board-wall/wall/session');

  const head = await board.fetch(new Request('https://board.example.test/s/board-wall/wall', { method: 'HEAD', headers: { Cookie: cookie } }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const post = await board.fetch(new Request('https://board.example.test/s/board-wall/wall', { method: 'POST' }), env);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET, HEAD');

  // 非法 slug 交回原有 /s/* 代理：API 给出 404，而不是页面
  const invalid = await board.fetch(new Request('https://board.example.test/s/Bad_Slug/wall'), env);
  assert.equal(invalid.status, 404);

  // 解锁 Cookie 也经 Board 代理传到图墙接口
  const proxied = await board.fetch(new Request('https://board.example.test/s/board-wall/wall/posts?limit=1', {
    headers: { Cookie: cookie },
  }), env);
  assert.equal(proxied.status, 200);
  assert.ok(Array.isArray((await proxied.json()).posts));
});

test('wall migration 0027 adds parent_id and the ascending reply index; the ALTER is one-time', () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0026-wall-posts.sql', import.meta.url), 'utf8'));
  sqlite.prepare('INSERT INTO wall_posts (slug, name, text, images, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('legacy', '旧昵称', '迁移前的帖子', '[]', '2026-12-01T00:00:00.000Z');

  const migration = readFileSync(new URL('../migrations/0027-wall-replies.sql', import.meta.url), 'utf8');
  sqlite.exec(migration);
  const columns = sqlite.prepare('PRAGMA table_info(wall_posts)').all().map(row => row.name);
  assert.equal(columns.at(-1), 'parent_id', 'ALTER 追加在末尾，与新库 schema 的列顺序一致');
  assert.equal(sqlite.prepare('SELECT parent_id FROM wall_posts WHERE slug=?').get('legacy').parent_id, 0, '既有行默认是主帖');
  const indexSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='wall_posts_slug_parent_created'").get()?.sql || '';
  assert.match(indexSql, /slug, parent_id, created_at ASC, id ASC/);

  // SQLite 没有 ADD COLUMN IF NOT EXISTS（与 0025 同口径）：重跑只报 duplicate column name，
  // 不改数据；索引语句带 IF NOT EXISTS，首次执行后已存在。
  assert.throws(() => sqlite.exec(migration), /duplicate column name: parent_id/);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM wall_posts').get().n, 1);
  assert.equal(sqlite.prepare('SELECT parent_id FROM wall_posts WHERE slug=?').get('legacy').parent_id, 0);
  assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='wall_posts_slug_parent_created'").get());

  const schemaSql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  for (const source of [schemaSql, FILES_SCHEMA]) {
    assert.match(source, /CREATE TABLE IF NOT EXISTS wall_posts \(id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL[\s\S]*?parent_id INTEGER NOT NULL DEFAULT 0, attachments TEXT NOT NULL DEFAULT '\[\]', author_kind TEXT NOT NULL DEFAULT 'human', agent_principal_id INTEGER\);/);
    assert.match(source, /CREATE INDEX IF NOT EXISTS wall_posts_slug_parent_created ON wall_posts\(slug, parent_id, created_at ASC, id ASC\)/);
  }

  // 运行时新建的库直接带 parent_id，回复读写可用
  resetWallRateLimits();
  return fixture().then(async f => {
    assert.ok(f.DB.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='wall_posts_slug_parent_created'").get());
    await makeAlias(f, { slug: 'reply-schema', rewrite: false, filename: 'reply-probe.html' });
    assert.equal((await call(f, 'GET', '/s/reply-schema/wall/posts')).status, 200);
  });
});

test('replies are one level deep: same-slug visible main posts only, with latest-three previews', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'threads', rewrite: false, filename: 'threads.html' });
  await makeAlias(f, { slug: 'threads-other', rewrite: false, filename: 'threads-other.html' });

  const main = await postText(f, 'threads', '主帖');
  const second = await postText(f, 'threads', '另一条主帖', { headers: { 'CF-Connecting-IP': '198.51.100.70' } });
  const foreign = await postText(f, 'threads-other', '别的图墙主帖');
  assert.equal(main.status, 201, JSON.stringify(main.data));
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.equal(foreign.status, 201, JSON.stringify(foreign.data));

  const created = [];
  const replyTokens = [];
  for (let index = 0; index < 5; index++) {
    const res = await postReply(f, 'threads', main.data.post.id, `回复 ${index + 1}`);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.post.parent_id, main.data.post.id);
    assert.match(res.data.wall_token, /^wt_[a-f0-9]{48}$/);
    created.push(res.data.post);
    replyTokens.push(res.data.wall_token);
  }

  const list = await call(f, 'GET', '/s/threads/wall/posts');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.posts.map(post => post.id).sort((a, b) => a - b), [main.data.post.id, second.data.post.id].sort((a, b) => a - b), '列表只返回主帖');
  const first = list.data.posts.find(post => post.id === main.data.post.id);
  assert.equal(first.reply_count, 5);
  assert.deepEqual(first.replies.map(reply => reply.id), created.slice(-3).map(reply => reply.id));
  assert.deepEqual(first.replies.map(reply => reply.parent_id), [main.data.post.id, main.data.post.id, main.data.post.id]);
  assert.equal(first.replies[0].text, '回复 3', '最近 3 条按时间正序返回');
  assert.equal(list.data.posts.find(post => post.id === second.data.post.id).reply_count, 0);
  assert.equal(JSON.stringify(list.data).includes('author_token_hash'), false);
  assert.equal(first.replies.every(reply => reply.can_delete === false), true, '匿名读者看不到回复的删除');

  const lastToken = replyTokens[4];
  const withToken = await call(f, 'GET', '/s/threads/wall/posts', { headers: { 'X-Wall-Token': lastToken } });
  const withTokenMain = withToken.data.posts.find(post => post.id === main.data.post.id);
  assert.deepEqual(withTokenMain.replies.map(reply => reply.can_delete), [false, false, true]);

  // 回复只能指向主帖：指向回复、跨 slug、不存在都是 400「只能回复主帖」
  for (const parentId of [created[0].id, foreign.data.post.id, 999999]) {
    const bad = await postReply(f, 'threads', parentId, '不该成功');
    assert.equal(bad.status, 400, String(parentId));
    assert.match(bad.data.error, /只能回复主帖/);
  }
  const badType = await postReply(f, 'threads', 'abc', '不该成功');
  assert.equal(badType.status, 400);
  assert.match(badType.data.error, /parent_id 须为主帖 id/);

  // 回复不能当主帖继续分页；跨 slug 看回复也是 404
  const repliesOfReply = await call(f, 'GET', `/s/threads/wall/posts/${created[0].id}/replies`);
  assert.equal(repliesOfReply.status, 404);
  const crossSlugReplies = await call(f, 'GET', `/s/threads-other/wall/posts/${main.data.post.id}/replies`);
  assert.equal(crossSlugReplies.status, 404);
});

test('replies accept up to 9 images through the same upload endpoint and keep the one-post-per-image rule', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'reply-photos', rewrite: false, filename: 'reply-photos.html' });
  await makeAlias(f, { slug: 'reply-photos-other', rewrite: false, filename: 'reply-photos-other.html' });
  const main = await postText(f, 'reply-photos', '主帖');

  const single = await uploadImage(f, 'reply-photos', { file: pngFile('reply-1.png') });
  assert.equal(single.status, 201);
  const withOne = await postReply(f, 'reply-photos', main.data.post.id, '带一张图', { imageIds: [single.data.image.id] });
  assert.equal(withOne.status, 201, JSON.stringify(withOne.data));
  assert.deepEqual(withOne.data.post.images, [{ id: single.data.image.id, filename: 'reply-1.png', url: single.data.image.url }]);

  const nineIds = [];
  for (let index = 0; index < 9; index++) {
    const uploaded = await uploadImage(f, 'reply-photos', { file: pngFile(`reply-grid-${index}.png`) });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
    nineIds.push(uploaded.data.image.id);
  }
  const withNine = await postReply(f, 'reply-photos', main.data.post.id, '九宫格回复', { imageIds: nineIds });
  assert.equal(withNine.status, 201, JSON.stringify(withNine.data));
  assert.equal(withNine.data.post.images.length, 9);

  const tenth = 'f_' + 'b'.repeat(16);
  const tooMany = await postReply(f, 'reply-photos', main.data.post.id, '十张图', { imageIds: [...nineIds, tenth] });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.data.error, /每条最多 9 张图片/);

  const reuse = await postReply(f, 'reply-photos', main.data.post.id, '重复用图', { imageIds: [single.data.image.id] });
  assert.equal(reuse.status, 400);
  assert.match(reuse.data.error, /已经用过/);

  const foreign = await uploadImage(f, 'reply-photos-other', { file: pngFile('foreign.png') });
  assert.equal(foreign.status, 201);
  const wrongSlug = await postReply(f, 'reply-photos', main.data.post.id, '借用别的图墙', { imageIds: [foreign.data.image.id] });
  assert.equal(wrongSlug.status, 400);
  assert.match(wrongSlug.data.error, /不属于这个图墙/);

  const list = await call(f, 'GET', '/s/reply-photos/wall/posts');
  const preview = list.data.posts.find(post => post.id === main.data.post.id);
  assert.equal(preview.reply_count, 2);
  assert.equal(preview.replies.length, 2);
  assert.equal(preview.replies[1].images.length, 9);
});

test('reply pagination returns ascending pages and before loads earlier replies', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'reply-pages', rewrite: false, filename: 'reply-pages.html' });
  const main = await postText(f, 'reply-pages', '分页主帖');
  const other = await postText(f, 'reply-pages', '另一条主帖', { headers: { 'CF-Connecting-IP': '198.51.100.88' } });
  assert.equal(main.status, 201);
  assert.equal(other.status, 201);

  const replies = [];
  for (let index = 0; index < 25; index++) {
    const headers = { 'CF-Connecting-IP': `203.0.113.${100 + Math.floor(index / 10)}` };
    const res = await postReply(f, 'reply-pages', main.data.post.id, `第 ${index + 1} 条回复`, { headers });
    assert.equal(res.status, 201, `reply ${index}: ${JSON.stringify(res.data)}`);
    replies.push(res.data.post);
  }
  const otherReply = await postReply(f, 'reply-pages', other.data.post.id, '别的主帖的回复');
  assert.equal(otherReply.status, 201);

  const page = await call(f, 'GET', `/s/reply-pages/wall/posts/${main.data.post.id}/replies`);
  assert.equal(page.status, 200);
  assert.equal(page.data.post_id, main.data.post.id);
  assert.equal(page.data.reply_count, 25);
  assert.deepEqual(page.data.replies.map(reply => reply.id), replies.slice(5).map(reply => reply.id), '默认给最新 20 条，页内正序');
  assert.equal(page.data.next_before, replies[5].id, 'next_before 是本页最早一条');
  assert.equal(page.data.replies.every(reply => reply.parent_id === main.data.post.id), true);

  const earlier = await call(f, 'GET', `/s/reply-pages/wall/posts/${main.data.post.id}/replies?before=${page.data.next_before}`);
  assert.equal(earlier.status, 200);
  assert.deepEqual(earlier.data.replies.map(reply => reply.id), replies.slice(0, 5).map(reply => reply.id));
  assert.equal(earlier.data.next_before, null);
  assert.equal(earlier.data.reply_count, 25);

  const seven = await call(f, 'GET', `/s/reply-pages/wall/posts/${main.data.post.id}/replies?limit=7`);
  assert.deepEqual(seven.data.replies.map(reply => reply.id), replies.slice(18).map(reply => reply.id));
  assert.equal(seven.data.next_before, replies[18].id);
  const sevenEarlier = await call(f, 'GET', `/s/reply-pages/wall/posts/${main.data.post.id}/replies?limit=7&before=${seven.data.next_before}`);
  assert.deepEqual(sevenEarlier.data.replies.map(reply => reply.id), replies.slice(11, 18).map(reply => reply.id));
  assert.equal(sevenEarlier.data.next_before, replies[11].id);

  // 游标必须是这条主帖下的可见回复
  for (const before of ['abc', '0', String(main.data.post.id), String(otherReply.data.post.id), '999999']) {
    const bad = await call(f, 'GET', `/s/reply-pages/wall/posts/${main.data.post.id}/replies?before=${before}`);
    assert.equal(bad.status, 400, before);
    assert.equal(bad.data.ok, false);
  }
  const huge = await call(f, 'GET', `/s/reply-pages/wall/posts/${main.data.post.id}/replies?limit=9999`);
  assert.equal(huge.data.replies.length, 25);

  const head = await call(f, 'HEAD', `/s/reply-pages/wall/posts/${main.data.post.id}/replies`);
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('authors and admins delete replies; deleting one reply keeps the main post and its siblings', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'reply-delete', rewrite: false, filename: 'reply-delete.html' });
  const main = await postText(f, 'reply-delete', '删除回复的主帖');
  const other = await postText(f, 'reply-delete', '别人的帖子', { headers: { 'CF-Connecting-IP': '198.51.100.91' } });

  const imageA = await uploadImage(f, 'reply-delete', { file: pngFile('reply-a.png') });
  const imageB = await uploadImage(f, 'reply-delete', { file: pngFile('reply-b.png') });
  const replyA = await postReply(f, 'reply-delete', main.data.post.id, '作者自己的回复', {
    headers: { 'CF-Connecting-IP': '198.51.100.92' }, imageIds: [imageA.data.image.id],
  });
  const replyB = await postReply(f, 'reply-delete', main.data.post.id, '另一条回复', {
    headers: { 'CF-Connecting-IP': '198.51.100.93' }, imageIds: [imageB.data.image.id],
  });
  assert.equal(replyA.status, 201, JSON.stringify(replyA.data));
  assert.equal(replyB.status, 201, JSON.stringify(replyB.data));
  const keyA = storedKey(f, imageA.data.image.id);
  const keyB = storedKey(f, imageB.data.image.id);
  assert.ok(keyA && f.FILES.store.has(keyA));

  // 别人的 token 删不了；主帖作者令牌也删不了回复
  const foreignToken = await call(f, 'DELETE', `/s/reply-delete/wall/posts/${replyA.data.post.id}`, {
    headers: { 'X-Wall-Token': replyB.data.wall_token },
  });
  assert.equal(foreignToken.status, 403);
  const mainToken = await call(f, 'DELETE', `/s/reply-delete/wall/posts/${replyA.data.post.id}`, {
    headers: { 'X-Wall-Token': main.data.wall_token },
  });
  assert.equal(mainToken.status, 403);

  // 作者删自己的回复：只删这一条与它的图片
  const byAuthor = await call(f, 'DELETE', `/s/reply-delete/wall/posts/${replyA.data.post.id}`, {
    headers: { 'X-Wall-Token': replyA.data.wall_token },
  });
  assert.equal(byAuthor.status, 200, JSON.stringify(byAuthor.data));
  assert.equal(byAuthor.data.deleted, replyA.data.post.id);
  assert.equal(byAuthor.data.deleted_replies, 0);
  assert.equal(storedRows(f, imageA.data.image.id), 0);
  assert.equal(f.FILES.store.has(keyA), false);
  assert.equal(storedRows(f, imageB.data.image.id), 1, '别的回复图片不受影响');
  assert.equal(f.FILES.store.has(keyB), true);
  const afterAuthor = await call(f, 'GET', '/s/reply-delete/wall/posts');
  const mainAfterAuthor = afterAuthor.data.posts.find(post => post.id === main.data.post.id);
  assert.equal(mainAfterAuthor.reply_count, 1);
  assert.deepEqual(mainAfterAuthor.replies.map(reply => reply.id), [replyB.data.post.id]);

  // 管理员经 /api/wall/posts/:id 删回复
  const adminCookie = await adminLogin(f, 'replyadmin');
  const anonymous = await call(f, 'DELETE', `/api/wall/posts/${replyB.data.post.id}`, {
    headers: { Origin: 'https://board.test' },
  });
  assert.equal(anonymous.status, 401);
  const byAdmin = await call(f, 'DELETE', `/api/wall/posts/${replyB.data.post.id}`, {
    headers: { Cookie: adminCookie, Origin: 'https://board.test' },
  });
  assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.data));
  assert.equal(byAdmin.data.deleted_replies, 0);
  assert.equal(storedRows(f, imageB.data.image.id), 0);
  assert.equal(f.FILES.store.has(keyB), false);
  const afterAdmin = await call(f, 'GET', '/s/reply-delete/wall/posts');
  assert.equal(afterAdmin.data.posts.find(post => post.id === main.data.post.id).reply_count, 0);
  assert.equal(wallRows(f, 'reply-delete'), 2, '主帖与另一条帖子都还在');

  // 主帖还在时删回复不会连带主帖；主帖作者可正常删除主帖
  const missing = await call(f, 'DELETE', `/api/wall/posts/${replyB.data.post.id}`, {
    headers: { Cookie: adminCookie, Origin: 'https://board.test' },
  });
  assert.equal(missing.status, 404);
  assert.equal((await call(f, 'DELETE', `/s/reply-delete/wall/posts/${main.data.post.id}`, {
    headers: { 'X-Wall-Token': main.data.wall_token },
  })).status, 200);
  assert.equal((await call(f, 'DELETE', `/s/reply-delete/wall/posts/${other.data.post.id}`, {
    headers: { 'X-Wall-Token': other.data.wall_token },
  })).status, 200);
});

test('deleting a main post cascades every reply and all reply images with no R2 or D1 leftovers', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'reply-cascade', rewrite: false, filename: 'reply-cascade.html' });
  const adminCookie = await adminLogin(f, 'cascadeadmin');

  async function buildThread(label, replyCount, deleteAs) {
    const images = [];
    for (let index = 0; index <= replyCount; index++) {
      const uploaded = await uploadImage(f, 'reply-cascade', { file: pngFile(`${label}-${index}.png`) });
      assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
      images.push(uploaded.data.image);
    }
    const main = await postText(f, 'reply-cascade', `${label} 主帖`, { imageIds: [images[0].id] });
    assert.equal(main.status, 201, JSON.stringify(main.data));
    const replies = [];
    for (let index = 0; index < replyCount; index++) {
      const reply = await postReply(f, 'reply-cascade', main.data.post.id, `${label} 回复 ${index + 1}`, {
        headers: { 'CF-Connecting-IP': `198.51.100.${120 + index + (label === 'B' ? 10 : 0)}` },
        imageIds: [images[index + 1].id],
      });
      assert.equal(reply.status, 201, JSON.stringify(reply.data));
      replies.push(reply.data.post);
    }
    const keys = images.map(image => storedKey(f, image.id));
    assert.equal(keys.every(key => key && f.FILES.store.has(key)), true);
    const list = await call(f, 'GET', '/s/reply-cascade/wall/posts');
    assert.equal(list.data.posts.find(post => post.id === main.data.post.id).reply_count, replyCount);
    const deleted = deleteAs === 'admin'
      ? await call(f, 'DELETE', `/api/wall/posts/${main.data.post.id}`, { headers: { Cookie: adminCookie, Origin: 'https://board.test' } })
      : await call(f, 'DELETE', `/s/reply-cascade/wall/posts/${main.data.post.id}`, {
        headers: { 'X-Wall-Token': main.data.wall_token },
      });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
    assert.equal(deleted.data.deleted_replies, replyCount);
    for (const image of images) {
      assert.equal(storedRows(f, image.id), 0, `${image.id} 的 stored_files 记录已删除`);
    }
    for (const key of keys) assert.equal(f.FILES.store.has(key), false, `${key} 的 R2 对象已删除`);
    for (const reply of replies) {
      assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM wall_posts WHERE id=?').get(reply.id).n, 0);
    }
    assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM wall_posts WHERE id=?').get(main.data.post.id).n, 0);
    return replies.length;
  }

  const authorReplies = await buildThread('A', 2, 'author');
  assert.equal(authorReplies, 2);
  const adminReplies = await buildThread('B', 1, 'admin');
  assert.equal(adminReplies, 1);
  assert.equal(wallRows(f, 'reply-cascade'), 0, '两个主帖及全部回复都没有残留');
  const list = await call(f, 'GET', '/s/reply-cascade/wall/posts');
  assert.deepEqual(list.data.posts, []);
});

test('reply rate limit is a separate 10-per-IP-per-slug-per-10-minute bucket, enforced in memory and by D1', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'reply-busy', rewrite: false, filename: 'reply-busy.html' });
  const ip = { 'CF-Connecting-IP': '203.0.113.200' };
  const main = await postText(f, 'reply-busy', '限速主帖', { headers: ip });
  assert.equal(main.status, 201, JSON.stringify(main.data));

  for (let index = 0; index < 10; index++) {
    const res = await postReply(f, 'reply-busy', main.data.post.id, `回复 ${index + 1}`, { headers: ip });
    assert.equal(res.status, 201, `reply ${index}: ${JSON.stringify(res.data)}`);
  }
  const limited = await postReply(f, 'reply-busy', main.data.post.id, '第 11 条回复', { headers: ip });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.ok, false);
  const retryAfter = Number(limited.headers.get('Retry-After'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 600, `Retry-After=${limited.headers.get('Retry-After')}`);

  // 内存窗口清空后，D1 里的 10 条回复仍兜住额度（重启/换 isolate 不会清零）
  resetWallRateLimits();
  const persistedLimit = await postReply(f, 'reply-busy', main.data.post.id, '第 12 条回复', { headers: ip });
  assert.equal(persistedLimit.status, 429);
  assert.ok(Number(persistedLimit.headers.get('Retry-After')) > 0);

  // 换 IP 能继续回复；同一 IP 的主帖额度与回复额度分开计算
  const otherIp = await postReply(f, 'reply-busy', main.data.post.id, '别的 IP', { headers: { 'CF-Connecting-IP': '203.0.113.201' } });
  assert.equal(otherIp.status, 201, JSON.stringify(otherIp.data));
  resetWallRateLimits();
  const stillCanPost = await postText(f, 'reply-busy', '同一 IP 还能发主帖', { headers: ip });
  assert.equal(stillCanPost.status, 201, JSON.stringify(stillCanPost.data));
  const list = await call(f, 'GET', '/s/reply-busy/wall/posts');
  assert.equal(list.data.posts.find(post => post.id === main.data.post.id).reply_count, 11);
});
