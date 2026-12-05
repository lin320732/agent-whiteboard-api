import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import board from '../src/board.js';
import { fixture } from './helpers.mjs';

const BOARD_ORIGIN = 'https://board.test';
const SLUG = 'key-origin';
const KEYS_PATH = `/api/file-aliases/${SLUG}/agent-keys`;
const ADMIN_ERROR = '仅管理员可管理图墙钥匙';
const ORIGINS = [
  ['same origin', BOARD_ORIGIN, true],
  ['absent Origin', undefined, true],
  ['foreign origin', 'https://foreign.invalid', false],
  ['opaque origin', 'null', false],
  ['empty Origin', '', false],
  ['whitespace Origin', '   ', false],
  ['malformed Origin', 'not-an-origin', false],
  ['origin with path', `${BOARD_ORIGIN}/path`, false],
  ['origin with trailing slash', `${BOARD_ORIGIN}/`, false],
  ['multiple origins', `${BOARD_ORIGIN} https://foreign.invalid`, false],
  ['origin with credentials', 'https://foreign.invalid@board.test', false],
  ['different scheme', 'http://board.test', false],
  ['different port', 'https://board.test:444', false],
  ['direct API origin', 'https://api.test', false],
  ['internal proxy origin', 'https://api.internal', false],
];

function withOrigin(identity, origin) {
  const headers = new Headers(identity);
  headers.delete('Origin');
  if (origin !== undefined) headers.set('Origin', origin);
  return headers;
}

async function keyFixture(t, transport) {
  const f = await fixture();
  t.after(() => f.DB.sqlite.close());
  const upload = await f.request('POST', '/api/files', {
    filename: 'key-origin.html',
    html: '<!DOCTYPE html><html><body>Local Origin fixture</body></html>',
    scope: 'standalone',
  }, f.worker.auth);
  assert.equal(upload.status, 201);
  const alias = await f.request('POST', '/api/file-aliases', {
    slug: SLUG, file_id: upload.data.id, rewrite_for_cn: false,
  }, f.admin);
  assert.equal(alias.status, 201);
  const keys = [];
  for (const scope of ['read', 'reply', 'post']) {
    const issued = await f.request('POST', KEYS_PATH, { name: scope, scopes: [scope] }, f.admin);
    assert.equal(issued.status, 201);
    keys.push({ ...issued.data.key, token: issued.data.token });
  }
  const initial = await f.request('GET', KEYS_PATH, undefined, f.admin);
  assert.equal(initial.status, 200);

  async function request(method, path = KEYS_PATH, headers = {}, body) {
    const requestHeaders = new Headers(headers);
    if (body !== undefined) requestHeaders.set('Content-Type', 'application/json');
    const incoming = new Request(`${transport === 'Board' ? BOARD_ORIGIN : 'https://api.test'}${path}`, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = transport === 'Board'
      ? await board.fetch(incoming, {
        API: {
          async fetch(forwarded) {
            assert.equal(new URL(forwarded.url).origin, 'https://api.internal');
            assert.equal(new URL(forwarded.url).pathname, path);
            assert.equal(forwarded.method, method);
            for (const name of ['Origin', 'Cookie', 'Authorization', 'X-Wall-Agent-Key']) {
              assert.equal(forwarded.headers.has(name), incoming.headers.has(name), `${name} presence`);
              assert.equal(forwarded.headers.get(name), incoming.headers.get(name), name);
            }
            assert.equal(forwarded.headers.get('X-Whiteboard-Require-Auth'), '1');
            return worker.fetch(forwarded, f.env, {});
          },
        },
        ASSETS: { async fetch() { assert.fail('management API must not reach assets'); } },
      })
      : await worker.fetch(incoming, f.env, {});
    const text = await res.text();
    return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
  }

  return { f, request, keys, initialKeys: initial.data.keys };
}

function denied(result, status) {
  assert.equal(result.status, status);
  assert.deepEqual(result.data, {
    ok: false, error: status === 401 ? '需要管理员登录' : ADMIN_ERROR,
  });
}

for (const transport of ['direct API', 'Board']) {
  test(`${transport}: key GET permits absent or same Origin and rejects explicit foreign or malformed values`, async t => {
    const { f, request, initialKeys } = await keyFixture(t, transport);
    for (const [name, origin, allowed] of ORIGINS) {
      await t.test(name, async () => {
        const headers = withOrigin(f.admin, origin);
        // Request supports an explicitly empty header: it differs from an absent header.
        assert.equal(headers.has('Origin'), origin !== undefined);
        if (origin === '' || origin === '   ') assert.equal(headers.get('Origin'), '');
        const result = await request('GET', KEYS_PATH, headers);
        assert.equal(result.headers.get('Cache-Control'), 'no-store');
        if (allowed) {
          assert.equal(result.status, 200);
          assert.deepEqual(result.data, { ok: true, slug: SLUG, keys: initialKeys });
        } else {
          denied(result, 403);
        }
      });
    }
  });

  test(`${transport}: key administration requires a valid admin session across the Origin matrix`, async t => {
    const { f, request, keys, initialKeys } = await keyFixture(t, transport);
    const identities = [
      ['admin session', f.admin, 200],
      ['anonymous', {}, 401],
      ['unknown session', { Cookie: `wb_session=wbs_${'0'.repeat(64)}` }, 401],
      ['malformed session', { Cookie: 'wb_session=invalid' }, 401],
      ['invalid bearer', { Authorization: 'Bearer invalid' }, 401],
      ['invalid bearer with admin cookie', { ...f.admin, Authorization: 'Bearer invalid' }, 401],
      ['legacy agent bearer', { Authorization: `Bearer ${f.env.API_KEY}` }, 401],
      ['personal agent bearer', f.worker.auth, 403],
    ];
    for (const role of ['viewer', 'publisher', 'admin']) {
      const created = await f.request('POST', '/api/admin/users', {
        username: `key_origin_${role}`, name: `Local ${role}`, role,
      }, f.admin);
      assert.equal(created.status, 201);
      const login = await f.request('POST', '/api/auth/login', {
        username: created.data.username, password: created.data.password,
      });
      assert.equal(login.status, 200);
      identities.push([`${role} session`, { Cookie: login.cookie.split(';')[0] }, role === 'admin' ? 200 : 403]);
      if (created.data.muse_token) {
        identities.push([`${role} bearer`, { Authorization: `Bearer ${created.data.muse_token}` }, 403]);
      }
    }
    for (const key of keys) {
      identities.push(
        [`${key.name} key bearer`, { Authorization: `Bearer ${key.token}` }, 401],
        [`${key.name} key header`, { 'X-Wall-Agent-Key': key.token }, 401],
        [`${key.name} key header with admin cookie`, { ...f.admin, 'X-Wall-Agent-Key': key.token }, 200],
      );
    }
    for (const [name, identity, identityStatus] of identities) {
      await t.test(name, async () => {
        for (const [originName, origin, allowed] of ORIGINS) {
          const result = await request('GET', KEYS_PATH, withOrigin(identity, origin));
          const expected = identityStatus === 200 ? allowed ? 200 : 403 : identityStatus;
          assert.equal(result.status, expected, originName);
          if (expected === 200) {
            assert.deepEqual(result.data.keys, initialKeys);
          } else {
            denied(result, expected);
          }
        }
        if (identityStatus !== 200) {
          for (const method of ['POST', 'DELETE']) {
            const result = await request(method, method === 'POST' ? KEYS_PATH : `${KEYS_PATH}/${keys[0].id}`,
              withOrigin(identity, BOARD_ORIGIN), method === 'POST' ? { name: 'local write check' } : undefined);
            denied(result, identityStatus);
          }
        }
      });
    }
  });

  test(`${transport}: key POST and DELETE keep same-origin requirements and rejected writes do not mutate keys`, async t => {
    const { f, request, keys, initialKeys } = await keyFixture(t, transport);
    for (const [name, origin] of ORIGINS.filter(([, value]) => value !== BOARD_ORIGIN)) {
      await t.test(name, async () => {
        const headers = withOrigin(f.admin, origin);
        denied(await request('POST', KEYS_PATH, headers, { name: 'rejected' }), 403);
        denied(await request('DELETE', `${KEYS_PATH}/${keys[0].id}`, headers), 403);
        const read = await request('GET', KEYS_PATH, withOrigin(f.admin));
        assert.equal(read.status, 200);
        assert.deepEqual(read.data.keys, initialKeys);
      });
    }
    const created = await request('POST', KEYS_PATH, f.admin, { name: 'allowed', scopes: ['read'] });
    assert.equal(created.status, 201);
    const path = `${KEYS_PATH}/${created.data.key.id}`;
    const revoked = await request('DELETE', path, f.admin);
    assert.equal(revoked.status, 200);
    assert.equal(revoked.data.key.revoked, true);
    const again = await request('DELETE', path, f.admin);
    assert.equal(again.status, 200);
    assert.deepEqual(again.data.key, revoked.data.key);
  });

  test(`${transport}: key OPTIONS remains anonymous and Origin-independent`, async t => {
    const { request, keys } = await keyFixture(t, transport);
    for (const [, origin] of ORIGINS) {
      for (const path of [KEYS_PATH, `${KEYS_PATH}/${keys[0].id}`]) {
        const result = await request('OPTIONS', path, withOrigin({}, origin));
        assert.equal(result.status, 204);
        assert.equal(result.data, null);
      }
    }
  });

  test(`${transport}: other admin GET routes retain their existing Origin exemption`, async t => {
    const { f, request } = await keyFixture(t, transport);
    for (const path of ['/api/admin/agents', `/api/file-aliases/${SLUG}`]) {
      for (const [, origin] of ORIGINS) {
        const result = await request('GET', path, withOrigin(f.admin, origin));
        assert.equal(result.status, 200);
        assert.equal(result.data.ok, true);
      }
    }
  });

  test(`${transport}: key GET uses the existing default Board origin when unset`, async t => {
    const { f, request, initialKeys } = await keyFixture(t, transport);
    delete f.env.BOARD_ORIGIN;
    for (const origin of [undefined, 'https://board.a4a4.ccwu.cc']) {
      const result = await request('GET', KEYS_PATH, withOrigin(f.admin, origin));
      assert.equal(result.status, 200);
      assert.deepEqual(result.data.keys, initialKeys);
    }
    for (const origin of [BOARD_ORIGIN, '', 'null', 'https://api.internal']) {
      denied(await request('GET', KEYS_PATH, withOrigin(f.admin, origin)), 403);
    }
  });
}
