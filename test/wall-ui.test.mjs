import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canDeletePost,
  clampText,
  displayName,
  escapeHtml,
  imageGridClass,
  normalizeNickname,
  relativeTime,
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
