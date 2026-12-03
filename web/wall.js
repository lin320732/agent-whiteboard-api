// 图墙「足迹」页面控制器：移动优先，无框架。
// 昵称与作者删除令牌只存在 localStorage（按 slug 分开），不引入账号体系；
// 登录态与短链密码都不由这里处理——页面能打开就说明 API 侧已放行。
import {
  WALL_MAX_IMAGES,
  WALL_MAX_TEXT,
  WALL_RECENT_REPLIES,
  canDeletePost,
  clampText,
  deleteConfirmMessage,
  displayName,
  editorGridClass,
  editorImageLabel,
  formatBytes,
  normalizeNickname,
  planImageSelection,
  renderEditorThumbs,
  renderPost,
  renderReplySection,
  safeImageUrl,
} from './wall-view.js';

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
    more: node('wallMore'),
    nameDialog: node('wallNameDialog'),
    nameForm: node('wallNameForm'),
    nameInput: node('wallNameInput'),
    nameAnon: node('wallNameAnon'),
    nameCancel: node('wallNameCancel'),
    lightbox: node('wallLightbox'),
    lightboxImage: node('wallLightboxImage'),
    lightboxClose: node('wallLightboxClose'),
  };
  if (!slug || !els.list) return;

  const state = {
    slug,
    name: loadName(slug),
    tokens: loadTokens(slug),
    isAdmin: false,
    posts: [],
    pending: [],
    nextBefore: null,
    loading: false,
    busy: false,
    // 按主帖 id 保存回复区的界面状态（展开、分页游标、就地回复草稿），重绘列表时不丢。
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

  function replyUiFor(post) {
    const id = Number(post?.id) || 0;
    let ui = state.replies.get(id);
    if (!ui) {
      const preview = Array.isArray(post?.replies) ? post.replies : [];
      ui = {
        replies: preview,
        replyCount: Math.max(Number(post?.reply_count) || 0, preview.length),
        expanded: false,
        loading: false,
        nextBefore: null,
        open: false,
        error: '',
        draft: { text: '', pending: [], uploading: 0, busy: false, error: '' },
      };
      state.replies.set(id, ui);
    }
    return ui;
  }

  function renderList() {
    if (!els.gate.hidden) return;
    els.list.innerHTML = state.posts
      .map(post => renderPost(post, {
        canDelete: canDelete(post),
        canDeleteReply: reply => canDelete(reply),
        replyUi: replyUiFor(post),
      }))
      .join('');
    els.empty.hidden = state.posts.length > 0;
    els.more.hidden = !state.nextBefore || state.loading;
  }

  function renderReplySectionFor(postId) {
    const id = Number(postId);
    const post = state.posts.find(item => Number(item.id) === id);
    const section = els.list.querySelector(`[data-replies-for="${id}"]`);
    if (!post || !section) return;
    section.outerHTML = renderReplySection(post, {
      ...replyUiFor(post),
      canDeleteReply: reply => canDelete(reply),
    });
  }

  function prependPost(post) {
    state.posts = [post, ...state.posts.filter(item => item.id !== post.id)];
    renderList();
  }

  async function loadPosts({ append = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    setStatus(append ? '正在加载更多…' : '正在加载…');
    els.more.disabled = true;
    try {
      const query = append && state.nextBefore ? `?before=${encodeURIComponent(state.nextBefore)}` : '';
      const data = await request(`/posts${query}`);
      state.posts = append ? [...state.posts, ...(data.posts || [])] : (data.posts || []);
      state.nextBefore = data.next_before ?? null;
      setStatus('');
    } catch (error) {
      if (error.status === 401) return showGate();
      setStatus(error.message, { error: true });
    } finally {
      state.loading = false;
      els.more.disabled = false;
      renderList();
    }
  }

  function showGate() {
    els.gate.hidden = false;
    els.composer.hidden = true;
    els.nameDialog.hidden = true;
    els.list.innerHTML = '';
    els.empty.hidden = true;
    els.more.hidden = true;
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
      prependPost(data.post);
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
  // 同一秒写入的多条回复按 id 兜底排序，服务端分页与本地插入都保持时间正序。
  function mergeReplies(current, incoming) {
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

  function replyFormFor(postId) {
    return els.list.querySelector(`[data-reply-form="${Number(postId)}"]`);
  }

  function syncReplyForm(postId) {
    const id = Number(postId);
    const ui = state.replies.get(id);
    const form = replyFormFor(id);
    if (!ui || !form) return;
    const count = form.querySelector('[data-reply-count]');
    const publish = form.querySelector('[data-reply-publish]');
    const input = form.querySelector('[data-reply-file]');
    const attach = form.querySelector('[data-reply-attach]');
    const label = form.querySelector('[data-reply-attach-label]');
    const error = form.querySelector('[data-reply-error]');
    const full = ui.draft.pending.length >= WALL_MAX_IMAGES;
    const hasImage = ui.draft.pending.some(item => item.id && !item.uploading && !item.error);
    if (count) count.textContent = `${Array.from(ui.draft.text || '').length} / ${WALL_MAX_TEXT}`;
    if (publish) {
      publish.disabled = ui.draft.busy || ui.draft.uploading > 0 || (!String(ui.draft.text || '').trim() && !hasImage);
      publish.textContent = ui.draft.busy ? '发布中…' : '发布';
    }
    if (input) input.disabled = full;
    if (attach) attach.classList.toggle('is-disabled', full);
    if (label) label.textContent = full ? `已选 ${WALL_MAX_IMAGES} 张` : '添加图片';
    if (error) {
      error.textContent = ui.draft.error || '';
      error.hidden = !ui.draft.error;
    }
  }

  function renderReplyThumbs(postId) {
    const id = Number(postId);
    const ui = state.replies.get(id);
    const thumbs = replyFormFor(id)?.querySelector('[data-reply-thumbs]');
    if (!ui || !thumbs) return;
    thumbs.hidden = ui.draft.pending.length === 0;
    thumbs.className = `${editorGridClass(ui.draft.pending.length)} wall-reply-thumbs`;
    thumbs.innerHTML = renderEditorThumbs(ui.draft.pending, editorImageLabel);
  }

  async function addReplyFiles(postId, files) {
    const id = Number(postId);
    const ui = state.replies.get(id);
    const list = Array.from(files || []);
    if (!ui || !list.length) return;
    const plan = planImageSelection(ui.draft.pending.length, list.length);
    if (plan.message) ui.draft.error = plan.message;
    for (const file of list.slice(0, plan.accepted)) {
      const type = String(file.type || '').toLowerCase();
      if (type && !IMAGE_TYPES.includes(type)) {
        ui.draft.error = '只支持 JPEG、PNG、WebP、HEIC 图片';
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        ui.draft.error = `图片不能超过 10 MB（${file.name || '这张图'} 是 ${formatBytes(file.size)}）`;
        continue;
      }
      const item = { uploading: true, name: file.name, size: file.size, id: '', url: '', error: false };
      ui.draft.pending.push(item);
      ui.draft.uploading += 1;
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
        ui.draft.pending = ui.draft.pending.filter(entry => entry !== item);
        ui.draft.error = error.status === 429
          ? '图片上传太频繁，请过一会儿再试'
          : (error.message || '图片上传失败');
      } finally {
        item.uploading = false;
        ui.draft.uploading = Math.max(0, ui.draft.uploading - 1);
        renderReplyThumbs(id);
        syncReplyForm(id);
      }
    }
  }

  function removeReplyImage(postId, index) {
    const id = Number(postId);
    const ui = state.replies.get(id);
    if (!ui) return;
    ui.draft.pending.splice(index, 1);
    ui.draft.error = '';
    renderReplyThumbs(id);
    syncReplyForm(id);
  }

  function toggleReplyComposer(postId) {
    const id = Number(postId);
    const post = state.posts.find(item => Number(item.id) === id);
    if (!post) return;
    const ui = replyUiFor(post);
    const open = !ui.open;
    // 同时只展开一个回复框，避免多个草稿抢焦点。
    for (const [otherId, other] of state.replies) {
      if (otherId !== id && other.open) {
        other.open = false;
        renderReplySectionFor(otherId);
      }
    }
    ui.open = open;
    ui.draft.error = '';
    renderReplySectionFor(id);
    if (open) replyFormFor(id)?.querySelector('[data-reply-text]')?.focus();
  }

  function closeReplyComposer(postId) {
    const id = Number(postId);
    const ui = state.replies.get(id);
    if (!ui) return;
    ui.open = false;
    ui.draft.error = '';
    renderReplySectionFor(id);
  }

  async function publishReply(postId) {
    const id = Number(postId);
    const ui = state.replies.get(id);
    const post = state.posts.find(item => Number(item.id) === id);
    const form = replyFormFor(id);
    if (!ui || !post || !form || ui.draft.busy) return;
    const textarea = form.querySelector('[data-reply-text]');
    ui.draft.text = textarea?.value ?? '';
    const text = clampText(ui.draft.text.trim(), WALL_MAX_TEXT);
    const images = ui.draft.pending.filter(item => item.id && !item.uploading && !item.error);
    if (!text && !images.length) {
      ui.draft.error = '写点什么或加一张图再发布';
      syncReplyForm(id);
      return;
    }
    ui.draft.busy = true;
    ui.draft.error = '';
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
      const reply = data.post;
      ui.replyCount += 1;
      ui.replies = ui.expanded
        ? mergeReplies(ui.replies, [reply])
        : mergeReplies(ui.replies, [reply]).slice(-WALL_RECENT_REPLIES);
      ui.open = false;
      ui.draft = { text: '', pending: [], uploading: 0, busy: false, error: '' };
      post.reply_count = ui.replyCount;
      post.replies = ui.replies.slice(-WALL_RECENT_REPLIES);
      renderReplySectionFor(id);
    } catch (error) {
      if (error.status === 401) return showGate();
      ui.draft.error = error.message || '发布失败，请重试';
      syncReplyForm(id);
    } finally {
      ui.draft.busy = false;
      syncReplyForm(id);
    }
  }

  async function showAllReplies(postId) {
    const id = Number(postId);
    const post = state.posts.find(item => Number(item.id) === id);
    if (!post) return;
    const ui = replyUiFor(post);
    if (ui.loading) return;
    ui.expanded = true;
    ui.loading = true;
    ui.error = '';
    renderReplySectionFor(id);
    try {
      const data = await request(`/posts/${id}/replies`);
      ui.replies = mergeReplies(ui.replies, data.replies);
      ui.replyCount = Math.max(Number(data.reply_count) || 0, ui.replies.length);
      ui.nextBefore = data.next_before ?? null;
      post.reply_count = ui.replyCount;
      post.replies = ui.replies.slice(-WALL_RECENT_REPLIES);
    } catch (error) {
      if (error.status === 401) return showGate();
      ui.expanded = false;
      ui.error = error.message || '回复加载失败，请重试';
    } finally {
      ui.loading = false;
      renderReplySectionFor(id);
    }
  }

  async function loadEarlierReplies(postId) {
    const id = Number(postId);
    const ui = state.replies.get(id);
    if (!ui || !ui.nextBefore || ui.loading) return;
    ui.loading = true;
    ui.error = '';
    renderReplySectionFor(id);
    try {
      const data = await request(`/posts/${id}/replies?before=${encodeURIComponent(ui.nextBefore)}`);
      ui.replies = mergeReplies(data.replies, ui.replies);
      ui.replyCount = Math.max(Number(data.reply_count) || 0, ui.replies.length);
      ui.nextBefore = data.next_before ?? null;
    } catch (error) {
      if (error.status === 401) return showGate();
      ui.error = error.message || '回复加载失败，请重试';
    } finally {
      ui.loading = false;
      renderReplySectionFor(id);
    }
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
      const ui = state.replies.get(parentId);
      if (ui) {
        ui.replies = ui.replies.filter(reply => Number(reply.id) !== id);
        ui.replyCount = Math.max(0, ui.replyCount - 1);
        renderReplySectionFor(parentId);
      }
    } catch (error) {
      if (error.status === 401) return showGate();
      setStatus(error.message || '删除失败', { error: true });
    }
  }

  async function removePost(id) {
    const post = state.posts.find(item => Number(item.id) === Number(id));
    const ui = state.replies.get(Number(id));
    const replyCount = ui?.replyCount ?? (Number(post?.reply_count) || 0);
    if (!window.confirm(deleteConfirmMessage({ replyCount }))) return;
    const token = state.tokens[String(id)];
    // 管理员走 /api/wall/posts/:id（Board 在这里转发 wb_session）；作者用一次性 wall_token。
    const adminRoute = state.isAdmin;
    try {
      await requestUrl(adminRoute ? `/api/wall/posts/${id}` : `${base}/posts/${id}`, {
        method: 'DELETE',
        headers: !adminRoute && token ? { 'X-Wall-Token': token } : {},
      });
      state.posts = state.posts.filter(post => Number(post.id) !== Number(id));
      state.replies.delete(Number(id));
      forgetToken(slug, id);
      state.tokens = loadTokens(slug);
      renderList();
    } catch (error) {
      if (error.status === 401) return showGate();
      setStatus(error.message || '删除失败', { error: true });
    }
  }

  function openLightbox(url, name) {
    const safe = safeImageUrl(url);
    if (!safe) return;
    els.lightboxImage.src = safe;
    els.lightboxImage.alt = name || '图片';
    els.lightbox.hidden = false;
    els.lightboxClose.focus();
  }

  function closeLightbox() {
    els.lightbox.hidden = true;
    els.lightboxImage.removeAttribute('src');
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
    if (thumb) openLightbox(thumb.dataset.wallImage, thumb.dataset.wallImageName);
  });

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
    const ui = state.replies.get(id);
    if (ui) ui.draft.text = textarea.value;
    syncReplyForm(id);
  });

  els.list.addEventListener('submit', event => {
    const form = event.target.closest('[data-reply-form]');
    if (!form) return;
    event.preventDefault();
    publishReply(Number(form.dataset.replyForm));
  });

  els.thumbs.addEventListener('click', event => {
    const remove = event.target.closest('[data-remove-image]');
    if (!remove) return;
    const index = Number(remove.dataset.removeImage);
    state.pending.splice(index, 1);
    renderPending();
    syncPublishState();
  });

  els.text.addEventListener('input', syncPublishState);
  els.publish.addEventListener('click', publish);
  els.imageInput.addEventListener('change', async () => {
    const files = Array.from(els.imageInput.files || []);
    els.imageInput.value = '';
    await addFiles(files);
  });
  els.more.addEventListener('click', () => loadPosts({ append: true }));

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
  els.lightbox.addEventListener('click', event => {
    if (event.target === els.lightbox || event.target === els.lightboxClose) closeLightbox();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!els.lightbox.hidden) closeLightbox();
    if (!els.nameDialog.hidden) {
      if (state.name === null) commitName('');
      else closeNameDialog();
    }
    for (const [id, ui] of state.replies) {
      if (ui.open) {
        closeReplyComposer(id);
        break;
      }
    }
  });

  setNameLabel();
  renderPending();
  syncPublishState();
  promptNameOnce();
  setStatus('正在加载…');

  request('/session').then(async data => {
    const title = data.title || slug;
    els.title.textContent = title;
    document.title = `${title} · 足迹`;
    els.composer.hidden = false;
    state.isAdmin = await detectAdmin();
    return loadPosts();
  }).catch(error => {
    if (error.status === 401) return showGate();
    setStatus(error.message || '加载失败，请刷新重试', { error: true });
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startWallPage, { once: true });
  else startWallPage();
}
