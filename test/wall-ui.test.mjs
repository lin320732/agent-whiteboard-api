import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WALL_MAX_ATTACHMENTS,
  WALL_MAX_IMAGES,
  WALL_RECENT_REPLIES,
  attachmentBadge,
  attachmentCategory,
  attachmentDownloadUrl,
  canDeletePost,
  clampText,
  deleteConfirmMessage,
  displayName,
  editorGridClass,
  editorImageLabel,
  escapeHtml,
  feedFooterState,
  formatBytes,
  imageGridClass,
  imageRetryUrl,
  normalizeNickname,
  planImageSelection,
  relativeTime,
  renderAttachments,
  renderEditorAttachments,
  renderEditorThumbs,
  renderFeedFooter,
  renderLinkForm,
  renderPost,
  renderPostSkeleton,
  renderPosts,
  renderReply,
  renderReplyForm,
  renderReplyList,
  renderReplySection,
  linkDomain,
  safeAttachmentUrl,
  safeImageUrl,
  safeLinkUrl,
} from '../web/wall-view.js';
import {
  WALL_MAX_POSTS,
  attachReachLoader,
  createReachWatcher,
  createReplyPager,
  createWallFeed,
  mergeReplies,
} from '../web/wall-feed.js';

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

// ---- 动态加载：分页器、触底触发与状态 ----

// 确定性的 IntersectionObserver 桩：测试里直接 fire(target) 模拟滚到触底位置。
function fakeObserverFactory() {
  const observers = [];
  const factory = callback => {
    const observer = {
      callback,
      targets: new Set(),
      observe(target) { this.targets.add(target); },
      unobserve(target) { this.targets.delete(target); },
      disconnect() { this.targets.clear(); },
      fire(target, isIntersecting = true) {
        this.callback([{ isIntersecting, target }], this);
      },
    };
    observers.push(observer);
    return observer;
  };
  return { factory, observers };
}

const atSecond = id => new Date(Date.UTC(2026, 11, 3, 12, 0, 0) + id * 1000).toISOString();
const wallPost = id => ({ id, name: '某人', text: `第 ${id} 条`, created_at: atSecond(id), images: [] });
const wallPosts = (startId, count) => Array.from({ length: count }, (_, index) => wallPost(startId - index));
const wallReply = id => ({ id, parent_id: 7, name: '回复者', text: `回复 ${id}`, created_at: atSecond(id), images: [] });
const wallReplies = (startId, number) => Array.from({ length: number }, (_, index) => wallReply(startId + index));

test('first paint uses a skeleton and the footer explains every paging state', () => {
  const skeleton = renderPostSkeleton(3);
  assert.equal((skeleton.match(/class="wall-skeleton"/g) || []).length, 3);
  assert.equal((skeleton.match(/wall-skeleton-line/g) || []).length >= 6, true);
  assert.doesNotMatch(skeleton, /data-post-id|data-wall-image|data-reply-id/);
  assert.match(skeleton, /aria-hidden="true"/);

  assert.deepEqual(feedFooterState({}), { kind: 'idle', label: '' });
  assert.equal(renderFeedFooter({}), '');
  assert.equal(feedFooterState({ loading: true }).kind, 'initial');
  assert.equal(renderFeedFooter({ loading: true }), '', '首屏加载用骨架屏，底部不重复转圈');
  assert.match(renderFeedFooter({ started: true, loading: true }), /wall-spinner/);
  assert.match(renderFeedFooter({ started: true, loading: true }), /正在加载…/);

  // 翻页中：底部小转圈，按钮让位避免重复点击
  const loading = renderFeedFooter({ started: true, loading: true, hasMore: true, count: 20 });
  assert.match(loading, /wall-spinner/);
  assert.doesNotMatch(loading, /data-wall-more/);

  const more = renderFeedFooter({ started: true, hasMore: true, count: 20 });
  assert.match(more, /data-wall-more/);
  assert.match(more, />加载更多</);

  const failed = renderFeedFooter({ started: true, hasMore: true, count: 20, error: '网络断了' });
  assert.match(failed, /data-wall-retry/);
  assert.match(failed, /加载失败，点此重试/);
  assert.doesNotMatch(failed, /data-wall-more/);

  assert.match(renderFeedFooter({ started: true, hasMore: false, count: 20 }), /没有更多了/);
  assert.equal(renderFeedFooter({ started: true, hasMore: false, count: 0 }), '', '空列表交给空态，不显示结束语');
});

test('scrolling to the bottom loads one page, ignores repeats and stops at the end', async () => {
  const calls = [];
  const resolvers = [];
  const feed = createWallFeed({
    requestPage: ({ before }) => new Promise(resolve => {
      calls.push(before);
      resolvers.push(resolve);
    }),
  });
  const { factory, observers } = fakeObserverFactory();
  const watcher = createReachWatcher({ createObserver: factory });
  const footer = { id: 'footer' };
  let triggered = null;
  const detach = attachReachLoader({
    watcher,
    target: footer,
    shouldLoad: () => feed.hasMore() && !feed.state.loading,
    load: () => { triggered = feed.loadMore(); },
  });
  assert.equal(typeof detach, 'function');
  assert.equal(watcher.supported, true);

  const first = feed.loadFirst();
  assert.deepEqual(calls, [null], '首次进入只请求第一页');
  observers[0].fire(footer);
  observers[0].fire(footer);
  assert.deepEqual(calls, [null], '首屏加载中触底不重复请求');
  assert.equal(triggered, null);

  resolvers[0]({ posts: wallPosts(100, 20), next_before: 81 });
  await first;
  assert.equal(feed.state.posts.length, 20);
  assert.equal(feed.state.posts.at(-1).id, 81);

  observers[0].fire(footer);
  observers[0].fire(footer);
  assert.deepEqual(calls, [null, 81], '同一个 next_before 只请求一次');
  assert.equal(feed.state.loading, true);
  resolvers[1]({ posts: wallPosts(80, 20), next_before: null });
  await triggered;
  assert.equal(feed.state.posts.length, 40);
  assert.equal(feed.state.nextBefore, null);
  assert.equal(feed.hasMore(), false);

  observers[0].fire(footer);
  observers[0].fire(footer);
  assert.deepEqual(calls, [null, 81], 'next_before 为空后不再请求');
  assert.equal(feed.state.posts.at(-1).id, 61, '追加的是更早的一页');
});

test('a page that repeats its own cursor counts as the end instead of looping', async () => {
  const calls = [];
  const feed = createWallFeed({
    requestPage: async ({ before }) => {
      calls.push(before);
      if (before == null) return { posts: wallPosts(20, 20), next_before: 1 };
      return { posts: [wallPost(0)], next_before: 1 };
    },
  });
  await feed.loadFirst();
  await feed.loadMore();
  assert.deepEqual(calls, [null, 1]);
  assert.equal(feed.state.nextBefore, null);
  assert.equal(feed.hasMore(), false);
});

test('a failed page keeps loaded posts, stops auto retries and retries the same cursor', async () => {
  const calls = [];
  const outcomes = [
    { posts: wallPosts(60, 20), next_before: 41 },
    new Error('网络断了'),
    { posts: wallPosts(40, 20), next_before: null },
  ];
  const feed = createWallFeed({
    requestPage: async ({ before }) => {
      calls.push(before);
      const next = outcomes.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });

  await feed.loadFirst();
  assert.equal(await feed.loadMore(), false);
  assert.equal(feed.state.posts.length, 20, '失败时保留已加载内容');
  assert.equal(feed.state.error, '网络断了');
  assert.equal(feed.hasMore(), false);

  assert.equal(await feed.loadMore(), false);
  assert.deepEqual(calls, [null, 41], '失败后滚动触底不会自动重发');
  assert.equal(await feed.retry(), true);
  assert.deepEqual(calls, [null, 41, 41], '重试沿用失败的那个游标');
  assert.equal(feed.state.posts.length, 40);
  assert.equal(feed.state.error, '');
  assert.equal(feed.state.posts.at(-1).id, 21);
});

test('over 200 posts drops the first-loaded batch and reports it for scroll compensation', async () => {
  const removedBatches = [];
  const feed = createWallFeed({
    requestPage: async ({ before }) => (before == null
      ? { posts: wallPosts(300, 120), next_before: 181 }
      : { posts: wallPosts(180, 120), next_before: null }),
    onChange: detail => {
      if (detail.removed?.length) removedBatches.push(detail.removed.map(post => post.id));
    },
  });
  await feed.loadFirst();
  await feed.loadMore();

  assert.equal(WALL_MAX_POSTS, 200);
  assert.equal(feed.state.posts.length, 200);
  assert.equal(feed.state.posts[0].id, 260, '顶部先加载的 40 条被移除');
  assert.equal(feed.state.posts.at(-1).id, 61);
  assert.deepEqual(removedBatches[0], Array.from({ length: 40 }, (_, index) => 300 - index));
});

test('a published post is prepended without disturbing the loaded pages', async () => {
  const feed = createWallFeed({
    requestPage: async ({ before }) => (before == null
      ? { posts: wallPosts(100, 20), next_before: 81 }
      : { posts: wallPosts(80, 20), next_before: null }),
  });
  await feed.loadFirst();
  feed.prependPost({ ...wallPost(101), name: '新来的' });
  assert.equal(feed.state.posts[0].id, 101);
  assert.equal(feed.state.posts.length, 21);
  assert.equal(feed.state.nextBefore, 81, '新帖不影响分页游标');

  await feed.loadMore();
  assert.deepEqual(feed.state.posts.map(post => post.id).slice(0, 2), [101, 100]);
  assert.equal(feed.state.posts.length, 41);
});

test('expanding replies loads once; collapse and re-expand keep loaded pages, then auto-continue', async () => {
  const calls = [];
  const firstPage = wallReplies(81, 20);
  const earlier = wallReplies(76, 5);
  const pager = createReplyPager({
    requestPage: async ({ before }) => {
      calls.push(before);
      if (before == null) return { replies: firstPage, reply_count: 25, next_before: 81 };
      return { replies: earlier, reply_count: 25, next_before: null };
    },
    preview: firstPage.slice(-WALL_RECENT_REPLIES),
    replyCount: 25,
  });

  await pager.expand();
  assert.deepEqual(calls, [null], '展开只拉第一页');
  assert.equal(pager.state.expanded, true);
  assert.equal(pager.state.replies.length, 20);
  assert.equal(pager.state.nextBefore, 81);
  assert.deepEqual(pager.state.replies.map(reply => reply.id), firstPage.map(reply => reply.id), '回复按时间正序');

  pager.collapse();
  assert.equal(pager.state.expanded, false);
  assert.equal(pager.state.replies.length, 20, '收起保留已加载页');
  await pager.expand();
  assert.deepEqual(calls, [null], '收起再展开不重复请求已加载页');

  // 展开后的「加载更早的回复」是触底目标：用同一个观察器桩模拟滚到按钮上。
  const { factory, observers } = fakeObserverFactory();
  const watcher = createReachWatcher({ createObserver: factory });
  const button = { id: 'load-earlier' };
  let autoLoad = null;
  attachReachLoader({
    watcher,
    target: button,
    shouldLoad: () => pager.state.expanded && !pager.state.loading
      && !pager.state.error && pager.state.nextBefore != null,
    load: () => { autoLoad = pager.loadMore(); },
  });
  observers[0].fire(button);
  observers[0].fire(button);
  assert.deepEqual(calls, [null, 81], '触底自动续页，且加载中不重复请求');
  await autoLoad;
  assert.equal(pager.state.replies.length, 25);
  assert.equal(pager.state.nextBefore, null);
  assert.equal(pager.state.replyCount, 25);

  observers[0].fire(button);
  assert.deepEqual(calls, [null, 81], '全部加载后不再请求');
});

test('reply pagination failure keeps loaded replies and retries with the same cursor', async () => {
  const calls = [];
  let failOnce = true;
  const pager = createReplyPager({
    requestPage: async ({ before }) => {
      calls.push(before);
      if (before == null) return { replies: wallReplies(81, 20), reply_count: 25, next_before: 81 };
      if (failOnce) {
        failOnce = false;
        throw new Error('回复加载失败');
      }
      return { replies: wallReplies(76, 5), reply_count: 25, next_before: null };
    },
    preview: wallReplies(81, 20).slice(-3),
    replyCount: 25,
  });

  await pager.expand();
  assert.equal(await pager.loadMore(), false);
  assert.equal(pager.state.replies.length, 20, '失败保留已加载回复');
  assert.equal(pager.state.error, '回复加载失败');
  assert.equal(await pager.loadMore(), false);
  assert.deepEqual(calls, [null, 81], '失败后不自动重发');

  assert.equal(await pager.retry(), true);
  assert.deepEqual(calls, [null, 81, 81], '重试沿用同一个游标');
  assert.equal(pager.state.replies.length, 25);
  assert.equal(pager.state.error, '');
});

test('reply section renders retry, collapse and the end of pagination', () => {
  const replies = wallReplies(96, 5);
  const failed = renderReplySection({ id: 7 }, {
    replies, replyCount: 25, expanded: true, nextBefore: 81, error: '接口超时', now: NOW,
  });
  assert.equal((failed.match(/data-reply-id=/g) || []).length, 5, '失败时已加载回复仍在');
  assert.match(failed, /data-retry-replies="7"/);
  assert.match(failed, /加载失败，点此重试/);
  assert.doesNotMatch(failed, /data-load-earlier/);
  assert.match(failed, /接口超时/);

  const expanded = renderReplySection({ id: 7 }, {
    replies, replyCount: 25, expanded: true, nextBefore: 81, now: NOW,
  });
  assert.match(expanded, /data-load-earlier="7"/);
  assert.match(expanded, /data-collapse-replies="7"/);
  assert.match(expanded, /收起回复/);
  assert.doesNotMatch(expanded, /没有更早的回复了/);

  const ended = renderReplySection({ id: 7 }, {
    replies, replyCount: 25, expanded: true, nextBefore: null, now: NOW,
  });
  assert.match(ended, /没有更早的回复了/);
  assert.doesNotMatch(ended, /data-load-earlier/);

  const collapsed = renderReplySection({ id: 7 }, {
    replies, replyCount: 25, now: NOW,
  });
  assert.match(collapsed, /查看全部 25 条回复/);
  assert.doesNotMatch(collapsed, /data-collapse-replies/);
});

test('failed images keep a placeholder, reload safely and stay inside the grid', () => {
  const url = '/api/files/f_1234567890abcdef1234/photo.png';
  const html = renderPost({
    id: 3, name: '', text: '带图', created_at: ISO(0),
    images: [{ id: 'f_1234567890abcdef1234', filename: 'photo.png', url }],
  }, { now: NOW });
  assert.match(html, /class="wall-thumb-fallback" hidden/);
  assert.match(html, /图片加载失败/);
  assert.match(html, /重新加载/);
  assert.match(html, /data-wall-label="查看第 1 张大图"/, '断图后读屏文案仍可恢复');
  assert.match(html, /loading="lazy"/);

  assert.equal(imageRetryUrl(url, 42), `${url}?retry=42`);
  assert.equal(imageRetryUrl(`${url}?format=json`, 42), `${url}?format=json&retry=42`);
  assert.equal(imageRetryUrl('javascript:alert(1)', 42), '');
  assert.equal(imageRetryUrl('http://insecure.example/a.png', 42), '');

  const css = readFileSync(new URL('../web/wall.css', import.meta.url), 'utf8');
  assert.match(css, /\.wall-thumb\.is-broken img \{ display: none; \}/);
  assert.match(css, /\.wall-grid-1 \.wall-thumb\.is-broken \{ min-height: 160px; \}/);
});

test('auto-loading falls back to the button and CSS keeps the footer in normal flow', () => {
  // node 里没有 IntersectionObserver：观察器不可用时保留「加载更多」按钮。
  const watcher = createReachWatcher();
  assert.equal(watcher.supported, false);
  assert.equal(attachReachLoader({ watcher, target: {}, load: () => {} }), null);
  assert.match(renderFeedFooter({ started: true, hasMore: true, count: 20 }), /data-wall-more/);

  const css = readFileSync(new URL('../web/wall.css', import.meta.url), 'utf8');
  const footer = (css.match(/(?:^|\n)\.wall-feed-footer \{[^}]*\}/) || [''])[0];
  assert.match(footer, /min-height: 36px/, '空 footer 也保持可观察的高度');
  assert.doesNotMatch(footer, /position: fixed/, '底部加载指示不遮挡回复输入框');
  assert.match(css, /html \{ overflow-anchor: none; \}/, '滚动补偿由脚本负责，只补一次');
  assert.match(css, /@keyframes wall-spin/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.wall-spinner-dot \{ animation: none; \}/);
});


// ---- 0028：附件与链接卡片 ----
const FILE_ID = 'f_1234567890abcdef1234';
const fileUrl = (name) => `/api/files/${FILE_ID}/${encodeURIComponent(name)}`;

test('attachments render as a video player, download rows, text previews and link cards', () => {
  assert.equal(WALL_MAX_ATTACHMENTS, 6);
  const pdf = { kind: 'file', id: FILE_ID, filename: '季度报告 "终稿".pdf', content_type: 'application/pdf', size: 2048, url: fileUrl('report.pdf') };
  const video = { kind: 'file', id: FILE_ID, filename: 'clip.mp4', content_type: 'video/mp4', size: 10 * 1024 * 1024, url: fileUrl('clip.mp4') };
  const md = { kind: 'file', id: FILE_ID, filename: '行程.md', content_type: 'text/markdown', size: 512, url: fileUrl('plan.md') };
  const link = { kind: 'link', url: 'https://example.com/agenda?day=1', title: '议程原文', domain: 'example.com' };
  const html = renderAttachments([video, pdf, md, link]);

  // 视频：controls + preload=metadata，Range 拖动由浏览器与 /api/files 的 206 负责
  assert.match(html, /<video controls preload="metadata" playsinline src="\/api\/files\/f_1234567890abcdef1234\/clip\.mp4"><\/video>/);
  assert.match(html, /10\.0 MB/);

  // 文档：下载条目带 download=1，文件名转义后仍可读
  assert.match(html, /class="wall-attachment-download" href="\/api\/files\/f_1234567890abcdef1234\/report\.pdf\?download=1" download/);
  assert.match(html, /季度报告 &quot;终稿&quot;\.pdf/);
  assert.match(html, /2 KB/);

  // 文本：可点开查看，正文容器默认隐藏
  assert.match(html, /data-attachment-preview="\/api\/files\/f_1234567890abcdef1234\/plan\.md"[^>]*aria-expanded="false">查看</);
  assert.match(html, /<pre class="wall-attachment-text" data-attachment-text hidden><\/pre>/);

  // 链接卡片：标题 + 域名，新窗口打开
  assert.match(html, /<a class="wall-link-card" href="https:\/\/example\.com\/agenda\?day=1" target="_blank" rel="noopener noreferrer">/);
  assert.match(html, /议程原文/);
  assert.match(html, /example\.com/);

  // 类型标签与降级：未知类型显示「文件」，坏地址直接丢弃
  assert.equal(attachmentBadge('application/pdf'), 'PDF');
  assert.equal(attachmentBadge('text/markdown; charset=utf-8'), 'MD');
  assert.equal(attachmentBadge('application/octet-stream'), '文件');
  assert.equal(attachmentCategory(video), 'video');
  assert.equal(attachmentCategory(md), 'text');
  assert.equal(attachmentCategory(link), 'link');
  const bad = renderAttachments([
    { kind: 'file', filename: 'x.pdf', url: 'javascript:alert(1)' },
    { kind: 'link', url: 'javascript:alert(1)', title: '坏链接' },
    null,
  ]);
  assert.equal(bad, '');

  // 地址白名单：同源能力地址（可带 download=1）与 https，其余（含 data:、//host）拒绝
  assert.equal(safeAttachmentUrl(fileUrl('a.pdf')), fileUrl('a.pdf'));
  assert.equal(safeAttachmentUrl(`${fileUrl('a.pdf')}?download=1`), `${fileUrl('a.pdf')}?download=1`);
  assert.equal(safeAttachmentUrl('https://cdn.example.test/a.pdf'), 'https://cdn.example.test/a.pdf');
  for (const value of ['javascript:alert(1)', 'data:application/pdf;base64,AAAA', '//evil.example/a.pdf', 'http://insecure.example/a.pdf', '']) {
    assert.equal(safeAttachmentUrl(value), '', value);
  }
  assert.equal(safeLinkUrl('http://example.com/a'), 'http://example.com/a');
  assert.equal(safeLinkUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeLinkUrl('javascript:alert(1)'), '');
  assert.equal(linkDomain('https://www.example.com/a'), 'example.com');
  assert.equal(linkDomain('javascript:alert(1)'), '');

  // 缺 download_url 时也能从内联地址推导出下载链接
  assert.equal(attachmentDownloadUrl({ url: fileUrl('a.pdf') }), `${fileUrl('a.pdf')}?download=1`);
  assert.equal(attachmentDownloadUrl({ url: fileUrl('a.pdf'), download_url: `${fileUrl('a.pdf')}?download=1` }), `${fileUrl('a.pdf')}?download=1`);
});

test('the attachment editor shows name, size, icon and a remove button, and keeps the six-item cap', () => {
  const html = renderEditorAttachments({
    files: [
      { uploading: true, name: '<b>上传中</b>.pdf', size: 2048, content_type: 'application/pdf' },
      { id: FILE_ID, name: '行程.docx', filename: '行程.docx', size: 1024, content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    ],
    link: { url: 'https://www.example.org/a', title: '' },
  });
  assert.match(html, /&lt;b&gt;上传中&lt;\/b&gt;\.pdf/);
  assert.doesNotMatch(html, /<b>上传中/);
  assert.match(html, /上传中…/);
  assert.match(html, /DOCX/);
  assert.match(html, /data-remove-attachment="0"/);
  assert.match(html, /data-remove-attachment="1"/);
  assert.match(html, /data-remove-link aria-label="移除链接卡片"/);
  // 没填标题时用域名兜底
  assert.match(html, /example\.org/);
  assert.equal(renderEditorAttachments({ files: [], link: null }), '');

  const form = renderLinkForm(7, { open: true });
  assert.match(form, /data-link-form="7">/);
  assert.match(form, /data-link-save/);
  assert.match(form, /maxlength="120"/);
  assert.match(renderLinkForm('post'), /data-link-form="post" hidden>/);
});

test('posts and replies show the agent badge and their attachments', () => {
  const post = {
    id: 9,
    name: '助手-行程',
    text: '已更新行程',
    created_at: ISO(0),
    images: [],
    attachments: [{ kind: 'link', url: 'https://example.com/x', title: '行程表', domain: 'example.com' }],
    author_kind: 'agent',
    can_delete: false,
  };
  const html = renderPost(post, { now: NOW });
  assert.match(html, /助手-行程<span class="wall-agent-badge">助手<\/span>/);
  assert.match(html, /wall-link-card/);
  assert.doesNotMatch(renderPost({ ...post, author_kind: 'human' }, { now: NOW }), /wall-agent-badge/);

  const reply = renderReply({
    id: 10,
    name: '助手-行程',
    text: '补充',
    created_at: ISO(0),
    images: [],
    attachments: [{ kind: 'file', filename: 'a.pdf', content_type: 'application/pdf', size: 1024, url: fileUrl('a.pdf') }],
    author_kind: 'agent',
  }, { now: NOW });
  assert.match(reply, /wall-agent-badge/);
  assert.match(reply, /wall-attachment-download/);
});

test('the reply composer offers attachments and a link card, and the wall page wires both upload endpoints', () => {
  const form = renderReplyForm(5, {
    text: '',
    pending: [],
    files: [{ id: FILE_ID, name: 'a.pdf', filename: 'a.pdf', size: 1024, content_type: 'application/pdf' }],
    link: null,
  });
  assert.match(form, /data-reply-file-attachment/);
  assert.match(form, /data-reply-attach-file/);
  assert.match(form, /data-reply-link/);
  assert.match(form, /data-reply-files/);
  assert.match(form, /data-remove-attachment="0"/);
  assert.match(form, /data-link-form="5"/);
  // 只有附件、没有文字也能发布
  assert.doesNotMatch(form, /data-reply-publish disabled/);

  const html = readFileSync(new URL('../web/wall.html', import.meta.url), 'utf8');
  assert.match(html, /id="wallFileInput"[^>]*multiple hidden/);
  assert.match(html, /id="wallAttachFileLabel">添加附件/);
  assert.match(html, /id="wallLinkAdd"[^>]*>添加链接/);
  assert.match(html, /id="wallLinkForm"[^>]*data-link-form="post"/);
  assert.match(html, /id="wallFiles"[^>]*hidden/);

  const js = readFileSync(new URL('../web/wall.js', import.meta.url), 'utf8');
  assert.match(js, /request\('\/attachments'/);
  assert.match(js, /attachments: attachmentPayload\(state\.files, state\.link\)/);
  assert.match(js, /attachments: attachmentPayload\(draft\.files, draft\.link\)/);
  assert.match(js, /data-attachment-preview/);
  assert.match(js, /url\.searchParams\.set\('format', 'json'\)/);

  // 390px：三个入口换行、附件与链接卡片不撑宽、视频自适应
  const css = readFileSync(new URL('../web/wall.css', import.meta.url), 'utf8');
  assert.match(css, /\.wall-composer-actions \{ flex-wrap: wrap; \}/);
  assert.match(css, /\.wall-attachment \{[^}]*min-width: 0/);
  assert.match(css, /\.wall-attachment-video video \{[^}]*width: 100%/);
  assert.match(css, /\.wall-link-title \{[^}]*text-overflow: ellipsis/);
  assert.match(css, /\.wall-attachment-name \{[^}]*text-overflow: ellipsis/);
  assert.match(css, /\.wall-agent-badge \{/);
});
