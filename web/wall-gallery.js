// 「图墙」大图画廊的纯逻辑：同组图片、索引推进、手势判定、预加载计划与滚动锁定都放在这里。
// 这一层完全不碰 DOM（只读缩略图节点的 dataset），node 单测可以直接导入；
// 真正的 DOM 绑定的画图见 wall.js。
import { safeImageUrl } from './wall-view.js';

// 水平位移超过 40px 且横向压过纵向才算切换；向下超过 80px 算关闭。
export const GALLERY_SWIPE_MIN = 40;
export const GALLERY_CLOSE_MIN = 80;
// 手指刚按下时的抖动区间：没超过它之前不认方向，避免轻点被当成滑动。
export const GALLERY_AXIS_MIN = 8;
// 到边界后还继续拖时的阻尼：图片只跟一点点，松手回弹，给出「到头了」的反馈。
export const GALLERY_EDGE_RESIST = 0.35;

export function clampIndex(index, total) {
  const count = Math.max(0, Number(total) || 0);
  if (!count) return 0;
  const value = Math.trunc(Number(index) || 0);
  return Math.min(count - 1, Math.max(0, value));
}

// 第一张不能再往左、最后一张不能再往右：到边界停在原地，不回绕。
export function stepIndex(index, delta, total) {
  const count = Math.max(0, Number(total) || 0);
  if (count <= 1) return 0;
  return clampIndex(clampIndex(index, count) + (Number(delta) || 0), count);
}

export function galleryHasControls(total) {
  return Math.max(0, Number(total) || 0) > 1;
}

export function galleryCounterText(index, total) {
  const count = Math.max(0, Number(total) || 0);
  if (!count) return '';
  return `第 ${clampIndex(index, count) + 1} / ${count} 张`;
}

// 只预加载当前图相邻的一张：优先前进方向，到头了就退一步用另一侧，仍然只有一张。
export function preloadTarget({ index = 0, total = 0, direction = 1 } = {}) {
  const count = Math.max(0, Number(total) || 0);
  if (count <= 1) return null;
  const current = clampIndex(index, count);
  const forward = Number(direction) < 0 ? -1 : 1;
  for (const step of [forward, -forward]) {
    const candidate = current + step;
    if (candidate >= 0 && candidate < count) return candidate;
  }
  return null;
}

// 缩略图节点 → 画廊条目。只认安全地址（和九宫格同一套 safeImageUrl），
// 保留节点引用：同一张图在一条帖子里出现两次时也能定位到被点的那一格。
export function collectGalleryItems(nodes) {
  const items = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const url = safeImageUrl(node?.dataset?.wallImage);
    if (!url) continue;
    items.push({ url, name: String(node.dataset.wallImageName ?? ''), node });
  }
  return items;
}

// 点开的是哪一张：按节点引用找，同名/同地址的重复图不会串位。
export function galleryStartIndex(items, node) {
  const index = (Array.isArray(items) ? items : []).findIndex(item => item?.node === node);
  return index < 0 ? 0 : index;
}

// 拖拽过程中的位移：锁定方向，横向跟随，纵向只跟向下（向上不动）。
// 到边界时位移按阻尼缩小，松手后回弹。
export function resolveDrag({ dx = 0, dy = 0, canNext = true, canPrev = true } = {}) {
  if (Math.abs(dx) < GALLERY_AXIS_MIN && Math.abs(dy) < GALLERY_AXIS_MIN) {
    return { axis: null, offsetX: 0, offsetY: 0 };
  }
  if (Math.abs(dx) >= Math.abs(dy)) {
    const fits = dx < 0 ? canNext : canPrev;
    return { axis: 'x', offsetX: fits ? dx : dx * GALLERY_EDGE_RESIST, offsetY: 0 };
  }
  return { axis: 'y', offsetX: 0, offsetY: Math.max(0, dy) };
}

// 松手时怎么处置：左右滑动切上一张/下一张，向下滑过 80px 关闭，其余回弹。
// 到边界返回 edge 而不是 action，交给调用方做轻微回弹。
export function resolveSwipe({ dx = 0, dy = 0, axis = null, canNext = true, canPrev = true } = {}) {
  const horizontal = axis === 'x' || (axis == null && Math.abs(dx) > Math.abs(dy));
  if (horizontal) {
    if (Math.abs(dx) < GALLERY_SWIPE_MIN || Math.abs(dx) <= Math.abs(dy)) {
      return { action: null, edge: '', delta: 0 };
    }
    // 手指向左 = 下一张。
    const delta = dx < 0 ? 1 : -1;
    if (delta > 0) {
      return canNext
        ? { action: 'next', edge: '', delta }
        : { action: null, edge: 'next', delta };
    }
    return canPrev
      ? { action: 'prev', edge: '', delta }
      : { action: null, edge: 'prev', delta };
  }
  if (dy >= GALLERY_CLOSE_MIN && Math.abs(dy) > Math.abs(dx)) {
    return { action: 'close', edge: '', delta: 0 };
  }
  return { action: null, edge: '', delta: 0 };
}

// 画廊状态机：打开/关闭、索引、手势与滚动锁定都在这里走一遍，
// 这样「打开定位、左右切换、边界、计数、关闭恢复滚动」都能在 node 里直接断言。
export function createGalleryState({
  readScroll = () => ({ x: 0, y: 0 }),
  lockScroll = () => {},
  unlockScroll = () => {},
} = {}) {
  const state = {
    items: [],
    index: 0,
    isOpen: false,
    // 1 = 往后看，-1 = 往前看；只用来决定预加载哪一侧。
    direction: 1,
    pointer: null,
    scroll: { x: 0, y: 0 },

    get total() {
      return state.items.length;
    },

    get current() {
      return state.items[state.index] || null;
    },

    canGo(delta) {
      if (state.total <= 1) return false;
      const next = Number(delta) || 0;
      if (!next) return false;
      return clampIndex(state.index + next, state.total) !== state.index;
    },

    // 整组图片 + 起点：点开哪张就从哪张开始；空组直接当没打开。
    open(items, start = 0) {
      const list = (Array.isArray(items) ? items : []).filter(item => item && item.url);
      if (!list.length) return false;
      state.items = list;
      state.index = clampIndex(start, list.length);
      state.direction = 1;
      state.pointer = null;
      state.scroll = readScroll() || { x: 0, y: 0 };
      state.isOpen = true;
      lockScroll(state.scroll);
      return true;
    },

    close() {
      if (!state.isOpen) return null;
      state.isOpen = false;
      state.pointer = null;
      const scroll = state.scroll;
      unlockScroll(scroll);
      return scroll;
    },

    go(delta) {
      const step = Number(delta) || 0;
      const before = state.index;
      if (!step) return { index: before, moved: false, edge: '' };
      state.direction = step < 0 ? -1 : 1;
      state.index = stepIndex(before, step, state.total);
      state.pointer = null;
      const moved = state.index !== before;
      return { index: state.index, moved, edge: moved ? '' : state.direction > 0 ? 'next' : 'prev' };
    },

    jump(index) {
      const before = state.index;
      state.index = clampIndex(index, state.total);
      state.pointer = null;
      return { index: state.index, moved: state.index !== before, edge: '' };
    },

    counter() {
      return galleryCounterText(state.index, state.total);
    },

    hasControls() {
      return galleryHasControls(state.total);
    },

    preloadTarget() {
      return preloadTarget({ index: state.index, total: state.total, direction: state.direction });
    },

    pointerDown({ x = 0, y = 0, id = 0 } = {}) {
      state.pointer = { id, x0: x, y0: y, x, y, axis: null };
      return state.pointer;
    },

    // 方向一旦定了就不再改（避免手指抖动时来回跳）。
    pointerMove({ x = 0, y = 0 } = {}) {
      const pointer = state.pointer;
      if (!pointer) return { axis: null, offsetX: 0, offsetY: 0 };
      pointer.x = x;
      pointer.y = y;
      const dx = x - pointer.x0;
      const dy = y - pointer.y0;
      if (!pointer.axis) {
        const decided = resolveDrag({
          dx,
          dy,
          canNext: state.canGo(1),
          canPrev: state.canGo(-1),
        });
        if (!decided.axis) return { ...decided, dx, dy };
        pointer.axis = decided.axis;
        return { ...decided, dx, dy };
      }
      if (pointer.axis === 'x') {
        const fits = dx < 0 ? state.canGo(1) : state.canGo(-1);
        return { axis: 'x', offsetX: fits ? dx : dx * GALLERY_EDGE_RESIST, offsetY: 0, dx, dy };
      }
      return { axis: 'y', offsetX: 0, offsetY: Math.max(0, dy), dx, dy };
    },

    pointerUp() {
      const pointer = state.pointer;
      state.pointer = null;
      if (!pointer) return { action: null, edge: '', delta: 0, dx: 0, dy: 0, moved: false };
      const dx = pointer.x - pointer.x0;
      const dy = pointer.y - pointer.y0;
      const result = resolveSwipe({
        dx,
        dy,
        axis: pointer.axis,
        canNext: state.canGo(1),
        canPrev: state.canGo(-1),
      });
      return { ...result, dx, dy, moved: Math.abs(dx) > 2 || Math.abs(dy) > 2 };
    },
  };
  return state;
}
