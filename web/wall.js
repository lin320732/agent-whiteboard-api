// 图墙「足迹」页面控制器：移动优先，无框架。
// 昵称与作者删除令牌只存在 localStorage（按 slug 分开），不引入账号体系；
// 登录态与短链密码都不由这里处理——页面能打开就说明 API 侧已放行。
import {
  WALL_MAX_IMAGES,
  WALL_MAX_TEXT,
  canDeletePost,
  clampText,
  displayName,
  normalizeNickname,
  planImageSelection,
  renderPost,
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

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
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

  function renderList() {
    if (!els.gate.hidden) return;
    els.list.innerHTML = state.posts
      .map(post => renderPost(post, { canDelete: canDelete(post) }))
      .join('');
    els.empty.hidden = state.posts.length > 0;
    els.more.hidden = !state.nextBefore || state.loading;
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
    els.thumbs.innerHTML = state.pending.map((item, index) => {
      const label = item.uploading ? '上传中…' : item.error ? '上传失败' : formatBytes(item.size);
      // 不做 blob: 本地预览：Board 的 CSP 只放行 'self'、data: 与 https:；
      // 上传成功后直接用 /api/files 的能力地址当缩略图。
      const thumb = safeImageUrl(item.url);
      const preview = thumb
        ? `<img src="${thumb}" alt="" ${item.uploading ? 'class="wall-thumb-loading"' : ''}>`
        : '<span class="wall-thumb-placeholder" aria-hidden="true"></span>';
      return `<div class="wall-editor-thumb${item.error ? ' is-error' : ''}">`
        + `${preview}<span class="wall-thumb-state">${label}</span>`
        + `<button type="button" class="wall-thumb-remove" data-remove-image="${index}" aria-label="移除这张图片">×</button>`
        + '</div>';
    }).join('');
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

  async function removePost(id) {
    if (!window.confirm('删除这条帖子？图片会一起删除，无法恢复。')) return;
    const token = state.tokens[String(id)];
    // 管理员走 /api/wall/posts/:id（Board 在这里转发 wb_session）；作者用一次性 wall_token。
    const adminRoute = state.isAdmin;
    try {
      await requestUrl(adminRoute ? `/api/wall/posts/${id}` : `${base}/posts/${id}`, {
        method: 'DELETE',
        headers: !adminRoute && token ? { 'X-Wall-Token': token } : {},
      });
      state.posts = state.posts.filter(post => post.id !== Number(id));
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
    const thumb = event.target.closest('[data-wall-image]');
    if (thumb) openLightbox(thumb.dataset.wallImage, thumb.dataset.wallImageName);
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
