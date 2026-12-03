// 「图墙 · 足迹」的纯渲染助手：不碰 DOM，node 单测可直接导入。
// 所有用户内容（昵称、正文、文件名）都经过 escapeHtml；图片地址只接受同源能力地址
// （/api/files/...）或 https 资源，绝不把任意字符串塞进 src/href。

export const WALL_MAX_TEXT = 2000;
export const WALL_MAX_NAME = 20;
export const WALL_MAX_IMAGES = 9;

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ESCAPES[char]);
}

export function displayName(name) {
  const trimmed = String(name ?? '').trim();
  return trimmed || '匿名';
}

// 只放行 /api/files/f_... 的相对地址与 https 绝对地址；其余（javascript:、data:、//host）一律丢弃。
export function safeImageUrl(raw) {
  const value = String(raw ?? '').trim();
  if (/^\/api\/files\/[A-Za-z0-9_./%?=&+~-]+$/.test(value) && !value.includes('//')) return value;
  if (/^https:\/\/[^\s"'<>]+$/i.test(value)) return value;
  return '';
}

export function relativeTime(value, now = Date.now()) {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return '';
  const diff = Math.max(0, now - at);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return new Date(at).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
}

export function clampText(value, max = WALL_MAX_TEXT) {
  return Array.from(String(value ?? '')).slice(0, max).join('');
}

// 昵称：折叠空白、去掉控制字符、按字素截到 20 字；留空保存为空串（显示「匿名」）。
export function normalizeNickname(value, max = WALL_MAX_NAME) {
  return clampText(String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(), max);
}

// 朋友圈式九宫格：1 张大图、2 张两列、3 张一行、4 张 2×2、5–9 张铺满三列。
// 每格在 wall.css 里固定 1:1，因此最后一行的孤图（5、7、8 张）仍保持正方形，不会被拉宽变形。
function imageColumns(count) {
  const total = Math.max(0, Number(count) || 0);
  if (total <= 1) return 1;
  if (total === 2 || total === 4) return 2;
  return 3;
}

export function imageGridClass(count) {
  return `wall-grid wall-grid-${imageColumns(count)}`;
}

// 编辑器预览沿用同一套列数，1 张时也按大图占位，和帖子里的排版保持一致。
export function editorGridClass(count) {
  return `wall-editor-thumbs wall-editor-cols-${imageColumns(count)}`;
}

// 选图时按剩余名额裁剪：超出上限的文件直接不进入编辑器，并给出一句明确提示。
export function planImageSelection(pending, incoming, max = WALL_MAX_IMAGES) {
  const room = Math.max(0, max - Math.max(0, Number(pending) || 0));
  const wanted = Math.max(0, Number(incoming) || 0);
  if (wanted <= room) return { accepted: wanted, message: '' };
  return {
    accepted: room,
    message: room > 0
      ? `每条最多 ${max} 张图片，本次只添加了 ${room} 张`
      : `每条最多 ${max} 张图片`,
  };
}

function renderImages(images) {
  const safe = (Array.isArray(images) ? images : [])
    .map(image => ({ url: safeImageUrl(image?.url), filename: String(image?.filename ?? '') }))
    .filter(image => image.url);
  if (!safe.length) return '';
  const items = safe.map((image, index) => (
    `<button type="button" class="wall-thumb" data-wall-image="${escapeHtml(image.url)}" data-wall-image-name="${escapeHtml(image.filename)}" aria-label="查看第 ${index + 1} 张大图">`
    + `<img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.filename || '图片')}" loading="lazy" decoding="async">`
    + '</button>'
  )).join('');
  return `<div class="${imageGridClass(safe.length)}">${items}</div>`;
}

// 编辑器缩略图：列数与帖子同一套（见 editorGridClass），1 张时按大图预览。
// 不做 blob: 本地预览：Board 的 CSP 只放行 'self'、data: 与 https:；
// 上传成功后直接用 /api/files 的能力地址当缩略图。
export function renderEditorThumbs(pending, labelFor = () => '') {
  return (Array.isArray(pending) ? pending : []).map((item, index) => {
    const thumb = safeImageUrl(item?.url);
    const preview = thumb
      ? `<img src="${thumb}" alt=""${item?.uploading ? ' class="wall-thumb-loading"' : ''}>`
      : '<span class="wall-thumb-placeholder" aria-hidden="true"></span>';
    return `<div class="wall-editor-thumb${item?.error ? ' is-error' : ''}">`
      + `${preview}<span class="wall-thumb-state">${escapeHtml(labelFor(item, index))}</span>`
      + `<button type="button" class="wall-thumb-remove" data-remove-image="${index}" aria-label="移除这张图片">×</button>`
      + '</div>';
  }).join('');
}

// 谁能删：帖子自带的 can_delete（服务端按作者令牌或管理员会话判断）、本机存着的作者令牌，
// 或者页面通过 /api/me 确认的管理员身份。最终仍由服务端校验。
export function canDeletePost(post, { isAdmin = false, hasToken = false } = {}) {
  return Boolean(post?.can_delete) || Boolean(hasToken) || Boolean(isAdmin);
}

export function renderPost(post, { now = Date.now(), canDelete = false } = {}) {
  const id = Number(post?.id) || 0;
  const name = displayName(post?.name);
  const text = String(post?.text ?? '');
  const initial = Array.from(name)[0] || '匿';
  const deleteButton = canDelete
    ? `<button type="button" class="wall-delete" data-delete-post="${id}" aria-label="删除这条帖子">删除</button>`
    : '';
  return `<article class="wall-post" data-post-id="${id}">`
    + '<header class="wall-post-head">'
    + `<span class="wall-avatar" aria-hidden="true">${escapeHtml(initial)}</span>`
    + '<div class="wall-post-meta">'
    + `<span class="wall-post-name">${escapeHtml(name)}</span>`
    + `<time class="wall-post-time" datetime="${escapeHtml(post?.created_at ?? '')}">${escapeHtml(relativeTime(post?.created_at, now))}</time>`
    + '</div>'
    + deleteButton
    + '</header>'
    + (text ? `<p class="wall-post-text">${escapeHtml(text)}</p>` : '')
    + renderImages(post?.images)
    + '</article>';
}

export function renderPosts(posts, options = {}) {
  return (Array.isArray(posts) ? posts : []).map(post => renderPost(post, options)).join('');
}
