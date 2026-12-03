// 图墙「足迹」页面控制器：移动优先，无框架。
// 昵称与作者删除令牌只存在 localStorage（按 slug 分开），不引入账号体系；
// 登录态与短链密码都不由这里处理——页面能打开就说明 API 侧已放行。
// 列表分页、去重、失败重试与 200 条上限交给 wall-feed.js；这里只做渲染、
// IntersectionObserver 接线、滚动补偿和图片失败占位。
// 大图画廊（同组左右切换、滑动、方向键、滚动锁定）的手势与索引在 wall-gallery.js，
// 这里只负责把它接到 DOM 上。
import {
  WALL_MAX_IMAGES,
  WALL_MAX_TEXT,
  canDeletePost,
  clampText,
  deleteConfirmMessage,
  displayName,
  editorGridClass,
  editorImageLabel,
  formatBytes,
  imageRetryUrl,
  normalizeNickname,
  planImageSelection,
  renderEditorThumbs,
  renderFeedFooter,
  renderPost,
  renderPostSkeleton,
  renderReplySection,
} from './wall-view.js';
import {
  attachReachLoader,
  createReachWatcher,
  createReplyPager,
  createWallFeed,
} from './wall-feed.js';
import {
  collectGalleryItems,
  createGalleryState,
  galleryStartIndex,
} from './wall-gallery.js';

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const NAME_KEY = slug => `wbWallName:${slug}`;
const TOKEN_KEY = slug => `wbWallTokens:${slug}`;

const node = id => document.getElementById(id);

function currentSlug() {
  const match = /^\/s\/([^/]+)\/wall\/?$/.exec(window.location.pathname);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return '';
  }
}

function readJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式或配额满：功能照常，只是下次记不住。
  }
}

function loadName(slug) {
  const stored = readJson(NAME_KEY(slug), null);
  if (stored == null || typeof stored !== 'object') return null;
  return normalizeNickname(stored.name ?? '');
}

function saveName(slug, name) {
  writeJson(NAME_KEY(slug), { name });
}

function loadTokens(slug) {
  const stored = readJson(TOKEN_KEY(slug), null);
  return stored && typeof stored === 'object' ? stored : {};
}

function saveToken(slug, postId, token) {
  const tokens = loadTokens(slug);
  tokens[String(postId)] = token;
  const entries = Object.entries(tokens).slice(-50);
  writeJson(TOKEN_KEY(slug), Object.fromEntries(entries));
}

function forgetToken(slug, postId) {
  const tokens = loadTokens(slug);
  delete tokens[String(postId)];
  writeJson(TOKEN_KEY(slug), tokens);
}

const emptyDraft = () => ({ text: '', pending: [], uploading: 0, busy: false, error: '' });

export function startWallPage() {
  const slug = currentSlug();
  const base = `/s/${encodeURIComponent(slug)}/wall`;
  const els = {
    title: node('wallTitle'),
    nameButton: node('wallNameButton'),
    nameLabel: node('wallNameLabel'),
    gate: node('wallGate'),
    gateLink: node('wallGateLink'),
    composer: node('wallComposer'),
    text: node('wallText'),
    textCount: node('wallTextCount'),
    thumbs: node('wallThumbs'),
    attach: node('wallAttach'),
    attachLabel: node('wallAttachLabel'),
    imageInput: node('wallImageInput'),
    publish: node('wallPublish'),
    composerError: node('wallComposerError'),
    status: node('wallStatus'),
    list: node('wallList'),
    empty: node('wallEmpty'),
    footer: node('wallFeedFooter'),
    nameDialog: node('wallNameDialog'),
    nameForm: node('wallNameForm'),
    nameInput: node('wallNameInput'),
    nameAnon: node('wallNameAnon'),
    nameCancel: node('wallNameCancel'),
    lightbox: node('wallLightbox'),
    lightboxImage: node('wallLightboxImage'),
    lightboxClose: node('wallLightboxClose'),
    lightboxStage: node('wallLightboxStage'),
    lightboxNote: node('wallLightboxNote'),
    lightboxCounter: node('wallLightboxCounter'),
    lightboxPrev: node('wallLightboxPrev'),
    lightboxNext: node('wallLightboxNext'),
  };
  if (!slug || !els.list) return;

  const state = {
    slug,
    name: loadName(slug),
    tokens: loadTokens(slug),
    isAdmin: false,
    pending: [],
    busy: false,
    // 按主帖 id 保存回复区的分页器与界面状态（展开、就地回复草稿），重绘时不丢。
    replies: new Map(),
  };

  async function requestUrl(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data?.ok) {
      const error = new Error(data?.error || `请求失败（${res.status}）`);
      error.status = res.status;
      error.retryAfter = res.headers.get('Retry-After');
      throw error;
    }
    return data;
  }

  const request = (path, options = {}) => requestUrl(`${base}${path}`, options);

  // 管理员身份只能从 /api 这一层确认：Board 对 /s/* 不转发 wb_session（密码门禁的隔离）。
  async function detectAdmin() {
    try {
      const res = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return false;
      const data = await res.json().catch(() => null);
      const user = data?.user;
      return Boolean(data?.ok && user?.kind === 'human' && user?.role === 'admin');
    } catch {
      return false;
    }
  }

  function setNameLabel() {
    els.nameLabel.textContent = displayName(state.name ?? '');
    els.nameButton.setAttribute('aria-label', `当前昵称：${displayName(state.name ?? '')}，点击修改`);
  }

  function setStatus(message, { error = false } = {}) {
    els.status.textContent = message || '';
    els.status.classList.toggle('wall-status-error', Boolean(error));
    els.status.hidden = !message;
  }

  function setComposerError(message) {
    els.composerError.textContent = message || '';
    els.composerError.hidden = !message;
  }

  function canDelete(post) {
    return canDeletePost(post, { isAdmin: state.isAdmin, hasToken: Boolean(state.tokens[String(post?.id)]) });
  }

  // ---- 分页与列表 ----
  // 一个主帖分页器 + 一个主帖触底观察器；回复区各自有分页器，共用一个观察器。
  const watcher = createReachWatcher();
  const replyTargets = new Map();

  const feed = createWallFeed({
    requestPage: async ({ before }) => {
      const query = before == null ? '' : `?before=${encodeURIComponent(before)}`;
      try {
        const data = await request(`/posts${query}`);
        return { posts: data.posts || [], next_before: data.next_before };
      } catch (error) {
        // 密码门禁在翻页中途过期：回到密码页，不把 401 当成普通加载失败。
        if (error.status === 401) showGate();
        throw error;
      }
    },
    onChange: handleFeedChange,
  });

  function replyEntryFor(post) {
    const id = Number(post?.id) || 0;
    const existing = state.replies.get(id);
    if (existing) return existing;
    let pager;
    pager = createReplyPager({
      requestPage: async ({ before }) => {
        const query = before == null ? '' : `?before=${encodeURIComponent(before)}`;
        try {
          const data = await request(`/posts/${id}/replies${query}`);
          return {
            replies: data.replies || [],
            reply_count: data.reply_count,
            next_before: data.next_before,
          };
        } catch (error) {
          if (error.status === 401) showGate();
          throw error;
        }
      },
      preview: Array.isArray(post?.replies) ? post.replies : [],
      replyCount: Number(post?.reply_count) || 0,
      onChange: () => {
        const current = feed.state.posts.find(item => Number(item.id) === id);
        if (current) current.reply_count = pager.state.replyCount;
        renderReplySectionFor(id);
      },
    });
    const entry = { pager, open: false, draft: emptyDraft() };
    state.replies.set(id, entry);
    return entry;
  }

  function replyUiFor(entry) {
    return { ...entry.pager.state, open: entry.open, draft: entry.draft };
  }

  function renderOne(post) {
    return renderPost(post, {
      canDelete: canDelete(post),
      canDeleteReply: reply => canDelete(reply),
      replyUi: replyUiFor(replyEntryFor(post)),
    });
  }

  function syncListChrome() {
    els.empty.hidden = !(feed.state.started && !feed.state.loading
      && feed.state.posts.length === 0 && !feed.state.error);
    els.list.setAttribute('aria-busy', String(feed.state.loading));
  }

  function syncFeedChrome() {
    els.footer.innerHTML = renderFeedFooter({
      started: feed.state.started,
      loading: feed.state.loading,
      error: feed.state.error,
      hasMore: Boolean(feed.state.nextBefore),
      count: feed.state.posts.length,
    });
  }

  function renderList() {
    if (!els.gate.hidden) return;
    els.list.innerHTML = feed.state.posts.map(renderOne).join('');
    syncListChrome();
    refreshReplyTargets();
  }

  // 超过 200 条时从顶部移除：先量出「第一条保留的帖子」的位移，
  // 移除后把 scrollTop 补回去，用户正在看的内容不会跳动。
  function dropPostNodes(posts, edge = 'head') {
    if (!posts.length) return;
    const firstKept = edge === 'head' ? feed.state.posts[0] : null;
    const anchor = firstKept ? els.list.querySelector(`[data-post-id="${Number(firstKept.id)}"]`) : null;
    const beforeTop = anchor ? anchor.getBoundingClientRect().top : null;
    for (const post of posts) {
      const id = Number(post.id);
      els.list.querySelector(`[data-post-id="${id}"]`)?.remove();
      state.replies.delete(id);
      const replyTarget = replyTargets.get(id);
      if (replyTarget) {
        watcher.unobserve(replyTarget);
        replyTargets.delete(id);
      }
    }
    if (anchor && beforeTop != null) {
      const moved = anchor.getBoundingClientRect().top - beforeTop;
      if (Number.isFinite(moved) && moved !== 0) window.scrollBy(0, moved);
    }
  }

  function insertPostNodes(posts, prepend = false) {
    const html = posts.map(renderOne).join('');
    if (!html) return;
    if (prepend) els.list.insertAdjacentHTML('afterbegin', html);
    else els.list.insertAdjacentHTML('beforeend', html);
    if (!prepend) for (const post of posts) observeReplyLoad(Number(post.id));
  }

  function handleFeedChange(detail = {}) {
    if (!els.gate.hidden) return;
    if (!feed.state.started) {
      // 首屏还失败/加载中：骨架屏只在没有内容时出现，失败后清空等用户重试。
      if (detail.added?.length) {
        // 首屏还没回来就发布了新帖：先插到骨架屏上方，等第一页返回再整表重绘。
        insertPostNodes(detail.added, Boolean(detail.prepended));
      } else if (feed.state.loading && !els.list.querySelector('.wall-skeleton')) {
        els.list.innerHTML = renderPostSkeleton(3);
      } else if (feed.state.error && !feed.state.posts.length) {
        els.list.innerHTML = '';
      }
      syncListChrome();
      syncFeedChrome();
      return;
    }
    if (detail.reason === 'first' || detail.reason === 'delete') {
      renderList();
    } else {
      if (detail.removed?.length) dropPostNodes(detail.removed, detail.edge);
      if (detail.added?.length) insertPostNodes(detail.added, Boolean(detail.prepended));
      syncListChrome();
    }
    syncFeedChrome();
  }

  function renderReplySectionFor(postId) {
    const id = Number(postId);
    const post = feed.state.posts.find(item => Number(item.id) === id);
    const entry = state.replies.get(id);
    const section = els.list.querySelector(`[data-replies-for="${id}"]`);
    if (!post || !entry || !section) return;
    section.outerHTML = renderReplySection(post, {
      ...replyUiFor(entry),
      canDeleteReply: reply => canDelete(reply),
    });
    observeReplyLoad(id);
  }

  // 回复区的「加载更早的回复」同样是触底目标：展开后滚到这里就自动续页，
  // 按钮保留作兜底。回复框开着时先不自动续页，避免重绘把焦点和光标位置冲掉。
  function observeReplyLoad(id) {
    const previous = replyTargets.get(id);
    if (previous) {
      watcher.unobserve(previous);
      replyTargets.delete(id);
    }
    const entry = state.replies.get(id);
    const button = els.list.querySelector(`[data-replies-for="${id}"] [data-load-earlier]`);
    if (!entry || !button) return;
    const pager = entry.pager;
    const detach = attachReachLoader({
      watcher,
      target: button,
      shouldLoad: () => !entry.open
        && pager.state.expanded
        && !pager.state.loading
        && !pager.state.error
        && pager.state.nextBefore != null,
      load: () => pager.loadMore(),
    });
    if (detach) replyTargets.set(id, button);
  }

  function refreshReplyTargets() {
    for (const target of replyTargets.values()) watcher.unobserve(target);
    replyTargets.clear();
    for (const [id] of state.replies) observeReplyLoad(id);
  }

  // 列表底部是固定的 footer，内容随状态换成：转圈 / 加载更多 / 重试 / 没有更多了。
  // 观察 footer 而不是按钮，按钮在加载中会被转圈替换。
  attachReachLoader({
    watcher,
    target: els.footer,
    shouldLoad: () => feed.hasMore() && !feed.state.loading,
    load: () => feed.loadMore(),
  });

  function showGate() {
    els.gate.hidden = false;
    els.composer.hidden = true;
    els.nameDialog.hidden = true;
    els.list.innerHTML = '';
    els.empty.hidden = true;
    els.footer.innerHTML = '';
    els.footer.hidden = true;
    els.list.setAttribute('aria-busy', 'false');
    for (const target of replyTargets.values()) watcher.unobserve(target);
    replyTargets.clear();
    els.gateLink.href = `/s/${encodeURIComponent(slug)}?next=${encodeURIComponent(`/s/${slug}/wall`)}`;
    setStatus('');
  }

  // ---- 昵称 ----
  let nameDialogReturnFocus = null;

  function openNameDialog() {
    nameDialogReturnFocus = document.activeElement;
    els.nameInput.value = state.name ?? '';
    els.nameDialog.hidden = false;
    els.nameInput.focus();
    els.nameInput.select();
  }

  function closeNameDialog() {
    els.nameDialog.hidden = true;
    if (nameDialogReturnFocus?.focus) nameDialogReturnFocus.focus();
  }

  function commitName(raw) {
    state.name = normalizeNickname(raw);
    saveName(slug, state.name);
    setNameLabel();
    closeNameDialog();
  }

  // 首次进入弹一次：直接关掉也按「匿名」记住，不再反复打扰。
  function promptNameOnce() {
    if (state.name !== null) return;
    openNameDialog();
  }

  // ---- 图片 ----
  let uploading = 0;

  // 选满 9 张后直接禁用选择：入口只显示「已选 9 张」，不再弹系统选图器。
  function syncAttachState() {
    const full = state.pending.length >= WALL_MAX_IMAGES;
    els.imageInput.disabled = full;
    els.attach.classList.toggle('is-disabled', full);
    els.attach.title = full ? `每条最多 ${WALL_MAX_IMAGES} 张图片` : '';
    els.attachLabel.textContent = full ? `已选 ${WALL_MAX_IMAGES} 张` : '添加图片';
  }

  function renderPending() {
    els.thumbs.hidden = state.pending.length === 0;
    // 缩略图与帖子同一套列数：1 张是大图，2 张两列，4 张 2×2，其余三列。
    els.thumbs.className = editorGridClass(state.pending.length);
    els.thumbs.innerHTML = renderEditorThumbs(state.pending, item => (
      item.uploading ? '上传中…' : item.error ? '上传失败' : formatBytes(item.size)
    ));
    syncAttachState();
  }

  function syncPublishState() {
    els.publish.disabled = state.busy || uploading > 0
      || (!els.text.value.trim() && state.pending.length === 0);
    els.textCount.textContent = `${Array.from(els.text.value).length} / ${WALL_MAX_TEXT}`;
  }

  async function addFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    // 超出的文件不排队：只收下剩余名额，并用一句话说明为什么少了几张。
    const plan = planImageSelection(state.pending.length, list.length);
    setComposerError(plan.message);
    for (const file of list.slice(0, plan.accepted)) {
      const type = String(file.type || '').toLowerCase();
      if (type && !IMAGE_TYPES.includes(type)) {
        setComposerError('只支持 JPEG、PNG、WebP、HEIC 图片');
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        setComposerError(`图片不能超过 10 MB（${file.name || '这张图'} 是 ${formatBytes(file.size)}）`);
        continue;
      }
      const item = { uploading: true, name: file.name, size: file.size, id: '', url: '', error: false };
      state.pending.push(item);
      uploading += 1;
      renderPending();
      syncPublishState();
      const form = new FormData();
      form.append('file', file, file.name || 'wall.jpg');
      try {
        const data = await request('/images', { method: 'POST', body: form });
        item.id = data.image.id;
        item.filename = data.image.filename;
        item.url = data.image.url;
      } catch (error) {
        if (error.status === 401) return showGate();
        item.error = true;
        state.pending = state.pending.filter(entry => entry !== item);
        setComposerError(error.status === 429
          ? '图片上传太频繁，请过一会儿再试'
          : (error.message || '图片上传失败'));
      } finally {
        item.uploading = false;
        uploading = Math.max(0, uploading - 1);
        renderPending();
        syncPublishState();
      }
    }
  }

  async function publish() {
    if (state.busy) return;
    const text = clampText(els.text.value.trim(), WALL_MAX_TEXT);
    const images = state.pending.filter(item => !item.uploading && !item.error && item.id);
    if (!text && !images.length) {
      setComposerError('写点什么或加一张图再发布');
      return;
    }
    state.busy = true;
    syncPublishState();
    setComposerError('');
    els.publish.textContent = '发布中…';
    try {
      const data = await request('/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: state.name ?? '', text, image_ids: images.map(item => item.id) }),
      });
      if (data.wall_token) saveToken(slug, data.post.id, data.wall_token);
      state.tokens = loadTokens(slug);
      els.text.value = '';
      state.pending = [];
      renderPending();
      // 新帖直接插到列表最前，不再整表重绘，也不打断已经加载的分页游标。
      feed.prependPost(data.post);
      setStatus('');
    } catch (error) {
      if (error.status === 401) return showGate();
      setComposerError(error.status === 429
        ? '发得太频繁了，请过一会儿再试'
        : (error.message || '发布失败，请重试'));
    } finally {
      state.busy = false;
      els.publish.textContent = '发布';
      syncPublishState();
    }
  }

  // ---- 回复 ----
  function replyFormFor(postId) {
    return els.list.querySelector(`[data-reply-form="${Number(postId)}"]`);
  }

  function replyEntry(postId) {
    return state.replies.get(Number(postId)) || null;
  }

  function syncReplyForm(postId) {
    const id = Number(postId);
    const entry = replyEntry(id);
    const form = replyFormFor(id);
    if (!entry || !form) return;
    const draft = entry.draft;
    const count = form.querySelector('[data-reply-count]');
    const publish = form.querySelector('[data-reply-publish]');
    const input = form.querySelector('[data-reply-file]');
    const attach = form.querySelector('[data-reply-attach]');
    const label = form.querySelector('[data-reply-attach-label]');
    const error = form.querySelector('[data-reply-error]');
    const full = draft.pending.length >= WALL_MAX_IMAGES;
    const hasImage = draft.pending.some(item => item.id && !item.uploading && !item.error);
    if (count) count.textContent = `${Array.from(draft.text || '').length} / ${WALL_MAX_TEXT}`;
    if (publish) {
      publish.disabled = draft.busy || draft.uploading > 0 || (!String(draft.text || '').trim() && !hasImage);
      publish.textContent = draft.busy ? '发布中…' : '发布';
    }
    if (input) input.disabled = full;
    if (attach) attach.classList.toggle('is-disabled', full);
    if (label) label.textContent = full ? `已选 ${WALL_MAX_IMAGES} 张` : '添加图片';
    if (error) {
      error.textContent = draft.error || '';
      error.hidden = !draft.error;
    }
  }

  function renderReplyThumbs(postId) {
    const id = Number(postId);
    const entry = replyEntry(id);
    const thumbs = replyFormFor(id)?.querySelector('[data-reply-thumbs]');
    if (!entry || !thumbs) return;
    thumbs.hidden = entry.draft.pending.length === 0;
    thumbs.className = `${editorGridClass(entry.draft.pending.length)} wall-reply-thumbs`;
    thumbs.innerHTML = renderEditorThumbs(entry.draft.pending, editorImageLabel);
  }

  async function addReplyFiles(postId, files) {
    const id = Number(postId);
    const entry = replyEntry(id);
    const list = Array.from(files || []);
    if (!entry || !list.length) return;
    const draft = entry.draft;
    const plan = planImageSelection(draft.pending.length, list.length);
    if (plan.message) draft.error = plan.message;
    for (const file of list.slice(0, plan.accepted)) {
      const type = String(file.type || '').toLowerCase();
      if (type && !IMAGE_TYPES.includes(type)) {
        draft.error = '只支持 JPEG、PNG、WebP、HEIC 图片';
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        draft.error = `图片不能超过 10 MB（${file.name || '这张图'} 是 ${formatBytes(file.size)}）`;
        continue;
      }
      const item = { uploading: true, name: file.name, size: file.size, id: '', url: '', error: false };
      draft.pending.push(item);
      draft.uploading += 1;
      renderReplyThumbs(id);
      syncReplyForm(id);
      const form = new FormData();
      form.append('file', file, file.name || 'wall.jpg');
      try {
        const data = await request('/images', { method: 'POST', body: form });
        item.id = data.image.id;
        item.filename = data.image.filename;
        item.url = data.image.url;
      } catch (error) {
        if (error.status === 401) return showGate();
        item.error = true;
        draft.pending = draft.pending.filter(entry => entry !== item);
        draft.error = error.status === 429
          ? '图片上传太频繁，请过一会儿再试'
          : (error.message || '图片上传失败');
      } finally {
        item.uploading = false;
        draft.uploading = Math.max(0, draft.uploading - 1);
        renderReplyThumbs(id);
        syncReplyForm(id);
      }
    }
  }

  function removeReplyImage(postId, index) {
    const id = Number(postId);
    const entry = replyEntry(id);
    if (!entry) return;
    entry.draft.pending.splice(index, 1);
    entry.draft.error = '';
    renderReplyThumbs(id);
    syncReplyForm(id);
  }

  function toggleReplyComposer(postId) {
    const id = Number(postId);
    const post = feed.state.posts.find(item => Number(item.id) === id);
    if (!post) return;
    const entry = replyEntryFor(post);
    const open = !entry.open;
    // 同时只展开一个回复框，避免多个草稿抢焦点。
    for (const [otherId, other] of state.replies) {
      if (otherId !== id && other.open) {
        other.open = false;
        renderReplySectionFor(otherId);
      }
    }
    entry.open = open;
    entry.draft.error = '';
    renderReplySectionFor(id);
    if (open) replyFormFor(id)?.querySelector('[data-reply-text]')?.focus();
  }

  function closeReplyComposer(postId) {
    const id = Number(postId);
    const entry = replyEntry(id);
    if (!entry) return;
    entry.open = false;
    entry.draft.error = '';
    renderReplySectionFor(id);
  }

  async function publishReply(postId) {
    const id = Number(postId);
    const entry = replyEntry(id);
    const post = feed.state.posts.find(item => Number(item.id) === id);
    const form = replyFormFor(id);
    if (!entry || !post || !form || entry.draft.busy) return;
    const draft = entry.draft;
    const textarea = form.querySelector('[data-reply-text]');
    draft.text = textarea?.value ?? '';
    const text = clampText(draft.text.trim(), WALL_MAX_TEXT);
    const images = draft.pending.filter(item => item.id && !item.uploading && !item.error);
    if (!text && !images.length) {
      draft.error = '写点什么或加一张图再发布';
      syncReplyForm(id);
      return;
    }
    draft.busy = true;
    draft.error = '';
    syncReplyForm(id);
    try {
      const data = await request('/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: state.name ?? '',
          text,
          parent_id: id,
          image_ids: images.map(item => item.id),
        }),
      });
      if (data.wall_token) saveToken(slug, data.post.id, data.wall_token);
      state.tokens = loadTokens(slug);
      entry.open = false;
      entry.draft = emptyDraft();
      entry.pager.addReply(data.post);
    } catch (error) {
      if (error.status === 401) return showGate();
      draft.error = error.message || '发布失败，请重试';
      syncReplyForm(id);
    } finally {
      if (entry.draft === draft) {
        draft.busy = false;
        syncReplyForm(id);
      }
    }
  }

  function showAllReplies(postId) {
    const id = Number(postId);
    const post = feed.state.posts.find(item => Number(item.id) === id);
    if (!post) return;
    replyEntryFor(post).pager.expand();
  }

  function collapseReplies(postId) {
    replyEntry(postId)?.pager.collapse();
  }

  function loadEarlierReplies(postId) {
    replyEntry(postId)?.pager.loadMore();
  }

  function retryReplies(postId) {
    replyEntry(postId)?.pager.retry();
  }

  async function deleteReply(replyId, postId) {
    if (!window.confirm(deleteConfirmMessage({ isReply: true }))) return;
    const id = Number(replyId);
    const parentId = Number(postId);
    const token = state.tokens[String(id)];
    // 管理员走 /api/wall/posts/:id（Board 在这里转发 wb_session）；作者用一次性 wall_token。
    const adminRoute = state.isAdmin;
    try {
      await requestUrl(adminRoute ? `/api/wall/posts/${id}` : `${base}/posts/${id}`, {
        method: 'DELETE',
        headers: !adminRoute && token ? { 'X-Wall-Token': token } : {},
      });
      forgetToken(slug, id);
      state.tokens = loadTokens(slug);
      const entry = replyEntry(parentId);
      if (entry) {
        entry.pager.removeReply(id);
      } else {
        const post = feed.state.posts.find(item => Number(item.id) === parentId);
        if (post) post.reply_count = Math.max(0, (Number(post.reply_count) || 0) - 1);
      }
    } catch (error) {
      if (error.status === 401) return showGate();
      setStatus(error.message || '删除失败', { error: true });
    }
  }

  async function removePost(id) {
    const post = feed.state.posts.find(item => Number(item.id) === Number(id));
    const entry = replyEntry(id);
    const replyCount = entry?.pager.state.replyCount ?? (Number(post?.reply_count) || 0);
    if (!window.confirm(deleteConfirmMessage({ replyCount }))) return;
    const token = state.tokens[String(id)];
    // 管理员走 /api/wall/posts/:id（Board 在这里转发 wb_session）；作者用一次性 wall_token。
    const adminRoute = state.isAdmin;
    try {
      await requestUrl(adminRoute ? `/api/wall/posts/${id}` : `${base}/posts/${id}`, {
        method: 'DELETE',
        headers: !adminRoute && token ? { 'X-Wall-Token': token } : {},
      });
      state.replies.delete(Number(id));
      forgetToken(slug, id);
      state.tokens = loadTokens(slug);
      feed.removePost(id);
    } catch (error) {
      if (error.status === 401) return showGate();
      setStatus(error.message || '删除失败', { error: true });
    }
  }

  // ---- 大图画廊 ----
  // 同一条帖子/回复/编辑器里的图按 data-wall-group 分组：点开任意一张就从那张开始，
  // 之后左右切换、滑动、方向键、Esc 都由下面这套状态机 + 少量 DOM 画图完成。
  let lightboxReturnFocus = null;
  let lightboxSavedOverflow = '';
  let lightboxPointer = null;
  let lightboxSuppressClick = false;
  let lightboxImageToken = 0;
  let lightboxBumpTimer = 0;
  // 已经显示过的图：切换时先给缓存图，不必再等一次占位。
  const lightboxLoaded = new Set();
  const lightboxPreloaded = new Set();

  const gallery = createGalleryState({
    readScroll: () => ({ x: window.scrollX || 0, y: window.scrollY || 0 }),
    // 打开时锁住页面滚动，关闭时还原（滚动位置由 closeGallery 复位）。
    lockScroll: () => {
      lightboxSavedOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    },
    unlockScroll: () => {
      document.body.style.overflow = lightboxSavedOverflow;
      lightboxSavedOverflow = '';
    },
  });

  function galleryItemsFor(thumb) {
    const group = thumb.closest?.('[data-wall-group]') || thumb.parentElement;
    const nodes = group ? Array.from(group.querySelectorAll('[data-wall-image]')) : [thumb];
    return collectGalleryItems(nodes);
  }

  function resetStage() {
    clearTimeout(lightboxBumpTimer);
    lightboxBumpTimer = 0;
    els.lightboxStage.classList.remove('is-settling');
    els.lightboxStage.style.transform = '';
    els.lightboxStage.style.opacity = '';
  }

  // animate=true 走 CSS 过渡（回弹/淡入），false 立即就位（切换时不能跳）。
  function setStage({ x = 0, y = 0, opacity = 1, animate = false } = {}) {
    const stage = els.lightboxStage;
    stage.classList.toggle('is-settling', Boolean(animate));
    stage.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    stage.style.opacity = String(opacity);
  }

  function syncGalleryChrome() {
    const multi = gallery.hasControls();
    els.lightboxCounter.textContent = gallery.counter();
    // 只有 1 张时隐藏左右按钮与计数，不进 Tab 顺序。
    els.lightboxCounter.hidden = !multi;
    els.lightboxPrev.hidden = !multi;
    els.lightboxNext.hidden = !multi;
    els.lightboxPrev.setAttribute('aria-disabled', String(!gallery.canGo(-1)));
    els.lightboxNext.setAttribute('aria-disabled', String(!gallery.canGo(1)));
  }

  // 只预加载当前图的相邻一张，切换时直接命中缓存。
  function preloadNeighbour() {
    const index = gallery.preloadTarget();
    if (index == null) return;
    const item = gallery.items[index];
    if (!item || lightboxLoaded.has(item.url) || lightboxPreloaded.has(item.url)) return;
    lightboxPreloaded.add(item.url);
    const image = new Image();
    image.decoding = 'async';
    image.src = item.url;
  }

  // 换图：缓存过的立即显示，没缓存先给占位再淡入。
  // token 让快速连滑「以最后一次为准」，迟到的 load/error 直接丢弃。
  // slide 为切换方向（±1）时，新图从那一侧滑入，由 CSS 动画完成，不依赖 JS 计时。
  function paintGalleryImage(slide = 0) {
    const item = gallery.current;
    const image = els.lightboxImage;
    const token = ++lightboxImageToken;
    if (!item) return;
    const cached = lightboxLoaded.has(item.url);
    image.alt = item.name || '图片';
    image.classList.remove('is-in-right', 'is-in-left');
    if (slide) {
      // 同一张图连续切换时也要重新播放动画。
      void image.offsetWidth;
      image.classList.add(slide > 0 ? 'is-in-right' : 'is-in-left');
    }
    image.onload = () => {
      if (token !== lightboxImageToken) return;
      lightboxLoaded.add(item.url);
      els.lightboxNote.hidden = true;
      image.style.opacity = '1';
    };
    image.onerror = () => {
      if (token !== lightboxImageToken) return;
      els.lightboxNote.textContent = '这张图没能加载出来';
      els.lightboxNote.hidden = false;
      image.style.opacity = '0';
    };
    if (cached) {
      els.lightboxNote.hidden = true;
      image.style.opacity = '1';
    } else {
      els.lightboxNote.textContent = '正在加载…';
      els.lightboxNote.hidden = false;
      image.style.opacity = '0';
    }
    image.src = item.url;
    // 浏览器缓存里已经有：complete 同步为 true，不用等 load。
    if (!cached && image.complete && image.naturalWidth > 0) {
      lightboxLoaded.add(item.url);
      els.lightboxNote.hidden = true;
      image.style.opacity = '1';
    }
    preloadNeighbour();
  }

  // 到边界时顶一下再弹回：不回绕，但让用户知道「到头了」。
  function bumpEdge(edge) {
    if (!edge) return;
    clearTimeout(lightboxBumpTimer);
    setStage({ x: edge === 'next' ? -16 : 16, animate: true });
    lightboxBumpTimer = setTimeout(() => {
      lightboxBumpTimer = 0;
      setStage({ x: 0, animate: true });
    }, 110);
  }

  function openGallery(thumb) {
    const items = galleryItemsFor(thumb);
    const start = galleryStartIndex(items, thumb);
    if (!gallery.open(items, start)) return;
    lightboxReturnFocus = thumb;
    lightboxPointer = null;
    lightboxSuppressClick = false;
    resetStage();
    els.lightbox.hidden = false;
    syncGalleryChrome();
    paintGalleryImage();
    // 焦点先进画廊本身，再按 Tab 只会停在关闭/上一张/下一张上。
    els.lightbox.focus();
  }

  function closeGallery() {
    if (!gallery.isOpen) return;
    const scroll = gallery.close();
    lightboxPointer = null;
    lightboxImageToken += 1;
    resetStage();
    els.lightbox.hidden = true;
    const image = els.lightboxImage;
    image.onload = null;
    image.onerror = null;
    image.removeAttribute('src');
    image.style.opacity = '';
    els.lightboxNote.hidden = true;
    els.lightboxCounter.textContent = '';
    // 焦点回到刚才点的缩略图；列表重绘过就退化成不抢焦点。
    const target = lightboxReturnFocus;
    lightboxReturnFocus = null;
    if (target && target.isConnected && typeof target.focus === 'function') target.focus();
    if (scroll && (window.scrollX !== scroll.x || window.scrollY !== scroll.y)) {
      window.scrollTo(scroll.x, scroll.y);
    }
  }

  // 按钮 / 方向键：新图从切换方向滑入，舞台保持原位。
  function stepGallery(delta) {
    if (!gallery.isOpen) return;
    const moved = gallery.go(delta);
    syncGalleryChrome();
    if (!moved.moved) {
      bumpEdge(moved.edge);
      return;
    }
    clearTimeout(lightboxBumpTimer);
    lightboxBumpTimer = 0;
    setStage({ x: 0, y: 0, opacity: 1 });
    paintGalleryImage(delta);
  }

  // 拖动时图片跟手，越拖越淡；松手后按手势结果切换、关闭或回弹。
  function dragOpacity({ offsetX = 0, offsetY = 0 } = {}) {
    if (offsetX) {
      const width = els.lightboxStage.getBoundingClientRect().width || window.innerWidth || 1;
      return Math.max(0.5, 1 - (Math.abs(offsetX) / width) * 0.7);
    }
    if (offsetY > 0) {
      const height = window.innerHeight || 1;
      return Math.max(0.35, 1 - (offsetY / height) * 0.8);
    }
    return 1;
  }

  function endGalleryGesture(result) {
    if (result.action === 'next' || result.action === 'prev') {
      const delta = result.action === 'next' ? 1 : -1;
      const moved = gallery.go(delta);
      syncGalleryChrome();
      if (moved.moved) paintGalleryImage(delta);
      // 舞台从松手的位置弹回中间，新图跟着滑入。
      setStage({ x: 0, y: 0, opacity: 1, animate: true });
      if (!moved.moved) bumpEdge(moved.edge);
      return;
    }
    if (result.action === 'close') {
      closeGallery();
      return;
    }
    setStage({ x: 0, y: 0, opacity: 1, animate: true });
    if (result.edge) bumpEdge(result.edge);
  }

  function finishGalleryPointer(event) {
    if (lightboxPointer == null || (event && event.pointerId !== lightboxPointer)) return;
    const pointerId = lightboxPointer;
    lightboxPointer = null;
    try {
      if (els.lightbox.hasPointerCapture?.(pointerId)) els.lightbox.releasePointerCapture(pointerId);
    } catch {
      // 指针已经释放：忽略。
    }
    const result = gallery.pointerUp();
    if (result.moved) lightboxSuppressClick = true;
    // 被系统中断的触摸（来电、手势返回）一律回弹，不按半截手势切换。
    endGalleryGesture(event?.type === 'pointercancel' ? { action: null, edge: '' } : result);
  }

  function galleryFocusables() {
    return [els.lightboxClose, els.lightboxPrev, els.lightboxNext]
      // 手机上左右按钮被 CSS 藏起来（靠滑动切换），它们不能进 Tab 顺序。
      .filter(element => element && !element.hidden && element.getClientRects().length > 0);
  }

  // 焦点圈在画廊里：Tab / Shift+Tab 不会跑到背后的列表。
  function trapGalleryFocus(event) {
    const list = galleryFocusables();
    if (!list.length) return;
    const current = list.indexOf(document.activeElement);
    if (event.shiftKey) {
      if (current <= 0) {
        event.preventDefault();
        list[list.length - 1].focus();
      }
      return;
    }
    if (current === -1 || current === list.length - 1) {
      event.preventDefault();
      list[0].focus();
    }
  }

  function markThumbBroken(img, broken) {
    const thumb = img.closest?.('.wall-thumb');
    if (!thumb) return;
    thumb.classList.toggle('is-broken', broken);
    // 断图时按钮的读屏文案也要跟着变，不然还念「查看大图」。
    thumb.setAttribute('aria-label', broken ? '图片加载失败，点击重新加载' : (thumb.dataset.wallLabel || '查看大图'));
    const fallback = thumb.querySelector('.wall-thumb-fallback');
    if (fallback) fallback.hidden = !broken;
  }

  // 失败图片点一下就带时间戳重试，不刷新整页。
  function reloadThumbImage(thumb) {
    const img = thumb.querySelector('img');
    const url = imageRetryUrl(thumb.dataset.wallImage);
    if (!img || !url) return;
    markThumbBroken(img, false);
    img.src = url;
  }

  // ---- 事件 ----
  els.list.addEventListener('click', event => {
    const del = event.target.closest('[data-delete-post]');
    if (del) {
      removePost(del.dataset.deletePost);
      return;
    }
    const delReply = event.target.closest('[data-delete-reply]');
    if (delReply) {
      const section = delReply.closest('[data-replies-for]');
      deleteReply(delReply.dataset.deleteReply, section?.dataset.repliesFor);
      return;
    }
    const showAll = event.target.closest('[data-show-replies]');
    if (showAll) {
      showAllReplies(showAll.dataset.showReplies);
      return;
    }
    const earlier = event.target.closest('[data-load-earlier]');
    if (earlier) {
      loadEarlierReplies(earlier.dataset.loadEarlier);
      return;
    }
    const retry = event.target.closest('[data-retry-replies]');
    if (retry) {
      retryReplies(retry.dataset.retryReplies);
      return;
    }
    const collapse = event.target.closest('[data-collapse-replies]');
    if (collapse) {
      collapseReplies(collapse.dataset.collapseReplies);
      return;
    }
    const toggle = event.target.closest('[data-reply-toggle]');
    if (toggle) {
      toggleReplyComposer(toggle.dataset.replyToggle);
      return;
    }
    const cancel = event.target.closest('[data-reply-cancel]');
    if (cancel) {
      closeReplyComposer(cancel.closest('[data-reply-form]')?.dataset.replyForm);
      return;
    }
    const remove = event.target.closest('[data-remove-image]');
    if (remove && remove.closest('[data-reply-thumbs]')) {
      const form = remove.closest('[data-reply-form]');
      removeReplyImage(form?.dataset.replyForm, Number(remove.dataset.removeImage));
      return;
    }
    const thumb = event.target.closest('[data-wall-image]');
    if (thumb) {
      if (thumb.classList.contains('is-broken')) reloadThumbImage(thumb);
      else openGallery(thumb);
    }
  });

  // <img> 的 error/load 不冒泡，用捕获阶段统一维护「失败占位 / 重载成功」。
  els.list.addEventListener('error', event => {
    const img = event.target;
    if (img?.tagName === 'IMG') markThumbBroken(img, true);
  }, true);
  els.list.addEventListener('load', event => {
    const img = event.target;
    if (img?.tagName === 'IMG') markThumbBroken(img, false);
  }, true);

  els.list.addEventListener('change', async event => {
    const input = event.target.closest('[data-reply-file]');
    if (!input) return;
    const form = input.closest('[data-reply-form]');
    const files = Array.from(input.files || []);
    input.value = '';
    await addReplyFiles(form?.dataset.replyForm, files);
  });

  els.list.addEventListener('input', event => {
    const textarea = event.target.closest('[data-reply-text]');
    if (!textarea) return;
    const form = textarea.closest('[data-reply-form]');
    const id = Number(form?.dataset.replyForm);
    const entry = replyEntry(id);
    if (entry) entry.draft.text = textarea.value;
    syncReplyForm(id);
  });

  els.list.addEventListener('submit', event => {
    const form = event.target.closest('[data-reply-form]');
    if (!form) return;
    event.preventDefault();
    publishReply(Number(form.dataset.replyForm));
  });

  // 底部状态区是动态渲染的，点击统一走委托。
  els.footer.addEventListener('click', event => {
    if (event.target.closest('[data-wall-more]')) feed.loadMore();
    else if (event.target.closest('[data-wall-retry]')) feed.retry();
  });

  els.thumbs.addEventListener('click', event => {
    const remove = event.target.closest('[data-remove-image]');
    if (remove) {
      const index = Number(remove.dataset.removeImage);
      state.pending.splice(index, 1);
      renderPending();
      syncPublishState();
      return;
    }
    // 编辑器里已上传的图同样能点开大图，按这一组左右切换。
    const preview = event.target.closest('[data-wall-image]');
    if (preview) openGallery(preview);
  });

  els.text.addEventListener('input', syncPublishState);
  els.publish.addEventListener('click', publish);
  els.imageInput.addEventListener('change', async () => {
    const files = Array.from(els.imageInput.files || []);
    els.imageInput.value = '';
    await addFiles(files);
  });

  els.nameButton.addEventListener('click', openNameDialog);
  els.nameForm.addEventListener('submit', event => {
    event.preventDefault();
    commitName(els.nameInput.value);
  });
  els.nameAnon.addEventListener('click', () => commitName(''));
  els.nameCancel.addEventListener('click', () => {
    if (state.name === null) commitName('');
    else closeNameDialog();
  });
  els.nameDialog.addEventListener('click', event => {
    if (event.target === els.nameDialog) {
      if (state.name === null) commitName('');
      else closeNameDialog();
    }
  });
  // 画廊的指针手势：跟手拖动、松手切换/关闭/回弹；touch-action: none 保证不滚动背景。
  els.lightbox.addEventListener('pointerdown', event => {
    if (!gallery.isOpen) return;
    if (event.button) return;
    if (event.target.closest?.('button')) return;
    lightboxSuppressClick = false;
    lightboxPointer = event.pointerId;
    gallery.pointerDown({ x: event.clientX, y: event.clientY, id: event.pointerId });
    els.lightboxStage.classList.remove('is-settling');
    try {
      els.lightbox.setPointerCapture(event.pointerId);
    } catch {
      // 没有指针捕获时后续 move 仍会冒泡到这里，只是拖出窗口会断。
    }
  });
  els.lightbox.addEventListener('pointermove', event => {
    if (lightboxPointer == null || event.pointerId !== lightboxPointer) return;
    const move = gallery.pointerMove({ x: event.clientX, y: event.clientY });
    if (!move.axis) return;
    if (event.cancelable) event.preventDefault();
    setStage({ x: move.offsetX, y: move.offsetY, opacity: dragOpacity(move) });
  });
  els.lightbox.addEventListener('pointerup', finishGalleryPointer);
  els.lightbox.addEventListener('pointercancel', finishGalleryPointer);

  els.lightbox.addEventListener('click', event => {
    if (!gallery.isOpen) return;
    if (lightboxSuppressClick) {
      lightboxSuppressClick = false;
      return;
    }
    // 点背景（黑色区域）关闭；点图片本身不关。
    if (event.target === els.lightbox || event.target === els.lightboxStage) closeGallery();
  });
  els.lightboxClose.addEventListener('click', closeGallery);
  els.lightboxPrev.addEventListener('click', () => stepGallery(-1));
  els.lightboxNext.addEventListener('click', () => stepGallery(1));

  document.addEventListener('keydown', event => {
    // 画廊打开时键盘只服务画廊：←/→ 切换、Esc 关闭、Tab 不跑到背景。
    if (gallery.isOpen) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeGallery();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepGallery(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepGallery(1);
      } else if (event.key === 'Tab') {
        trapGalleryFocus(event);
      }
      return;
    }
    if (event.key !== 'Escape') return;
    if (!els.nameDialog.hidden) {
      if (state.name === null) commitName('');
      else closeNameDialog();
    }
    for (const [id, entry] of state.replies) {
      if (entry.open) {
        closeReplyComposer(id);
        break;
      }
    }
  });

  setNameLabel();
  renderPending();
  syncPublishState();
  promptNameOnce();
  // 首屏先给骨架屏，等 session 与第一页返回后再换成真实列表。
  els.list.innerHTML = renderPostSkeleton(3);
  els.list.setAttribute('aria-busy', 'true');
  syncFeedChrome();

  request('/session').then(async data => {
    const title = data.title || slug;
    els.title.textContent = title;
    document.title = `${title} · 足迹`;
    els.composer.hidden = false;
    state.isAdmin = await detectAdmin();
    return feed.loadFirst();
  }).catch(error => {
    if (error.status === 401) return showGate();
    els.list.innerHTML = '';
    els.list.setAttribute('aria-busy', 'false');
    syncFeedChrome();
    setStatus(error.message || '加载失败，请刷新重试', { error: true });
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startWallPage, { once: true });
  else startWallPage();
}
