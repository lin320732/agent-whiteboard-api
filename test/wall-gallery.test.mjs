import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GALLERY_CLOSE_MIN,
  GALLERY_EDGE_RESIST,
  GALLERY_SWIPE_MIN,
  clampIndex,
  collectGalleryItems,
  createGalleryState,
  galleryCounterText,
  galleryHasControls,
  galleryStartIndex,
  preloadTarget,
  resolveDrag,
  resolveSwipe,
  stepIndex,
} from '../web/wall-gallery.js';
import {
  renderEditorThumbs,
  renderPost,
  renderReply,
  renderReplyForm,
} from '../web/wall-view.js';

const NOW = Date.parse('2026-12-03T13:00:00.000Z');
const ISO = offsetMs => new Date(NOW - offsetMs).toISOString();
const imageUrl = index => `/api/files/f_${String(index).padStart(16, '0')}/p${index}.png`;
const galleryItems = count => Array.from({ length: count }, (_, index) => ({
  url: imageUrl(index),
  name: `p${index}.png`,
}));
// 缩略图节点只用到 dataset：用纯对象模拟，collectGalleryItems 不碰其它 DOM 能力。
const thumb = (url, name = '') => ({ dataset: { wallImage: url, wallImageName: name } });

test('a gallery is one post or one reply: it starts from the clicked thumbnail', () => {
  const nodes = [thumb(imageUrl(1), 'a.png'), thumb(imageUrl(2), 'b.png'), thumb(imageUrl(3), 'c.png')];
  const items = collectGalleryItems(nodes);
  assert.equal(items.length, 3);
  assert.deepEqual(items.map(item => item.url), [imageUrl(1), imageUrl(2), imageUrl(3)]);
  assert.equal(items[1].name, 'b.png');

  // 点哪张就从哪张开始；节点找不到时退回第一张，不会打不开。
  assert.equal(galleryStartIndex(items, nodes[0]), 0);
  assert.equal(galleryStartIndex(items, nodes[2]), 2);
  assert.equal(galleryStartIndex(items, { dataset: {} }), 0);

  // 同一条回复的两张图自成一组，主帖的三张不会被卷进来。
  const reply = collectGalleryItems([thumb(imageUrl(11)), thumb(imageUrl(12))]);
  assert.equal(reply.length, 2);
  assert.notEqual(galleryStartIndex(reply, reply[1].node), 2);

  // 非安全地址直接丢掉：点它不会打开画廊。
  const mixed = collectGalleryItems([thumb('javascript:alert(1)'), thumb(imageUrl(4))]);
  assert.deepEqual(mixed.map(item => item.url), [imageUrl(4)]);
});

test('switching stops at both ends and the counter follows the current image', () => {
  assert.equal(galleryCounterText(0, 3), '第 1 / 3 张');
  assert.equal(galleryCounterText(1, 3), '第 2 / 3 张');
  assert.equal(galleryCounterText(2, 3), '第 3 / 3 张');
  assert.equal(galleryCounterText(9, 3), '第 3 / 3 张', '越界读数收敛到最后一张');
  assert.equal(galleryCounterText(-2, 3), '第 1 / 3 张');
  assert.equal(galleryCounterText(0, 0), '');

  // 只有 1 张时隐藏按钮与计数器。
  assert.equal(galleryHasControls(0), false);
  assert.equal(galleryHasControls(1), false);
  assert.equal(galleryHasControls(2), true);

  // 不回绕：第一张再往左、最后一张再往右都停在原地。
  assert.equal(stepIndex(0, -1, 3), 0);
  assert.equal(stepIndex(2, 1, 3), 2);
  assert.equal(stepIndex(1, 1, 3), 2);
  assert.equal(stepIndex(1, -1, 3), 0);
  assert.equal(stepIndex(0, 3, 3), 2);
  assert.equal(stepIndex(0, 1, 1), 0);
  assert.equal(clampIndex(-4, 3), 0);
  assert.equal(clampIndex(7, 3), 2);
});

test('a swipe needs 40px sideways, 80px down to close, and never wraps at the edges', () => {
  assert.deepEqual(resolveSwipe({ dx: -GALLERY_SWIPE_MIN + 1, dy: 0 }), { action: null, edge: '', delta: 0 });
  assert.deepEqual(resolveSwipe({ dx: -GALLERY_SWIPE_MIN, dy: 2 }), { action: 'next', edge: '', delta: 1 });
  assert.equal(resolveSwipe({ dx: 60, dy: 4 }).action, 'prev');
  assert.equal(resolveSwipe({ dx: -60, dy: 70 }).action, null, '纵向为主时不算切换');
  assert.equal(resolveSwipe({ dx: -90, dy: 0, axis: 'y' }).action, null, '方向已锁定为纵向就不再切换');

  // 边界只给回弹提示，不给切换动作。
  const firstLeft = resolveSwipe({ dx: 60, dy: 0, canPrev: false });
  assert.deepEqual(firstLeft, { action: null, edge: 'prev', delta: -1 });
  const lastRight = resolveSwipe({ dx: -60, dy: 0, canNext: false });
  assert.deepEqual(lastRight, { action: null, edge: 'next', delta: 1 });

  assert.equal(resolveSwipe({ dx: 0, dy: GALLERY_CLOSE_MIN }).action, 'close');
  assert.equal(resolveSwipe({ dx: 0, dy: GALLERY_CLOSE_MIN - 1 }).action, null);
  assert.equal(resolveSwipe({ dx: 0, dy: -160 }).action, null, '上滑不关闭');
});

test('dragging follows the finger, resists at the edges and only goes down', () => {
  // 抖动区间内不认方向，避免轻点被当成滑动。
  assert.deepEqual(resolveDrag({ dx: 4, dy: 3 }), { axis: null, offsetX: 0, offsetY: 0 });
  assert.deepEqual(resolveDrag({ dx: -30, dy: 5 }), { axis: 'x', offsetX: -30, offsetY: 0 });
  assert.deepEqual(resolveDrag({ dx: 12, dy: 60 }), { axis: 'y', offsetX: 0, offsetY: 60 });
  assert.deepEqual(resolveDrag({ dx: 0, dy: -60 }), { axis: 'y', offsetX: 0, offsetY: 0 }, '上滑不跟手');
  assert.equal(resolveDrag({ dx: 120, dy: 0, canPrev: false }).offsetX, 120 * GALLERY_EDGE_RESIST, '第一张往左拖只有阻尼');
  assert.equal(resolveDrag({ dx: -120, dy: 0, canNext: false }).offsetX, -120 * GALLERY_EDGE_RESIST);
});

test('only one neighbour is preloaded, always adjacent to the current image', () => {
  assert.equal(preloadTarget({ index: 0, total: 5 }), 1);
  assert.equal(preloadTarget({ index: 2, total: 5 }), 3);
  assert.equal(preloadTarget({ index: 4, total: 5 }), 3, '最后一张回退到前一张');
  assert.equal(preloadTarget({ index: 0, total: 5, direction: -1 }), 1);
  assert.equal(preloadTarget({ index: 3, total: 5, direction: -1 }), 2);
  assert.equal(preloadTarget({ index: 0, total: 1 }), null, '单图不预加载');
  assert.equal(preloadTarget({ index: 0, total: 0 }), null);

  for (let index = 0; index < 9; index += 1) {
    const target = preloadTarget({ index, total: 9 });
    assert.equal(typeof target, 'number');
    assert.equal(Math.abs(target - index), 1, `第 ${index + 1} 张只预加载相邻一张`);
  }
});

test('opening the gallery locks scrolling and closing restores the exact position', () => {
  const events = [];
  const state = createGalleryState({
    readScroll: () => ({ x: 0, y: 640 }),
    lockScroll: scroll => events.push(['lock', scroll.y]),
    unlockScroll: scroll => events.push(['unlock', scroll.y]),
  });

  assert.equal(state.open(galleryItems(3), 1), true);
  assert.equal(state.isOpen, true);
  assert.equal(state.index, 1);
  assert.equal(state.current.url, imageUrl(1));
  assert.equal(state.counter(), '第 2 / 3 张');
  assert.equal(state.hasControls(), true);
  assert.deepEqual(events, [['lock', 640]], '打开时锁住页面滚动');

  assert.deepEqual(state.close(), { x: 0, y: 640 });
  assert.equal(state.isOpen, false);
  assert.deepEqual(events, [['lock', 640], ['unlock', 640]], '关闭时解锁');
  assert.equal(state.close(), null, '重复关闭不再解锁');

  assert.equal(state.open([], 0), false, '没有图片就不打开');
  assert.equal(state.isOpen, false);
});

test('a synthesized pointer gesture switches, closes or springs back', () => {
  const state = createGalleryState();
  state.open(galleryItems(3), 0);

  // 左滑 60px：切到下一张。
  state.pointerDown({ x: 200, y: 300 });
  const moving = state.pointerMove({ x: 140, y: 305 });
  assert.equal(moving.axis, 'x');
  assert.equal(moving.offsetX, -60, '拖动时图片跟手');
  const up = state.pointerUp();
  assert.deepEqual(
    { action: up.action, delta: up.delta, moved: up.moved },
    { action: 'next', delta: 1, moved: true },
  );
  assert.equal(state.go(up.delta).moved, true);
  assert.equal(state.index, 1);
  assert.equal(state.counter(), '第 2 / 3 张');

  // 右滑 60px：回到上一张。
  state.pointerDown({ x: 200, y: 300 });
  state.pointerMove({ x: 260, y: 300 });
  assert.equal(state.pointerUp().action, 'prev');
  state.go(-1);
  assert.equal(state.index, 0);

  // 第一张再往右滑：不越界，只给回弹提示。
  state.pointerDown({ x: 200, y: 300 });
  const resist = state.pointerMove({ x: 320, y: 300 });
  assert.equal(resist.offsetX, 120 * GALLERY_EDGE_RESIST, '到边界只剩阻尼位移');
  const edge = state.pointerUp();
  assert.equal(edge.action, null);
  assert.equal(edge.edge, 'prev');
  assert.equal(state.index, 0);

  // 向下滑 120px：关闭。
  state.pointerDown({ x: 200, y: 200 });
  const down = state.pointerMove({ x: 206, y: 320 });
  assert.equal(down.axis, 'y');
  assert.equal(down.offsetY, 120);
  assert.equal(state.pointerUp().action, 'close');

  // 轻点（没有位移）既不算切换也不算关闭。
  state.pointerDown({ x: 200, y: 200 });
  const tap = state.pointerUp();
  assert.equal(tap.action, null);
  assert.equal(tap.moved, false);
});

test('quick repeated switches always settle on the last gesture', () => {
  const state = createGalleryState();
  state.open(galleryItems(5), 0);

  // 连滑三次：每次都基于当前索引推进，不会因为上一张还没画完就错位。
  for (let step = 0; step < 3; step += 1) {
    state.pointerDown({ x: 300, y: 200 });
    state.pointerMove({ x: 200, y: 200 });
    const up = state.pointerUp();
    assert.equal(up.action, 'next');
    state.go(up.delta);
  }
  assert.equal(state.index, 3);
  assert.equal(state.counter(), '第 4 / 5 张');
  assert.equal(state.current.url, imageUrl(3));

  // go() 之后旧手势作废：不会再多切一张。
  assert.equal(state.pointerUp().action, null);
  assert.equal(state.index, 3);

  // 预加载永远只指向当前图的相邻一张。
  assert.equal(state.preloadTarget(), 4);
  state.go(1);
  assert.equal(state.index, 4);
  assert.equal(state.preloadTarget(), 3);
  assert.equal(state.go(1).moved, false, '最后一张不再往后');
});

test('posts, replies and editor previews all carry their own gallery group', () => {
  const images = count => Array.from({ length: count }, (_, index) => ({
    id: `f_${String(index).padStart(16, '0')}`,
    filename: `p${index}.png`,
    url: imageUrl(index),
  }));

  const post = renderPost({
    id: 5, name: '', text: '带图', created_at: ISO(0), images: images(2),
  }, { now: NOW });
  assert.match(post, /class="wall-grid wall-grid-2" data-wall-group/, '主帖的九宫格就是一组');
  assert.equal((post.match(/data-wall-image=/g) || []).length, 2);

  const reply = renderReply({
    id: 6, parent_id: 5, name: '', text: '', created_at: ISO(0), images: images(1),
  }, { now: NOW });
  assert.match(reply, /class="wall-grid wall-grid-1" data-wall-group/, '回复复用同一套分组');
  assert.equal((reply.match(/data-wall-image=/g) || []).length, 1);

  // 编辑器里已上传的图：外面套一个可点的按钮，和大图查看走同一组。
  const editor = renderEditorThumbs([
    { url: imageUrl(0), filename: 'p0.png', size: 2048 },
    { url: imageUrl(1), filename: 'p1.png', size: 2048 },
  ], () => '2 KB');
  assert.equal((editor.match(/class="wall-editor-thumb"/g) || []).length, 2);
  assert.equal((editor.match(/data-wall-image=/g) || []).length, 2);
  assert.match(editor, /class="wall-editor-image" data-wall-image="\/api\/files/);
  assert.match(editor, /aria-label="查看第 2 张大图"/);
  // 还在上传（没有能力地址）的图没有大图入口，自然也不会被当成画廊成员。
  const uploading = renderEditorThumbs([{ uploading: true, size: 1, url: 'blob:http://localhost/x' }], () => '上传中…');
  assert.doesNotMatch(uploading, /data-wall-image/);

  const form = renderReplyForm(5, { pending: [{ url: imageUrl(0), filename: 'p0.png' }] });
  assert.match(form, /data-wall-group data-reply-thumbs/);
});

test('gallery markup and wiring keep the counter, focus, scroll lock and swipe guards', () => {
  const html = readFileSync(new URL('../web/wall.html', import.meta.url), 'utf8');
  assert.match(html, /id="wallLightboxCounter"[^>]*aria-live="polite"/);
  assert.match(html, /aria-label="查看大图"[^>]*tabindex="-1"/);
  assert.match(html, /id="wallLightboxStage"/);
  assert.match(html, /id="wallLightboxPrev"[^>]*aria-label="上一张"/);
  assert.match(html, /id="wallLightboxNext"[^>]*aria-label="下一张"/);
  assert.match(html, /id="wallThumbs"[^>]*data-wall-group/);

  const js = readFileSync(new URL('../web/wall.js', import.meta.url), 'utf8');
  assert.match(js, /document\.body\.style\.overflow = 'hidden'/, '打开时锁滚动');
  assert.match(js, /document\.body\.style\.overflow = lightboxSavedOverflow/, '关闭时还原原来的 overflow');
  assert.match(js, /window\.scrollTo\(scroll\.x, scroll\.y\)/, '关闭后回到打开前的滚动位置');
  assert.match(js, /thumb\.closest\?\.\('\[data-wall-group\]'\)/, '按组收集同帖/同回复的图片');
  assert.match(js, /els\.lightboxCounter\.hidden = !multi/, '单图隐藏计数器');
  assert.match(js, /els\.lightboxPrev\.hidden = !multi/);
  assert.match(js, /event\.key === 'ArrowLeft'/);
  assert.match(js, /event\.key === 'ArrowRight'/);
  assert.match(js, /trapGalleryFocus\(event\)/, 'Tab 不跑到背景');
  assert.match(js, /lightboxReturnFocus/, '关闭后焦点回到缩略图');
  assert.match(js, /lightboxLoaded\.has\(item\.url\)/, '缓存图先显示，未缓存给占位');
  assert.match(js, /token !== lightboxImageToken/, '迟到的 load 事件被丢弃');
  assert.doesNotMatch(js, /openLightbox|closeLightbox/, '单张大图入口已经换成画廊');

  const css = readFileSync(new URL('../web/wall.css', import.meta.url), 'utf8');
  const block = pattern => (css.match(pattern) || [''])[0];
  assert.match(block(/(?:^|\n)\.wall-lightbox \{[^}]*\}/), /touch-action: none/, '画廊内拖动不滚动背景');
  assert.match(css, /\.wall-lightbox-stage\.is-settling \{[^}]*transition: transform/, '松手回弹/切换有过渡');
  assert.match(css, /\.wall-lightbox-nav \{ display: none; \}/, '手机上靠滑动，圆形按钮让位');
  assert.match(css, /\.wall-editor-image \{[^}]*cursor: zoom-in/, '编辑器缩略图可点开大图');
  // 九宫格本身不变：仍然是同一套列数。
  assert.match(css, /\.wall-grid-3 \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); \}/);
});
