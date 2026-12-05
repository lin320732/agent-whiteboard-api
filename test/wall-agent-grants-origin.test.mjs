import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import board from '../src/board.js';
import { fixture } from './helpers.mjs';

const BOARD_ORIGIN = 'https://board.test';
const SLUG = 'grant-origin';
const GRANTS_PATH = `/api/file-aliases/${SLUG}/agent-grants`;
const ADMIN_ERROR = '仅管理员可管理图墙 Agent 白名单';
const ORIGIN_CASES = [
  ['same origin', BOARD_ORIGIN, true],
  ['no Origin header', undefined, true],
  ['foreign origin', 'https://foreign.invalid', false],
  ['opaque origin', 'null', false],
  ['empty origin', '', false],
  ['whitespace origin', '   ', false],
  ['malformed origin', 'not-an-origin', false],
  ['origin with path', `${BOARD_ORIGIN}/path`, false],
  ['origin with trailing slash', `${BOARD_ORIGIN}/`, false],
  ['multiple origins', `${BOARD_ORIGIN} https://foreign.invalid`, false],
  ['origin with credentials', 'https://foreign.invalid@board.test', false],
  ['different scheme', 'http://board.test', false],
  ['different port', 'https://board.test:444', false],
  ['direct API origin', 'https://api.test', false],
  ['internal proxy origin', 'https://api.internal', false],
];

function adminHeaders(f, origin) {
  return { Cookie: f.admin.Cookie, ...(origin === undefined ? {} : { Origin: origin }) };
}

async function grantFixture(t, transport) {
  const f = await fixture();
  t.after(() => f.DB.sqlite.close());
  const upload = await f.request('POST', '/api/files', {
    filename: 'grant-origin.html',
    html: '<!DOCTYPE html><html><body>Origin fixture</body></html>',
    scope: 'standalone',
  }, f.worker.auth);
  assert.equal(upload.status, 201, JSON.stringify(upload.data));
  const alias = await f.request('POST', '/api/file-aliases', {
    slug: SLUG, file_id: upload.data.id, rewrite_for_cn: false,
  }, f.admin);
  assert.equal(alias.status, 201, JSON.stringify(alias.data));
  const seeded = await f.request('PUT', GRANTS_PATH, {
    grants: [{ principal_id: f.worker.id, can_reply: true, can_post: false }],
  }, f.admin);
  assert.equal(seeded.status, 200, JSON.stringify(seeded.data));

  async function request(method, path, body, headers = {}) {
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
            // Verify the actual proxy neither synthesizes nor replaces Origin.
            for (const name of ['Origin', 'Cookie', 'Authorization']) {
              assert.equal(forwarded.headers.get(name), incoming.headers.get(name), name);
            }
            assert.equal(forwarded.headers.get('X-Whiteboard-Require-Auth'), '1');
            return worker.fetch(forwarded, f.env, {});
          },
        },
        ASSETS: { async fetch() { throw Error('API request must not reach static assets'); } },
      })
      : await worker.fetch(incoming, f.env, {});
    return { status: res.status, data: await res.json(), headers: res.headers };
  }

  return { f, request, initialGrants: seeded.data.grants };
}

function assertDenied(result, status, error = ADMIN_ERROR) {
  assert.equal(result.status, status, JSON.stringify(result.data));
  assert.deepEqual(result.data, { ok: false, error });
}

for (const transport of ['direct API', 'Board']) {
  test(`${transport}: grant GET allows absent or same Origin and rejects other explicit values`, async t => {
    const { f, request, initialGrants } = await grantFixture(t, transport);
    for (const [name, origin, allowed] of ORIGIN_CASES) {
      await t.test(name, async () => {
        const result = await request('GET', GRANTS_PATH, undefined, adminHeaders(f, origin));
        assert.equal(result.headers.get('Cache-Control'), 'no-store');
        if (allowed) {
          assert.equal(result.status, 200, JSON.stringify(result.data));
          assert.deepEqual(result.data, { ok: true, slug: SLUG, grants: initialGrants });
        } else {
          assertDenied(result, 403);
        }
      });
    }
  });

  test(`${transport}: grant PUT retains its Origin rules, error text and stored grants`, async t => {
    const { f, request, initialGrants } = await grantFixture(t, transport);
    for (const [name, origin] of ORIGIN_CASES.filter(([, value]) => value !== BOARD_ORIGIN)) {
      await t.test(name, async () => {
        const denied = await request('PUT', GRANTS_PATH, { grants: [] }, adminHeaders(f, origin));
        assertDenied(denied, 403);
        const read = await request('GET', GRANTS_PATH, undefined, f.admin);
        assert.equal(read.status, 200, JSON.stringify(read.data));
        assert.deepEqual(read.data.grants, initialGrants, 'denied PUT must not replace grants');
      });
    }
    const saved = await request('PUT', GRANTS_PATH, {
      grants: [{ principal_id: f.host.id, can_reply: false, can_post: true }],
    }, f.admin);
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.grants.length, 1);
    assert.equal(saved.data.grants[0].principal_id, f.host.id);
    assert.equal(saved.data.grants[0].can_reply, 0);
    assert.equal(saved.data.grants[0].can_post, 1);
    const read = await request('GET', GRANTS_PATH, undefined, adminHeaders(f));
    assert.equal(read.status, 200, JSON.stringify(read.data));
    assert.deepEqual(read.data.grants, saved.data.grants);
  });

  test(`${transport}: grant GET and PUT still require an authenticated admin session`, async t => {
    const { f, request, initialGrants } = await grantFixture(t, transport);
    const identities = [
      ['anonymous', {}, 401],
      ['unknown session', { Cookie: `wb_session=wbs_${'0'.repeat(64)}` }, 401],
      ['malformed session', { Cookie: 'wb_session=invalid' }, 401],
      ['unknown bearer', { Authorization: 'Bearer invalid' }, 401],
      ['invalid bearer with admin cookie', { ...f.admin, Authorization: 'Bearer invalid' }, 401],
      ['legacy agent bearer', { Authorization: `Bearer ${f.env.API_KEY}` }, 401],
      ['personal agent bearer', f.worker.auth, 403],
    ];
    for (const role of ['viewer', 'publisher', 'admin']) {
      const created = await f.request('POST', '/api/admin/users', {
        username: `origin_${role}`, name: `Origin ${role}`, role,
      }, f.admin);
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const login = await f.request('POST', '/api/auth/login', {
        username: created.data.username, password: created.data.password,
      });
      assert.equal(login.status, 200, JSON.stringify(login.data));
      const session = { Cookie: login.cookie.split(';')[0] };
      if (role !== 'admin') identities.push([`${role} session`, session, 403]);
      if (created.data.muse_token) {
        identities.push([`${role} bearer`, { Authorization: `Bearer ${created.data.muse_token}` }, 403]);
      }
    }
    for (const [name, identity, status] of identities) {
      await t.test(name, async () => {
        for (const method of ['GET', 'PUT']) {
          const result = await request(method, GRANTS_PATH, method === 'PUT' ? { grants: [] } : undefined, {
            ...identity, Origin: BOARD_ORIGIN,
          });
          assertDenied(result, status, status === 401 ? '需要管理员登录' : ADMIN_ERROR);
        }
      });
    }
    const read = await request('GET', GRANTS_PATH, undefined, f.admin);
    assert.equal(read.status, 200, JSON.stringify(read.data));
    assert.deepEqual(read.data.grants, initialGrants);
  });

  test(`${transport}: other admin GET routes retain their Origin exemption while key GET validates explicit Origin`, async t => {
    const { f, request } = await grantFixture(t, transport);
    for (const path of ['/api/admin/agents', `/api/file-aliases/${SLUG}`, `/api/file-aliases/${SLUG}/agent-keys`]) {
      await t.test(path, async () => {
        for (const origin of [undefined, BOARD_ORIGIN, 'https://foreign.invalid', 'null', '', 'not-an-origin']) {
          const result = await request('GET', path, undefined, adminHeaders(f, origin));
          if (path.endsWith('/agent-keys') && origin !== undefined && origin !== BOARD_ORIGIN) {
            assertDenied(result, 403, '仅管理员可管理图墙钥匙');
            continue;
          }
          assert.equal(result.status, 200, `${path}, Origin=${String(origin)}: ${JSON.stringify(result.data)}`);
          assert.equal(result.data.ok, true);
        }
      });
    }
  });

  test(`${transport}: grant GET uses the existing default Board origin when unset`, async t => {
    const { f, request, initialGrants } = await grantFixture(t, transport);
    delete f.env.BOARD_ORIGIN;
    for (const origin of [undefined, 'https://board.a4a4.ccwu.cc']) {
      const result = await request('GET', GRANTS_PATH, undefined, adminHeaders(f, origin));
      assert.equal(result.status, 200, JSON.stringify(result.data));
      assert.deepEqual(result.data.grants, initialGrants);
    }
    assertDenied(await request('GET', GRANTS_PATH, undefined, f.admin), 403);
  });
}
