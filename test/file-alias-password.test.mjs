import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fixture } from './helpers.mjs';

const GATE_SECRET = 'test-alias-gate-secret';
const GATE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'";
const REPORT_BODY = 'TOPSECRET-REPORT-BODY';
const REPORT_HTML = `<!DOCTYPE html><html><head><title>季度报告</title></head><body><h1>${REPORT_BODY}</h1></body></html>`;
// 别名页面现在一律带「图墙 · 足迹」入口；比较报告正文时先去掉这个固定块。
const withoutWallEntry = html => String(html).replace(/<details data-wall-entry[\s\S]*?<\/details>/, '');

const formRequest = (path, fields, headers = {}) => new Request(`https://board.test${path}`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    Origin: 'https://board.test',
    ...headers,
  },
  body: new URLSearchParams(fields).toString(),
});

async function aliasFixture() {
  const f = await fixture();
  f.env.ALIAS_GATE_SECRET = GATE_SECRET;
  const upload = await f.request('POST', '/api/files', {
    filename: 'quarterly-report-v1.html',
    html: REPORT_HTML,
    scope: 'standalone',
  }, f.worker.auth);
  assert.equal(upload.status, 201, JSON.stringify(upload.data));
  return { f, file: upload.data };
}

async function createAlias(f, slug, extra = {}) {
  const res = await f.request('POST', '/api/file-aliases', {
    slug,
    filename_prefix: 'quarterly-report-',
    filename_suffix: '.html',
    rewrite_for_cn: false,
    ...extra,
  }, f.admin);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.alias;
}

test('protected alias serves only the password page until the correct password sets the gate cookie', async () => {
  const { f } = await aliasFixture();
  const alias = await createAlias(f, 'gated-report', { password: 'hunter2-secret' });
  assert.equal(alias.has_password, true);

  const page = await worker.fetch(new Request('https://board.test/s/gated-report'), f.env, {});
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('Cache-Control'), 'no-store');
  assert.equal(page.headers.get('Content-Security-Policy'), GATE_CSP);
  assert.equal(page.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(page.headers.get('Set-Cookie'), null);
  const pageHtml = await page.text();
  assert.match(pageHtml, /<form method="post" action="\/s\/gated-report\/unlock">/);
  assert.match(pageHtml, /type="password"/);
  assert.match(pageHtml, /此报告需要访问密码/);
  assert.doesNotMatch(pageHtml, new RegExp(REPORT_BODY));
  assert.doesNotMatch(pageHtml, /api\/files\//);
  assert.doesNotMatch(pageHtml, /季度报告/);

  // HEAD 不呈现表单：401 + 无正文、无 ETag/Content-Length，连报告长度也不透露
  const head = await worker.fetch(new Request('https://board.test/s/gated-report', { method: 'HEAD' }), f.env, {});
  assert.equal(head.status, 401);
  assert.equal(head.headers.get('Cache-Control'), 'no-store');
  assert.equal(head.headers.get('ETag'), null);
  assert.equal(head.headers.get('Content-Length'), null);
  assert.equal(await head.text(), '');

  // 密码错误：401 + 同一密码页，仍然没有正文、没有 Cookie，也不说明内部状态
  const wrong = await worker.fetch(formRequest('/s/gated-report/unlock', { password: 'nope-nope' }), f.env, {});
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get('Cache-Control'), 'no-store');
  assert.equal(wrong.headers.get('Content-Security-Policy'), GATE_CSP);
  assert.equal(wrong.headers.get('Set-Cookie'), null);
  const wrongHtml = await wrong.text();
  assert.match(wrongHtml, /密码不正确/);
  assert.doesNotMatch(wrongHtml, new RegExp(REPORT_BODY));

  // 密码正确：303 + 30 天 HttpOnly/Secure/SameSite=Lax 的别名 Cookie
  const ok = await worker.fetch(formRequest('/s/gated-report/unlock', { password: 'hunter2-secret' }), f.env, {});
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('Location'), '/s/gated-report');
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  const setCookie = ok.headers.get('Set-Cookie');
  assert.match(setCookie, /^wba_gated-report=[a-f0-9]{64}; Path=\/s\/gated-report; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);

  const cookie = setCookie.split(';')[0];
  const unlocked = await worker.fetch(new Request('https://board.test/s/gated-report', { headers: { Cookie: cookie } }), f.env, {});
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.headers.get('Cache-Control'), 'no-cache');
  assert.match(unlocked.headers.get('Content-Security-Policy'), /sandbox allow-scripts/);
  const unlockedHtml = await unlocked.text();
  assert.match(unlockedHtml, /data-wall-entry/);
  assert.equal(withoutWallEntry(unlockedHtml), REPORT_HTML);

  const unlockedHead = await worker.fetch(new Request('https://board.test/s/gated-report', {
    method: 'HEAD',
    headers: { Cookie: cookie },
  }), f.env, {});
  assert.equal(unlockedHead.status, 200);
  assert.equal(Number(unlockedHead.headers.get('Content-Length')), new TextEncoder().encode(unlockedHtml).byteLength);

  // Cookie 只对本别名有效：换成别的 slug 名或别的值都回到密码页
  const foreign = await worker.fetch(new Request('https://board.test/s/gated-report', {
    headers: { Cookie: cookie.replace(/^wba_gated-report=/, 'wba_other=') },
  }), f.env, {});
  assert.equal(foreign.status, 200);
  assert.doesNotMatch(await foreign.text(), new RegExp(REPORT_BODY));
  const tampered = await worker.fetch(new Request('https://board.test/s/gated-report', {
    headers: { Cookie: `wba_gated-report=${'a'.repeat(64)}` },
  }), f.env, {});
  assert.equal(tampered.status, 200);
  assert.doesNotMatch(await tampered.text(), new RegExp(REPORT_BODY));
});

test('changing the password invalidates old cookies and clear_password restores the public response', async () => {
  const { f, file } = await aliasFixture();
  await createAlias(f, 'rotate-report', { password: 'first-secret' });

  const first = await worker.fetch(formRequest('/s/rotate-report/unlock', { password: 'first-secret' }), f.env, {});
  assert.equal(first.status, 303);
  const oldCookie = first.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await worker.fetch(new Request('https://board.test/s/rotate-report', { headers: { Cookie: oldCookie } }), f.env, {})).status, 200);

  const rotated = await f.request('PUT', '/api/file-aliases/rotate-report', {
    filename_prefix: 'quarterly-report-',
    filename_suffix: '.html',
    rewrite_for_cn: false,
    password: 'second-secret',
  }, f.admin);
  assert.equal(rotated.status, 200, JSON.stringify(rotated.data));
  assert.equal(rotated.data.alias.has_password, true);

  const stale = await worker.fetch(new Request('https://board.test/s/rotate-report', { headers: { Cookie: oldCookie } }), f.env, {});
  assert.equal(stale.status, 200);
  assert.doesNotMatch(await stale.text(), new RegExp(REPORT_BODY));
  assert.equal((await worker.fetch(formRequest('/s/rotate-report/unlock', { password: 'first-secret' }), f.env, {})).status, 401);
  const second = await worker.fetch(formRequest('/s/rotate-report/unlock', { password: 'second-secret' }), f.env, {});
  assert.equal(second.status, 303);
  const newCookie = second.headers.get('Set-Cookie').split(';')[0];
  assert.notEqual(newCookie, oldCookie);
  const fresh = await worker.fetch(new Request('https://board.test/s/rotate-report', { headers: { Cookie: newCookie } }), f.env, {});
  assert.equal(withoutWallEntry(await fresh.text()), REPORT_HTML);

  // 清除密码：匿名访问恢复公开响应，旧的解锁 Cookie 不再是门禁条件
  const cleared = await f.request('PUT', '/api/file-aliases/rotate-report', {
    filename_prefix: 'quarterly-report-',
    filename_suffix: '.html',
    rewrite_for_cn: false,
    clear_password: true,
  }, f.admin);
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.alias.has_password, false);
  const publicRes = await worker.fetch(new Request('https://board.test/s/rotate-report'), f.env, {});
  assert.equal(publicRes.status, 200);
  assert.equal(publicRes.headers.get('Cache-Control'), 'no-cache');
  assert.equal(publicRes.headers.get('Set-Cookie'), null);
  assert.equal(withoutWallEntry(await publicRes.text()), REPORT_HTML);
  assert.match(publicRes.headers.get('Content-Security-Policy'), /sandbox allow-scripts/);
  assert.ok(publicRes.headers.get('ETag').includes(file.id));
});

test('unprotected aliases keep the exact public response and never show the gate page', async () => {
  const { f } = await aliasFixture();
  await createAlias(f, 'plain-report');

  const res = await worker.fetch(new Request('https://board.test/s/plain-report'), f.env, {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-cache');
  // 入口是响应阶段注入的，正文不再是 R2 原字节，所以不再声明 Range。
  assert.equal(res.headers.get('Accept-Ranges'), 'none');
  assert.equal(res.headers.get('Set-Cookie'), null);
  const body = await res.text();
  assert.match(body, /data-wall-entry/);
  assert.equal(withoutWallEntry(body), REPORT_HTML);

  const head = await worker.fetch(new Request('https://board.test/s/plain-report', { method: 'HEAD' }), f.env, {});
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('Content-Length')), new TextEncoder().encode(body).byteLength);

  // 对公开别名提交解锁表单不会得到密码页，直接 303 回报告
  const unlock = await worker.fetch(formRequest('/s/plain-report/unlock', { password: 'anything' }), f.env, {});
  assert.equal(unlock.status, 303);
  assert.equal(unlock.headers.get('Location'), '/s/plain-report');
  assert.equal(unlock.headers.get('Set-Cookie'), null);
});

test('alias password validation rejects weak or malformed input without echoing the secret', async () => {
  const { f } = await aliasFixture();
  const base = { slug: 'validation-report', filename_prefix: 'quarterly-report-', filename_suffix: '.html' };

  const tooShort = await f.request('POST', '/api/file-aliases', { ...base, password: 'abc' }, f.admin);
  assert.equal(tooShort.status, 400);
  assert.doesNotMatch(tooShort.data.error, /abc/);
  assert.equal(tooShort.data.error, '访问密码至少 4 个字符');

  const notString = await f.request('POST', '/api/file-aliases', { ...base, password: 12345678 }, f.admin);
  assert.equal(notString.status, 400);

  const conflict = await f.request('POST', '/api/file-aliases', {
    ...base,
    password: 'valid-secret',
    clear_password: true,
  }, f.admin);
  assert.equal(conflict.status, 400);

  const badFlag = await f.request('POST', '/api/file-aliases', { ...base, clear_password: 'yes' }, f.admin);
  assert.equal(badFlag.status, 400);

  // 缺 ALIAS_GATE_SECRET 时不能建出一个打不开的受密码保护别名
  const withoutSecret = await worker.fetch(new Request('https://board.test/api/file-aliases', {
    method: 'POST',
    headers: { ...f.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...base, password: 'valid-secret' }),
  }), { ...f.env, ALIAS_GATE_SECRET: '' }, {});
  assert.equal(withoutSecret.status, 503);
  assert.match((await withoutSecret.json()).error, /ALIAS_GATE_SECRET/);
  assert.equal((await f.request('GET', '/api/file-aliases/validation-report', undefined, f.admin)).status, 404);

  // 存的只有 PBKDF2 验证值：加盐、100000 次迭代（Workers 平台上限），且不等于明文
  const created = await f.request('POST', '/api/file-aliases', { ...base, password: 'valid-secret' }, f.admin);
  assert.equal(created.status, 201);
  const row = f.DB.sqlite.prepare('SELECT * FROM file_aliases WHERE slug=?').get('validation-report');
  assert.match(row.password_hash, /^[a-f0-9]{64}$/);
  assert.match(row.password_salt, /^[a-f0-9]{32}$/);
  assert.equal(row.password_iterations, 100000);
  // 线上 WebCrypto 迭代上限是 100000，超过会抛 NotSupportedError；锁死上限防止再改回去
  assert.ok(row.password_iterations <= 100000);
  assert.notEqual(row.password_hash, 'valid-secret');
  assert.ok(row.password_updated_at);

  // 管理接口：只回 has_password，任何响应都不带 hash/salt/迭代次数
  const list = await f.request('GET', '/api/file-aliases', undefined, f.admin);
  const one = await f.request('GET', '/api/file-aliases/validation-report', undefined, f.admin);
  for (const payload of [created.data, list.data, one.data]) {
    const text = JSON.stringify(payload);
    assert.match(text, /"has_password":true/);
    assert.doesNotMatch(text, /password_hash|password_salt|password_iterations|password_updated_at/);
    assert.doesNotMatch(text, new RegExp(row.password_hash));
    assert.doesNotMatch(text, new RegExp(row.password_salt));
  }

  // 编辑时省略 password 保留密码；password: '' 等于清除
  const kept = await f.request('PUT', '/api/file-aliases/validation-report', {
    filename_prefix: 'quarterly-report-',
    filename_suffix: '.html',
  }, f.admin);
  assert.equal(kept.data.alias.has_password, true);
  const emptied = await f.request('PUT', '/api/file-aliases/validation-report', {
    filename_prefix: 'quarterly-report-',
    filename_suffix: '.html',
    password: '',
  }, f.admin);
  assert.equal(emptied.data.alias.has_password, false);

  // 同一个密码在不同别名下用不同盐，不能互相验证
  await createAlias(f, 'salt-a', { password: 'same-secret-1' });
  await createAlias(f, 'salt-b', { password: 'same-secret-1' });
  const saltA = f.DB.sqlite.prepare("SELECT password_salt FROM file_aliases WHERE slug='salt-a'").get().password_salt;
  const saltB = f.DB.sqlite.prepare("SELECT password_salt FROM file_aliases WHERE slug='salt-b'").get().password_salt;
  assert.notEqual(saltA, saltB);

  // 同一密码在两个别名下互不通用：A 的解锁 Cookie 拿去开 B 仍要密码
  const unlockedA = await worker.fetch(formRequest('/s/salt-a/unlock', { password: 'same-secret-1' }), f.env, {});
  assert.equal(unlockedA.status, 303);
  const cookieA = unlockedA.headers.get('Set-Cookie').split(';')[0];
  const crossRead = await worker.fetch(new Request('https://board.test/s/salt-b', { headers: { Cookie: cookieA } }), f.env, {});
  assert.equal(crossRead.status, 200);
  assert.doesNotMatch(await crossRead.text(), new RegExp(REPORT_BODY));
});

test('alias password minimum length is 4 characters, and 3 characters are rejected', async () => {
  const { f } = await aliasFixture();
  const base = { slug: 'min-length-report', filename_prefix: 'quarterly-report-', filename_suffix: '.html' };

  // 4 位边界：直接通过
  const created = await f.request('POST', '/api/file-aliases', { ...base, password: 'ab12' }, f.admin);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.alias.has_password, true);

  // 3 位：400，且别名保持原有密码
  const threeChars = await f.request('PUT', '/api/file-aliases/min-length-report', {
    filename_prefix: 'quarterly-report-',
    filename_suffix: '.html',
    password: 'abc',
  }, f.admin);
  assert.equal(threeChars.status, 400);
  assert.equal(threeChars.data.error, '访问密码至少 4 个字符');
  assert.doesNotMatch(JSON.stringify(threeChars.data), /abc/);
  const unchanged = await f.request('GET', '/api/file-aliases/min-length-report', undefined, f.admin);
  assert.equal(unchanged.data.alias.has_password, true);

  // 长度按码点计（与前端一致）：2 个 emoji 是 2 位，仍拒绝；4 个 emoji 通过
  const astralShort = await f.request('PUT', '/api/file-aliases/min-length-report', {
    filename_prefix: 'quarterly-report-',
    filename_suffix: '.html',
    password: '😀😀',
  }, f.admin);
  assert.equal(astralShort.status, 400);
  const astralOk = await f.request('PUT', '/api/file-aliases/min-length-report', {
    filename_prefix: 'quarterly-report-',
    filename_suffix: '.html',
    password: '😀😀😀😀',
  }, f.admin);
  assert.equal(astralOk.status, 200, JSON.stringify(astralOk.data));
  assert.equal(astralOk.data.alias.has_password, true);
});

test('missing ALIAS_GATE_SECRET fails closed with 503 for protected aliases only', async () => {
  const { f } = await aliasFixture();
  await createAlias(f, 'no-secret-report', { password: 'hunter2-secret' });
  await createAlias(f, 'still-public-report');
  const envWithoutSecret = { ...f.env, ALIAS_GATE_SECRET: '' };

  const gated = await worker.fetch(new Request('https://board.test/s/no-secret-report'), envWithoutSecret, {});
  assert.equal(gated.status, 503);
  assert.equal(gated.headers.get('Cache-Control'), 'no-store');
  const payload = await gated.json();
  assert.match(payload.error, /ALIAS_GATE_SECRET/);
  assert.doesNotMatch(JSON.stringify(payload), new RegExp(REPORT_BODY));

  const unlock = await worker.fetch(formRequest('/s/no-secret-report/unlock', { password: 'hunter2-secret' }), envWithoutSecret, {});
  assert.equal(unlock.status, 503);
  assert.equal(unlock.headers.get('Set-Cookie'), null);

  const publicRes = await worker.fetch(new Request('https://board.test/s/still-public-report'), envWithoutSecret, {});
  assert.equal(publicRes.status, 200);
  assert.equal(withoutWallEntry(await publicRes.text()), REPORT_HTML);
});

test('unlock ignores Origin and Sec-Fetch-Site so mobile WebViews and in-app browsers can submit', async () => {
  const { f } = await aliasFixture();
  await createAlias(f, 'origin-report', { password: 'hunter2-secret' });
  const cookiePattern = /^wba_origin-report=[a-f0-9]{64}; Path=\/s\/origin-report; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/;

  // 手机端沙盒 WebView：Origin: null（可带 same-origin，也可带 cross-site）
  for (const site of ['same-origin', 'cross-site', undefined]) {
    const headers = { Origin: 'null' };
    if (site) headers['Sec-Fetch-Site'] = site;
    const res = await worker.fetch(formRequest('/s/origin-report/unlock', { password: 'hunter2-secret' }, headers), f.env, {});
    assert.equal(res.status, 303, `Origin: null / Sec-Fetch-Site: ${site}`);
    assert.equal(res.headers.get('Location'), '/s/origin-report');
    assert.match(res.headers.get('Set-Cookie') || '', cookiePattern);
  }

  // 从聊天应用点进来：Sec-Fetch-Site: cross-site
  const crossSite = await worker.fetch(formRequest('/s/origin-report/unlock', { password: 'hunter2-secret' }, {
    Origin: 'https://board.test',
    'Sec-Fetch-Site': 'cross-site',
  }), f.env, {});
  assert.equal(crossSite.status, 303);
  assert.match(crossSite.headers.get('Set-Cookie') || '', cookiePattern);

  // 内嵌浏览器干脆不带 Origin
  const noOrigin = await worker.fetch(new Request('https://board.test/s/origin-report/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'password=hunter2-secret',
  }), f.env, {});
  assert.equal(noOrigin.status, 303);
  assert.match(noOrigin.headers.get('Set-Cookie') || '', cookiePattern);

  // 常规同源提交保持原样
  const sameSite = await worker.fetch(formRequest('/s/origin-report/unlock', { password: 'hunter2-secret' }, {
    Origin: 'https://board.test',
    'Sec-Fetch-Site': 'same-origin',
  }), f.env, {});
  assert.equal(sameSite.status, 303);
  assert.match(sameSite.headers.get('Set-Cookie') || '', cookiePattern);

  // 来源不再是拒绝理由：别的 Origin 也只回到密码校验，密码对就给 cookie
  const otherOrigin = await worker.fetch(formRequest('/s/origin-report/unlock', { password: 'hunter2-secret' }, {
    Origin: 'https://evil.example',
  }), f.env, {});
  assert.equal(otherOrigin.status, 303);
  assert.match(otherOrigin.headers.get('Set-Cookie') || '', cookiePattern);

  // 真正的门槛仍是密码：错误密码 401 + 密码页，没有 cookie，也不含受保护正文
  for (const headers of [{ Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'https://evil.example' }]) {
    const wrong = await worker.fetch(formRequest('/s/origin-report/unlock', { password: 'wrong-password' }, headers), f.env, {});
    assert.equal(wrong.status, 401, JSON.stringify(headers));
    assert.equal(wrong.headers.get('Set-Cookie'), null);
    const html = await wrong.text();
    assert.match(html, /密码不正确/);
    assert.doesNotMatch(html, new RegExp(REPORT_BODY));
    assert.doesNotMatch(html, /来源不符/);
  }

  const wrongType = await worker.fetch(new Request('https://board.test/s/origin-report/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'hunter2-secret' }),
  }), f.env, {});
  assert.equal(wrongType.status, 415);
});

test('five consecutive wrong passwords lock the IP/slug pair for 60 seconds', async () => {
  const { f } = await aliasFixture();
  await createAlias(f, 'rate-limit-report', { password: 'hunter2-secret' });
  const ip = '203.0.113.9';
  const headers = { 'CF-Connecting-IP': ip };

  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await worker.fetch(formRequest('/s/rate-limit-report/unlock', { password: `wrong-${attempt}` }, headers), f.env, {});
    assert.equal(res.status, 401, `attempt ${attempt}`);
  }

  const locked = await worker.fetch(formRequest('/s/rate-limit-report/unlock', { password: 'hunter2-secret' }, headers), f.env, {});
  assert.equal(locked.status, 429);
  assert.equal(locked.headers.get('Cache-Control'), 'no-store');
  assert.match(locked.headers.get('Retry-After'), /^\d+$/);
  assert.equal(locked.headers.get('Set-Cookie'), null);

  // 限速只锁「同一 IP + 同一 slug」，别的 IP 仍能正常解锁
  const otherIp = await worker.fetch(formRequest('/s/rate-limit-report/unlock', { password: 'hunter2-secret' }, {
    'CF-Connecting-IP': '203.0.113.10',
  }), f.env, {});
  assert.equal(otherIp.status, 303);

  // 已解锁的浏览器仍可继续读报告，密码页也不受影响
  const cookie = otherIp.headers.get('Set-Cookie').split(';')[0];
  const read = await worker.fetch(new Request('https://board.test/s/rate-limit-report', { headers: { Cookie: cookie } }), f.env, {});
  assert.equal(read.status, 200);
  assert.equal(withoutWallEntry(await read.text()), REPORT_HTML);
});
