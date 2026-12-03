// 「图墙 · 足迹」的分页控制：不碰 DOM，node 单测可以直接驱动。
// 负责主帖与回复的分页游标、去重、失败重试、DOM 上限和触底触发；
// 渲染、测量与滚动补偿留在 wall.js / wall-view.js。
//
// 约定：
// - 主帖按「新 → 旧」排列，翻页只会往列表末尾追加更早的帖子；
// - 超过 200 条时从列表顶部（先加载、用户已经滑过的那一段）移除，
//   由视图记录移除高度并补偿 scrollTop；
// - 同一游标只请求一次，加载中不重复触发；失败后只等用户点重试，不自动重发。
import { WALL_RECENT_REPLIES } from './wall-view.js';

export const WALL_MAX_POSTS = 200;
// 滚动到列表底部前约 300px 就预取下一页。
export const WALL_REACH_MARGIN = '0px 0px 300px 0px';

const cursorKey = before => (before == null ? 'first' : String(before));

function normalizeNext(result, before) {
  const next = result?.next_before ?? result?.nextBefore ?? null;
  // 服务端返回和本次相同的游标说明这一页没有前进，按「到底」处理，避免死循环。
  if (next != null && cursorKey(next) === cursorKey(before)) return null;
  return next == null ? null : next;
}

// 一个 IntersectionObserver 管所有触底目标（列表底部 + 各回复区的「更早的回复」）。
// createObserver 可注入，测试里用桩就能确定性地模拟触底。
export function createReachWatcher({ createObserver, rootMargin = WALL_REACH_MARGIN, threshold = 0 } = {}) {
  const handlers = new Map();
  let observer = null;
  let active = null;

  function factory() {
    if (createObserver) return createObserver;
    if (typeof IntersectionObserver === 'function') {
      return callback => new IntersectionObserver(callback, { root: null, rootMargin, threshold });
    }
    return null;
  }

  function ensure() {
    if (observer) return observer;
    const make = factory();
    if (!make) return null;
    observer = make(entries => {
      for (const entry of entries || []) {
        if (!entry?.isIntersecting) continue;
        const handler = handlers.get(entry.target);
        if (handler) handler();
      }
    });
    return observer;
  }

  return {
    get supported() {
      if (active == null) active = Boolean(factory());
      return active;
    },
    observe(element, handler) {
      if (!element || typeof handler !== 'function') return false;
      handlers.set(element, handler);
      ensure()?.observe(element);
      return Boolean(observer);
    },
    unobserve(element) {
      if (!element) return;
      handlers.delete(element);
      observer?.unobserve(element);
    },
    disconnect() {
      handlers.clear();
      observer?.disconnect();
      observer = null;
    },
  };
}

// 把「目标进入视口附近」接到一个动作上；shouldLoad 用来挡住不该发生的请求
// （比如加载中、到底了、上一次失败还在等用户重试）。返回解绑函数；
// 浏览器不支持 IntersectionObserver 时返回 null，页面保留「加载更多」按钮兜底。
export function attachReachLoader({ watcher, target, shouldLoad = () => true, load }) {
  if (!watcher || !target) return null;
  const observed = watcher.observe(target, () => {
    if (!shouldLoad()) return;
    load();
  });
  if (!observed) return null;
  return () => watcher.unobserve(target);
}

// 主帖列表分页器。
// requestPage({ before }) 返回 { posts, next_before }；before 为 null 表示第一页。
export function createWallFeed({
  requestPage,
  maxPosts = WALL_MAX_POSTS,
  onChange = () => {},
} = {}) {
  const state = {
    posts: [],
    started: false,
    loading: false,
    error: '',
    nextBefore: null,
    failedCursor: null,
  };
  const requested = new Set();

  function notify(detail = {}) {
    onChange({ state, ...detail });
  }

  function trim(edge) {
    const overflow = state.posts.length - maxPosts;
    if (overflow <= 0) return [];
    return edge === 'tail' ? state.posts.splice(maxPosts) : state.posts.splice(0, overflow);
  }

  async function load(before, reason) {
    if (state.loading) return false;
    if (before == null) {
      if (state.started) return false;
    } else if (requested.has(cursorKey(before))) {
      return false;
    }

    state.loading = true;
    state.error = '';
    notify({ reason, pending: true, added: [], removed: [] });

    try {
      const data = await requestPage({ before: before ?? null });
      const incoming = Array.isArray(data?.posts) ? data.posts : [];
      const known = new Set(state.posts.map(post => Number(post.id)));
      const fresh = incoming.filter(post => post && !known.has(Number(post.id)));
      state.posts = [...state.posts, ...fresh];
      state.nextBefore = normalizeNext(data, before);
      state.started = true;
      state.loading = false;
      requested.add(cursorKey(before));
      const removed = trim('head');
      notify({ reason, pending: false, added: fresh, removed, edge: 'head' });
      return true;
    } catch (error) {
      state.loading = false;
      state.error = error?.message || '加载失败，请重试';
      state.failedCursor = before ?? null;
      notify({ reason, pending: false, added: [], removed: [], failed: true });
      return false;
    }
  }

  return {
    state,
    hasMore() {
      return Boolean(state.started && state.nextBefore != null && !state.error);
    },
    loadFirst() {
      if (state.started || state.loading) return Promise.resolve(false);
      return load(null, 'first');
    },
    loadMore() {
      if (!state.started || state.loading || state.error || state.nextBefore == null) return Promise.resolve(false);
      return load(state.nextBefore, 'more');
    },
    retry() {
      if (state.loading || !state.error) return Promise.resolve(false);
      return load(state.failedCursor, 'retry');
    },
    // 发布成功：新帖插到最前；超出上限时从末尾（最旧的帖子）移除，不影响滚动位置。
    prependPost(post) {
      if (!post?.id) return false;
      state.posts = [post, ...state.posts.filter(item => Number(item.id) !== Number(post.id))];
      const removed = trim('tail');
      notify({ reason: 'publish', added: [post], removed, edge: 'tail', prepended: true });
      return true;
    },
    removePost(id) {
      const before = state.posts.length;
      state.posts = state.posts.filter(post => Number(post.id) !== Number(id));
      if (state.posts.length === before) return false;
      notify({ reason: 'delete' });
      return true;
    },
  };
}

// 同一秒写入的多条回复按 id 兜底排序，服务端分页与本地插入都保持时间正序。
export function mergeReplies(current, incoming) {
  const byId = new Map();
  for (const reply of [...(current || []), ...(incoming || [])]) {
    const id = Number(reply?.id);
    if (id) byId.set(id, reply);
  }
  return [...byId.values()].sort((left, right) => {
    const a = Date.parse(left.created_at) || 0;
    const b = Date.parse(right.created_at) || 0;
    return a - b || Number(left.id) - Number(right.id);
  });
}

// 单条主帖下的回复分页器。
// - 默认只看最近 3 条；expand() 拉第一页（最新的一页）；
// - 已加载过的页不会因为收起再展开而重拉；
// - loadMore() 继续往前翻，失败后由 retry() 从同一个游标重试。
export function createReplyPager({
  requestPage,
  preview = [],
  replyCount = 0,
  recent = WALL_RECENT_REPLIES,
  onChange = () => {},
} = {}) {
  const state = {
    replies: mergeReplies([], preview),
    replyCount: Math.max(Number(replyCount) || 0, preview.length),
    expanded: false,
    loaded: false,
    loading: false,
    nextBefore: null,
    error: '',
  };
  const requested = new Set();
  let failedCursor = null;

  const notify = () => onChange(state);

  async function load(before) {
    if (state.loading) return false;
    if (before != null && requested.has(cursorKey(before))) return false;

    state.loading = true;
    state.error = '';
    notify();

    try {
      const data = await requestPage({ before: before ?? null });
      const incoming = Array.isArray(data?.replies) ? data.replies : [];
      state.replies = mergeReplies(state.replies, incoming);
      state.replyCount = Math.max(Number(data?.reply_count ?? data?.replyCount) || 0, state.replies.length);
      state.nextBefore = normalizeNext(data, before);
      if (before == null) state.loaded = true;
      else requested.add(cursorKey(before));
      state.loading = false;
      notify();
      return true;
    } catch (error) {
      state.loading = false;
      state.error = error?.message || '回复加载失败，请重试';
      failedCursor = before ?? null;
      notify();
      return false;
    }
  }

  return {
    state,
    expand() {
      if (state.expanded) return Promise.resolve(false);
      state.expanded = true;
      if (state.loaded || state.loading || state.error) {
        notify();
        return Promise.resolve(false);
      }
      return load(null);
    },
    collapse() {
      if (!state.expanded) return false;
      state.expanded = false;
      notify();
      return true;
    },
    loadMore() {
      if (!state.expanded || !state.loaded || state.loading || state.error || state.nextBefore == null) {
        return Promise.resolve(false);
      }
      return load(state.nextBefore);
    },
    retry() {
      if (state.loading || !state.error) return Promise.resolve(false);
      return load(failedCursor);
    },
    // 发布成功：本地先显示，计数与排序立即生效。
    // 只加载了预览时保留最近几条；已经翻过页就不能裁剪，否则收起再展开会缺页。
    addReply(reply) {
      if (!reply?.id) return false;
      state.replies = mergeReplies(state.replies, [reply]);
      state.replyCount += 1;
      if (!state.loaded) state.replies = state.replies.slice(-recent);
      notify();
      return true;
    },
    removeReply(id) {
      const target = Number(id);
      state.replies = state.replies.filter(reply => Number(reply.id) !== target);
      state.replyCount = Math.max(0, state.replyCount - 1);
      notify();
      return true;
    },
  };
}
