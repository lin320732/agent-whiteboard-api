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
