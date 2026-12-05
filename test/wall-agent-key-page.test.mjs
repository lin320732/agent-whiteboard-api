import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import board from '../src/board.js';
import { resetWallRateLimits } from '../src/wall.js';
import { fixture } from './helpers.mjs';

const BOARD_ORIGIN = 'https://board.test';
const SLUG = 'key-page';
const OTHER_SLUG = 'key-page-other';
const OPEN_SLUG = 'key-page-open';
const PASSWORD = 'local-page-password-26';
const WALL_HTML = '<!DOCTYPE html><html><body>Local wall shell</body></html>';
const bearer = token => ({ Authorization: `Bearer ${token}` });

async function pageFixture(t) {
  resetWallRateLimits();
  const f = await fixture();
  t.after(() => f.DB.sqlite.close());
  f.env.ALIAS_GATE_SECRET = 'local-page-gate-secret-26';
  const upload = await f.request('POST', '/api/files', {
    filename: 'key-page.html',
    html: '<!DOCTYPE html><html><body>Local report fixture</body></html>',
    scope: 'standalone',
  }, f.worker.auth);
  assert.equal(upload.status, 201);
  for (const slug of [SLUG, OTHER_SLUG, OPEN_SLUG]) {
    const alias = await f.request('POST', '/api/file-aliases', {
      slug, file_id: upload.data.id, rewrite_for_cn: false,
      ...(slug === OPEN_SLUG ? {} : { password: PASSWORD }),
    }, f.admin);
    assert.equal(alias.status, 201);
  }
  async function issue(scope, slug = SLUG) {
    const result = await f.request('POST', `/api/file-aliases/${slug}/agent-keys`, {
      name: `Local ${scope}`, scopes: [scope],
    }, f.admin);
    assert.equal(result.status, 201);
    return result.data;
  }
  const keys = {};
  for (const scope of ['read', 'reply', 'post']) keys[scope] = await issue(scope);
  const grant = await f.request('PUT', `/api/file-aliases/${SLUG}/agent-grants`, {
    grants: [
      { principal_id: f.worker.id, can_reply: true },
      { principal_id: f.host.id, can_post: true },
    ],
  }, f.admin);
  assert.equal(grant.status, 200);

  const api = [];
  const assets = [];
  const env = {
    API: {
      async fetch(request) {
        const response = await worker.fetch(request, f.env, {});
        api.push({ request, status: response.status });
        return response;
      },
    },
    ASSETS: {
      async fetch(request) {
        assets.push(request);
        const path = new URL(request.url).pathname;
        return new Response(request.method === 'HEAD' ? null : path === '/wall.html' ? WALL_HTML : 'Local static fixture', {
          headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"local-wall-shell"' },
        });
      },
    },
  };
  async function request(transport, method, path, headers = {}, body) {
    const apiStart = api.length;
    const assetsStart = assets.length;
    const incoming = new Request(`${transport === 'Board' ? BOARD_ORIGIN : 'https://api.test'}${path}`, {
      method, headers, ...(body === undefined ? {} : { body }),
    });
    const res = transport === 'Board'
      ? await board.fetch(incoming, env)
      : await worker.fetch(incoming, f.env, {});
    const text = await res.text();
    return {
      status: res.status, headers: res.headers, text,
      api: api.slice(apiStart), assets: assets.slice(assetsStart),
    };
  }
  async function unlock(slug = SLUG) {
    const result = await request('Board', 'POST', `/s/${slug}/unlock`, {
      'Content-Type': 'application/x-www-form-urlencoded',
    }, new URLSearchParams({ password: PASSWORD }).toString());
    assert.equal(result.status, 303);
    return result.headers.get('Set-Cookie').split(';')[0];
  }
  return { f, keys, issue, request, unlock };
}

function assertGate(result, slug, status) {
  assert.equal(result.api.length, 1);
  const gate = result.api[0];
  assert.equal(new URL(gate.request.url).origin, 'https://api.internal');
  assert.equal(new URL(gate.request.url).pathname, `/s/${slug}/wall/session`);
  assert.equal(new URL(gate.request.url).search, '');
  assert.equal(gate.request.method, 'GET');
  assert.equal(gate.request.headers.get('Accept'), 'application/json');
  assert.equal(gate.request.headers.get('X-Whiteboard-Require-Auth'), '1');
  assert.equal(gate.status, status);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  return gate.request;
}

function assertWallShell(result, method) {
  assert.equal(result.status, 200);
  assert.equal(result.assets.length, 1);
  const asset = result.assets[0];
  assert.equal(new URL(asset.url).pathname, '/wall.html');
  assert.equal(asset.method, method);
  assert.deepEqual([...asset.headers], [['accept', 'text/html']]);
  assert.equal(result.text, method === 'HEAD' ? '' : WALL_HTML);
  assert.equal(result.headers.get('ETag'), '"local-wall-shell"');
  assert.equal(result.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.match(result.headers.get('Content-Security-Policy'), /script-src 'self'/);
}

test('wall GET and HEAD accept all three key tiers via header or Bearer through the real Board gate', async t => {
  const { keys, request } = await pageFixture(t);
  for (const scope of ['read', 'reply', 'post']) {
    for (const method of ['GET', 'HEAD']) {
      for (const suffix of ['', '/']) {
        for (const channel of ['X-Wall-Agent-Key', 'Authorization']) {
          await t.test(`${scope} ${method} wall${suffix} ${channel}`, async () => {
            const headers = channel === 'Authorization' ? bearer(keys[scope].token) : { [channel]: keys[scope].token };
            const path = `/s/${SLUG}/wall${suffix}`;
            const direct = await request('direct API', method, path, headers);
            assert.equal(direct.status, 302);
            assert.equal(direct.headers.get('Location'), `${BOARD_ORIGIN}/s/${SLUG}/wall`);
            assert.equal(direct.text, '');
            const session = await request('direct API', method, `/s/${SLUG}/wall/session`, headers);
            assert.equal(session.status, 200);
            if (method === 'HEAD') assert.equal(session.text, '');
            else assert.equal(JSON.parse(session.text).agent.name, `Local ${scope}`);
            const result = await request('Board', method, path, headers);
            const gate = assertGate(result, SLUG, 200);
            assert.equal(gate.headers.get(channel), headers[channel]);
            assert.equal(gate.headers.get(channel === 'Authorization' ? 'X-Wall-Agent-Key' : 'Authorization'), null);
            assertWallShell(result, method);
          });
        }
      }
    }
  }
});

test('wall pages still reject unknown, malformed, revoked and cross-slug keys for GET and HEAD', async t => {
  const { f, keys, issue, request, unlock } = await pageFixture(t);
  const revoked = await issue('read');
  const revoke = await f.request('DELETE', `/api/file-aliases/${SLUG}/agent-keys/${revoked.key.id}`, undefined, f.admin);
  assert.equal(revoke.status, 200);
  const passwordCookie = await unlock();
  const cases = [
    ['unknown', `wak_${'0'.repeat(48)}`, SLUG],
    ['malformed', 'wak_short', SLUG],
    ['revoked', revoked.token, SLUG],
    ['cross slug', keys.read.token, OTHER_SLUG],
  ];
  for (const [name, token, slug] of cases) {
    for (const method of ['GET', 'HEAD']) {
      for (const channel of ['X-Wall-Agent-Key', 'Authorization']) {
        await t.test(`${name} ${method} ${channel}`, async () => {
          const headers = {
            ...(channel === 'Authorization' ? bearer(token) : { [channel]: token }),
            ...(slug === SLUG ? { Cookie: passwordCookie } : {}),
          };
          const direct = await request('direct API', method, `/s/${slug}/wall`, headers);
          assert.equal(direct.status, 401);
          const result = await request('Board', method, `/s/${slug}/wall`, headers);
          const gate = assertGate(result, slug, 401);
          assert.equal(gate.headers.get(channel), headers[channel]);
          assert.equal(result.status, 302);
          assert.equal(result.headers.get('Location'), `/s/${slug}?next=/s/${slug}/wall`);
          assert.equal(result.text, '');
          assert.equal(result.assets.length, 0);
        });
      }
    }
  }
});

test('missing or empty key headers preserve the password gate and valid password cookies still unlock pages', async t => {
  const { f, request, unlock } = await pageFixture(t);
  const cookie = await unlock();
  for (const method of ['GET', 'HEAD']) {
    for (const header of [undefined, '', '   ']) {
      const emptyKey = header === undefined ? {} : { 'X-Wall-Agent-Key': header };
      await t.test(`${method} ${header === undefined ? 'absent' : header === '' ? 'empty' : 'whitespace'} key`, async () => {
        const anonymous = await request('Board', method, `/s/${SLUG}/wall`, { ...emptyKey, Cookie: f.admin.Cookie });
        const anonymousGate = assertGate(anonymous, SLUG, 401);
        assert.equal(anonymousGate.headers.get('X-Wall-Agent-Key'), null);
        assert.equal(anonymousGate.headers.get('Cookie'), null);
        assert.equal(anonymous.status, 302);
        assert.equal(anonymous.assets.length, 0);
        const headers = {
          ...emptyKey, Cookie: `${f.admin.Cookie}; unrelated=x; wba_invalid=bad!; wba_other=local; ${cookie}`,
        };
        const result = await request('Board', method, `/s/${SLUG}/wall`, headers);
        const gate = assertGate(result, SLUG, 200);
        assert.equal(gate.headers.get('X-Wall-Agent-Key'), null);
        assert.equal(gate.headers.get('Cookie'), `wba_other=local; ${cookie}`);
        assert.equal(gate.headers.get('Authorization'), null);
        assertWallShell(result, method);
        const direct = await request('direct API', method, `/s/${SLUG}/wall`, { Cookie: cookie });
        assert.equal(direct.status, 302);
      });
    }
  }
  const wrongSlugCookie = await request('Board', 'GET', `/s/${OTHER_SLUG}/wall`, { Cookie: cookie });
  assertGate(wrongSlugCookie, OTHER_SLUG, 401);
  assert.equal(wrongSlugCookie.status, 302);
});

test('page gates preserve account Bearer authorization and key precedence without forwarding admin cookies', async t => {
  const { f, keys, request } = await pageFixture(t);
  for (const method of ['GET', 'HEAD']) {
    for (const [name, headers, apiStatus] of [
      ['reply account', f.worker.auth, 200],
      ['post account', f.host.auth, 200],
      ['unlisted account', f.checker.auth, 403],
      ['invalid account', bearer('invalid'), 401],
      ['valid key with invalid account', { ...bearer('invalid'), 'X-Wall-Agent-Key': keys.read.token }, 200],
      ['invalid key with valid account', { ...f.worker.auth, 'X-Wall-Agent-Key': 'wak_short' }, 401],
    ]) {
      await t.test(`${method} ${name}`, async () => {
        const result = await request('Board', method, `/s/${SLUG}/wall`, { ...headers, Cookie: f.admin.Cookie });
        const gate = assertGate(result, SLUG, apiStatus);
        assert.equal(gate.headers.get('Cookie'), null);
        assert.equal(gate.headers.get('Authorization'), headers.Authorization);
        assert.equal(gate.headers.get('X-Wall-Agent-Key'), headers['X-Wall-Agent-Key'] || null);
        assert.equal(result.status, apiStatus === 401 ? 302 : apiStatus);
        if (apiStatus === 200) assertWallShell(result, method);
        else assert.equal(result.assets.length, 0);
      });
    }
  }
});

test('ordinary aliases keep existing proxy header rules and never add a wall session gate', async t => {
  const { f, keys, request } = await pageFixture(t);
  for (const method of ['GET', 'HEAD']) {
    for (const authorization of [f.worker.auth.Authorization, `Bearer ${keys.read.token}`, 'Bearer invalid', '']) {
      for (const key of [keys.read.token, '', '   ']) {
        await t.test(`${method} ${authorization.startsWith('Bearer wak_') ? 'wall key bearer' : authorization === '' ? 'no bearer' : 'account bearer'} ${key.trim() ? 'key header' : 'empty key header'}`, async () => {
          const result = await request('Board', method, `/s/${OPEN_SLUG}`, {
            Authorization: authorization, 'X-Wall-Agent-Key': key,
            Cookie: `${f.admin.Cookie}; unrelated=x; wba_other=local; wba_invalid=bad!`,
          });
          assert.equal(result.status, 200);
          assert.equal(result.api.length, 1);
          assert.equal(result.assets.length, 0);
          const forwarded = result.api[0].request;
          assert.equal(new URL(forwarded.url).pathname, `/s/${OPEN_SLUG}`);
          assert.equal(forwarded.method, method);
          // Existing /s proxy semantics retain nonempty X headers even off wall paths.
          assert.equal(forwarded.headers.get('X-Wall-Agent-Key'), key.trim() || null);
          assert.equal(forwarded.headers.get('Authorization'), authorization.startsWith('Bearer wak_') ? authorization : null);
          assert.equal(forwarded.headers.get('Cookie'), 'wba_other=local');
        });
      }
    }
  }
});

test('non-wall static pages and unsupported wall-page methods do not add gate requests', async t => {
  const { f, keys, request } = await pageFixture(t);
  const headers = { ...f.worker.auth, 'X-Wall-Agent-Key': keys.read.token, Cookie: f.admin.Cookie };
  for (const method of ['GET', 'HEAD']) {
    for (const path of ['/', '/wall.html', '/login', '/assets/local.js']) {
      const result = await request('Board', method, path, headers);
      assert.equal(result.status, 200);
      assert.equal(result.api.length, 0);
      assert.equal(result.assets.length, 1);
      assert.equal(new URL(result.assets[0].url).pathname, path);
    }
  }
  for (const method of ['POST', 'DELETE', 'OPTIONS']) {
    const result = await request('Board', method, `/s/${SLUG}/wall`, headers);
    assert.equal(result.status, 405);
    assert.equal(result.headers.get('Allow'), 'GET, HEAD');
    assert.equal(result.api.length, 0);
    assert.equal(result.assets.length, 0);
  }
  for (const path of [`/s/${SLUG}/wallpaper`, `/s/${SLUG}/extra`]) {
    const result = await request('Board', 'GET', path, headers);
    assert.equal(result.status, 404);
    assert.equal(result.api.length, 1);
    assert.equal(new URL(result.api[0].request.url).pathname, path);
    assert.equal(result.api[0].request.headers.get('Authorization'), null);
    assert.equal(result.api[0].request.headers.get('X-Wall-Agent-Key'), keys.read.token);
    assert.equal(result.assets.length, 0);
  }
});
