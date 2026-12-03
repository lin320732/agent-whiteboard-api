// 「图墙 · 足迹」的纯渲染助手：不碰 DOM，node 单测可直接导入。
// 所有用户内容（昵称、正文、文件名）都经过 escapeHtml；图片地址只接受同源能力地址
// （/api/files/...）或 https 资源，绝不把任意字符串塞进 src/href。

export const WALL_MAX_TEXT = 2000;
export const WALL_MAX_NAME = 20;
export const WALL_MAX_IMAGES = 9;
export const WALL_MAX_ATTACHMENTS = 6;
export const WALL_MAX_LINK_TITLE = 120;
export const WALL_RECENT_REPLIES = 3;

// 附件图标用纯文本标签，不引外部图标库；与服务端白名单一一对应。
const ATTACHMENT_BADGES = [
  [/^video\//, '视频'],
  [/^application\/pdf$/, 'PDF'],
  [/wordprocessingml/, 'DOCX'],
  [/spreadsheetml/, 'XLSX'],
  [/presentationml/, 'PPTX'],
  [/^application\/zip$/, 'ZIP'],
  [/^text\/markdown$/, 'MD'],
  [/^text\/csv$/, 'CSV'],
  [/^text\//, 'TXT'],
];

// 与后端白名单一致：类型与扩展名成对给出，减少用户选到必被拒的文件。
export const ATTACHMENT_ACCEPT = [
  '.mp4', '.mov', '.pdf', '.docx', '.xlsx', '.pptx', '.zip', '.txt', '.md', '.markdown', '.csv',
  'video/mp4', 'video/quicktime', 'application/pdf', 'application/zip', 'text/plain', 'text/markdown', 'text/csv',
].join(',');

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ESCAPES[char]);
}

export function displayName(name) {
  const trimmed = String(name ?? '').trim();
  return trimmed || '匿名';
}

// 白板 Agent 令牌发布的内容带 agent_principal_id：显示「助手 · 账号名」。
// 图墙钥匙（wak_）仍保持原来的「名字 + 助手徽标」，两种身份在页面上一眼可区分。
export function authorLabel(author) {
  const name = displayName(author?.name);
  return author?.author_kind === 'agent' && Number(author?.agent_principal_id) > 0
    ? `助手 · ${name}`
    : name;
}

// 只放行 /api/files/f_... 的相对地址与 https 绝对地址；其余（javascript:、data:、//host）一律丢弃。
export function safeImageUrl(raw) {
  const value = String(raw ?? '').trim();
  if (/^\/api\/files\/[A-Za-z0-9_./%?=&+~-]+$/.test(value) && !value.includes('//')) return value;
  if (/^https:\/\/[^\s"'<>]+$/i.test(value)) return value;
  return '';
}

// 附件与链接：只放行同源能力地址（/api/files/f_...，可带 download=1）与 https 绝对地址。
export function safeAttachmentUrl(raw) {
  const value = String(raw ?? '').trim();
  if (/^\/api\/files\/f_[A-Za-z0-9_-]{16,}\/[A-Za-z0-9!*'()_.~%-]+(?:\?download=1)?$/.test(value)) return value;
  if (/^https:\/\/[^\s"'<>]+$/i.test(value)) return value;
  return '';
}

// 链接卡片按需求只允许 http/https（服务端已校验，渲染层再兜一层）。
export function safeLinkUrl(raw) {
  const value = String(raw ?? '').trim();
  return /^https?:\/\/[^\s"'<>]+$/i.test(value) ? value : '';
}

export function attachmentDownloadUrl(attachment) {
  const direct = safeAttachmentUrl(attachment?.download_url);
  if (direct) return direct;
  const inline = safeAttachmentUrl(attachment?.url);
  if (!inline) return '';
  const separator = inline.includes('?') ? '&' : '?';
  return inline.startsWith('/api/files/') ? `${inline}${separator}download=1` : inline;
}

export function attachmentBadge(contentType) {
  const mime = String(contentType || '').toLowerCase().split(';')[0].trim();
  const found = ATTACHMENT_BADGES.find(([pattern]) => pattern.test(mime));
  return found ? found[1] : '文件';
}

export function attachmentCategory(attachment) {
  if (attachment?.kind === 'link') return 'link';
  const mime = String(attachment?.content_type || '').toLowerCase().split(';')[0].trim();
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'text/plain' || mime === 'text/markdown' || mime === 'text/csv') return 'text';
  return 'file';
}

export function linkDomain(url) {
  const safe = safeLinkUrl(url);
  if (!safe) return '';
  try {
    return new URL(safe).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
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

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// 编辑器缩略图（发帖与回复共用）右下角的状态文案。
export function editorImageLabel(item) {
  if (item?.uploading) return '上传中…';
  if (item?.error) return '上传失败';
  return formatBytes(item?.size);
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

// 图片加载失败时挂在缩略图上的占位：不打断九宫格高度，点整块即可重新加载。
// 失败状态由 wall.js 的 error 捕获加上 is-broken；占位默认 hidden，避免首屏闪烁。
function renderThumbFallback() {
  return '<span class="wall-thumb-fallback" hidden>'
    + '<span class="wall-thumb-fallback-text">图片加载失败</span>'
    + '<span class="wall-thumb-reload">重新加载</span>'
    + '</span>';
}

function renderImages(images) {
  const safe = (Array.isArray(images) ? images : [])
    .map(image => ({ url: safeImageUrl(image?.url), filename: String(image?.filename ?? '') }))
    .filter(image => image.url);
  if (!safe.length) return '';
  const items = safe.map((image, index) => {
    const label = `查看第 ${index + 1} 张大图`;
    return `<button type="button" class="wall-thumb" data-wall-image="${escapeHtml(image.url)}" data-wall-image-name="${escapeHtml(image.filename)}" data-wall-label="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">`
      + `<img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.filename || '图片')}" loading="lazy" decoding="async">`
      + renderThumbFallback()
      + '</button>';
  }).join('');
  // data-wall-group：这一格的图属于同一条帖子/回复，大图画廊按组左右切换。
  return `<div class="${imageGridClass(safe.length)}" data-wall-group>${items}</div>`;
}

// 重新加载失败图片时用的地址：只接受安全地址，加一个时间戳绕开失败缓存。
export function imageRetryUrl(raw, stamp = Date.now()) {
  const url = safeImageUrl(raw);
  if (!url) return '';
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}retry=${encodeURIComponent(String(stamp))}`;
}

// 编辑器缩略图：列数与帖子同一套（见 editorGridClass），1 张时按大图预览。
// 不做 blob: 本地预览：Board 的 CSP 只放行 'self'、data: 与 https:；
// 上传成功后直接用 /api/files 的能力地址当缩略图。
// 已上传的图外面套一个按钮：编辑器和帖子一样能点开大图画廊（同一组左右切换）。
export function renderEditorThumbs(pending, labelFor = () => '') {
  return (Array.isArray(pending) ? pending : []).map((item, index) => {
    const thumb = safeImageUrl(item?.url);
    const label = `查看第 ${index + 1} 张大图`;
    // 已上传的图套一层按钮，和帖子里的缩略图共用 data-wall-image / data-wall-label。
    const preview = thumb
      ? `<button type="button" class="wall-editor-image" data-wall-image="${escapeHtml(thumb)}" data-wall-image-name="${escapeHtml(item?.filename ?? item?.name ?? '')}" data-wall-label="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">`
        + `<img src="${thumb}" alt=""${item?.uploading ? ' class="wall-thumb-loading"' : ''}></button>`
      : '<span class="wall-thumb-placeholder" aria-hidden="true"></span>';
    return `<div class="wall-editor-thumb${item?.error ? ' is-error' : ''}">`
      + `${preview}<span class="wall-thumb-state">${escapeHtml(labelFor(item, index))}</span>`
      + `<button type="button" class="wall-thumb-remove" data-remove-image="${index}" aria-label="移除这张图片">×</button>`
      + '</div>';
  }).join('');
}

// ---- 附件渲染：视频内联播放（Range 拖动），文件显示为可下载条目，文本可展开看正文 ----
function renderAttachmentFile(attachment) {
  const url = safeAttachmentUrl(attachment?.url);
  // 没有可用的同源地址就不渲染这一条：宁可少一条，也不留一个点不开的条目或任意外链。
  if (!url) return '';
  const name = String(attachment?.filename ?? '文件');
  const badge = attachmentBadge(attachment?.content_type);
  const category = attachmentCategory(attachment);
  if (category === 'video') {
    return `<figure class="wall-attachment wall-attachment-video">`
      + `<video controls preload="metadata" playsinline src="${escapeHtml(url)}"></video>`
      + '<figcaption class="wall-attachment-meta">'
      + `<span class="wall-attachment-icon">${escapeHtml(badge)}</span>`
      + `<span class="wall-attachment-name">${escapeHtml(name)}</span>`
      + `<span class="wall-attachment-size">${escapeHtml(formatBytes(attachment?.size))}</span>`
      + '</figcaption>'
      + '</figure>';
  }
  const download = attachmentDownloadUrl(attachment);
  const downloadLink = download
    ? `<a class="wall-attachment-download" href="${escapeHtml(download)}" download rel="noopener noreferrer" aria-label="下载 ${escapeHtml(name)}">下载</a>`
    : '';
  // 文本类才提供「查看」：点开由 wall.js 取 ?format=json 的正文，截前 2000 字内联显示。
  const preview = category === 'text' && url
    ? `<button type="button" class="wall-attachment-preview" data-attachment-preview="${escapeHtml(url)}" data-attachment-name="${escapeHtml(name)}" aria-expanded="false">查看</button>`
    : '';
  const text = category === 'text'
    ? '<pre class="wall-attachment-text" data-attachment-text hidden></pre>'
    : '';
  return `<div class="wall-attachment wall-attachment-file">`
    + `<span class="wall-attachment-icon" aria-hidden="true">${escapeHtml(badge)}</span>`
    + '<span class="wall-attachment-meta">'
    + `<span class="wall-attachment-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>`
    + `<span class="wall-attachment-size">${escapeHtml(formatBytes(attachment?.size))}</span>`
    + '</span>'
    + preview
    + downloadLink
    + '</div>'
    + text;
}

function renderAttachmentLink(attachment) {
  const url = safeLinkUrl(attachment?.url);
  if (!url) return '';
  const domain = String(attachment?.domain ?? '') || linkDomain(url);
  const rawTitle = String(attachment?.title ?? '').trim();
  // 没填标题时只显示域名，避免「域名 / 域名」重复两行。
  const title = rawTitle || domain || url;
  return `<a class="wall-link-card" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">`
    + '<span class="wall-link-text">'
    + `<span class="wall-link-title">${escapeHtml(title)}</span>`
    + (rawTitle && domain ? `<span class="wall-link-domain">${escapeHtml(domain)}</span>` : '')
    + '</span>'
    + '</a>';
}

// 每条帖子/回复的附件：保持服务端顺序，坏地址直接丢弃，不把任意字符串塞进 src/href。
export function renderAttachments(attachments) {
  const list = (Array.isArray(attachments) ? attachments : []).map(attachment => (
    attachment?.kind === 'link' ? renderAttachmentLink(attachment) : renderAttachmentFile(attachment)
  )).filter(Boolean);
  if (!list.length) return '';
  return `<div class="wall-attachments">${list.join('')}</div>`;
}

// 编辑器里的附件：名字 + 大小 + 图标 + 移除；链接显示成卡片（标题 + 域名）。
export function renderEditorAttachments({ files = [], link = null } = {}) {
  const rows = (Array.isArray(files) ? files : []).map((item, index) => {
    const state = item?.uploading ? '上传中…' : item?.error ? '上传失败' : formatBytes(item?.size);
    const badge = attachmentBadge(item?.content_type);
    return '<div class="wall-attachment wall-attachment-file is-editable">'
      + `<span class="wall-attachment-icon" aria-hidden="true">${escapeHtml(badge)}</span>`
      + '<span class="wall-attachment-meta">'
      + `<span class="wall-attachment-name" title="${escapeHtml(item?.name ?? item?.filename ?? '附件')}">${escapeHtml(item?.name ?? item?.filename ?? '附件')}</span>`
      + `<span class="wall-attachment-size">${escapeHtml(state || '')}</span>`
      + '</span>'
      + `<button type="button" class="wall-attachment-remove" data-remove-attachment="${index}" aria-label="移除附件 ${escapeHtml(item?.name ?? item?.filename ?? '')}">×</button>`
      + '</div>';
  });
  if (link && safeLinkUrl(link.url)) {
    const domain = linkDomain(link.url);
    const title = String(link.title || '').trim();
    rows.push('<div class="wall-link-card is-editable">'
      + '<span class="wall-link-text">'
      + `<span class="wall-link-title">${escapeHtml(title || domain)}</span>`
      + (title && domain ? `<span class="wall-link-domain">${escapeHtml(domain)}</span>` : '')
      + '</span>'
      + '<button type="button" class="wall-attachment-remove" data-remove-link aria-label="移除链接卡片">×</button>'
      + '</div>');
  }
  return rows.join('');
}

// 谁能删：帖子自带的 can_delete（服务端按作者令牌或管理员会话判断）、本机存着的作者令牌，
// 或者页面通过 /api/me 确认的管理员身份。最终仍由服务端校验。
export function canDeletePost(post, { isAdmin = false, hasToken = false } = {}) {
  return Boolean(post?.can_delete) || Boolean(hasToken) || Boolean(isAdmin);
}

export function renderPost(post, {
  now = Date.now(),
  canDelete = false,
  canDeleteReply = () => false,
  replyUi = {},
} = {}) {
  const id = Number(post?.id) || 0;
  const name = authorLabel(post);
  const text = String(post?.text ?? '');
  const initial = Array.from(name)[0] || '匿';
  const deleteButton = canDelete
    ? `<button type="button" class="wall-delete" data-delete-post="${id}" aria-label="删除这条帖子">删除</button>`
    : '';
  const agentBadge = post?.author_kind === 'agent' && !(Number(post?.agent_principal_id) > 0)
    ? '<span class="wall-agent-badge">助手</span>'
    : '';
  const replies = renderReplySection(post, {
    replies: Array.isArray(post?.replies) ? post.replies : [],
    replyCount: Number(post?.reply_count) || 0,
    ...replyUi,
    now,
    canDeleteReply,
  });
  return `<article class="wall-post" data-post-id="${id}">`
    + '<header class="wall-post-head">'
    + `<span class="wall-avatar" aria-hidden="true">${escapeHtml(initial)}</span>`
    + '<div class="wall-post-meta">'
    + `<span class="wall-post-name">${escapeHtml(name)}${agentBadge}</span>`
    + `<time class="wall-post-time" datetime="${escapeHtml(post?.created_at ?? '')}">${escapeHtml(relativeTime(post?.created_at, now))}</time>`
    + '</div>'
    + deleteButton
    + '</header>'
    + (text ? `<p class="wall-post-text">${escapeHtml(text)}</p>` : '')
    + renderImages(post?.images)
    + renderAttachments(post?.attachments)
    + replies
    + '</article>';
}

// 一条回复：昵称、相对时间、正文、与主帖同一套九宫格图片，以及（有权限时的）删除。
export function renderReply(reply, { now = Date.now(), canDelete = false } = {}) {
  const id = Number(reply?.id) || 0;
  const name = authorLabel(reply);
  const text = String(reply?.text ?? '');
  const deleteButton = canDelete
    ? `<button type="button" class="wall-delete wall-reply-delete" data-delete-reply="${id}" aria-label="删除这条回复">删除</button>`
    : '';
  const agentBadge = reply?.author_kind === 'agent' && !(Number(reply?.agent_principal_id) > 0)
    ? '<span class="wall-agent-badge">助手</span>'
    : '';
  return `<div class="wall-reply" data-reply-id="${id}">`
    + '<header class="wall-reply-head">'
    + `<span class="wall-reply-name">${escapeHtml(name)}${agentBadge}</span>`
    + `<time class="wall-reply-time" datetime="${escapeHtml(reply?.created_at ?? '')}">${escapeHtml(relativeTime(reply?.created_at, now))}</time>`
    + deleteButton
    + '</header>'
    + (text ? `<p class="wall-post-text wall-reply-text">${escapeHtml(text)}</p>` : '')
    + renderImages(reply?.images)
    + renderAttachments(reply?.attachments)
    + '</div>';
}

export function renderReplyList(replies, options = {}) {
  return (Array.isArray(replies) ? replies : []).map(reply => renderReply(reply, options)).join('');
}

// 链接卡片输入：地址必填、标题可选。发帖与回复共用同一套 DOM 结构与 data 属性。
export function renderLinkForm(scope, { open = false } = {}) {
  const id = String(scope);
  return `<div class="wall-link-form" data-link-form="${escapeHtml(id)}"${open ? '' : ' hidden'}>`
    + `<label class="sr-only" for="wallLinkUrl-${escapeHtml(id)}">链接地址</label>`
    + `<input id="wallLinkUrl-${escapeHtml(id)}" class="wall-textarea wall-link-input" type="url" inputmode="url" data-link-url placeholder="https://…" maxlength="2048" autocomplete="off" spellcheck="false">`
    + `<label class="sr-only" for="wallLinkTitle-${escapeHtml(id)}">链接标题（可选）</label>`
    + `<input id="wallLinkTitle-${escapeHtml(id)}" class="wall-textarea wall-link-input" type="text" data-link-title placeholder="标题（可选，最多 ${WALL_MAX_LINK_TITLE} 字）" maxlength="${WALL_MAX_LINK_TITLE}">`
    + '<div class="wall-link-form-actions">'
    + '<button type="button" class="wall-ghost" data-link-cancel>取消</button>'
    + '<button type="button" class="wall-primary" data-link-save>添加链接</button>'
    + '</div>'
    + '<p class="wall-error" data-link-error role="alert" hidden></p>'
    + '</div>';
}

// 就地回复输入框：文字 + 最多 9 张图 + 附件（文件 / 链接卡片），复用发帖那套缩略图与九宫格列数。
export function renderReplyForm(postId, draft = {}) {
  const id = Number(postId) || 0;
  const text = String(draft?.text ?? '');
  const pending = Array.isArray(draft?.pending) ? draft.pending : [];
  const files = Array.isArray(draft?.files) ? draft.files : [];
  const link = draft?.link && safeLinkUrl(draft.link.url) ? draft.link : null;
  const full = pending.length >= WALL_MAX_IMAGES;
  const attachmentsFull = files.length + (link ? 1 : 0) >= WALL_MAX_ATTACHMENTS;
  const error = String(draft?.error ?? '');
  const thumbs = renderEditorThumbs(pending, editorImageLabel);
  const attachmentRows = renderEditorAttachments({ files, link });
  const hasImage = pending.some(item => item?.id && !item.uploading && !item.error);
  const hasFile = files.some(item => item?.id && !item.uploading && !item.error);
  const empty = !text.trim() && !hasImage && !hasFile && !link;
  return `<form class="wall-reply-form" data-reply-form="${id}" aria-label="回复这条帖子">`
    + `<label class="sr-only" for="wallReplyText-${id}">回复内容</label>`
    + `<textarea id="wallReplyText-${id}" class="wall-textarea wall-reply-textarea" data-reply-text rows="2" maxlength="${WALL_MAX_TEXT}" placeholder="写下回复…">${escapeHtml(text)}</textarea>`
    + `<div class="${editorGridClass(pending.length)} wall-reply-thumbs" data-wall-group data-reply-thumbs${pending.length ? '' : ' hidden'}>${thumbs}</div>`
    + `<div class="wall-editor-attachments" data-reply-files${attachmentRows ? '' : ' hidden'}>${attachmentRows}</div>`
    + renderLinkForm(id, { open: Boolean(draft?.linkOpen) })
    + '<div class="wall-composer-actions">'
    + `<label class="wall-attach${full ? ' is-disabled' : ''}" data-reply-attach>`
    + `<input type="file" data-reply-file accept="image/jpeg,image/png,image/webp,image/heic,image/heif" multiple hidden${full ? ' disabled' : ''}>`
    + `<span data-reply-attach-label>${full ? `已选 ${WALL_MAX_IMAGES} 张` : '添加图片'}</span>`
    + '</label>'
    + `<label class="wall-attach${attachmentsFull ? ' is-disabled' : ''}" data-reply-attach-file>`
    + `<input type="file" data-reply-file-attachment accept="${ATTACHMENT_ACCEPT}" multiple hidden${attachmentsFull ? ' disabled' : ''}>`
    + '<span>添加附件</span>'
    + '</label>'
    + '<button type="button" class="wall-ghost" data-reply-link>添加链接</button>'
    + `<span class="wall-count" data-reply-count>${Array.from(text).length} / ${WALL_MAX_TEXT}</span>`
    + '<button type="button" class="wall-ghost" data-reply-cancel>取消</button>'
    + `<button type="submit" class="wall-primary" data-reply-publish${draft?.busy || draft?.uploading > 0 || empty ? ' disabled' : ''}>${draft?.busy ? '发布中…' : '发布'}</button>`
    + '</div>'
    + `<p class="wall-error" role="alert" data-reply-error${error ? '' : ' hidden'}>${escapeHtml(error)}</p>`
    + '</form>';
}

// 主帖下方的回复区：默认显示最近 3 条；点击「查看全部 N 条回复」展开，
// 展开后用 nextBefore 继续加载更早的回复（滚动到底部自动续页，按钮兜底）。
// 展开后失败保留已加载内容，只把翻页按钮换成「加载失败，点此重试」。
export function renderReplySection(post, {
  replies = [],
  replyCount = 0,
  expanded = false,
  nextBefore = null,
  loading = false,
  open = false,
  error = '',
  draft = {},
  now = Date.now(),
  canDeleteReply = () => false,
} = {}) {
  const id = Number(post?.id) || 0;
  const known = Array.isArray(replies) ? replies : [];
  const total = Math.max(Number(replyCount) || 0, known.length);
  const visible = expanded ? known : known.slice(-WALL_RECENT_REPLIES);
  const hiddenCount = Math.max(0, total - visible.length);
  const failed = Boolean(error) && expanded;

  let more = '';
  if (loading) {
    more = '<button type="button" class="wall-replies-more" disabled>正在加载…</button>';
  } else if (failed) {
    more = `<button type="button" class="wall-replies-more wall-replies-retry" data-retry-replies="${id}">加载失败，点此重试</button>`;
  } else if (expanded) {
    if (nextBefore) more = `<button type="button" class="wall-replies-more" data-load-earlier="${id}">加载更早的回复${hiddenCount > 0 ? `（还有 ${hiddenCount} 条）` : ''}</button>`;
  } else if (hiddenCount > 0) {
    more = `<button type="button" class="wall-replies-more" data-show-replies="${id}">查看全部 ${total} 条回复</button>`;
  }

  const collapsed = expanded
    ? `<button type="button" class="wall-replies-collapse" data-collapse-replies="${id}">收起回复</button>`
    : '';
  const end = expanded && !loading && !error && !nextBefore && visible.length
    ? '<p class="wall-replies-end">没有更早的回复了</p>'
    : '';

  return `<section class="wall-replies" data-replies-for="${id}" aria-label="回复">`
    + (visible.length
      ? `<div class="wall-reply-list" data-reply-list>${visible.map(reply => renderReply(reply, { now, canDelete: canDeleteReply(reply) })).join('')}</div>`
      : '')
    + (error ? `<p class="wall-error wall-replies-error" role="alert">${escapeHtml(error)}</p>` : '')
    + end
    + '<div class="wall-replies-actions">'
    + more
    + collapsed
    + `<button type="button" class="wall-reply-toggle" data-reply-toggle="${id}" aria-expanded="${open ? 'true' : 'false'}">${open ? '收起' : '回复'}</button>`
    + '</div>'
    + (open ? renderReplyForm(id, draft) : '')
    + '</section>';
}

// 删除确认文案：主帖要提示其下回复会一起删除，回复只影响自己。
export function deleteConfirmMessage({ isReply = false, replyCount = 0 } = {}) {
  if (isReply) return '删除这条回复？图片会一起删除，无法恢复。';
  const count = Math.max(0, Number(replyCount) || 0);
  return count > 0
    ? `删除这条帖子？其下 ${count} 条回复也会一起删除，图片一并删除，无法恢复。`
    : '删除这条帖子？其下回复也会一起删除，图片一并删除，无法恢复。';
}

export function renderPosts(posts, options = {}) {
  return (Array.isArray(posts) ? posts : []).map(post => renderPost(post, options)).join('');
}

// 首次进入的骨架屏：纯占位，不带任何用户内容；条数与一页主帖接近但只露 3 条。
export function renderPostSkeleton(count = 3) {
  const one = '<div class="wall-skeleton" aria-hidden="true">'
    + '<div class="wall-skeleton-head"><span class="wall-skeleton-avatar"></span><span class="wall-skeleton-line is-short"></span></div>'
    + '<span class="wall-skeleton-line"></span>'
    + '<span class="wall-skeleton-line is-medium"></span>'
    + '</div>';
  return Array.from({ length: Math.max(1, Number(count) || 1) }, () => one).join('');
}

// 列表底部的加载状态：首屏加载交给骨架屏，这里只负责翻页转圈、失败重试、
// 兜底的「加载更多」按钮和结束态。返回的 HTML 由 wall.js 塞进固定的 footer 容器。
export function feedFooterState({ started = false, loading = false, error = '', hasMore = false, count = 0 } = {}) {
  if (error) return { kind: 'error', label: '加载失败，点此重试' };
  if (loading) return { kind: started ? 'loading' : 'initial', label: '正在加载…' };
  if (!started) return { kind: 'idle', label: '' };
  if (hasMore) return { kind: 'more', label: '加载更多' };
  if (count > 0) return { kind: 'end', label: '没有更多了' };
  return { kind: 'empty', label: '' };
}

export function renderFeedFooter(options = {}) {
  const footer = feedFooterState(options);
  switch (footer.kind) {
    case 'error':
      return `<button type="button" class="wall-retry" data-wall-retry>${footer.label}</button>`;
    case 'loading':
      return `<p class="wall-spinner" role="status"><span class="wall-spinner-dot" aria-hidden="true"></span>${footer.label}</p>`;
    case 'more':
      return `<button type="button" class="wall-more" data-wall-more>${footer.label}</button>`;
    case 'end':
      return `<p class="wall-feed-end">${footer.label}</p>`;
    default:
      return '';
  }
}
