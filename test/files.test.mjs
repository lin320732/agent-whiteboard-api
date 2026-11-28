import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { fixture, fullReviewContext } from './helpers.mjs';

const OFFICE_TYPES = [
  { ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  { ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  { ext: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
].map(type => ({ ...type, bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x80, 0xff, 0x01]) }));
const STRUCTURED_TYPES = [
  { ext: 'tsv', mime: 'text/tab-separated-values; charset=utf-8', content: 'name\tvalue\r\n项目\t42\r\n' },
  { ext: 'yaml', mime: 'application/yaml', content: 'title: 季度报告\nvalues:\n  - 42\n' },
  { ext: 'yml', mime: 'application/yaml', content: 'title: 年度报告\nvalue: 84\n' },
  { ext: 'xml', mime: 'application/xml; charset=utf-8', content: '<?xml version="1.0" encoding="UTF-8"?>\n<report>季度数据</report>\n' },
].map(type => ({ ...type, bytes: Buffer.from(type.content) }));
const EXTENDED_TYPES = [...OFFICE_TYPES, ...STRUCTURED_TYPES];
const DOWNLOAD_ONLY_CSP = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

async function putFile(f, filename, bytes, mime = '') {
  return worker.fetch(new Request(`https://board.test/api/files/${encodeURIComponent(filename)}`, {
    method: 'PUT',
    headers: { ...f.worker.auth, ...(mime ? { 'Content-Type': mime } : {}) },
    body: bytes,
  }), f.env, {});
}

test('Office and structured files round-trip JSON, named PUT and multipart uploads without changing bytes', async () => {
  const f = await fixture();
  for (const type of EXTENDED_TYPES) {
    const modes = ['json-base64', ...(type.content ? ['json-content'] : []), 'put', 'multipart'];
    for (const mode of modes) {
      const filename = `${mode}-report.${type.ext}`;
      let uploaded;
      if (mode.startsWith('json')) {
        const result = await f.request('POST', '/api/files', {
          filename,
          ...(mode === 'json-base64' ? { content_type: type.mime, base64: type.bytes.toString('base64') } : { content: type.content }),
        }, f.worker.auth);
        assert.equal(result.status, 201, `${mode} ${type.ext}: ${JSON.stringify(result.data)}`);
        uploaded = result.data;
      } else {
        let response;
        if (mode === 'put') {
          response = await putFile(f, filename, type.bytes, type.mime);
        } else {
          const form = new FormData();
          form.set('file', new Blob([type.bytes], { type: type.mime }), filename);
          response = await worker.fetch(new Request('https://board.test/api/files', {
            method: 'POST', headers: f.worker.auth, body: form,
          }), f.env, {});
        }
        uploaded = await response.json();
        assert.equal(response.status, 201, `${mode} ${type.ext}: ${JSON.stringify(uploaded)}`);
      }
      assert.equal(uploaded.filename, filename);
      assert.equal(uploaded.content_type, type.mime);
      assert.equal(uploaded.size, type.bytes.length);
      const stored = f.FILES.store.get(`files/${uploaded.id}/${filename}`);
      assert.equal(stored.httpMetadata.contentType, type.mime);
      assert.deepEqual(Buffer.from(stored.bytes), type.bytes);
      assert.equal(f.DB.sqlite.prepare('SELECT content_type FROM stored_files WHERE id=?').get(uploaded.id).content_type, type.mime);
      const response = await worker.fetch(new Request(uploaded.url), f.env, {});
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Content-Type'), type.mime);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), type.bytes);
    }
  }
});

test('Office allows exactly 20 MiB and structured text allows exactly 5 MiB with oversize uploads rejected before storage', async () => {
  const f = await fixture();
  // Raw uploads avoid large base64/JSON copies; release each accepted object before
  // the next request so the fixture never retains several full-size documents.
  const payload = new Uint8Array(20 * 1024 * 1024 + 1);
  for (const type of EXTENDED_TYPES) {
    const limit = (type.content ? 5 : 20) * 1024 * 1024;
    const filename = `boundary.${type.ext}`;
    const accepted = await putFile(f, filename, payload.subarray(0, limit), type.mime);
    const uploaded = await accepted.json();
    assert.equal(accepted.status, 201, `${filename}: ${JSON.stringify(uploaded)}`);
    assert.equal(uploaded.size, limit);
    assert.equal(f.FILES.store.get(`files/${uploaded.id}/${filename}`).size, limit);
    assert.equal((await f.request('DELETE', `/api/files/${uploaded.id}`, undefined, f.worker.auth)).status, 200);

    const rejected = await putFile(f, filename, payload.subarray(0, limit + 1), type.mime);
    assert.equal(rejected.status, 413, filename);
    assert.match((await rejected.json()).error, new RegExp(`上限为 ${limit / 1024 / 1024} MB`));
    assert.equal(f.FILES.store.size, 0, filename);
    assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM stored_files').get().n, 0, filename);
  }
});

test('filename MIME inference and registered browser aliases normalize only matching allowed extensions', async () => {
  const f = await fixture();
  const aliases = [
    ['csv', 'application/vnd.ms-excel', 'text/csv; charset=utf-8'],
    ['csv', 'text/plain', 'text/csv; charset=utf-8'],
    ['tsv', 'text/plain', 'text/tab-separated-values; charset=utf-8'],
    ...['yaml', 'yml'].flatMap(ext => ['text/yaml', 'text/x-yaml', 'application/x-yaml', 'text/plain'].map(alias => [ext, alias, 'application/yaml'])),
    ['xml', 'text/xml', 'application/xml; charset=utf-8'],
    ['md', 'text/x-markdown', 'text/markdown; charset=utf-8'],
    ['md', 'text/plain', 'text/markdown; charset=utf-8'],
    ['jpg', 'image/jpg', 'image/jpeg'],
    ['jpeg', 'image/jpg', 'image/jpeg'],
    ...[...EXTENDED_TYPES, { ext: 'csv', mime: 'text/csv; charset=utf-8' }].flatMap(({ ext, mime }) => ['', 'application/octet-stream'].map(alias => [ext, alias, mime])),
  ];
  const bytes = Buffer.from('title: 季度数据\n');
  for (const [ext, alias, canonical] of aliases) {
    const filename = `inferred.${ext.toUpperCase()}`;
    const response = await putFile(f, filename, bytes, alias);
    const uploaded = await response.json();
    assert.equal(response.status, 201, `${filename} ${alias}: ${JSON.stringify(uploaded)}`);
    assert.equal(uploaded.content_type, canonical);
    const stored = f.FILES.store.get(`files/${uploaded.id}/${filename}`);
    assert.equal(stored.httpMetadata.contentType, canonical);
    assert.deepEqual(Buffer.from(stored.bytes), bytes);
  }
});

test('JSON aliases normalize before default naming and Data URL comparisons, including filenames requiring cleanup', async () => {
  const f = await fixture();
  const yaml = STRUCTURED_TYPES.find(type => type.ext === 'yaml');
  const xml = STRUCTURED_TYPES.find(type => type.ext === 'xml');
  const cases = [
    ...['text/yaml', 'text/x-yaml', 'application/x-yaml'].flatMap(alias => [
      { body: { content_type: alias, content: yaml.content }, filename: 'file.yaml', type: yaml },
      { body: { base64: `data:${alias};base64,${yaml.bytes.toString('base64')}` }, filename: 'file.yaml', type: yaml },
      { body: { content_type: alias, base64: `data:application/yaml;base64,${yaml.bytes.toString('base64')}` }, filename: 'file.yaml', type: yaml },
      { body: { content_type: 'application/yaml', base64: `data:${alias};base64,${yaml.bytes.toString('base64')}` }, filename: 'file.yaml', type: yaml },
    ]),
    { body: { content_type: 'text/xml', content: xml.content }, filename: 'file.xml', type: xml },
    { body: { base64: `data:text/xml;base64,${xml.bytes.toString('base64')}` }, filename: 'file.xml', type: xml },
    { body: { content_type: 'text/xml', base64: `data:application/xml;base64,${xml.bytes.toString('base64')}` }, filename: 'file.xml', type: xml },
    { body: { content_type: 'application/xml', base64: `data:text/xml;base64,${xml.bytes.toString('base64')}` }, filename: 'file.xml', type: xml },
    { body: { filename: 'folder\\quarterly.yaml', content_type: 'text/plain', base64: `data:text/yaml;base64,${yaml.bytes.toString('base64')}` }, filename: 'quarterly.yaml', type: yaml },
    ...['image/jpg', 'image/jpeg'].map(mime => ({
      body: { content_type: mime, base64: `data:${mime === 'image/jpg' ? 'image/jpeg' : 'image/jpg'};base64,AP+A` },
      filename: 'file.jpg', type: { mime: 'image/jpeg', bytes: Buffer.from([0, 255, 128]) },
    })),
    { body: { base64: 'data:image/jpg;base64,AP+A' }, filename: 'file.jpg', type: { mime: 'image/jpeg', bytes: Buffer.from([0, 255, 128]) } },
    { body: { filename: 'png', content_type: 'image/png', base64: 'AP+A' }, filename: 'png.png', type: { mime: 'image/png', bytes: Buffer.from([0, 255, 128]) } },
  ];
  for (const { body, filename, type } of cases) {
    const result = await f.request('POST', '/api/files', body, f.worker.auth);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    assert.equal(result.data.filename, filename);
    assert.equal(result.data.content_type, type.mime);
    const response = await worker.fetch(new Request(result.data.url), f.env, {});
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), type.bytes);
  }
});

test('unsupported extensions cannot be disguised with supported MIME and conflicting types never reach R2 or D1 storage', async t => {
  const f = await fixture();
  const put = t.mock.method(f.FILES, 'put');
  const forbidden = ['docm', 'xlsm', 'pptm', 'doc', 'xls', 'ppt', 'zip', 'exe', 'js', 'sh'];
  const cases = [
    ...forbidden.flatMap(ext => ['', 'application/octet-stream', 'application/pdf', 'image/png'].map(mime => [`blocked.${ext}`, mime])),
    ['folder\\blocked.EXE', 'image/png'],
    ['.docm', 'application/pdf'],
    ['notes.yaml', 'text/html'],
    ['notes.yml', 'text/xml'],
    ['notes.xml', 'application/yaml'],
    ['table.csv', 'application/pdf'],
    ['table.tsv', 'text/csv'],
    ['notes.txt', 'text/yaml'],
    ['notes.txt', 'text/x-markdown'],
    ['notes.md', 'application/x-yaml'],
    ['picture.png', 'image/jpg'],
    ['picture.png', 'application/unknown'],
    ['report.docx', 'application/zip'],
  ];
  for (const [filename, mime] of cases) {
    const json = await f.request('POST', '/api/files', { filename, content_type: mime, base64: 'aGVsbG8=' }, f.worker.auth);
    assert.equal(json.status, 400, `JSON ${filename} ${mime}`);
    const raw = await putFile(f, filename, Buffer.from('hello'), mime);
    assert.equal(raw.status, 400, `PUT ${filename} ${mime}`);
    await raw.arrayBuffer();
    const form = new FormData();
    form.set('file', new Blob(['hello'], { type: mime }), filename);
    const multipart = await worker.fetch(new Request('https://board.test/api/files', {
      method: 'POST', headers: f.worker.auth, body: form,
    }), f.env, {});
    assert.equal(multipart.status, 400, `multipart ${filename} ${mime}`);
    assert.match((await multipart.json()).error, /类型/);
  }
  for (const body of [
    ...OFFICE_TYPES.map(({ ext, mime }) => ({ filename: `binary.${ext}`, content_type: mime, content: 'binary as text' })),
    { content_type: 'text/html', base64: 'data:image/png;base64,aGVsbG8=' },
    { content_type: 'text/yaml', base64: 'data:text/xml;base64,aGVsbG8=' },
    { content_type: 'image/jpg', base64: 'data:image/png;base64,aGVsbG8=' },
  ]) {
    assert.equal((await f.request('POST', '/api/files', body, f.worker.auth)).status, 400, JSON.stringify(body));
  }
  const unsupported = await f.request('POST', '/api/files', { filename: 'blocked.exe', content: 'hello' }, f.worker.auth);
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.data.error, /DOCX\/XLSX\/PPTX/);
  assert.match(unsupported.data.error, /TSV、YAML、XML/);
  assert.equal(put.mock.callCount(), 0, 'validation must finish before any R2 write');
  assert.equal(f.FILES.store.size, 0);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM stored_files').get().n, 0);
});

test('Office and structured file responses force safe downloads while 304 and JSON keep independent semantics without D1', async () => {
  const f = await fixture();
  const readEnv = { ...f.env, DB: {
    prepare() { assert.fail('public R2 hit must not query D1'); },
    exec() { assert.fail('public R2 hit must not initialize D1'); },
  } };
  for (const type of EXTENDED_TYPES) {
    const result = await f.request('POST', '/api/files', {
      filename: `季度'报告(1).${type.ext}`, content_type: type.mime, base64: type.bytes.toString('base64'),
    }, f.worker.auth);
    assert.equal(result.status, 201);
    const { url, filename } = result.data;
    // The memory fixture puts the key in its etag; real R2 httpEtags are ASCII.
    f.FILES.store.get(`files/${result.data.id}/${filename}`).httpEtag = `"etag-${result.data.id}"`;
    let etag;
    for (const init of [{}, { method: 'HEAD' }, { headers: { Range: 'bytes=0-3' } }]) {
      const response = await worker.fetch(new Request(url, init), readEnv, {});
      const ranged = !!init.headers?.Range;
      assert.equal(response.status, ranged ? 206 : 200, type.ext);
      assert.equal(response.headers.get('Content-Type'), type.mime);
      assert.equal(response.headers.get('Cache-Control'), IMMUTABLE_CACHE);
      assert.equal(response.headers.get('Content-Security-Policy'), DOWNLOAD_ONLY_CSP);
      assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
      const disposition = /^attachment; filename="([A-Za-z0-9._-]+)"; filename\*=UTF-8''(.+)$/.exec(response.headers.get('Content-Disposition'));
      assert.ok(disposition, response.headers.get('Content-Disposition'));
      assert.ok(disposition[1].endsWith(`.${type.ext}`));
      assert.equal(decodeURIComponent(disposition[2]), filename);
      assert.match(disposition[2], /%27/);
      assert.match(disposition[2], /%28/);
      assert.match(disposition[2], /%29/);
      assert.doesNotMatch(disposition[2], /['()*]/);
      etag ||= response.headers.get('ETag');
      assert.ok(etag);
      assert.equal(response.headers.get('ETag'), etag);
      assert.equal(response.headers.get('Content-Length'), String(ranged ? 4 : type.bytes.length));
      if (ranged) assert.equal(response.headers.get('Content-Range'), `bytes 0-3/${type.bytes.length}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), init.method === 'HEAD' ? Buffer.alloc(0) : ranged ? type.bytes.subarray(0, 4) : type.bytes);
    }
    for (const method of ['GET', 'HEAD']) {
      const unchanged = await worker.fetch(new Request(url, {
        method, headers: { 'If-None-Match': etag, Range: 'bytes=99999-' },
      }), readEnv, {});
      assert.equal(unchanged.status, 304);
      assert.equal(unchanged.headers.get('Content-Disposition'), null);
      assert.equal(unchanged.headers.get('Content-Length'), null);
      assert.equal(unchanged.headers.get('Cache-Control'), IMMUTABLE_CACHE);
      assert.equal(await unchanged.text(), '');
      const metadata = await worker.fetch(new Request(`${url}?format=json&download=1`, {
        method, headers: { 'If-None-Match': etag, Range: 'bytes=0-3' },
      }), readEnv, {});
      assert.equal(metadata.status, 200);
      assert.equal(metadata.headers.get('Cache-Control'), 'no-store');
      assert.equal(metadata.headers.get('Content-Disposition'), null);
      assert.equal(metadata.headers.get('ETag'), null);
      if (method === 'GET') {
        const data = await metadata.json();
        assert.equal(data.file.content_type, type.mime);
        if (type.content) assert.equal(data.file.content, type.content);
        else assert.equal(Object.hasOwn(data.file, 'content'), false);
      } else {
        assert.equal(await metadata.text(), '');
      }
    }
  }
});

test('existing HTML/SVG CSP and PDF/image/media inline behavior remain compatible with explicit downloads', async () => {
  const f = await fixture();
  for (const [ext, mime, csp] of [
    ['html', 'text/html; charset=utf-8', /sandbox allow-scripts allow-forms allow-popups/],
    ['svg', 'image/svg+xml', /^default-src 'none'; style-src 'unsafe-inline'; img-src data:;$/],
    ['pdf', 'application/pdf', null],
    ['png', 'image/png', null],
    ['mp4', 'video/mp4', null],
    ['mp3', 'audio/mpeg', null],
  ]) {
    const response = await putFile(f, `existing.${ext}`, Buffer.from('unchanged bytes'), mime);
    assert.equal(response.status, 201);
    const { url } = await response.json();
    for (const query of ['', '?download=1']) {
      const served = await worker.fetch(new Request(url + query), f.env, {});
      assert.equal(served.status, 200);
      assert.ok(served.headers.get('Content-Disposition').startsWith(query ? 'attachment; ' : 'inline; '));
      if (csp) assert.match(served.headers.get('Content-Security-Policy'), csp);
      else assert.equal(served.headers.get('Content-Security-Policy'), null);
      assert.equal(await served.text(), 'unchanged bytes');
    }
  }
});

test('JSON media uploads infer MIME from filename or Data URL without defaulting to HTML', async () => {
  const f = await fixture();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNIWPDgPwAGJALgx/BMsgAAAABJRU5ErkJggg==', 'base64');
  const cases = [
    { body: { filename: 'castle.png', base64: png.toString('base64') }, filename: 'castle.png', mime: 'image/png', bytes: png },
    { body: { filename: 'castle.png', base64: `data:image/png;base64,${png.toString('base64')}` }, filename: 'castle.png', mime: 'image/png', bytes: png },
    { body: { base64: `data:image/png;charset=utf-8;base64,${png.toString('base64')}` }, filename: 'file.png', mime: 'image/png', bytes: png },
    { body: { filename: 'castle', content_type: 'image/png', base64: png.toString('base64') }, filename: 'castle.png', mime: 'image/png', bytes: png },
    { body: { filename: 'data.csv', content: 'name,value\ncastle,1' }, filename: 'data.csv', mime: 'text/csv; charset=utf-8', bytes: Buffer.from('name,value\ncastle,1') },
    { body: { content: '<h1>Legacy report</h1>' }, filename: 'file.html', mime: 'text/html; charset=utf-8', bytes: Buffer.from('<h1>Legacy report</h1>') },
  ];
  for (const { body, filename, mime, bytes } of cases) {
    const uploaded = await f.request('POST', '/api/files', body, f.worker.auth);
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
    assert.equal(uploaded.data.filename, filename);
    assert.equal(uploaded.data.content_type, mime);
    const object = f.FILES.store.get(`files/${uploaded.data.id}/${filename}`);
    assert.equal(object.httpMetadata.contentType, mime);
    const row = f.DB.sqlite.prepare('SELECT content_type FROM stored_files WHERE id=?').get(uploaded.data.id);
    assert.equal(row.content_type, mime);
    const response = await worker.fetch(new Request(uploaded.data.url), f.env, {});
    assert.equal(response.headers.get('Content-Type'), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    if (mime === 'image/png') {
      assert.equal(response.headers.get('Content-Security-Policy'), null);
      const head = await worker.fetch(new Request(uploaded.data.url, { method: 'HEAD' }), f.env, {});
      assert.equal(head.headers.get('Content-Type'), mime);
      assert.equal(await head.text(), '');
      const metadata = await (await worker.fetch(new Request(uploaded.data.url + '?format=json'), f.env, {})).json();
      assert.equal(metadata.file.content_type, mime);
      assert.equal(Object.hasOwn(metadata.file, 'content'), false);
    }
  }
});

test('JSON binary uploads require base64 and reject untyped or conflicting media before storing', async () => {
  const f = await fixture();
  for (const body of [
    { base64: 'aGVsbG8=' },
    { filename: 'castle.png', content: 'iVBORw0KGgoAAAANSUhEUg==' },
    { filename: 'clip.mp4', content_type: 'video/mp4', content: 'AAAA' },
    { filename: 'castle.png', content_type: 'text/html', base64: 'aGVsbG8=' },
    { content_type: 'text/html', base64: 'data:image/png;base64,aGVsbG8=' },
  ]) {
    const response = await f.request('POST', '/api/files', body, f.worker.auth);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match(response.data.error, /base64|类型/);
  }
  assert.equal(f.FILES.store.size, 0);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM stored_files').get().n, 0);
});

test('general R2 file hosting supports JSON HTML, binary image/video, capability URLs and zero-D1-read serving', async () => {
  const f = await fixture();

  // 1. Standalone HTML report upload (not tied to any task)
  const htmlUpload = await f.request('POST', '/api/files', {
    filename: 'muse-deep-dive.html',
    title: 'Muse 深度分析报告',
    html: '<!DOCTYPE html><html><head><title>Muse Report</title></head><body><h1>核心结论</h1><p>增长 42%</p></body></html>',
    scope: 'muse-reports',
  }, f.worker.auth);
  assert.equal(htmlUpload.status, 201);
  assert.match(htmlUpload.data.id, /^f_[A-Za-z0-9_-]{16,}$/);
  assert.match(htmlUpload.data.url, /\/api\/files\/f_[A-Za-z0-9_-]+\/muse-deep-dive\.html$/);
  assert.equal(htmlUpload.data.content_type, 'text/html; charset=utf-8');
  assert.equal(htmlUpload.data.scope, 'muse-reports');

  // 2. Reading via capability link requires no auth and 0 D1 reads on fast path
  const prepare = f.DB.prepare.bind(f.DB);
  let d1FileQueries = 0;
  f.DB.prepare = sql => {
    if (sql.includes('stored_files')) d1FileQueries++;
    return prepare(sql);
  };
  const path = new URL(htmlUpload.data.url).pathname;
  const rawRes = await worker.fetch(new Request(`https://board.test${path}`), f.env, {});
  assert.equal(rawRes.status, 200);
  assert.equal(d1FileQueries, 0, 'Direct R2 key lookup should not query D1 stored_files');
  assert.match(rawRes.headers.get('Content-Type'), /text\/html/);
  assert.match(rawRes.headers.get('Content-Security-Policy'), /sandbox allow-scripts/);
  assert.match(await rawRes.text(), /核心结论/);

  // 3. Other Muse reading ?format=json gets metadata + full HTML text content
  const jsonRes = await worker.fetch(new Request(`https://board.test${path}?format=json`), f.env, {});
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();
  assert.equal(jsonBody.ok, true);
  assert.match(jsonBody.file.content, /增长 42%/);

  // 4. Raw binary PUT upload for image and video
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const putImg = await worker.fetch(new Request('https://board.test/api/files/chart-v1.png?title=营收趋势图&scope=media', {
    method: 'PUT',
    headers: { 'Content-Type': 'image/png', ...f.worker.auth },
    body: pngBytes,
  }), f.env, {});
  assert.equal(putImg.status, 201);
  const imgData = await putImg.json();
  assert.equal(imgData.content_type, 'image/png');
  assert.equal(imgData.size, pngBytes.byteLength);

  const getImg = await worker.fetch(new Request(imgData.url), f.env, {});
  assert.equal(getImg.status, 200);
  assert.equal(getImg.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(new Uint8Array(await getImg.arrayBuffer()), pngBytes);

  // 5. Base64 upload for video/mp4
  const mp4Bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
  const b64 = Buffer.from(mp4Bytes).toString('base64');
  const videoUpload = await f.request('POST', '/api/files', {
    filename: 'demo.mp4',
    content_type: 'video/mp4',
    base64: `data:video/mp4;base64,${b64}`,
  }, f.host.auth);
  assert.equal(videoUpload.status, 201);
  assert.equal(videoUpload.data.content_type, 'video/mp4');

  // 6. Listing files with filters
  const listAll = await f.request('GET', '/api/files', undefined, f.worker.auth);
  assert.equal(listAll.status, 200);
  assert.equal(listAll.data.files.length, 3);

  const listReports = await f.request('GET', '/api/files?scope=muse-reports', undefined, f.worker.auth);
  assert.equal(listReports.data.files.length, 1);
  assert.equal(listReports.data.files[0].id, htmlUpload.data.id);

  // 7. Only uploader or admin can delete
  const forbiddenDel = await f.request('DELETE', `/api/files/${htmlUpload.data.id}`, undefined, f.checker.auth);
  assert.equal(forbiddenDel.status, 403);

  const okDel = await f.request('DELETE', `/api/files/${htmlUpload.data.id}`, undefined, f.worker.auth);
  assert.equal(okDel.status, 200);
  const afterDel = await worker.fetch(new Request(`https://board.test${path}`), f.env, {});
  assert.equal(afterDel.status, 404);
});

test('POST /api/tasks/:id/outcomes accepts inline report.html, auto-hosts in R2, and allows other Muse to review', async () => {
  const f = await fixture();
  const created = await f.request('POST', '/api/tasks', {
    title: 'Muse 芯片行业 HTML 报告',
    plan: {
      goal: 'analysis',
      collaboration: 'hosted',
      acceptance: { criteria: '含图表与官方数据出处', min_sources: 1, independent_review: true, opposing_views: false },
      schedule: { kind: 'once' },
      delivery: { format: 'web_report', author_id: f.worker.id },
    },
  }, f.admin);
  assert.equal(created.status, 201);
  const taskId = created.data.id;
  await f.request('POST', `/api/tasks/${taskId}/workflow`, { host_id: f.host.id, acceptance: '含图表与官方数据出处', min_sources: 1 }, f.admin);

  const before = (await f.request('GET', `/api/tasks/${taskId}`, undefined, f.worker.auth)).data;

  // Author submits inline HTML directly in /outcomes without pre-providing report.url
  const outcome = await f.request('POST', `/api/tasks/${taskId}/outcomes`, {
    fingerprint: before.workflow.fingerprint,
    summary: '已完成芯片行业分析，包含营收对比与风险评估',
    links: ['https://example.com/official-filing'],
    changes: '首次通过白板直接托管 HTML 报告 v1',
    source_refs: [],
    report: {
      title: '芯片行业分析报告 v1',
      revision: 'v1',
      html: '<!DOCTYPE html><html><body><h1>芯片行业分析 v1</h1><p>数据出处：official-filing</p></body></html>',
    },
  }, f.worker.auth);
  assert.equal(outcome.status, 201);
  assert.ok(outcome.data.report.url, 'Should auto-generate hosted report.url');
  assert.match(outcome.data.report.url, /\/api\/files\/f_[A-Za-z0-9_-]+\/task-\d+-v1\.html$/);
  assert.ok(outcome.data.report.file_id);

  // Reviewer Muse fetches the task, reads report.url content, and submits independent review
  const detail = (await f.request('GET', `/api/tasks/${taskId}`, undefined, f.checker.auth)).data;
  assert.equal(detail.workflow.outcomes[0].report.url, outcome.data.report.url);

  const reportRes = await worker.fetch(new Request(outcome.data.report.url), f.env, {});
  assert.equal(reportRes.status, 200);
  assert.match(await reportRes.text(), /芯片行业分析 v1/);

  const review = await f.request('POST', `/api/tasks/${taskId}/reviews`, {
    ...await fullReviewContext(f,taskId),
    report_revision: 'v1',
    note: '已直接读取白板托管的 HTML 报告 v1，数据与出处核对一致',
    evidence: [outcome.data.report.url, 'https://example.com/official-filing'],
  }, f.checker.auth);
  assert.equal(review.status, 201);

  const readyDetail = (await f.request('GET', `/api/tasks/${taskId}`, undefined, f.admin)).data;
  assert.equal(readyDetail.verify_readiness.ready, true);

  // Stored file is also linked to taskId and includes convenience URLs + markdown embed + task_title + path
  const taskFiles = await f.request('GET', `/api/files?task_id=${taskId}`, undefined, f.admin);
  assert.equal(taskFiles.data.files.length, 1);
  assert.equal(taskFiles.data.files[0].url, outcome.data.report.url);
  assert.equal(taskFiles.data.files[0].raw_url, outcome.data.report.url);
  assert.equal(taskFiles.data.files[0].json_url, `${outcome.data.report.url}?format=json`);
  assert.equal(taskFiles.data.files[0].size_bytes, taskFiles.data.files[0].size);
  assert.equal(taskFiles.data.files[0].task_title, 'Muse 芯片行业 HTML 报告');
  assert.match(taskFiles.data.files[0].path, /^\/api\/files\/f_[A-Za-z0-9_-]+\/task-\d+-v1\.html$/);
  assert.ok(taskFiles.data.files[0].markdown_embed.includes(outcome.data.report.url));

  // Service-binding requests arriving with api.internal resolve public URLs instead of api.internal
  const proxiedReq = new Request('https://api.internal/api/files', { headers: f.worker.auth });
  const proxiedRes = await worker.fetch(proxiedReq, { ...f.env, PUBLIC_API_ORIGIN: 'https://public-api.example.test' }, {});
  assert.equal(proxiedRes.status, 200);
  const proxiedData = await proxiedRes.json();
  assert.ok(proxiedData.files[0].url.startsWith('https://public-api.example.test/api/files/f_'));
  assert.ok(!proxiedData.files[0].url.includes('api.internal'));
  assert.ok(proxiedData.files[0].path.startsWith('/api/files/f_'));

  // Image and video uploads generate proper markdown_embed helpers
  const img = await f.request('POST', '/api/files', {
    filename: 'trend.png',
    title: '趋势图',
    content_type: 'image/png',
    base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNIWPDgPwAGJALgx/BMsgAAAABJRU5ErkJggg==',
    scope: 'media',
  }, f.worker.auth);
  assert.equal(img.status, 201);
  assert.equal(img.data.markdown_embed, `![趋势图](${img.data.url})`);
  assert.equal(img.data.json_url, `${img.data.url}?format=json`);

  // Migration file is repeatable
  const sql = readFileSync(new URL('../migrations/0013-stored-files.sql', import.meta.url), 'utf8');
  f.DB.sqlite.exec(sql);
  f.DB.sqlite.exec(sql);
});

test('public file fast path performs zero D1 reads/writes even with session cookie or Agent bearer and works during D1 outage', async () => {
  const f = await fixture();
  const uploaded = await f.request('POST', '/api/files', {
    filename: 'report-fast.html',
    title: '快路径报告',
    html: '<!DOCTYPE html><html><body><h1>Fast Path</h1></body></html>',
    scope: 'standalone',
  }, f.worker.auth);
  assert.equal(uploaded.status, 201);
  const filePath = uploaded.data.path;

  const visitsBefore = f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_visits').get().n;
  const origPrepare = f.DB.prepare.bind(f.DB);
  let totalDbQueries = 0;
  f.DB.prepare = sql => {
    totalDbQueries++;
    return origPrepare(sql);
  };

  try {
    // 1. Anonymous, admin session cookie (dashboard gallery), and Agent bearer (Muse fetching) all hit 0 D1 queries
    for (const headers of [
      {},
      { Cookie: f.admin.Cookie },
      { ...f.checker.auth },
    ]) {
      const getRes = await worker.fetch(new Request(`https://board.test${filePath}`, { headers }), f.env, {});
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('Accept-Ranges'), 'bytes');
      assert.match(getRes.headers.get('Content-Security-Policy'), /sandbox allow-scripts/);
      assert.match(await getRes.text(), /Fast Path/);

      const headRes = await worker.fetch(new Request(`https://board.test${filePath}`, { method: 'HEAD', headers }), f.env, {});
      assert.equal(headRes.status, 200);
      assert.equal(await headRes.text(), '');

      const jsonRes = await worker.fetch(new Request(`https://board.test${filePath}?format=json`, { headers }), f.env, {});
      assert.equal(jsonRes.status, 200);
      assert.equal(jsonRes.headers.get('Cache-Control'), 'no-store');
      assert.equal(jsonRes.headers.get('ETag'), null);
      const jsonBody = await jsonRes.json();
      assert.equal(jsonBody.file.title, '快路径报告');
      assert.equal(jsonBody.file.scope, 'standalone');
      assert.match(jsonBody.file.content, /Fast Path/);
    }
    assert.equal(totalDbQueries, 0, 'Public file GET/HEAD/?format=json on R2 hit must execute 0 D1 queries');
  } finally {
    f.DB.prepare = origPrepare;
  }

  const visitsAfter = f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_visits').get().n;
  assert.equal(visitsAfter, visitsBefore, 'Public file reads with Agent bearer must not pollute agent_visits');

  // 2. R2 hit still serves cleanly even when D1 is offline
  const brokenEnv = {
    ...f.env,
    DB: { prepare() { throw new Error('D1 quota exhausted'); }, exec() { throw new Error('D1 quota exhausted'); } },
  };
  const duringOutage = await worker.fetch(new Request(`https://board.test${filePath}`), brokenEnv, {});
  assert.equal(duringOutage.status, 200);
  assert.match(await duringOutage.text(), /Fast Path/);

  // 3. Short link without filename falls back to D1 cleanly; fails with 503 if D1 is offline
  const shortUrl = `https://board.test/api/files/${uploaded.data.id}`;
  const shortOk = await worker.fetch(new Request(shortUrl), f.env, {});
  assert.equal(shortOk.status, 200);
  assert.match(await shortOk.text(), /Fast Path/);
  const shortOutage = await worker.fetch(new Request(shortUrl), brokenEnv, {});
  assert.equal(shortOutage.status, 503);
});

test('serveFile supports Range 206/416, HEAD without stream, If-None-Match 304 (RFC 9110 §14.2 precedence), and metadata fallback', async () => {
  const f = await fixture();
  // Minimal 64-byte synthetic MP4 fixture (ftyp + mdat header + deterministic payload)
  const mp4 = new Uint8Array(64);
  mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00], 0);
  for (let i = 16; i < 64; i++) mp4[i] = i;

  const putRes = await worker.fetch(new Request('https://board.test/api/files/clip.mp4?scope=media&title=测试短片', {
    method: 'PUT',
    headers: { 'Content-Type': 'video/mp4', ...f.worker.auth },
    body: mp4,
  }), f.env, {});
  assert.equal(putRes.status, 201);
  const uploaded = await putRes.json();
  const fileUrl = uploaded.url;

  // 1. Plain unconditional GET uses 1 R2 get and 0 R2 head
  f.FILES.stats.headCalls = 0;
  f.FILES.stats.getCalls = 0;
  const fullRes = await worker.fetch(new Request(fileUrl), f.env, {});
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(fullRes.headers.get('Content-Length'), '64');
  const etag = fullRes.headers.get('ETag');
  assert.ok(etag);
  assert.deepEqual(new Uint8Array(await fullRes.arrayBuffer()), mp4);
  assert.equal(f.FILES.stats.headCalls, 0);
  assert.equal(f.FILES.stats.getCalls, 1);

  // 2. HEAD uses R2 head only (never opens R2 body stream)
  f.FILES.stats.headCalls = 0;
  f.FILES.stats.getCalls = 0;
  const headRes = await worker.fetch(new Request(fileUrl, { method: 'HEAD' }), f.env, {});
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(headRes.headers.get('Content-Length'), '64');
  assert.equal(headRes.headers.get('ETag'), etag);
  assert.equal(await headRes.text(), '');
  assert.equal(f.FILES.stats.headCalls, 1);
  assert.equal(f.FILES.stats.getCalls, 0);

  // 3. Valid single byte ranges (start-end, open end, clamped end, suffix, oversized suffix, uint64 max bounds)
  for (const [header, start, end] of [
    ['bytes=0-15', 0, 15],
    ['bytes=16-31', 16, 31],
    ['bytes=48-', 48, 63],
    ['bytes=50-9999', 50, 63],
    ['bytes=0-18446744073709551615', 0, 63],
    ['bytes=-10', 54, 63],
    ['bytes=-9999', 0, 63],
    ['bytes=-18446744073709551615', 0, 63],
  ]) {
    f.FILES.stats.headCalls = 0;
    f.FILES.stats.getCalls = 0;
    const res = await worker.fetch(new Request(fileUrl, { headers: { Range: header } }), f.env, {});
    const expectedLen = end - start + 1;
    assert.equal(res.status, 206, header);
    assert.equal(res.headers.get('Accept-Ranges'), 'bytes', header);
    assert.equal(res.headers.get('Content-Range'), `bytes ${start}-${end}/64`, header);
    assert.equal(res.headers.get('Content-Length'), String(expectedLen), `${header} Content-Length must be slice length, not object.size`);
    assert.equal(res.headers.get('ETag'), etag, header);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=31536000, immutable', header);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), mp4.subarray(start, end + 1), header);
    assert.equal(f.FILES.stats.headCalls, 1, header);
    assert.equal(f.FILES.stats.getCalls, 1, header);
  }

  // HEAD with Range still returns full metadata (200) without opening R2 body stream
  f.FILES.stats.headCalls = 0;
  f.FILES.stats.getCalls = 0;
  const headWithRange = await worker.fetch(new Request(fileUrl, { method: 'HEAD', headers: { Range: 'bytes=0-15' } }), f.env, {});
  assert.equal(headWithRange.status, 200);
  assert.equal(headWithRange.headers.get('Content-Length'), '64');
  assert.equal(headWithRange.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(f.FILES.stats.headCalls, 1);
  assert.equal(f.FILES.stats.getCalls, 0);

  // 4. Unsatisfiable ranges return 416 without calling R2 get()
  for (const badRange of ['bytes=64-', 'bytes=999-1000', 'bytes=18446744073709551615-', 'bytes=30-10', 'bytes=-0']) {
    f.FILES.stats.headCalls = 0;
    f.FILES.stats.getCalls = 0;
    const res = await worker.fetch(new Request(fileUrl, { headers: { Range: badRange } }), f.env, {});
    assert.equal(res.status, 416, badRange);
    assert.equal(res.headers.get('Content-Range'), 'bytes */64', badRange);
    assert.equal(res.headers.get('Cache-Control'), 'no-store', badRange);
    assert.equal(await res.text(), '', badRange);
    assert.equal(f.FILES.stats.headCalls, 1, badRange);
    assert.equal(f.FILES.stats.getCalls, 0, badRange);
  }

  // 5. Multi-range and non-bytes Range fall back to full 200
  for (const ignoredRange of ['bytes=0-3, 8-11', 'items=0-5', 'bytes=invalid']) {
    const res = await worker.fetch(new Request(fileUrl, { headers: { Range: ignoredRange } }), f.env, {});
    assert.equal(res.status, 200, ignoredRange);
    assert.equal(res.headers.get('Content-Length'), '64', ignoredRange);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), mp4, ignoredRange);
  }

  // 6. If-None-Match strong/weak/list/* returns 304 without Content-Length/Content-Disposition and takes precedence over Range
  for (const headers of [
    { 'If-None-Match': etag },
    { 'If-None-Match': `W/${etag}` },
    { 'If-None-Match': `"other-etag", W/${etag}` },
    { 'If-None-Match': '*' },
    { 'If-None-Match': `W/${etag}`, Range: 'bytes=0-15' },
    { 'If-None-Match': etag, Range: 'bytes=99999-' },
  ]) {
    f.FILES.stats.headCalls = 0;
    f.FILES.stats.getCalls = 0;
    const res = await worker.fetch(new Request(fileUrl, { headers }), f.env, {});
    assert.equal(res.status, 304, JSON.stringify(headers));
    assert.equal(res.headers.get('ETag'), etag);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(res.headers.get('Content-Length'), null);
    assert.equal(res.headers.get('Content-Disposition'), null);
    assert.equal(await res.text(), '');
    assert.equal(f.FILES.stats.headCalls, 1);
    assert.equal(f.FILES.stats.getCalls, 0);
  }

  // 7. Non-matching If-None-Match + valid Range returns 206
  const mismatchRange = await worker.fetch(new Request(fileUrl, { headers: { 'If-None-Match': '"stale"', Range: 'bytes=0-7' } }), f.env, {});
  assert.equal(mismatchRange.status, 206);
  assert.equal(mismatchRange.headers.get('Content-Length'), '8');
  assert.deepEqual(new Uint8Array(await mismatchRange.arrayBuffer()), mp4.subarray(0, 8));

  // 8. ?format=json ignores Range and If-None-Match, stays no-store without file ETag, and falls back to D1 for legacy objects missing customMetadata
  const jsonWithHeaders = await worker.fetch(new Request(`${fileUrl}?format=json`, {
    headers: { 'If-None-Match': etag, Range: 'bytes=0-5' },
  }), f.env, {});
  assert.equal(jsonWithHeaders.status, 200);
  assert.equal(jsonWithHeaders.headers.get('Cache-Control'), 'no-store');
  assert.equal(jsonWithHeaders.headers.get('ETag'), null);
  const jsonHead = await worker.fetch(new Request(`${fileUrl}?format=json`, { method: 'HEAD' }), f.env, {});
  assert.equal(jsonHead.status, 200);
  assert.equal(await jsonHead.text(), '');

  const storedEntry = f.FILES.store.get(`files/${uploaded.id}/clip.mp4`);
  storedEntry.customMetadata = {}; // simulate legacy object without R2 customMetadata
  const legacyJson = await (await worker.fetch(new Request(`${fileUrl}?format=json`), f.env, {})).json();
  assert.equal(legacyJson.file.title, '测试短片');
  assert.equal(legacyJson.file.scope, 'media');
  assert.ok(legacyJson.file.created_at);

  // 9. Malformed percent-encoding returns 400 JSON rather than 500 URIError
  const malformed = await worker.fetch(new Request(`https://board.test/api/files/${uploaded.id}/%E0%A4%A`), f.env, {});
  assert.equal(malformed.status, 400);
  assert.equal(malformed.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal((await malformed.json()).ok, false);

  // 10. Oversized filenames (>256 chars / >512 bytes) and mismatched alias filenames return 404 (preventing 1101 errors and alias amplification)
  const overlong = await worker.fetch(new Request(`https://board.test/api/files/${uploaded.id}/${'a'.repeat(1100)}.mp4`), f.env, {});
  assert.equal(overlong.status, 404);
  const wrongAlias = await worker.fetch(new Request(`https://board.test/api/files/${uploaded.id}/wrong-alias.bin`), f.env, {});
  assert.equal(wrongAlias.status, 404);
  const shortLinkStillWorks = await worker.fetch(new Request(`https://board.test/api/files/${uploaded.id}`), f.env, {});
  assert.equal(shortLinkStillWorks.status, 200);

  // 11. Fast path never bypasses auth for listing or deletion
  assert.equal((await worker.fetch(new Request('https://board.test/api/files'), f.env, {})).status, 401);
  assert.equal((await worker.fetch(new Request('https://board.test/api/files', { method: 'HEAD' }), f.env, {})).status, 401);
  assert.equal((await worker.fetch(new Request(`https://board.test/api/files/${uploaded.id}`, { method: 'DELETE' }), f.env, {})).status, 401);
});

test('long filenames validate full extension before stem truncation and extensionless ms-excel MIME is rejected', async () => {
  const f = await fixture();
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const b64 = Buffer.from(pngBytes).toString('base64');

  // Valid extension past 120 chars preserves .png and trims only the stem.
  const longValidName = `${'a'.repeat(117)}.png`;
  const longPut = await worker.fetch(new Request(`https://board.test/api/files/${encodeURIComponent(longValidName)}`, {
    method: 'PUT',
    headers: { ...f.worker.auth, 'Content-Type': 'image/png' },
    body: pngBytes,
  }), f.env, {});
  assert.equal(longPut.status, 201);
  const longPutData = await longPut.json();
  assert.ok(longPutData.filename.endsWith('.png'));
  assert.ok(longPutData.filename.length <= 120);
  assert.equal(longPutData.content_type, 'image/png');

  const countBefore = f.FILES.store.size;
  const rowsBefore = f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM stored_files').get().n;

  // Forbidden extension past 120 chars (and trailing dot variant) must be rejected across PUT, JSON, and multipart.
  for (const badName of [`${'a'.repeat(120)}.exe`, `${'a'.repeat(120)}.exe.`, `${'b'.repeat(120)}.docm`]) {
    const putBad = await worker.fetch(new Request(`https://board.test/api/files/${encodeURIComponent(badName)}`, {
      method: 'PUT',
      headers: { ...f.worker.auth, 'Content-Type': 'application/pdf' },
      body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    }), f.env, {});
    assert.equal(putBad.status, 400, badName);

    const jsonBad = await f.request('POST', '/api/files', {
      filename: badName,
      content_type: 'application/pdf',
      base64: b64,
    }, f.worker.auth);
    assert.equal(jsonBad.status, 400, badName);

    const form = new FormData();
    form.append('file', new File([pngBytes], badName, { type: 'application/pdf' }));
    const mpBad = await worker.fetch(new Request('https://board.test/api/files', {
      method: 'POST',
      headers: f.worker.auth,
      body: form,
    }), f.env, {});
    assert.equal(mpBad.status, 400, badName);
  }

  // Extensionless application/vnd.ms-excel must NOT normalize to CSV; only .csv may use that alias.
  for (const body of [
    { filename: 'legacy', content_type: 'application/vnd.ms-excel', base64: b64 },
    { base64: `data:application/vnd.ms-excel;base64,${b64}` },
  ]) {
    const res = await f.request('POST', '/api/files', body, f.worker.auth);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const putMsExcel = await worker.fetch(new Request('https://board.test/api/files/legacy', {
    method: 'PUT',
    headers: { ...f.worker.auth, 'Content-Type': 'application/vnd.ms-excel' },
    body: pngBytes,
  }), f.env, {});
  assert.equal(putMsExcel.status, 400);

  assert.equal(f.FILES.store.size, countBefore);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM stored_files').get().n, rowsBefore);
});

test('frontend file helpers keep external presigned download URLs untouched and classify Office/text accurately', async t => {
  const prevLocation = globalThis.location;
  globalThis.location = { origin: 'https://board.test' };
  t.after(() => { globalThis.location = prevLocation; });

  const { downloadFileUrl, fileCategory, fileTypeLabel, filePreviewMode } = await import('../web/files-ui.js');
  const r2Url = 'https://agent-whiteboard-api.penzibdc.workers.dev/api/files/f_0123456789abcdef0123/model.xlsx';
  assert.equal(downloadFileUrl(r2Url), `${r2Url}?download=1`);

  const presigned = 'https://bucket.s3.amazonaws.com/model.xlsx?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef';
  assert.equal(downloadFileUrl(presigned), presigned);

  assert.equal(fileCategory('', 'report.docx'), 'office');
  assert.equal(fileTypeLabel('', 'report.docx'), 'DOCX');
  assert.equal(filePreviewMode('', 'report.docx'), 'download');
  assert.equal(fileCategory('application/yaml', 'config.yml'), 'text');
  assert.equal(fileTypeLabel('application/yaml', 'config.yml'), 'YAML');
  assert.equal(filePreviewMode('application/yaml', 'config.yml'), 'text');
});
