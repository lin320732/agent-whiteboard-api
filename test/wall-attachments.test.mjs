import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { FILES_SCHEMA } from '../src/files.js';
import { WALL_LIMITS, resetWallRateLimits } from '../src/wall.js';
import { ATTACHMENT_ACCEPT } from '../web/wall-view.js';
import { fixture } from './helpers.mjs';

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const ZIP_BYTES = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00]);
const MP4_BYTES = Uint8Array.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
  0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
  0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65, 0x00, 0x00, 0x00, 0x00,
]);
const TEXT_BYTES = new TextEncoder().encode('# 行程\n- 9:00 出发\n- 11:00 到站\n');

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

async function makeAlias(f, { slug = 'attach', filename = 'attach-report.html' } = {}) {
  const upload = await f.request('POST', '/api/files', {
    filename,
    html: '<!DOCTYPE html><html><head><title>附件图墙</title></head><body>ok</body></html>',
    scope: 'standalone',
  }, f.worker.auth);
  assert.equal(upload.status, 201, JSON.stringify(upload.data));
  const res = await f.request('POST', '/api/file-aliases', {
    slug, file_id: upload.data.id, rewrite_for_cn: false,
  }, f.admin);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.alias;
}

function attachmentFile(name, type, bytes = PDF_BYTES) {
  return new File([bytes], name, { type });
}

async function uploadAttachment(f, slug, file, headers = {}) {
  const form = new FormData();
  form.append('file', file);
  return call(f, 'POST', `/s/${slug}/wall/attachments`, { body: form, headers });
}

async function uploadImage(f, slug, file, headers = {}) {
  const form = new FormData();
  form.append('file', file);
  return call(f, 'POST', `/s/${slug}/wall/images`, { body: form, headers });
}

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01,
]);

async function freshSlug(options = {}) {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, options);
  return f;
}

test('wall attachments: video/PDF/Office/zip/text pass, and HTML/SVG/JS/EXE/SH are refused', async () => {
  const f = await freshSlug({ slug: 'attach-types' });

  const pdf = await uploadAttachment(f, 'attach-types', attachmentFile('行程.pdf', 'application/pdf'));
  assert.equal(pdf.status, 201, JSON.stringify(pdf.data));
  const item = pdf.data.attachment;
  assert.match(item.id, /^f_[A-Za-z0-9_-]{16,}$/);
  assert.equal(item.filename, '行程.pdf');
  assert.equal(item.content_type, 'application/pdf');
  assert.equal(item.size, PDF_BYTES.byteLength);
  assert.equal(item.url, `/api/files/${item.id}/${encodeURIComponent('行程.pdf')}`);
  assert.equal(item.download_url, `${item.url}?download=1`);
  const row = f.DB.sqlite.prepare('SELECT scope, r2_key FROM stored_files WHERE id=?').get(item.id);
  assert.equal(row.scope, 'wall');
  assert.match(row.r2_key, /^walls\/attach-types\/f_/);

  const mp4 = await uploadAttachment(f, 'attach-types', attachmentFile('clip.mp4', 'video/mp4', MP4_BYTES));
  assert.equal(mp4.status, 201, JSON.stringify(mp4.data));
  assert.equal(mp4.data.attachment.content_type, 'video/mp4');

  const docx = await uploadAttachment(f, 'attach-types', attachmentFile('notes.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ZIP_BYTES));
  assert.equal(docx.status, 201, JSON.stringify(docx.data));

  const zip = await uploadAttachment(f, 'attach-types', attachmentFile('bundle.zip', 'application/zip', ZIP_BYTES));
  assert.equal(zip.status, 201, JSON.stringify(zip.data));

  // 文本按扩展名归一：text/plain + .md 存成 text/markdown，和 /api/files 的类型判定一致。
  const md = await uploadAttachment(f, 'attach-types', attachmentFile('行程.md', 'text/plain', TEXT_BYTES));
  assert.equal(md.status, 201, JSON.stringify(md.data));
  assert.equal(md.data.attachment.content_type, 'text/markdown');

  // .markdown 是 .md 的同义扩展名：前端 accept 里有它，后端也必须同样收下（文本类，≤5 MB）。
  const markdown = await uploadAttachment(f, 'attach-types', attachmentFile('readme.markdown', 'text/markdown', TEXT_BYTES));
  assert.equal(markdown.status, 201, JSON.stringify(markdown.data));
  assert.equal(markdown.data.attachment.filename, 'readme.markdown');
  assert.equal(markdown.data.attachment.content_type, 'text/markdown');
  assert.equal(markdown.data.attachment.size, TEXT_BYTES.byteLength);
  const markdownAlias = await uploadAttachment(f, 'attach-types', attachmentFile('guide.markdown', 'text/plain', TEXT_BYTES));
  assert.equal(markdownAlias.status, 201, JSON.stringify(markdownAlias.data));
  assert.equal(markdownAlias.data.attachment.content_type, 'text/markdown');
  const markdownTooBig = await uploadAttachment(f, 'attach-types', attachmentFile('big.markdown', 'text/markdown',
    new Uint8Array(WALL_LIMITS.attachmentTextBytes + 1)));
  assert.equal(markdownTooBig.status, 413, JSON.stringify(markdownTooBig.data));
  assert.match(markdownTooBig.data.error, /上限 5 MB/);

  const txt = await uploadAttachment(f, 'attach-types', attachmentFile('notes.txt', 'text/plain', TEXT_BYTES));
  assert.equal(txt.status, 201, JSON.stringify(txt.data));
  const csv = await uploadAttachment(f, 'attach-types', attachmentFile('rows.csv', 'text/csv', TEXT_BYTES));
  assert.equal(csv.status, 201, JSON.stringify(csv.data));

  // 明确拒绝：可注入或可执行的类型，返回 400 并说明原因
  for (const [name, type, bytes] of [
    ['page.html', 'text/html', new TextEncoder().encode('<html><script>alert(1)</script></html>')],
    ['icon.svg', 'image/svg+xml', new TextEncoder().encode('<svg onload="alert(1)"></svg>')],
    ['app.js', 'text/javascript', new TextEncoder().encode('alert(1)')],
    ['virus.exe', 'application/x-msdownload', new Uint8Array([0x4d, 0x5a, 0x90, 0x00])],
    ['run.sh', 'text/x-shellscript', new TextEncoder().encode('rm -rf /')],
    ['thumb.png', 'image/png', PNG_BYTES],
  ]) {
    const res = await uploadAttachment(f, 'attach-types', attachmentFile(name, type, bytes));
    assert.equal(res.status, 400, `${name} 应被拒绝`);
    assert.match(res.data.error, /HTML、SVG|不支持这种附件类型/);
  }

  // 改名伪装：HTML 内容 + .pdf 扩展名、声明 text/html 的 .txt、二进制冒充文本
  const disguised = await uploadAttachment(f, 'attach-types', attachmentFile('evil.pdf', 'application/pdf',
    new TextEncoder().encode('<html><body>not a pdf</body></html>')));
  assert.equal(disguised.status, 400);
  assert.match(disguised.data.error, /内容与声明的类型不符/);

  const mismatched = await uploadAttachment(f, 'attach-types', attachmentFile('evil.txt', 'text/html', TEXT_BYTES));
  assert.equal(mismatched.status, 400);
  assert.match(mismatched.data.error, /HTML、SVG/);

  const binaryText = await uploadAttachment(f, 'attach-types', attachmentFile('data.txt', 'text/plain',
    Uint8Array.from([0x41, 0x00, 0x42, 0x43])));
  assert.equal(binaryText.status, 400);

  const notMultipart = await call(f, 'POST', '/s/attach-types/wall/attachments', { body: { base64: 'x' } });
  assert.equal(notMultipart.status, 415);
});

test('the composer accept list and the attachment whitelist agree extension by extension', async () => {
  const f = await freshSlug({ slug: 'attach-accept' });
  // 每个前端 accept 的扩展名都要在真实上传里拿到 201，避免两边再次漂移。
  const fixtures = {
    mp4: [MP4_BYTES, 'video/mp4'],
    mov: [MP4_BYTES, 'video/quicktime'],
    pdf: [PDF_BYTES, 'application/pdf'],
    docx: [ZIP_BYTES, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    xlsx: [ZIP_BYTES, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    pptx: [ZIP_BYTES, 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    zip: [ZIP_BYTES, 'application/zip'],
    txt: [TEXT_BYTES, 'text/plain'],
    md: [TEXT_BYTES, 'text/markdown'],
    markdown: [TEXT_BYTES, 'text/markdown'],
    csv: [TEXT_BYTES, 'text/csv'],
  };
  const accept = ATTACHMENT_ACCEPT.split(',');
  const extensions = accept.filter(value => value.startsWith('.')).map(value => value.slice(1));
  assert.deepEqual([...extensions].sort(), Object.keys(fixtures).sort(), 'accept 里的扩展名与用例一一对应');

  for (const ext of extensions) {
    const [bytes, type] = fixtures[ext];
    const res = await uploadAttachment(f, 'attach-accept', attachmentFile(`sample.${ext}`, type, bytes));
    assert.equal(res.status, 201, `${ext}: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.attachment.filename, `sample.${ext}`, `${ext} 的扩展名保持不变`);
  }

  // accept 里的 MIME 条目同样能用对应扩展名上传
  for (const mime of accept.filter(value => value.includes('/'))) {
    const ext = Object.keys(fixtures).find(key => fixtures[key][1] === mime);
    assert.ok(ext, `${mime} 在用例里有对应扩展名`);
    const res = await uploadAttachment(f, 'attach-accept', attachmentFile(`by-mime.${ext}`, mime, fixtures[ext][0]));
    assert.equal(res.status, 201, `${mime}: ${JSON.stringify(res.data)}`);
  }
});

test('wall attachment caps: 5 MB for text, 25 MB for documents/video-by-limit-table', async () => {
  const f = await freshSlug({ slug: 'attach-caps' });

  const textOver = await uploadAttachment(f, 'attach-caps', attachmentFile('big.txt', 'text/plain',
    new Uint8Array(WALL_LIMITS.attachmentTextBytes + 1)));
  assert.equal(textOver.status, 413, JSON.stringify(textOver.data));
  assert.match(textOver.data.error, /上限 5 MB/);

  const docOver = await uploadAttachment(f, 'attach-caps', attachmentFile('big.pdf', 'application/pdf',
    new Uint8Array(WALL_LIMITS.attachmentDocBytes + 1)));
  assert.equal(docOver.status, 413, JSON.stringify(docOver.data));
  assert.match(docOver.data.error, /上限 25 MB/);

  // 80 MB 的视频上限用同一张 limit 表；不在这里真的分配 80 MB，只核对表里的值。
  assert.equal(WALL_LIMITS.attachmentVideoBytes, 80 * 1024 * 1024);
  const session = await call(f, 'GET', '/s/attach-caps/wall/session');
  assert.equal(session.data.limits.max_attachments, 6);
  assert.equal(session.data.limits.max_link_cards, 1);
});

test('posts and replies carry attachments; link cards validate to http/https, max six items and one card', async () => {
  const f = await freshSlug({ slug: 'attach-post' });

  const pdf = await uploadAttachment(f, 'attach-post', attachmentFile('议程.pdf', 'application/pdf'));
  const md = await uploadAttachment(f, 'attach-post', attachmentFile('笔记.md', 'text/markdown', TEXT_BYTES));
  assert.equal(pdf.status, 201);
  assert.equal(md.status, 201);

  const created = await call(f, 'POST', '/s/attach-post/wall/posts', {
    body: {
      text: '',
      attachments: [
        { kind: 'file', id: pdf.data.attachment.id },
        { kind: 'link', url: 'https://example.com/agenda?day=1', title: '议程原文' },
      ],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const post = created.data.post;
  assert.equal(post.text, '');
  assert.equal(post.attachments.length, 2);
  assert.deepEqual(post.attachments[0], {
    kind: 'file',
    id: pdf.data.attachment.id,
    filename: '议程.pdf',
    content_type: 'application/pdf',
    size: PDF_BYTES.byteLength,
    url: pdf.data.attachment.url,
    download_url: `${pdf.data.attachment.url}?download=1`,
  });
  assert.deepEqual(post.attachments[1], {
    kind: 'link',
    url: 'https://example.com/agenda?day=1',
    title: '议程原文',
    domain: 'example.com',
  });

  // 列表与回复预览都带上同样的附件信息
  const list = await call(f, 'GET', '/s/attach-post/wall/posts');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.posts[0].attachments, post.attachments);

  const reply = await call(f, 'POST', '/s/attach-post/wall/posts', {
    body: { parent_id: post.id, text: '补充材料', attachments: [{ kind: 'file', id: md.data.attachment.id }] },
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.data));
  assert.equal(reply.data.post.attachments[0].filename, '笔记.md');
  const replies = await call(f, 'GET', `/s/attach-post/wall/posts/${post.id}/replies`);
  assert.equal(replies.data.replies[0].attachments[0].filename, '笔记.md');

  // 文字 + 图片 + 附件可以同时存在
  const image = await uploadImage(f, 'attach-post', new File([PNG_BYTES], 'photo.png', { type: 'image/png' }));
  assert.equal(image.status, 201, JSON.stringify(image.data));
  const mixed = await call(f, 'POST', '/s/attach-post/wall/posts', {
    body: {
      text: '三样都有',
      image_ids: [image.data.image.id],
      attachments: [
        { kind: 'file', id: (await uploadAttachment(f, 'attach-post', attachmentFile('a.pdf', 'application/pdf'))).data.attachment.id },
        { kind: 'link', url: 'https://example.org/x' },
      ],
    },
  });
  assert.equal(mixed.status, 201, JSON.stringify(mixed.data));
  assert.equal(mixed.data.post.images.length, 1);
  assert.equal(mixed.data.post.attachments.length, 2);
  assert.equal(mixed.data.post.attachments[1].title, '');
  assert.equal(mixed.data.post.attachments[1].domain, 'example.org');

  // 链接只允许 http/https
  for (const url of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'ftp://example.com/a', '']) {
    const bad = await call(f, 'POST', '/s/attach-post/wall/posts', {
      body: { text: 'x', attachments: [{ kind: 'link', url }] },
    });
    assert.equal(bad.status, 400, url);
    assert.match(bad.data.error, /http\/https/);
  }

  // 标题最多 120 字
  const longTitle = await call(f, 'POST', '/s/attach-post/wall/posts', {
    body: { text: 'x', attachments: [{ kind: 'link', url: 'https://example.com', title: '标'.repeat(121) }] },
  });
  assert.equal(longTitle.status, 400);
  assert.match(longTitle.data.error, /链接标题最多 120 字/);

  // 最多 1 张链接卡片
  const twoLinks = await call(f, 'POST', '/s/attach-post/wall/posts', {
    body: {
      text: 'x',
      attachments: [{ kind: 'link', url: 'https://a.example' }, { kind: 'link', url: 'https://b.example' }],
    },
  });
  assert.equal(twoLinks.status, 400);
  assert.match(twoLinks.data.error, /最多 1 张链接卡片/);

  // 最多 6 项
  const seven = [];
  for (let index = 0; index < 7; index++) {
    const uploaded = await uploadAttachment(f, 'attach-post', attachmentFile(`f-${index}.pdf`, 'application/pdf'));
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
    seven.push({ kind: 'file', id: uploaded.data.attachment.id });
  }
  const tooMany = await call(f, 'POST', '/s/attach-post/wall/posts', { body: { text: 'x', attachments: seven } });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.data.error, /每条最多 6 个附件/);

  // 空内容：文字、图片、附件都没有时拒绝
  const empty = await call(f, 'POST', '/s/attach-post/wall/posts', { body: { text: '   ', attachments: [] } });
  assert.equal(empty.status, 400);
  assert.match(empty.data.error, /写点什么/);

  // 未知 kind / 坏 id
  assert.equal((await call(f, 'POST', '/s/attach-post/wall/posts', {
    body: { text: 'x', attachments: [{ kind: 'video', id: 'f_1234567890abcdef1234' }] },
  })).status, 400);
  assert.equal((await call(f, 'POST', '/s/attach-post/wall/posts', {
    body: { text: 'x', attachments: [{ kind: 'file', id: 'nope' }] },
  })).status, 400);
});

test('attachments must belong to the same slug, are used once, and are deleted with their post', async () => {
  resetWallRateLimits();
  const f = await fixture();
  await makeAlias(f, { slug: 'attach-owner', filename: 'owner.html' });
  await makeAlias(f, { slug: 'attach-other', filename: 'other.html' });

  const mine = await uploadAttachment(f, 'attach-owner', attachmentFile('mine.pdf', 'application/pdf'));
  const theirs = await uploadAttachment(f, 'attach-other', attachmentFile('theirs.pdf', 'application/pdf'));
  assert.equal(mine.status, 201);
  assert.equal(theirs.status, 201);

  const cross = await call(f, 'POST', '/s/attach-owner/wall/posts', {
    body: { text: 'x', attachments: [{ kind: 'file', id: theirs.data.attachment.id }] },
  });
  assert.equal(cross.status, 400);
  assert.match(cross.data.error, /不属于这个图墙/);

  const missing = await call(f, 'POST', '/s/attach-owner/wall/posts', {
    body: { text: 'x', attachments: [{ kind: 'file', id: 'f_000000000000000000000000' }] },
  });
  assert.equal(missing.status, 400);
  assert.match(missing.data.error, /不存在/);

  const first = await call(f, 'POST', '/s/attach-owner/wall/posts', {
    body: { text: 'x', attachments: [{ kind: 'file', id: mine.data.attachment.id }] },
  });
  assert.equal(first.status, 201, JSON.stringify(first.data));

  const reuse = await call(f, 'POST', '/s/attach-owner/wall/posts', {
    body: { text: 'y', attachments: [{ kind: 'file', id: mine.data.attachment.id }] },
  });
  assert.equal(reuse.status, 400);
  assert.match(reuse.data.error, /已经用过/);

  // 删主帖会连带清掉它和它回复里的附件
  const cascadeAttach = await uploadAttachment(f, 'attach-owner', attachmentFile('cascade.pdf', 'application/pdf'));
  const cascadeReplyAttach = await uploadAttachment(f, 'attach-owner', attachmentFile('reply.pdf', 'application/pdf'));
  const cascadeMain = await call(f, 'POST', '/s/attach-owner/wall/posts', {
    body: { text: '主帖带附件', attachments: [{ kind: 'file', id: cascadeAttach.data.attachment.id }] },
  });
  assert.equal(cascadeMain.status, 201, JSON.stringify(cascadeMain.data));
  const cascadeReply = await call(f, 'POST', '/s/attach-owner/wall/posts', {
    body: {
      parent_id: cascadeMain.data.post.id,
      text: '回复带附件',
      attachments: [{ kind: 'file', id: cascadeReplyAttach.data.attachment.id }],
    },
  });
  assert.equal(cascadeReply.status, 201, JSON.stringify(cascadeReply.data));
  const listed = await call(f, 'GET', '/s/attach-owner/wall/posts');
  const cascadeRow = listed.data.posts.find(post => post.id === cascadeMain.data.post.id);
  assert.equal(cascadeRow.replies[0].attachments[0].filename, 'reply.pdf');
  const cascadeDelete = await call(f, 'DELETE', `/s/attach-owner/wall/posts/${cascadeMain.data.post.id}`, {
    headers: { 'X-Wall-Token': cascadeMain.data.wall_token },
  });
  assert.equal(cascadeDelete.status, 200);
  assert.equal(cascadeDelete.data.deleted_replies, 1);
  for (const id of [cascadeAttach.data.attachment.id, cascadeReplyAttach.data.attachment.id]) {
    assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM stored_files WHERE id=?').get(id).n, 0, id);
  }

  // 删帖清掉 R2 与 stored_files，能力地址随即 404
  const removed = await call(f, 'DELETE', `/s/attach-owner/wall/posts/${first.data.post.id}`, {
    headers: { 'X-Wall-Token': first.data.wall_token },
  });
  assert.equal(removed.status, 200);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM stored_files WHERE id=?').get(mine.data.attachment.id).n, 0);
  assert.equal(await worker.fetch(new Request(`https://board.test${mine.data.attachment.url}`), f.env).then(res => res.status), 404);
  // 别的图墙的附件不受影响
  assert.equal(await worker.fetch(new Request(`https://board.test${theirs.data.attachment.url}`), f.env).then(res => res.status), 200);
});

test('video attachments support Range requests (206) and download=1 forces an attachment', async () => {
  const f = await freshSlug({ slug: 'attach-range' });
  const uploaded = await uploadAttachment(f, 'attach-range', attachmentFile('clip.mp4', 'video/mp4', MP4_BYTES));
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
  const item = uploaded.data.attachment;

  const full = await worker.fetch(new Request(`https://board.test${item.url}`), f.env);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('Content-Type'), 'video/mp4');
  assert.equal(full.headers.get('Accept-Ranges'), 'bytes');
  assert.match(full.headers.get('Content-Disposition'), /^inline;/);
  await full.body.cancel();

  const ranged = await worker.fetch(new Request(`https://board.test${item.url}`, {
    headers: { Range: 'bytes=0-3' },
  }), f.env);
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('Content-Range'), `bytes 0-3/${MP4_BYTES.byteLength}`);
  assert.equal(ranged.headers.get('Content-Length'), '4');
  assert.deepEqual(new Uint8Array(await ranged.arrayBuffer()), MP4_BYTES.subarray(0, 4));

  const download = await worker.fetch(new Request(`https://board.test${item.download_url}`), f.env);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('Content-Disposition'), /^attachment;/);
  await download.body.cancel();

  // 文本附件按原文返回，?format=json 带正文，前端只截前 2000 字展示
  const text = await uploadAttachment(f, 'attach-range', attachmentFile('行程.md', 'text/markdown', TEXT_BYTES));
  const asJson = await worker.fetch(new Request(`https://board.test${text.data.attachment.url}?format=json`), f.env);
  const payload = await asJson.json();
  assert.equal(payload.file.content, '# 行程\n- 9:00 出发\n- 11:00 到站\n');
});

test('attachment upload shares the 20-per-10-minute upload quota with images and answers 429', async () => {
  const f = await freshSlug({ slug: 'attach-busy' });
  const ip = { 'CF-Connecting-IP': '203.0.113.41' };
  for (let index = 0; index < 20; index++) {
    const res = await uploadAttachment(f, 'attach-busy', attachmentFile(`doc-${index}.txt`, 'text/plain', TEXT_BYTES), ip);
    assert.equal(res.status, 201, `attachment ${index}: ${JSON.stringify(res.data)}`);
  }
  const limited = await uploadAttachment(f, 'attach-busy', attachmentFile('doc-21.txt', 'text/plain', TEXT_BYTES), ip);
  assert.equal(limited.status, 429);
  const retryAfter = Number(limited.headers.get('Retry-After'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 600);

  // 同一桶里图片也被挡住；换 IP 恢复
  const image = await uploadImage(f, 'attach-busy', new File([PNG_BYTES], 'photo.png', { type: 'image/png' }), ip);
  assert.equal(image.status, 429);
  const otherIp = await uploadAttachment(f, 'attach-busy', attachmentFile('doc-other.txt', 'text/plain', TEXT_BYTES), {
    'CF-Connecting-IP': '203.0.113.42',
  });
  assert.equal(otherIp.status, 201);
});

test('wall migration 0028 adds attachments, author_kind and the agent key table; schema stays in sync', () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0026-wall-posts.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0027-wall-replies.sql', import.meta.url), 'utf8'));
  sqlite.prepare('INSERT INTO wall_posts (slug, name, text, images, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('legacy', '旧昵称', '迁移前的帖子', '[]', '2026-12-01T00:00:00.000Z');

  const migration = readFileSync(new URL('../migrations/0028-wall-attachments.sql', import.meta.url), 'utf8');
  sqlite.exec(migration);
  const columns = sqlite.prepare('PRAGMA table_info(wall_posts)').all().map(row => row.name);
  assert.deepEqual(columns.slice(-2), ['attachments', 'author_kind'], 'ALTER 追加在末尾，与新库 schema 的列顺序一致');
  const legacy = sqlite.prepare('SELECT attachments, author_kind FROM wall_posts WHERE slug=?').get('legacy');
  assert.equal(legacy.attachments, '[]');
  assert.equal(legacy.author_kind, 'human');

  const keyColumns = sqlite.prepare('PRAGMA table_info(wall_agent_keys)').all().map(row => row.name);
  assert.deepEqual(keyColumns, ['id', 'slug', 'name', 'key_hash', 'scopes', 'created_at', 'revoked_at', 'last_used_at']);
  for (const index of ['wall_agent_keys_slug', 'wall_agent_keys_hash']) {
    assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(index), index);
  }

  // 与 0027 同口径：重跑只报 duplicate column name，表与数据不动
  assert.throws(() => sqlite.exec(migration), /duplicate column name: attachments/);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM wall_posts').get().n, 1);

  const schemaSql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  for (const source of [schemaSql, FILES_SCHEMA]) {
    assert.match(source, /wall_posts \(id INTEGER PRIMARY KEY AUTOINCREMENT[\s\S]*?attachments TEXT NOT NULL DEFAULT '\[\]', author_kind TEXT NOT NULL DEFAULT 'human', agent_principal_id INTEGER\);/);
    assert.match(source, /CREATE TABLE IF NOT EXISTS wall_agent_keys \(id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL, name TEXT NOT NULL, key_hash TEXT NOT NULL, scopes TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT NOT NULL DEFAULT '', last_used_at TEXT NOT NULL DEFAULT ''\);/);
    assert.match(source, /CREATE INDEX IF NOT EXISTS wall_agent_keys_hash ON wall_agent_keys\(key_hash\);/);
  }

  // 运行时新建的库直接带新列与新表
  resetWallRateLimits();
  return fixture().then(async f => {
    const cols = f.DB.sqlite.prepare('PRAGMA table_info(wall_posts)').all().map(row => row.name);
    assert.deepEqual(cols.slice(-3), ['attachments', 'author_kind', 'agent_principal_id']);
    assert.ok(f.DB.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='wall_agent_keys'").get());
    await makeAlias(f, { slug: 'attach-schema', filename: 'attach-schema.html' });
    assert.equal((await call(f, 'GET', '/s/attach-schema/wall/posts')).status, 200);
    assert.equal((await call(f, 'GET', '/s/attach-schema/wall/posts')).data.posts[0]?.attachments, undefined);
  });
});
