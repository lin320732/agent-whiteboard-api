import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WALL_MAX_IMAGES,
  WALL_RECENT_REPLIES,
  canDeletePost,
  clampText,
  deleteConfirmMessage,
  displayName,
  editorGridClass,
  editorImageLabel,
  escapeHtml,
  formatBytes,
  imageGridClass,
  normalizeNickname,
  planImageSelection,
  relativeTime,
  renderEditorThumbs,
  renderPost,
  renderPosts,
  renderReply,
  renderReplyForm,
  renderReplyList,
  renderReplySection,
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

test('reply renderer escapes user content and keeps nickname, relative time, images and delete', () => {
  const reply = {
    id: 12,
    parent_id: 7,
    name: '<img src=x onerror=alert(1)>',
    text: '<script>alert(1)</script>\n第二行',
    created_at: ISO(30 * 60 * 1000),
    images: [{ id: 'f_1234567890abcdef1234', filename: '" onerror="alert(1).png', url: '/api/files/f_1234567890abcdef1234/%22.png' }],
  };
  const html = renderReply(reply, { now: NOW, canDelete: true });
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img src=x/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /30 分钟前/);
  assert.match(html, /data-delete-reply="12"/);
  assert.match(html, /class="wall-grid wall-grid-1"/);
  assert.match(html, /data-wall-image="\/api\/files\/f_1234567890abcdef1234\/%22.png"/);
  assert.match(html, /data-reply-id="12"/);

  const anonymous = renderReply({ id: 3, parent_id: 1, text: '匿名回复', created_at: ISO(0), images: [] }, { now: NOW });
  assert.match(anonymous, />匿名</);
  assert.doesNotMatch(anonymous, /data-delete-reply/);
  assert.equal(renderReplyList([], { now: NOW }), '');
});

test('reply section shows the latest three, the show-all affordance, earlier pagination and the inline composer', () => {
  const replies = Array.from({ length: 5 }, (_, index) => ({
    id: 20 + index,
    parent_id: 7,
    name: `回复者${index}`,
    text: `第 ${index + 1} 条`,
    created_at: ISO((5 - index) * 60 * 1000),
    images: [],
  }));
  assert.equal(WALL_RECENT_REPLIES, 3);
  const post = { id: 7 };

  const collapsed = renderReplySection(post, { replies, replyCount: 5, now: NOW });
  assert.equal((collapsed.match(/data-reply-id=/g) || []).length, 3, '只显示最近 3 条');
  assert.doesNotMatch(collapsed, /data-reply-id="20"/);
  assert.match(collapsed, /查看全部 5 条回复/);
  assert.match(collapsed, /data-show-replies="7"/);
  assert.doesNotMatch(collapsed, /data-load-earlier/);
  assert.doesNotMatch(collapsed, /data-reply-form/);
  assert.match(collapsed, /data-reply-toggle="7"/);

  const expanded = renderReplySection(post, {
    replies: replies.slice(2), replyCount: 25, expanded: true, nextBefore: 22, now: NOW,
  });
  assert.equal((expanded.match(/data-reply-id=/g) || []).length, 3);
  assert.doesNotMatch(expanded, /查看全部/);
  assert.match(expanded, /data-load-earlier="7"/);
  assert.match(expanded, /加载更早的回复（还有 22 条）/);

  const loading = renderReplySection(post, { replies, replyCount: 5, expanded: true, loading: true, now: NOW });
  assert.match(loading, /正在加载…/);
  assert.match(loading, /disabled/);

  const open = renderReplySection(post, {
    replies, replyCount: 5, open: true, now: NOW,
    draft: { text: '写了一半', pending: [], uploading: 0, busy: false, error: '<b>后端报错原文</b>' },
  });
  assert.match(open, /data-reply-form="7"/);
  assert.match(open, /写了一半<\/textarea>/);
  assert.match(open, /&lt;b&gt;后端报错原文&lt;\/b&gt;/);
  assert.match(open, /data-reply-publish/);
  assert.doesNotMatch(open, /data-reply-publish disabled/, '有文字时可以发布');
  assert.match(open, /收起/);

  const error = renderReplySection(post, { replies: [], replyCount: 0, expanded: false, error: '只能回复主帖', now: NOW });
  assert.match(error, /role="alert">只能回复主帖/);
  assert.match(error, /data-reply-toggle="7"/);
  assert.doesNotMatch(error, /data-show-replies/);
});

test('renderPost includes the server reply preview and delete permission per reply', () => {
  const post = {
    id: 9,
    parent_id: 0,
    name: '楼主',
    text: '主帖正文',
    created_at: ISO(10 * 60 * 1000),
    images: [],
    reply_count: 4,
    replies: [
      { id: 31, parent_id: 9, name: '甲', text: '回复一', created_at: ISO(4 * 60 * 1000), images: [], can_delete: false },
      { id: 32, parent_id: 9, name: '乙', text: '回复二', created_at: ISO(3 * 60 * 1000), images: [], can_delete: true },
      { id: 33, parent_id: 9, name: '丙', text: '回复三', created_at: ISO(2 * 60 * 1000), images: [], can_delete: false },
    ],
  };
  const html = renderPost(post, {
    now: NOW,
    canDeleteReply: reply => Boolean(reply.can_delete),
  });
  assert.match(html, /data-post-id="9"/);
  assert.equal((html.match(/data-reply-id=/g) || []).length, 3);
  assert.match(html, /查看全部 4 条回复/);
  assert.match(html, /data-delete-reply="32"/);
  assert.doesNotMatch(html, /data-delete-reply="31"/);
  assert.doesNotMatch(html, /data-delete-post/);

  const replyUi = renderPost(post, {
    now: NOW,
    replyUi: { replies: post.replies, replyCount: 4, expanded: true, nextBefore: null, open: true, draft: { text: '', pending: [] } },
  });
  assert.match(replyUi, /data-reply-form="9"/);
  assert.doesNotMatch(replyUi, /查看全部/);
});

test('inline reply composer escapes draft text, keeps the nine-image cap and shows backend errors', () => {
  const pending = count => Array.from({ length: count }, (_, index) => {
    const id = `f_${String(index).padStart(16, '0')}`;
    return { uploading: false, error: false, size: 2048, name: `p${index}.png`, url: `/api/files/${id}/p${index}.png` };
  });
  const html = renderReplyForm(5, {
    text: '</textarea><script>alert(1)</script>',
    pending: pending(9),
    error: '<img src=x onerror=alert(1)>',
  });
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img src=x/i);
  assert.match(html, /&lt;\/textarea&gt;&lt;script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal((html.match(/data-remove-image=/g) || []).length, 9);
  assert.match(html, /wall-editor-cols-3/);
  assert.match(html, /data-reply-file[^>]*disabled/);
  assert.match(html, /已选 9 张/);
  assert.match(html, /maxlength="2000"/);
  assert.match(html, /data-reply-count>36 \/ 2000/);

  const empty = renderReplyForm(5, {});
  assert.match(empty, /data-reply-publish disabled/);
  assert.match(empty, /data-reply-thumbs hidden/);
});

test('delete confirmation distinguishes a main post (replies follow) from a reply', () => {
  const reply = deleteConfirmMessage({ isReply: true });
  assert.match(reply, /删除这条回复/);
  assert.doesNotMatch(reply, /回复也会一起删除/);

  const empty = deleteConfirmMessage({ replyCount: 0 });
  assert.match(empty, /删除这条帖子/);
  assert.match(empty, /其下回复也会一起删除/);

  const withReplies = deleteConfirmMessage({ replyCount: 3 });
  assert.match(withReplies, /其下 3 条回复也会一起删除/);
  assert.match(withReplies, /图片一并删除/);
});

test('reply formatting helpers and CSS keep the same image grid inside 390px', () => {
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(10 * 1024 * 1024), '10.0 MB');
  assert.equal(editorImageLabel({ uploading: true }), '上传中…');
  assert.equal(editorImageLabel({ error: true }), '上传失败');
  assert.equal(editorImageLabel({ size: 2048 }), '2 KB');

  const css = readFileSync(new URL('../web/wall.css', import.meta.url), 'utf8');
  const block = pattern => (css.match(pattern) || [''])[0];
  assert.match(block(/(?:^|\n)\.wall-replies \{[^}]*\}/), /min-width: 0/);
  assert.match(block(/(?:^|\n)\.wall-reply \{[^}]*\}/), /min-width: 0/);
  assert.match(block(/(?:^|\n)\.wall-reply-list \{[^}]*\}/), /min-width: 0/);
  assert.match(css, /\.wall-reply \.wall-grid \{ min-width: 0; \}/, '回复图片不撑宽');
  assert.match(css, /\.wall-reply-form \.wall-composer-actions \{ flex-wrap: wrap; \}/, '回复框按钮换行');
  assert.match(css, /\.wall-reply-form \.wall-count \{[^}]*order: 3;[^}]*width: 100%/, '字数在窄屏独占一行');
  assert.match(css, /\.wall-reply-thumbs \{ min-width: 0; \}/);
});
