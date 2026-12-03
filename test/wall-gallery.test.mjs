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

// ---- 画廊的 DOM 层回归：用最小假 DOM 跑真实的 wall.js ----
// node 里没有 DOM：这里只实现 wall.js 真正用到的那部分能力（属性与类名、事件冒泡、
// closest/querySelectorAll、focus、body 内联样式与滚动）。innerHTML 只记录字符串
// （渲染结果另有单测覆盖），缩略图树由测试自己搭，和 renderPost 产出的结构一致。

const ATTRIBUTE_SELECTOR = /^\[([\w-]+)(?:="([^"]*)")?\]$/;

const camelName = name => name.replace(/-([a-z])/g, (_, char) => char.toUpperCase());

function matchesSimple(node, selector) {
  if (!node || !selector) return false;
  if (selector.startsWith('[')) {
    const match = ATTRIBUTE_SELECTOR.exec(selector);
    if (!match) return false;
    const [, rawName, expected] = match;
    if (!rawName.startsWith('data-')) return false;
    const value = node.dataset?.[camelName(rawName.slice(5))];
    if (value === undefined) return false;
    return expected === undefined || String(value) === expected;
  }
  if (selector.startsWith('.')) return Boolean(node.classList?.contains(selector.slice(1)));
  return node.tagName === selector.toUpperCase();
}

const matchesSelector = (node, selector) => String(selector)
  .split(',')
  .some(part => matchesSimple(node, part.trim()));

class FakeNode {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.id = '';
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    // wall.js 只碰这三个内联样式，默认值与浏览器一致（未设置为空串）。
    this.style = { overflow: '', transform: '', opacity: '' };
    this.attributes = new Map();
    this.classes = new Set();
    this.listeners = new Map();
    this.hidden = false;
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.title = '';
    this.files = [];
    this.complete = true;
    this.naturalWidth = 1200;
    this.offsetWidth = 0;
    this.innerHTML = '';
    this.classList = {
      add: (...names) => names.forEach(name => this.classes.add(name)),
      remove: (...names) => names.forEach(name => this.classes.delete(name)),
      contains: name => this.classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !this.classes.has(name) : Boolean(force);
        if (on) this.classes.add(name);
        else this.classes.delete(name);
        return on;
      },
    };
  }

  get className() {
    return [...this.classes].join(' ');
  }

  set className(value) {
    this.classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  // <img> 的 src 属性与属性值互相反射，关闭时要能被 removeAttribute 清掉。
  get src() {
    return this.getAttribute('src') ?? '';
  }

  set src(value) {
    this.setAttribute('src', value);
  }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === document.body || node === document.documentElement;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parentNode = this;
      this.children.push(node);
    }
    return this;
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
  }

  focus() {
    if (this.isConnected) document.activeElement = this;
  }

  select() {}

  getClientRects() {
    return this.hidden || !this.isConnected ? [] : [{ width: 1, height: 1 }];
  }

  getBoundingClientRect() {
    return { width: 320, height: 480, top: 0, left: 0, right: 320, bottom: 480 };
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    for (let node = this; node; node = node.parentNode) {
      if (matchesSelector(node, selector)) return node;
    }
    return null;
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = node => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }

  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }

  // 冒泡：从目标一路到根，逐个调用同类型监听器；event.target 始终是起点。
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    for (let node = this; node; node = node.parentNode) {
      for (const handler of [...(node.listeners?.get(event.type) || [])]) handler(event);
    }
    return true;
  }
}

const fakeEvent = (type, props = {}) => ({
  type,
  target: null,
  bubbles: true,
  cancelable: true,
  defaultPrevented: false,
  preventDefault() {
    this.defaultPrevented = true;
  },
  ...props,
});

// 搭出与 wall.html 一致的 id 骨架，并把 window/document/fetch 换成假实现。
function createWallDom() {
  const byId = new Map();
  const document = {
    readyState: 'complete',
    title: '',
    activeElement: null,
    listeners: new Map(),
    body: new FakeNode('body'),
    documentElement: new FakeNode('html'),
    createElement(tag) {
      return new FakeNode(tag);
    },
    getElementById(id) {
      return byId.get(id) || null;
    },
    addEventListener(type, handler) {
      if (!document.listeners.has(type)) document.listeners.set(type, new Set());
      document.listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      document.listeners.get(type)?.delete(handler);
    },
    dispatchEvent(event) {
      if (!event.target) event.target = document;
      for (const handler of [...(document.listeners.get(event.type) || [])]) handler(event);
      return true;
    },
  };
  document.documentElement.append(document.body);

  const make = (id, tag = 'div') => {
    const node = new FakeNode(tag);
    node.id = id;
    byId.set(id, node);
    return node;
  };

  // 已经存过昵称，页面不再弹「留个昵称」。
  const storage = new Map([['wbWallName:demo', JSON.stringify({ name: '测试' })]]);
  const window = {
    location: { pathname: '/s/demo/wall' },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 390,
    innerHeight: 844,
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    confirm: () => true,
    scrollTo(x, y) {
      window.scrollX = Number(x) || 0;
      window.scrollY = Number(y) || 0;
    },
    requestAnimationFrame: handler => setTimeout(handler, 0),
    addEventListener() {},
    removeEventListener() {},
  };

  const posts = [{
    id: 1,
    name: '小满',
    text: '四张图',
    created_at: '2026-12-03T08:00:00.000Z',
    can_delete: false,
    reply_count: 0,
    images: [],
    replies: [],
  }];
  const json = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  });
  const fetch = async url => {
    const path = String(url);
    if (path.endsWith('/session')) return json({ ok: true, title: '测试图墙' });
    if (path === '/api/me') return json({ ok: false });
    if (path.endsWith('/posts')) return json({ ok: true, posts, next_before: null });
    return json({ ok: false, error: '未命中' }, 404);
  };

  class FakeImage {
    constructor() {
      this.src = '';
      this.decoding = '';
    }
  }

  const title = make('wallTitle', 'h1');
  const nameButton = make('wallNameButton', 'button');
  const nameLabel = make('wallNameLabel', 'span');
  nameButton.append(nameLabel);

  const gate = make('wallGate', 'section');
  gate.hidden = true;
  const gateLink = make('wallGateLink', 'a');
  gate.append(gateLink);

  const composer = make('wallComposer', 'section');
  composer.hidden = true;
  const text = make('wallText', 'textarea');
  const thumbs = make('wallThumbs');
  thumbs.dataset.wallGroup = '';
  thumbs.hidden = true;
  const attach = make('wallAttach', 'label');
  const attachLabel = make('wallAttachLabel', 'span');
  attach.append(attachLabel);
  const imageInput = make('wallImageInput', 'input');
  // 0028：附件与链接卡片入口（与 wall.html 的 id 一致）
  const files = make('wallFiles');
  files.hidden = true;
  const attachFile = make('wallAttachFile', 'label');
  const attachFileLabel = make('wallAttachFileLabel', 'span');
  attachFile.append(attachFileLabel);
  const fileInput = make('wallFileInput', 'input');
  const linkAdd = make('wallLinkAdd', 'button');
  const linkForm = make('wallLinkForm');
  linkForm.dataset.linkForm = 'post';
  linkForm.hidden = true;
  const textCount = make('wallTextCount', 'span');
  const publish = make('wallPublish', 'button');
  const composerError = make('wallComposerError', 'p');
  composer.append(text, thumbs, files, linkForm, attach, imageInput, attachFile, fileInput, linkAdd, textCount, publish, composerError);

  const status = make('wallStatus', 'p');
  const list = make('wallList');
  const empty = make('wallEmpty', 'p');
  empty.hidden = true;
  const footer = make('wallFeedFooter');

  const nameDialog = make('wallNameDialog');
  nameDialog.hidden = true;
  const nameForm = make('wallNameForm', 'form');
  const nameInput = make('wallNameInput', 'input');
  const nameAnon = make('wallNameAnon', 'button');
  const nameCancel = make('wallNameCancel', 'button');
  nameForm.append(nameInput, nameAnon, nameCancel);
  nameDialog.append(nameForm);

  const lightbox = make('wallLightbox');
  lightbox.hidden = true;
  const bar = document.createElement('div');
  const counter = make('wallLightboxCounter', 'p');
  const close = make('wallLightboxClose', 'button');
  bar.append(counter, close);
  const stage = make('wallLightboxStage');
  const image = make('wallLightboxImage', 'img');
  const note = make('wallLightboxNote', 'p');
  note.hidden = true;
  stage.append(image, note);
  const prev = make('wallLightboxPrev', 'button');
  const next = make('wallLightboxNext', 'button');
  prev.hidden = true;
  next.hidden = true;
  lightbox.append(bar, stage, prev, next);

  document.body.append(title, nameButton, gate, composer, status, list, empty, footer, nameDialog, lightbox);

  return {
    document, window, fetch, Image: FakeImage,
    list, lightbox, stage, image, counter, note, prev, next, close,
  };
}

let fakeDomRuns = 0;

async function waitUntil(check, timeout = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return false;
}

// 每个用例一份新的假 DOM + 新导入一次 wall.js（查询串避开模块缓存）。
async function startWallPageWithFakeDom(t) {
  const dom = createWallDom();
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  globalThis.Image = dom.Image;
  globalThis.fetch = dom.fetch;
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.Image;
    delete globalThis.fetch;
  });
  fakeDomRuns += 1;
  await import(`../web/wall.js?fake-dom=${fakeDomRuns}`);
  assert.equal(await waitUntil(() => dom.list.innerHTML.includes('wall-post')), true, '假后端的第一页已渲染');
  return dom;
}

// 与 renderImages 产出等价的一组缩略图：外层 [data-wall-group]，每格 [data-wall-image]。
function addThumbGroup(dom, urls) {
  const group = dom.document.createElement('div');
  group.className = 'wall-grid wall-grid-3';
  group.dataset.wallGroup = '';
  const thumbs = urls.map((url, index) => {
    const thumb = dom.document.createElement('button');
    thumb.className = 'wall-thumb';
    thumb.dataset.wallImage = url;
    thumb.dataset.wallImageName = `photo-${index + 1}.png`;
    group.append(thumb);
    return thumb;
  });
  dom.list.append(group);
  return { group, thumbs };
}

test('Esc closes the gallery, clears the image and puts scrolling back where it was', async t => {
  const dom = await startWallPageWithFakeDom(t);
  const urls = [1, 2, 3].map(index => `/api/files/f_${String(index).padStart(16, '0')}/photo.png`);
  const { thumbs } = addThumbGroup(dom, urls);

  dom.window.scrollY = 420;
  thumbs[1].dispatchEvent(fakeEvent('click'));
  assert.equal(dom.lightbox.hidden, false, '点缩略图打开画廊');
  assert.equal(dom.image.getAttribute('src'), urls[1], '从被点的那张开始');
  assert.equal(dom.document.body.style.overflow, 'hidden', '打开时锁住页面滚动');
  assert.equal(dom.document.activeElement, dom.lightbox, '焦点进入画廊');

  // 锁滚动期间浏览器把页面夹回顶部：关闭后要回到打开前的位置。
  dom.window.scrollY = 0;
  dom.document.dispatchEvent(fakeEvent('keydown', { key: 'Escape' }));

  assert.equal(dom.lightbox.hidden, true, 'Esc 关闭画廊');
  assert.equal(dom.image.getAttribute('src'), null, '关闭时清掉大图地址');
  assert.equal(dom.document.body.style.overflow, '', '关闭时解除滚动锁定');
  assert.equal(dom.window.scrollY, 420, '回到打开前的滚动位置');
  assert.equal(dom.document.activeElement, thumbs[1], '焦点回到原来的缩略图');
});

test('clicking the gallery backdrop closes it and returns focus to the thumbnail', async t => {
  const dom = await startWallPageWithFakeDom(t);
  const urls = [1, 2].map(index => `/api/files/f_${String(index).padStart(16, '0')}/photo.png`);
  const { thumbs } = addThumbGroup(dom, urls);

  thumbs[0].dispatchEvent(fakeEvent('click'));
  assert.equal(dom.lightbox.hidden, false);
  assert.equal(dom.document.activeElement, dom.lightbox, '焦点在画廊里');

  // 背景是舞台本身：不是图片、也不是任何按钮。
  dom.stage.dispatchEvent(fakeEvent('click'));

  assert.equal(dom.lightbox.hidden, true, '点背景关闭画廊');
  assert.equal(dom.document.body.style.overflow, '', '点背景关闭同样解除滚动锁定');
  assert.equal(dom.document.activeElement, thumbs[0], '焦点回到刚才那张缩略图');
});
