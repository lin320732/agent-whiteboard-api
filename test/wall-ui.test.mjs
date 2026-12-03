import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WALL_MAX_IMAGES,
  canDeletePost,
  clampText,
  displayName,
  editorGridClass,
  escapeHtml,
  imageGridClass,
  normalizeNickname,
  planImageSelection,
  relativeTime,
  renderEditorThumbs,
  renderPost,
  renderPosts,
  safeImageUrl,
} from '../web/wall-view.js';

const NOW = Date.parse('2026-12-03T13:00:00.000Z');
const ISO = offsetMs => new Date(NOW - offsetMs).toISOString();

test('wall renderer escapes every user-authored field and never emits raw HTML', () => {
  assert.equal(escapeHtml(`<script>alert("x") & 'y'</script>`), '&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;');

  const post = {
    id: 7,
    name: '<img src=x onerror=alert(1)>',
    text: '<script>alert(1)</script>\n第二行 <b>粗体</b>',
    created_at: ISO(90 * 1000),
    images: [{ id: 'f_1234567890abcdef1234', filename: '" onerror="alert(1).png', url: '/api/files/f_1234567890abcdef1234/%22%20onerror.png' }],
  };
  const html = renderPost(post, { now: NOW, canDelete: true });
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img src=x/i);
  assert.doesNotMatch(html, /<b>粗体/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&quot; onerror=&quot;alert\(1\)\.png/);
  assert.match(html, /1 分钟前/);
  assert.match(html, /data-delete-post="7"/);
  assert.match(html, /loading="lazy"/);
  assert.match(html, /decoding="async"/);
});

test('wall images only accept same-origin capability URLs or https, never script URLs', () => {
  assert.equal(safeImageUrl('/api/files/f_1234567890abcdef1234/photo.png'), '/api/files/f_1234567890abcdef1234/photo.png');
  assert.equal(safeImageUrl('https://cdn.example.test/a.webp'), 'https://cdn.example.test/a.webp');
  for (const bad of ['javascript:alert(1)', 'data:image/svg+xml,<svg onload=alert(1)>', '//evil.example/a.png', 'http://insecure.example/a.png', '', null]) {
    assert.equal(safeImageUrl(bad), '', String(bad));
  }
  const html = renderPost({
    id: 1,
    name: '',
    text: 'x',
    created_at: ISO(0),
    images: [{ id: 'f_1234567890abcdef1234', filename: 'x.png', url: 'javascript:alert(1)' }],
  }, { now: NOW });
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /wall-grid/);
  assert.match(html, />匿名</);
});

test('relative time, nickname clamping and display defaults match the wall copy', () => {
  assert.equal(relativeTime(ISO(10 * 1000), NOW), '刚刚');
  assert.equal(relativeTime(ISO(5 * 60 * 1000), NOW), '5 分钟前');
  assert.equal(relativeTime(ISO(3 * 60 * 60 * 1000), NOW), '3 小时前');
  assert.equal(relativeTime(ISO(2 * 24 * 60 * 60 * 1000), NOW), '2 天前');
  assert.match(relativeTime(ISO(30 * 24 * 60 * 60 * 1000), NOW), /2026/);
  assert.equal(relativeTime('not-a-date', NOW), '');

  assert.equal(normalizeNickname('  小\u0000  满  '), '小 满');
  assert.equal(Array.from(normalizeNickname('名'.repeat(30))).length, 20);
  assert.equal(normalizeNickname('   '), '');
  assert.equal(clampText('字'.repeat(2100)).length, 2000);
  assert.equal(displayName(''), '匿名');
  assert.equal(displayName('   '), '匿名');
  assert.equal(displayName('小满'), '小满');
});

test('delete visibility covers author token, server can_delete and admin detections', () => {
  const other = { id: 9, name: '别人', text: 'x', created_at: ISO(1000), can_delete: false };
  assert.equal(canDeletePost(other), false, '陌生访客看不到删除');
  assert.equal(canDeletePost(other, { hasToken: true }), true, '本机存着作者令牌');
  assert.equal(canDeletePost(other, { isAdmin: true }), true, '/api/me 确认的管理员对每条帖子都能删');
  assert.equal(canDeletePost({ ...other, can_delete: true }), true, '服务端已判定可删');
  assert.equal(canDeletePost(null, { isAdmin: true }), true);
});

test('renderPosts keeps order and picks the right image grid', () => {
  assert.equal(imageGridClass(0), 'wall-grid wall-grid-1');
  assert.equal(imageGridClass(1), 'wall-grid wall-grid-1');
  assert.equal(imageGridClass(2), 'wall-grid wall-grid-2');
  assert.equal(imageGridClass(3), 'wall-grid wall-grid-3');
  assert.equal(imageGridClass(4), 'wall-grid wall-grid-2', '4 张按朋友圈排成 2×2');
  assert.equal(imageGridClass(9), 'wall-grid wall-grid-3', '9 张铺满三列');

  const url = id => `/api/files/${id}/photo.png`;
  const html = renderPosts([
    { id: 2, name: '甲', text: '第二条', created_at: ISO(1000), images: [{ id: 'f_aaaaaaaaaaaaaaaaaaaa', filename: 'a.png', url: url('f_aaaaaaaaaaaaaaaaaaaa') }] },
    { id: 1, name: '乙', text: '第一条', created_at: ISO(2000), images: [] },
  ], { now: NOW });
  assert.ok(html.indexOf('data-post-id="2"') < html.indexOf('data-post-id="1"'));
  assert.match(html, /wall-grid-1/);
  assert.doesNotMatch(html, /data-delete-post/);
  assert.equal(renderPosts([]), '');
});

test('nine-grid renders 1 big image, 4 in 2×2 and 9 filling three columns', () => {
  const images = count => Array.from({ length: count }, (_, index) => {
    const id = `f_${String(index).padStart(16, '0')}`;
    return { id, filename: `p${index}.png`, url: `/api/files/${id}/p${index}.png` };
  });
  const htmlFor = count => renderPost({ id: 1, name: '', text: '', created_at: ISO(0), images: images(count) }, { now: NOW });
  const thumbs = html => (html.match(/data-wall-image="/g) || []).length;

  const one = htmlFor(1);
  assert.match(one, /class="wall-grid wall-grid-1"/, '1 张单独占位');
  assert.equal(thumbs(one), 1);
  assert.match(one, /loading="lazy"/);

  const four = htmlFor(4);
  assert.match(four, /class="wall-grid wall-grid-2"/, '4 张两行两列');
  assert.equal(thumbs(four), 4);

  const nine = htmlFor(9);
  assert.match(nine, /class="wall-grid wall-grid-3"/, '9 张九宫格');
  assert.equal(thumbs(nine), 9);
  assert.equal((nine.match(/loading="lazy"/g) || []).length, 9);
});

test('editor preview mirrors the post grid: one big image and four as 2×2', () => {
  const pending = count => Array.from({ length: count }, (_, index) => {
    const id = `f_${String(index).padStart(16, '0')}`;
    return { uploading: false, error: false, size: 2048, name: `p${index}.png`, url: `/api/files/${id}/p${index}.png` };
  });
  const label = () => '2 KB';

  assert.equal(editorGridClass(0), 'wall-editor-thumbs wall-editor-cols-1');
  assert.equal(editorGridClass(1), 'wall-editor-thumbs wall-editor-cols-1', '1 张走大图占位');
  assert.equal(editorGridClass(4), 'wall-editor-thumbs wall-editor-cols-2', '4 张排成 2×2');
  assert.equal(editorGridClass(9), 'wall-editor-thumbs wall-editor-cols-3');

  const one = renderEditorThumbs(pending(1), label);
  assert.equal((one.match(/class="wall-editor-thumb"/g) || []).length, 1);
  assert.match(one, /data-remove-image="0"/);
  assert.match(one, /wall-thumb-state">2 KB</);

  const four = renderEditorThumbs(pending(4), label);
  assert.equal((four.match(/class="wall-editor-thumb"/g) || []).length, 4);
  assert.deepEqual([...four.matchAll(/data-remove-image="(\d+)"/g)].map(match => match[1]), ['0', '1', '2', '3']);

  // 还在上传的图没有能力地址：只出占位块，不把非法地址塞进 src
  const uploading = renderEditorThumbs([{ uploading: true, size: 1, url: 'blob:http://localhost/x' }], () => '上传中…');
  assert.doesNotMatch(uploading, /<img/);
  assert.match(uploading, /wall-thumb-placeholder/);
  assert.match(uploading, /wall-thumb-state">上传中…</);
});

test('wall CSS keeps every grid cell square and inside a 390px viewport', () => {
  const css = readFileSync(new URL('../web/wall.css', import.meta.url), 'utf8');
  assert.match(css, /\.wall-grid-2 \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  assert.match(css, /\.wall-grid-3 \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); \}/);
  const thumb = (css.match(/(?:^|\n)\.wall-thumb \{[^}]*\}/) || [''])[0];
  assert.match(thumb, /aspect-ratio: 1/, '最后一行的孤图保持正方形');
  assert.match(thumb, /min-width: 0/, '窄屏下不撑出横向滚动');
  const editor = (css.match(/(?:^|\n)\.wall-editor-thumb \{[^}]*\}/) || [''])[0];
  assert.match(editor, /aspect-ratio: 1/, '编辑器缩略图同样方正');

  // 编辑器不再写死三列：列数由 editorGridClass 决定，1 张不压成正方形小图
  const editorBase = (css.match(/(?:^|\n)\.wall-editor-thumbs \{[^}]*\}/) || [''])[0];
  assert.doesNotMatch(editorBase, /grid-template-columns/);
  assert.match(css, /\.wall-editor-cols-2 \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  assert.match(css, /\.wall-editor-cols-3 \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); \}/);
  const editorSingle = (css.match(/(?:^|\n)\.wall-editor-cols-1 \.wall-editor-thumb \{[^}]*\}/) || [''])[0];
  assert.match(editorSingle, /aspect-ratio: auto/, '1 张时按大图展示，不裁成 1:1');
  assert.match(editorSingle, /min-height: 160px/);
});

test('image selection stops at 9 and explains why', () => {
  assert.equal(WALL_MAX_IMAGES, 9);
  assert.deepEqual(planImageSelection(0, 9), { accepted: 9, message: '' });
  assert.deepEqual(planImageSelection(0, 0), { accepted: 0, message: '' });

  const over = planImageSelection(0, 10);
  assert.equal(over.accepted, 9);
  assert.match(over.message, /每条最多 9 张图片/);

  const partial = planImageSelection(8, 3);
  assert.equal(partial.accepted, 1);
  assert.match(partial.message, /每条最多 9 张图片/);
  assert.match(partial.message, /1 张/);

  const full = planImageSelection(9, 2);
  assert.equal(full.accepted, 0);
  assert.equal(full.message, '每条最多 9 张图片');
});
