// R2 档案中心：集中展示网页报告、媒体、PDF、Office、文本与独立托管档案；
// 同时提供全站共用的安全页内预览与文件信息弹层。

const SCOPE_FILTERS = [
  { key: '', label: '全部' },
  { key: 'report', label: '网页报告' },
  { key: 'standalone', label: '独立档案' },
  { key: 'media', label: '媒体图表' },
  { key: 'temp', label: '临时文件' },
];

const SCOPE_LABELS = {
  report: '网页报告',
  standalone: '独立档案',
  media: '媒体图表',
  task: '任务附件',
  temp: '临时文件',
  general: '通用',
};

const FORMAT_OPTIONS = [
  { key: '', label: '全部格式' },
  { key: 'html', label: 'HTML 网页' },
  { key: 'image', label: '图片' },
  { key: 'media', label: '图片与音视频' },
  { key: 'video', label: '视频' },
  { key: 'audio', label: '音频' },
  { key: 'office', label: 'Office 文档' },
  { key: 'doc', label: 'PDF、Office 与文本' },
];

const OFFICE_MIME_LABELS = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PPTX',
};
const YAML_MIMES = ['application/yaml', 'text/yaml', 'text/x-yaml', 'application/x-yaml'];

function fileExtension(filename) {
  const path = String(filename || '').split(/[?#]/)[0];
  return /\.([^./\\]+)$/.exec(path)?.[1].toLowerCase() || '';
}

export function formatBytes(size) {
  const n = Number(size) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function baseMime(contentType = '') {
  return String(contentType || '').split(';')[0].trim().toLowerCase();
}

export function fileCategory(contentType = '', filename = '') {
  const mime = baseMime(contentType);
  const ext = fileExtension(filename);
  if (Object.hasOwn(OFFICE_MIME_LABELS, mime) || ['docx', 'xlsx', 'pptx'].includes(ext)) return 'office';
  if (YAML_MIMES.includes(mime) || ['application/xml', 'text/xml'].includes(mime) || ['tsv', 'yaml', 'yml', 'xml'].includes(ext)) return 'text';
  if (mime === 'text/html' || ext === 'html' || ext === 'htm') return 'html';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'avif'].includes(ext)) return 'image';
  if (mime.startsWith('video/') || ['mp4', 'webm', 'mov'].includes(ext)) return 'video';
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'm4a'].includes(ext)) return 'audio';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (mime.startsWith('text/') || mime === 'application/json' || ['md', 'txt', 'json', 'csv'].includes(ext)) return 'text';
  return 'other';
}

export function fileTypeLabel(contentType = '', filename = '') {
  const cat = fileCategory(contentType, filename);
  const mime = baseMime(contentType);
  const ext = fileExtension(filename);
  if (cat === 'office') return ['docx', 'xlsx', 'pptx'].includes(ext) ? ext.toUpperCase() : OFFICE_MIME_LABELS[mime];
  if (cat === 'html') return 'HTML';
  if (cat === 'image') return '图片';
  if (cat === 'video') return '视频';
  if (cat === 'audio') return '音频';
  if (cat === 'pdf') return 'PDF';
  if (mime === 'text/tab-separated-values' || ext === 'tsv') return 'TSV';
  if (YAML_MIMES.includes(mime) || ['yaml', 'yml'].includes(ext)) return 'YAML';
  if (['application/xml', 'text/xml'].includes(mime) || ext === 'xml') return 'XML';
  if (mime === 'text/markdown' || ext === 'md') return 'Markdown';
  if (mime === 'application/json' || ext === 'json') return 'JSON';
  if (mime === 'text/csv' || ext === 'csv') return 'CSV';
  return cat === 'text' ? '文本' : '文件';
}

export function filePreviewMode(contentType = '', filename = '') {
  const cat = fileCategory(contentType, filename);
  if (['html', 'pdf', 'image', 'video', 'audio'].includes(cat)) return 'browser';
  return cat === 'text' ? 'text' : 'download';
}

export function safeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || ''), location.origin);
    return ['http:', 'https:'].includes(u.protocol) ? u.href : null;
  } catch { return null; }
}

export function downloadFileUrl(rawUrl) {
  if (!rawUrl) return null;
  const safeUrl = safeHttpUrl(rawUrl);
  if (!safeUrl) return null;
  const url = new URL(safeUrl);
  // 仅对白板 R2 capability URL 附加 download=1，避免破坏外部预签名链接查询参数。
  if (!/^\/api\/files\/f_[A-Za-z0-9_-]{16,}(?:\/|$)/.test(url.pathname)) return safeUrl;
  url.searchParams.set('download', '1');
  return url.href;
}

// 从 R2 链接推导同源相对路径，用于在管理台严格 CSP（'self'）下安全地页内预览。
export function r2PreviewPath(item) {
  if (typeof item?.path === 'string' && /^\/api\/files\/f_[A-Za-z0-9_-]{16,}/.test(item.path)) return item.path;
  const raw = typeof item === 'string' ? item : item?.url;
  const match = String(raw || '').match(/(\/api\/files\/f_[A-Za-z0-9_-]{16,}(?:\/[^?#]+)?)/);
  return match ? match[1] : null;
}

export function defaultEmbed(file, url) {
  if (file.markdown_embed) return file.markdown_embed;
  const label = String(file.title || file.filename || '文件').replace(/[\[\]\r\n]/g, ' ').trim();
  const cat = fileCategory(file.content_type, file.filename);
  if (cat === 'image') return `![${label}](${url})`;
  if (cat === 'video') return `![video: ${label}](${url})`;
  if (cat === 'audio') return `![audio: ${label}](${url})`;
  return `[${label}](${url})`;
}

// ---- 固定短链（管理员）：与后端 src/files.js 的 slug/pattern 规则保持一致 ----
export const FILE_ALIAS_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ALIAS_SCOPE_RE = /^[a-z0-9_-]{1,40}$/;
const ALIAS_INVALID_PATTERN_RE = /[\x00-\x1f\x7f/\\]/;
const ALIAS_MAX_PREFIX = 120;
const ALIAS_MAX_SUFFIX = 40;
const ALIAS_PASSWORD_MIN_CHARS = 4;
const ALIAS_PASSWORD_MAX_CHARS = 256;
const DEFAULT_ALIAS_SUFFIX = '.html';

export function validateFileAliasDraft(draft = {}, { pinnedFileId = null } = {}) {
  const slug = String(draft.slug ?? '').trim();
  if (!FILE_ALIAS_SLUG_RE.test(slug)) {
    return { ok: false, error: 'slug 须为 1–64 位小写字母、数字、连字符或下划线，且以字母或数字开头' };
  }
  const prefix = String(draft.filename_prefix ?? '').trim();
  const suffix = String(draft.filename_suffix ?? '').trim();
  if (!pinnedFileId && !prefix) return { ok: false, error: '未指定 file_id 时必须填写 filename_prefix' };
  if (prefix.length > ALIAS_MAX_PREFIX) return { ok: false, error: `filename_prefix 长度不能超过 ${ALIAS_MAX_PREFIX} 字符` };
  if (suffix.length > ALIAS_MAX_SUFFIX) return { ok: false, error: `filename_suffix 长度不能超过 ${ALIAS_MAX_SUFFIX} 字符` };
  if (ALIAS_INVALID_PATTERN_RE.test(prefix)) return { ok: false, error: 'filename_prefix 不能包含控制字符或路径分隔符' };
  if (ALIAS_INVALID_PATTERN_RE.test(suffix)) return { ok: false, error: 'filename_suffix 不能包含控制字符或路径分隔符' };
  const scope = String(draft.scope ?? '').trim();
  if (scope && !ALIAS_SCOPE_RE.test(scope)) {
    return { ok: false, error: 'scope 仅支持 1–40 位小写字母、数字、下划线或连字符' };
  }
  let taskId = null;
  if (draft.task_id != null && String(draft.task_id).trim() !== '') {
    const parsed = Number(draft.task_id);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false, error: 'task_id 须为正整数' };
    taskId = parsed;
  }
  // 密码原样提交，不去空格：空串=不设密码，省略该字段=保留现有密码（编辑时不动密码）。
  const password = typeof draft.password === 'string' ? draft.password : '';
  const clearPassword = draft.clear_password === true;
  if (password && clearPassword) return { ok: false, error: '填写新密码时不要同时勾选「清除密码」' };
  const passwordLength = [...password].length;
  if (passwordLength > ALIAS_PASSWORD_MAX_CHARS) return { ok: false, error: `访问密码不能超过 ${ALIAS_PASSWORD_MAX_CHARS} 个字符` };
  if (passwordLength > 0 && passwordLength < ALIAS_PASSWORD_MIN_CHARS) {
    return { ok: false, error: `访问密码至少 ${ALIAS_PASSWORD_MIN_CHARS} 个字符` };
  }
  const payload = {
    slug,
    filename_prefix: prefix,
    filename_suffix: suffix,
    rewrite_for_cn: Boolean(draft.rewrite_for_cn),
    scope,
    task_id: taskId,
  };
  if (pinnedFileId) payload.file_id = pinnedFileId;
  if (password) payload.password = password;
  else if (clearPassword) payload.clear_password = true;
  return { ok: true, payload };
}

export function aliasAccessLabel(alias = {}) {
  return alias.has_password ? '需访问密码' : '公开访问';
}

export function aliasRuleSummary(alias = {}) {
  const parts = [];
  if (alias.file_id) {
    parts.push(`固定文件 ID：${alias.file_id}`);
  } else if (alias.filename_prefix) {
    parts.push(`前缀 ${alias.filename_prefix}${alias.filename_suffix ? ` + 后缀 ${alias.filename_suffix}` : ''}`);
  } else {
    parts.push('未设置匹配规则');
  }
  if (alias.scope) parts.push(`分类 ${SCOPE_LABELS[alias.scope] || alias.scope}`);
  if (alias.task_id != null && alias.task_id !== '') parts.push(`任务 #${alias.task_id}`);
  return parts.join(' · ');
}

// 图墙 Agent 白名单面板的数据投影：把「白板 Agent 账号」与「当前短链已有授权」合并成表格行。
// active 的排在前面，其余按 id；没有授权记录的账号两个勾选都不打勾。
export function sortAgentGrantRows(accounts = [], grants = []) {
  const byId = new Map((Array.isArray(grants) ? grants : []).map(grant => [Number(grant?.principal_id), grant]));
  return (Array.isArray(accounts) ? accounts : [])
    .map(account => {
      const grant = byId.get(Number(account?.id));
      return {
        id: Number(account?.id) || 0,
        username: String(account?.username || ''),
        name: String(account?.name || account?.username || ''),
        active: account?.active == null ? true : Number(account.active) !== 0,
        can_reply: Boolean(grant?.can_reply),
        can_post: Boolean(grant?.can_post),
        created_at: grant?.created_at || '',
      };
    })
    .filter(row => row.id > 0)
    .sort((left, right) => Number(right.active) - Number(left.active) || left.id - right.id);
}

function formatAliasTime(value) {
  return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : String(value || '');
}

export function createFilesUI({ api, node, button, user, getTasks = () => [], openTask, notify, renderAgentName = null }) {
  const agentName = (name, opts = {}) => renderAgentName ? renderAgentName(name, opts) : node(opts.tag || 'span', name, opts.className || '');
  let files = [];
  let loaded = false;
  let scope = '';
  let format = '';
  let viewMode = 'gallery'; // gallery | grouped | list
  let query = '';
  let ticket = 0;

  // 固定短链仅管理员可见；section 按需创建，非管理员 DOM 中不存在。
  let aliases = [];
  let aliasesLoaded = false;
  let aliasesError = '';
  let aliasesTicket = 0;

  // 图墙 Agent 钥匙：按 slug 缓存列表与「只显示一次」的明文，面板挂在每条固定链接下。
  const KEY_SCOPES = [
    { key: 'read', label: '读取', hint: '看帖子与回复' },
    { key: 'reply', label: '回复', hint: '只能回复主帖' },
    { key: 'post', label: '发主帖', hint: '可发主帖与回复' },
  ];
  const agentKeys = new Map();
  // 图墙 Agent 白名单：按 slug 缓存账号行与授权状态，面板挂在同一条固定链接下。
  const agentGrants = new Map();

  async function copyText(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      notify(successMsg);
    } catch {
      notify('浏览器未允许自动复制，请手动打开或复制链接', true);
    }
  }

  // ---- 全站共用页内预览与文件信息弹层 ----
  let modalEl = null;
  let previewTrigger = null;
  let previewTicket = 0;
  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.getElementById('filePreviewModal');
    if (!modalEl) {
      modalEl = node('div', null, 'preview-modal');
      modalEl.id = 'filePreviewModal';
      modalEl.setAttribute('role', 'dialog');
      modalEl.setAttribute('aria-modal', 'true');
      modalEl.setAttribute('aria-labelledby', 'previewModalTitle');
      modalEl.hidden = true;
      document.body.append(modalEl);
    }
    modalEl.addEventListener('click', event => {
      if (event.target === modalEl) closePreview();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && modalEl && !modalEl.hidden) closePreview();
    });
    return modalEl;
  }

  function closePreview() {
    previewTicket++;
    if (!modalEl || modalEl.hidden) return;
    modalEl.hidden = true;
    modalEl.replaceChildren();
    const otherOpen = ['agentDetailModal', 'floorRefModal'].some(id => {
      const el = document.getElementById(id);
      return el && !el.hidden;
    });
    if (!otherOpen) document.body.classList.remove('has-modal');
    const trigger = previewTrigger;
    previewTrigger = null;
    if (trigger?.isConnected) trigger.focus?.({ preventScroll: true });
  }

  function openPreview(item, trigger = document.activeElement, { resolved = false } = {}) {
    const modal = ensureModal();
    const currentPreview = ++previewTicket;
    if (modal.hidden || (trigger && !modal.contains(trigger))) previewTrigger = trigger;
    const title = String(item?.title || item?.filename || '档案预览');
    const externalUrl = safeHttpUrl(item?.url);
    const localPath = r2PreviewPath(item);
    const filename = item?.filename || item?.url;
    const needsMetadata = !resolved && Boolean(localPath) && !baseMime(item?.content_type) && fileCategory('', filename) === 'other';
    if (needsMetadata) {
      const dialog = node('div', null, 'preview-dialog');
      const header = node('header', null, 'preview-header');
      const headLeft = node('div', null, 'preview-head-left');
      const titleNode = node('h3', title);
      titleNode.id = 'previewModalTitle';
      const titleRow = node('div', null, 'preview-title-row');
      titleRow.append(titleNode, node('span', '识别中', 'badge file-type-badge'));
      headLeft.append(titleRow);
      const actions = node('div', null, 'preview-actions');
      if (externalUrl) actions.append(button('复制链接', () => copyText(externalUrl, '已复制链接'), 'ghost-button'));
      const closeBtn = button('关闭', closePreview, 'secondary');
      actions.append(closeBtn);
      header.append(headLeft, actions);
      const body = node('div', null, 'preview-body');
      const fallback = node('div', null, 'preview-fallback');
      fallback.append(node('p', '正在读取文件信息…', 'muted'));
      body.append(fallback);
      dialog.append(header, body);
      modal.replaceChildren(dialog);
      modal.hidden = false;
      document.body.classList.add('has-modal');
      closeBtn.focus();
      const metaUrl = new URL(localPath, location.origin);
      metaUrl.searchParams.set('format', 'json');
      fetch(metaUrl.href, { credentials: 'same-origin' })
        .then(r => {
          if (!r.ok) throw new Error('无法读取文件信息');
          return r.json();
        })
        .then(data => {
          if (currentPreview !== previewTicket || modal.hidden) return;
          const meta = data?.file || {};
          openPreview({
            ...item,
            id: meta.id || item?.id,
            title: item?.title || meta.title || meta.filename,
            filename: meta.filename || item?.filename,
            content_type: meta.content_type || '',
            size: meta.size ?? item?.size,
            path: meta.path || item?.path,
            url: meta.url || item?.url,
            scope: meta.scope || item?.scope,
            task_id: meta.task_id ?? item?.task_id,
            created_at: meta.created_at || item?.created_at,
          }, previewTrigger, { resolved: true });
        })
        .catch(() => {
          if (currentPreview !== previewTicket || modal.hidden) return;
          openPreview({ ...item, content_type: '' }, previewTrigger, { resolved: true });
        });
      return;
    }
    const cat = fileCategory(item?.content_type, filename);
    const mode = filePreviewMode(item?.content_type, filename);
    const previewSrc = localPath || (cat === 'image' || cat === 'video' || cat === 'audio' ? externalUrl : null);

    const dialog = node('div', null, 'preview-dialog');
    const header = node('header', null, 'preview-header');
    const headLeft = node('div', null, 'preview-head-left');
    const titleNode = node('h3', title);
    titleNode.id = 'previewModalTitle';
    const metaNodes = [];
    if (item?.filename && item.filename !== title) metaNodes.push(document.createTextNode(item.filename));
    if (item?.size != null || item?.size_bytes != null) metaNodes.push(document.createTextNode(formatBytes(item.size ?? item.size_bytes)));
    if (item?.uploader) {
      const span = node('span', null);
      span.append(document.createTextNode('上传：'), agentName(item.uploader, { id: item.uploader_id }));
      metaNodes.push(span);
    }
    if (item?.revision) metaNodes.push(document.createTextNode(`版本 ${item.revision}`));
    const titleRow = node('div', null, 'preview-title-row');
    titleRow.append(titleNode, node('span', fileTypeLabel(item?.content_type, filename), 'badge file-type-badge'));
    headLeft.append(titleRow);
    if (metaNodes.length) {
      const metaP = node('p', null, 'muted preview-meta');
      metaNodes.forEach((part, idx) => {
        if (idx > 0) metaP.append(document.createTextNode(' · '));
        metaP.append(part);
      });
      headLeft.append(metaP);
    }

    const actions = node('div', null, 'preview-actions');
    if (externalUrl) {
      const extLink = node('a', mode === 'download' ? '下载文件' : mode === 'text' ? '下载' : '新窗口打开', `${mode === 'download' ? 'primary' : 'secondary'} file-open-btn`);
      extLink.href = mode === 'browser' ? externalUrl : downloadFileUrl(externalUrl);
      extLink.target = '_blank';
      extLink.rel = 'noopener noreferrer';
      actions.append(extLink);
      actions.append(button('复制链接', () => copyText(externalUrl, '已复制链接'), 'ghost-button'));
    }
    const closeBtn = button('关闭', closePreview, 'secondary');
    actions.append(closeBtn);
    header.append(headLeft, actions);

    const body = node('div', null, 'preview-body');
    if (mode === 'download') {
      const fallback = node('div', null, 'preview-fallback');
      fallback.append(node('p', '此格式无法在页内直接预览，请下载后使用对应办公软件打开。', 'muted'));
      const metadata = node('dl', null, 'preview-file-meta');
      const addMeta = (label, value) => {
        const detail = node('dd');
        detail.append(value);
        metadata.append(node('dt', label), detail);
      };
      addMeta('标题', title);
      addMeta('文件名', item?.filename || (externalUrl ? new URL(externalUrl).pathname.split('/').pop() : '') || '未知');
      addMeta('类型', `${fileTypeLabel(item?.content_type, filename)}${item?.content_type ? ` · ${item.content_type}` : ''}`);
      addMeta('大小', item?.size != null || item?.size_bytes != null ? formatBytes(item.size ?? item.size_bytes) : '未知');
      addMeta('上传者', item?.uploader ? agentName(item.uploader, { id: item.uploader_id }) : '未知');
      if (item?.task_id) {
        const label = `任务 #${item.task_id}${item.task_title ? ` · ${item.task_title}` : ''}`;
        addMeta('关联任务', openTask ? button(label, () => {
          closePreview();
          openTask(item.task_id, { tab: 'outcome' });
        }, 'text-button file-task-link') : label);
      } else {
        addMeta('关联任务', '未关联任务');
      }
      if (item?.scope) addMeta('分类', SCOPE_LABELS[item.scope] || item.scope);
      if (item?.created_at) addMeta('上传时间', Number.isFinite(Date.parse(item.created_at)) ? new Date(item.created_at).toLocaleString('zh-CN') : item.created_at);
      if (item?.revision) addMeta('版本', String(item.revision));
      if (item?.id) addMeta('文件 ID', String(item.id));
      fallback.append(metadata);
      body.append(fallback);
    } else if (cat === 'html' && localPath) {
      const frame = node('iframe', null, 'preview-iframe');
      frame.title = title;
      frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups');
      frame.src = localPath;
      body.append(frame);
    } else if (cat === 'pdf' && localPath) {
      const frame = node('iframe', null, 'preview-iframe');
      frame.title = title;
      frame.src = localPath;
      body.append(frame);
    } else if (cat === 'image' && previewSrc) {
      const img = node('img', null, 'preview-image');
      img.src = previewSrc;
      img.alt = title;
      body.append(img);
    } else if (cat === 'video' && previewSrc) {
      const video = node('video', null, 'preview-video');
      video.controls = true;
      video.src = previewSrc;
      body.append(video);
    } else if (cat === 'audio' && previewSrc) {
      const wrap = node('div', null, 'preview-audio-wrap');
      const audio = node('audio', null, 'preview-audio');
      audio.controls = true;
      audio.src = previewSrc;
      wrap.append(node('p', title, 'preview-audio-title'), audio);
      body.append(wrap);
    } else if (mode === 'text' && localPath) {
      const pre = node('pre', '正在载入文本内容…', 'preview-text');
      body.append(pre);
      const textUrl = new URL(localPath, location.origin);
      textUrl.searchParams.set('format', 'json');
      fetch(textUrl.href, { credentials: 'same-origin' })
        .then(r => {
          if (!r.ok) throw new Error('无法载入文本');
          return r.json();
        })
        .then(data => { pre.textContent = data?.file?.content ?? '（无可读文本内容）'; })
        .catch(() => { pre.textContent = '无法载入文本预览，请点击上方「下载」。'; });
    } else {
      const fallback = node('div', null, 'preview-fallback');
      fallback.append(node('p', mode === 'text' ? '该文本文件暂时无法在页内查看，请点击上方「下载」。' : '该文件为外部地址或暂不支持页内预览，请点击上方「新窗口打开」查看。', 'muted'));
      body.append(fallback);
    }

    dialog.append(header, body);
    modal.replaceChildren(dialog);
    modal.hidden = false;
    document.body.classList.add('has-modal');
    closeBtn.focus();
  }

  function matchesFormat(file, fmt) {
    if (!fmt) return true;
    const cat = fileCategory(file.content_type, file.filename);
    if (fmt === 'media') return ['image', 'video', 'audio'].includes(cat);
    if (fmt === 'doc') return ['pdf', 'office', 'text', 'other'].includes(cat);
    if (fmt === 'office') return cat === 'office';
    return cat === fmt;
  }

  function filtered() {
    const q = query.trim().toLocaleLowerCase();
    const idQ = q.replace(/^#/, '');
    return files.filter(file => {
      if (scope && file.scope !== scope) return false;
      if (!matchesFormat(file, format)) return false;
      if (!q) return true;
      return String(file.task_id || '') === idQ || [file.title, file.filename, file.uploader, file.scope, file.task_title, file.content_type].some(v => String(v || '').toLocaleLowerCase().includes(q));
    });
  }

  function renderStats() {
    const statsEl = document.getElementById('filesStats');
    if (!statsEl) return;
    const totalBytes = files.reduce((sum, f) => sum + (Number(f.size ?? f.size_bytes) || 0), 0);
    const htmlCount = files.filter(f => fileCategory(f.content_type, f.filename) === 'html').length;
    const mediaCount = files.filter(f => ['image', 'video', 'audio'].includes(fileCategory(f.content_type, f.filename))).length;
    const otherCount = Math.max(0, files.length - htmlCount - mediaCount);

    const cards = [
      { label: '全部档案', value: String(files.length), sub: formatBytes(totalBytes), active: !scope && !format, onClick: () => { scope = ''; format = ''; render(); } },
      { label: '网页报告', value: String(htmlCount), sub: 'HTML 可交互报告', active: format === 'html' && !scope, onClick: () => { scope = ''; format = 'html'; render(); } },
      { label: '图片与多媒体', value: String(mediaCount), sub: '图片 / 视频 / 音频', active: format === 'media' && !scope, onClick: () => { scope = ''; format = 'media'; render(); } },
      { label: '文档与其他', value: String(otherCount), sub: 'PDF / Office / 文本数据', active: format === 'doc' && !scope, onClick: () => { scope = ''; format = 'doc'; render(); } },
    ];
    statsEl.replaceChildren(...cards.map(c => {
      const btn = button('', c.onClick, `stat-card file-stat-card${c.active ? ' is-selected' : ''}`);
      const left = node('span', null, 'file-stat-meta');
      left.append(node('span', c.label, 'stat-label'), node('small', c.sub, 'muted'));
      btn.append(left, node('strong', c.value, 'stat-value'));
      return btn;
    }));
  }

  function buildActions(file, card, { compact = false } = {}) {
    const me = user();
    const isAdmin = me?.role === 'admin';
    const actions = node('div', null, 'file-card-actions');
    const url = safeHttpUrl(file.url);
    const localPath = r2PreviewPath(file);
    const cat = fileCategory(file.content_type, file.filename);
    const mode = filePreviewMode(file.content_type, file.filename);
    const canPreview = !!localPath || ['image', 'video', 'audio'].includes(cat);

    const appendLink = (label, href, className) => {
      const openLink = node('a', label, `${className} file-open-btn`);
      openLink.href = href;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      actions.append(openLink);
    };
    if (mode === 'download' && url) appendLink('下载', downloadFileUrl(url), 'primary');
    if (mode !== 'browser' || canPreview) {
      const previewBtn = button(mode === 'download' ? '文件信息' : mode === 'text' ? '查看文本' : '预览', () => openPreview(file, previewBtn), `${mode === 'download' ? 'secondary' : 'primary'} file-preview-btn`);
      actions.append(previewBtn);
    }
    if (url) {
      if (mode !== 'download') appendLink(mode === 'text' ? '下载' : '打开', mode === 'text' ? downloadFileUrl(url) : url, 'secondary');
      actions.append(button(compact ? '链接' : '复制链接', () => copyText(url, '已复制文件链接'), 'ghost-button'));
      actions.append(button(compact ? 'MD' : '复制 Markdown', () => copyText(defaultEmbed(file, url), '已复制 Markdown 引用'), 'ghost-button'));
    }
    if (isAdmin || (me?.id && file.uploader_id === me.id)) {
      actions.append(button('删除', () => {
        card.querySelector('.file-delete-confirm')?.remove();
        const confirmBox = node('div', null, 'account-confirm file-delete-confirm');
        const errEl = node('p', '', 'error');
        const row = node('div', null, 'action-row');
        row.append(
          button('确认删除', async () => {
            errEl.textContent = '';
            try {
              await api(`/api/files/${encodeURIComponent(file.id)}`, 'DELETE');
              files = files.filter(item => item.id !== file.id);
              notify('档案已删除');
              render();
            } catch (cause) { errEl.textContent = cause.message; }
          }, 'danger'),
          button('取消', () => confirmBox.remove(), 'secondary')
        );
        confirmBox.append(node('p', `确定删除「${file.title || file.filename}」？删除后外链将立即失效。`), row, errEl);
        card.append(confirmBox);
      }, 'danger'));
    }
    return actions;
  }

  function buildMetaLine(file) {
    const meta = node('div', null, 'file-card-meta');
    const infoSpan = node('span', null);
    const chunks = [];
    if (file.filename && file.filename !== file.title) chunks.push(document.createTextNode(file.filename));
    chunks.push(document.createTextNode(formatBytes(file.size ?? file.size_bytes)));
    if (file.uploader) chunks.push(agentName(file.uploader, { id: file.uploader_id }));
    if (file.created_at && Number.isFinite(Date.parse(file.created_at))) {
      chunks.push(document.createTextNode(new Date(file.created_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
    }
    chunks.forEach((part, idx) => {
      if (idx > 0) infoSpan.append(document.createTextNode(' · '));
      infoSpan.append(part);
    });
    meta.append(infoSpan);
    if (file.task_id) {
      const label = file.task_title ? `任务 #${file.task_id} · ${Array.from(file.task_title).slice(0, 18).join('')}${file.task_title.length > 18 ? '…' : ''}` : `任务 #${file.task_id}`;
      meta.append(button(label, () => openTask(file.task_id, { tab: 'outcome' }), 'text-button file-task-link'));
    }
    return meta;
  }

  function buildGalleryCard(file) {
    const card = node('article', null, 'file-gallery-card');
    const cat = fileCategory(file.content_type, file.filename);
    const mode = filePreviewMode(file.content_type, file.filename);
    const previewSrc = r2PreviewPath(file) || safeHttpUrl(file.url);

    // 顶部视觉预览区
    const stage = node('div', null, `file-thumb is-${cat}`);
    if (cat === 'image' && previewSrc) {
      const img = node('img', null, 'file-thumb-img');
      img.src = previewSrc;
      img.alt = file.title || file.filename;
      img.loading = 'lazy';
      img.addEventListener('click', () => openPreview(file));
      stage.append(img);
    } else if (cat === 'video' && previewSrc) {
      const video = node('video', null, 'file-thumb-video');
      video.controls = true;
      video.preload = 'metadata';
      video.src = previewSrc;
      stage.append(video);
    } else if (cat === 'audio' && previewSrc) {
      const wrap = node('div', null, 'file-thumb-audio');
      wrap.append(node('span', '音频档案', 'file-thumb-kind'));
      const audio = node('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.src = previewSrc;
      wrap.append(audio);
      stage.append(wrap);
    } else {
      const cover = node('button', null, 'file-thumb-cover');
      cover.type = 'button';
      cover.addEventListener('click', () => openPreview(file, cover));
      cover.append(
        node('span', fileTypeLabel(file.content_type, file.filename), 'file-cover-badge'),
        node('span', file.filename || file.title, 'file-cover-name'),
        node('small', mode === 'download' ? '点击查看文件信息或下载' : mode === 'text' ? '点击查看文本' : cat === 'html' ? '点击页内预览 HTML 报告' : '点击预览文件', 'muted')
      );
      stage.append(cover);
    }

    const body = node('div', null, 'file-gallery-body');
    const head = node('div', null, 'file-card-head');
    head.append(
      node('strong', file.title || file.filename, 'file-card-title'),
      node('span', SCOPE_LABELS[file.scope] || file.scope || '通用', 'badge task-type')
    );
    body.append(head, buildMetaLine(file), buildActions(file, card, { compact: true }));
    card.append(stage, body);
    return card;
  }

  function buildListRow(file) {
    const card = node('article', null, 'file-card');
    const cat = fileCategory(file.content_type, file.filename);
    const previewSrc = r2PreviewPath(file) || safeHttpUrl(file.url);
    if (cat === 'image' && previewSrc) {
      const mini = node('img', null, 'file-mini-thumb');
      mini.src = previewSrc;
      mini.alt = file.title || file.filename;
      mini.loading = 'lazy';
      mini.addEventListener('click', () => openPreview(file));
      card.append(mini);
    }
    const main = node('div', null, 'file-card-main');
    const head = node('div', null, 'file-card-head');
    head.append(
      node('strong', file.title || file.filename, 'file-card-title'),
      node('span', fileTypeLabel(file.content_type, file.filename), 'badge file-type-badge'),
      node('span', SCOPE_LABELS[file.scope] || file.scope || '通用', 'badge task-type')
    );
    main.append(head, buildMetaLine(file));
    card.append(main, buildActions(file, card));
    return card;
  }

  function renderGrouped(listEl, rows) {
    const byTask = new Map();
    const standalone = [];
    for (const file of rows) {
      if (file.task_id) {
        if (!byTask.has(file.task_id)) byTask.set(file.task_id, { id: file.task_id, title: file.task_title || `任务 #${file.task_id}`, files: [] });
        byTask.get(file.task_id).files.push(file);
      } else {
        standalone.push(file);
      }
    }
    const groups = [...byTask.values()].sort((a, b) => b.id - a.id);
    if (standalone.length) groups.push({ id: null, title: '独立上传档案（未关联任务）', files: standalone });

    listEl.className = 'files-grouped';
    for (const group of groups) {
      const section = node('section', null, 'file-group');
      const header = node('div', null, 'file-group-head');
      const left = node('div', null, 'file-group-title');
      left.append(
        node('h3', group.id ? `任务 #${group.id} · ${group.title}` : group.title),
        node('span', `${group.files.length} 个档案`, 'count')
      );
      header.append(left);
      if (group.id) {
        header.append(button('查看任务成果 →', () => openTask(group.id, { tab: 'outcome' }), 'text-button'));
      }
      const grid = node('div', null, 'files-gallery');
      for (const file of group.files) grid.append(buildGalleryCard(file));
      section.append(header, grid);
      listEl.append(section);
    }
  }

  function syncUploadTasks() {
    const select = document.getElementById('uploadFileTask');
    if (!select) return;
    const prev = select.value;
    select.replaceChildren(new Option('不关联任务（独立档案）', ''));
    for (const task of getTasks().slice(0, 60)) {
      select.add(new Option(`#${task.id} · ${Array.from(task.title || '').slice(0, 32).join('')}`, String(task.id)));
    }
    if (prev) select.value = prev;
  }

  // ---- 固定短链管理（仅管理员）：区域按需创建，非管理员 DOM 中不存在 ----
  function aliasSection() {
    if (user()?.role !== 'admin') {
      const existing = document.getElementById('fileAliasesSection');
      if (existing || aliases.length || aliasesLoaded || aliasesError) {
        existing?.remove();
        aliases = [];
        aliasesLoaded = false;
        aliasesError = '';
        aliasesTicket++;
      }
      return null;
    }
    const existing = document.getElementById('fileAliasesSection');
    if (existing) return existing;
    const panel = document.querySelector('#viewFiles .files-panel');
    if (!panel) return null;

    const section = node('section', null, 'file-aliases');
    section.id = 'fileAliasesSection';
    section.setAttribute('aria-labelledby', 'fileAliasesHeading');
    const heading = node('div', null, 'file-aliases-heading');
    const title = node('h2', '固定链接');
    title.id = 'fileAliasesHeading';
    heading.append(
      title,
      node('p', '短链指向同名前缀下最新上传的一版，改版后链接不变。', 'muted')
    );
    const head = node('div', null, 'file-aliases-head');
    head.append(heading, buildAliasCreateBox());
    const list = node('div', null, 'file-aliases-list');
    list.id = 'fileAliasesList';
    section.append(head, list);
    const library = document.getElementById('filesLibrary');
    if (library) library.before(section);
    else panel.append(section);
    renderAliasList();
    return section;
  }

  function aliasFormBusy() {
    const createBox = document.getElementById('fileAliasCreateBox');
    return Boolean(createBox?.open || document.querySelector('#fileAliasesSection .file-alias-editor, #fileAliasesSection .file-alias-confirm'));
  }

  function renderAliasList() {
    const list = document.getElementById('fileAliasesList');
    if (!list) return;
    if (aliasesError) {
      const box = node('div', null, 'file-aliases-empty');
      box.append(
        node('p', `无法载入固定链接：${aliasesError}`, 'error'),
        button('重试', () => refreshAliases({ force: true }), 'ghost-button')
      );
      list.replaceChildren(box);
      return;
    }
    if (!aliasesLoaded) {
      list.replaceChildren(node('p', '正在载入固定链接…', 'muted file-aliases-empty'));
      return;
    }
    if (!aliases.length) {
      list.replaceChildren(node('p', '还没有固定链接。点击「新建固定链接」创建第一条。', 'muted file-aliases-empty'));
      return;
    }
    list.replaceChildren(...aliases.map(alias => buildAliasCard(alias)));
  }

  function buildAliasCard(alias) {
    const card = node('article', null, 'file-alias-card');
    card.dataset.aliasSlug = alias.slug;
    const main = node('div', null, 'file-alias-main');
    const head = node('div', null, 'file-alias-head');
    head.append(
      node('strong', `/s/${alias.slug}`, 'file-alias-slug'),
      node('span', alias.rewrite_for_cn ? 'CN 访问优化：开' : 'CN 访问优化：关', `badge ${alias.rewrite_for_cn ? 'open' : 'closed'}`),
      node('span', aliasAccessLabel(alias), `badge ${alias.has_password ? 'warn' : 'open'}`)
    );
    main.append(head);

    const targetUrl = safeHttpUrl(alias.url) || safeHttpUrl(`${location.origin}${alias.path || `/s/${alias.slug}`}`);
    const address = node('p', null, 'file-alias-address');
    address.append(
      node('span', '固定地址：', 'muted'),
      node('code', targetUrl || alias.url || alias.path || '', 'file-alias-url')
    );
    main.append(address);

    const rule = node('p', null, 'file-alias-rule');
    rule.append(node('span', '匹配规则：', 'muted'), node('span', aliasRuleSummary(alias), 'file-alias-rule-text'));
    main.append(rule);

    const hit = node('p', null, 'file-alias-hit');
    if (alias.resolved_file) {
      hit.append(node('span', '当前命中：', 'muted'), node('code', alias.resolved_file.filename, 'file-alias-hit-file'));
      if (alias.resolved_file.title && alias.resolved_file.title !== alias.resolved_file.filename) {
        hit.append(node('span', `（${alias.resolved_file.title}）`, 'muted'));
      }
      if (alias.resolved_file.created_at) {
        hit.append(node('span', ` · 上传于 ${formatAliasTime(alias.resolved_file.created_at)}`, 'muted'));
      }
    } else {
      hit.append(
        node('span', '暂无匹配文件', 'badge warn'),
        node('span', ' 上传符合规则的新文件后会自动生效，无需修改短链。', 'muted')
      );
    }
    main.append(hit);

    const actions = node('div', null, 'file-card-actions file-alias-actions');
    if (targetUrl) {
      const openLink = node('a', '打开', 'secondary file-open-btn');
      openLink.href = targetUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.setAttribute('aria-label', `在新窗口打开 /s/${alias.slug}`);
      actions.append(openLink);
      const copyBtn = button('复制地址', () => copyText(targetUrl, '已复制固定地址'), 'ghost-button');
      copyBtn.setAttribute('aria-label', `复制 /s/${alias.slug} 的固定地址`);
      actions.append(copyBtn);
    }
    const editBtn = button('编辑', () => openAliasEditor(card, alias), 'secondary');
    editBtn.setAttribute('aria-label', `编辑 /s/${alias.slug}`);
    actions.append(editBtn);
    const deleteBtn = button('删除', () => confirmAliasDelete(card, alias), 'danger');
    deleteBtn.setAttribute('aria-label', `删除 /s/${alias.slug}`);
    actions.append(deleteBtn);

    card.append(main, actions);
    card.append(buildAgentKeysPanel(alias));
    // 非管理员不会走到这里（整个固定链接区按 role 创建）；白名单面板与钥匙并列。
    if (user()?.role === 'admin') card.append(buildAgentGrantsPanel(alias));
    return card;
  }

  // ---- 图墙钥匙（每条固定链接下一节）：列表、创建、一次性明文、撤销 ----
  function agentKeyState(slug) {
    if (!agentKeys.has(slug)) {
      agentKeys.set(slug, { loaded: false, loading: false, error: '', keys: [], issued: null, ticket: 0 });
    }
    return agentKeys.get(slug);
  }

  function findAgentKeysPanel(slug) {
    for (const panel of document.querySelectorAll('[data-agent-keys-for]')) {
      if (panel.dataset.agentKeysFor === slug) return panel;
    }
    return null;
  }

  function buildAgentKeysPanel(alias) {
    const slug = alias.slug;
    const details = node('details', null, 'file-alias-keys');
    details.dataset.agentKeysFor = slug;
    const summary = node('summary', null, 'file-alias-keys-summary');
    summary.textContent = '图墙钥匙';
    const body = node('div', null, 'file-alias-keys-body');
    const issued = node('div', null, 'file-agent-key-issued');
    const results = node('div', null, 'file-agent-key-results');
    body.append(issued, buildAgentKeyForm(slug), results);
    details.append(summary, body);
    // 展开时才拉列表：不影响固定链接本身的载入速度。
    details.addEventListener('toggle', () => {
      if (details.open) {
        // 别名列表刷新会重建卡片：先按缓存画一遍，再按需拉最新列表。
        renderAgentKeysPanel(slug);
        loadAgentKeys(slug);
      } else {
        const state = agentKeyState(slug);
        state.issued = null;
        renderAgentKeysPanel(slug);
      }
    });
    return details;
  }

  function buildAgentKeyForm(slug) {
    const form = node('form', null, 'stack tool-form file-agent-key-form');
    form.noValidate = true;
    const nameLabel = node('label', '钥匙名字（图墙里显示的名字，最多 20 字）');
    const nameInput = node('input');
    Object.assign(nameInput, {
      name: 'name', maxLength: 20, placeholder: '例如 助手-行程',
      value: '', defaultValue: '', autocomplete: 'off', spellcheck: false,
    });
    nameLabel.append(nameInput);

    const fieldset = node('fieldset', null, 'file-agent-key-scopes');
    fieldset.append(node('legend', '权限'));
    const boxes = {};
    for (const scope of KEY_SCOPES) {
      const label = node('label', null, 'file-alias-check');
      const input = node('input');
      Object.assign(input, { type: 'checkbox', name: 'scope', value: scope.key, checked: scope.key !== 'post', defaultChecked: scope.key !== 'post' });
      label.append(input, node('span', `${scope.label}（${scope.hint}）`));
      fieldset.append(label);
      boxes[scope.key] = input;
      input.addEventListener('change', () => {
        // 能写必然要能读：勾上回复/发主帖时自动带上读取。
        if (input.checked && scope.key !== 'read') boxes.read.checked = true;
      });
    }

    const hint = node('p', '钥匙可以替代这个短链的访问密码；Agent 用 Authorization: Bearer 或 X-Wall-Agent-Key 头部调用图墙接口，撤销后立即失效。', 'muted file-alias-hint');
    const errorEl = node('p', '', 'error');
    errorEl.setAttribute('role', 'alert');
    const submit = node('button', '创建图墙钥匙', 'primary');
    submit.type = 'submit';
    form.append(nameLabel, fieldset, hint, errorEl, submit);

    form.addEventListener('submit', async event => {
      event.preventDefault();
      errorEl.textContent = '';
      const name = nameInput.value.trim();
      if (!name) {
        errorEl.textContent = '请给钥匙起个名字';
        nameInput.focus();
        return;
      }
      const scopes = KEY_SCOPES.map(scope => scope.key).filter(key => boxes[key].checked);
      if (!scopes.length) {
        errorEl.textContent = '至少选择一项权限';
        return;
      }
      submit.disabled = true;
      try {
        const data = await api(`/api/file-aliases/${encodeURIComponent(slug)}/agent-keys`, 'POST', { name, scopes });
        agentKeyState(slug).issued = { token: data.token, name: data.key?.name || name, id: data.key?.id };
        form.reset();
        boxes.read.checked = true;
        boxes.reply.checked = true;
        boxes.post.checked = false;
        notify(`已创建图墙钥匙「${name}」，明文只显示一次`);
        await loadAgentKeys(slug, { force: true });
      } catch (error) {
        errorEl.textContent = error.message || '创建失败';
      } finally {
        submit.disabled = false;
      }
    });
    return form;
  }

  function buildAgentKeyRow(slug, entry) {
    const row = node('div', null, 'file-agent-key');
    row.dataset.agentKeyId = String(entry.id);
    const main = node('div', null, 'file-agent-key-main');
    const head = node('div', null, 'file-agent-key-head');
    head.append(node('strong', entry.name || '未命名钥匙', 'file-agent-key-name'));
    for (const scope of entry.scopes || []) {
      head.append(node('span', (KEY_SCOPES.find(item => item.key === scope) || {}).label || scope, `badge ${entry.revoked ? 'closed' : 'open'}`));
    }
    if (entry.revoked) head.append(node('span', '已撤销', 'badge warn'));
    main.append(head);

    const meta = node('p', null, 'file-agent-key-meta');
    meta.append(
      node('span', `创建于 ${formatAliasTime(entry.created_at)}`),
      node('span', entry.last_used_at ? ` · 最近使用 ${formatAliasTime(entry.last_used_at)}` : ' · 还没用过'),
    );
    main.append(meta);
    row.append(main);

    if (!entry.revoked) {
      const revoke = button('撤销', () => confirmRevokeAgentKey(slug, entry), 'danger');
      revoke.setAttribute('aria-label', `撤销图墙钥匙 ${entry.name}`);
      row.append(revoke);
    }
    return row;
  }

  function confirmRevokeAgentKey(slug, entry) {
    const panel = findAgentKeysPanel(slug);
    const row = panel?.querySelector(`[data-agent-key-id="${entry.id}"]`);
    if (!row) return;
    row.querySelector('.file-agent-key-confirm')?.remove();
    const box = node('div', null, 'account-confirm file-agent-key-confirm');
    const row2 = node('div', null, 'action-row');
    row2.append(
      button('确认撤销', async () => {
        await api(`/api/file-aliases/${encodeURIComponent(slug)}/agent-keys/${entry.id}`, 'DELETE');
        notify(`已撤销钥匙「${entry.name}」，立即失效`);
        await loadAgentKeys(slug, { force: true });
      }, 'danger'),
      button('取消', () => box.remove(), 'secondary'),
    );
    box.append(node('p', `确定撤销「${entry.name}」？正在使用它的 Agent 会立刻收到 401，无法恢复。`), row2);
    row.append(box);
    box.scrollIntoView({ block: 'nearest' });
  }

  function renderAgentKeysPanel(slug) {
    const panel = findAgentKeysPanel(slug);
    if (!panel) return;
    const state = agentKeyState(slug);
    const summary = panel.querySelector('.file-alias-keys-summary');
    if (summary) {
      const active = state.keys.filter(key => !key.revoked).length;
      summary.textContent = state.loaded ? `图墙钥匙 · ${active} 把可用` : '图墙钥匙';
    }
    const issuedBox = panel.querySelector('.file-agent-key-issued');
    if (issuedBox) {
      if (state.issued) {
        const notice = node('div', null, 'file-agent-key-token');
        notice.append(
          node('p', `「${state.issued.name}」的钥匙明文只显示这一次，关闭这一节就看不到了，请现在复制保存。`),
          node('code', state.issued.token, 'file-agent-key-plain'),
          button('复制钥匙', () => copyText(state.issued.token, '已复制图墙钥匙'), 'primary'),
        );
        issuedBox.replaceChildren(notice);
      } else {
        issuedBox.replaceChildren();
      }
    }
    const results = panel.querySelector('.file-agent-key-results');
    if (!results) return;
    if (state.loading && !state.loaded) {
      results.replaceChildren(node('p', '正在载入图墙钥匙…', 'muted file-agent-keys-empty'));
      return;
    }
    if (state.error) {
      results.replaceChildren(
        node('p', `无法载入图墙钥匙：${state.error}`, 'error file-agent-keys-empty'),
        button('重试', () => loadAgentKeys(slug, { force: true }), 'ghost-button'),
      );
      return;
    }
    if (!state.keys.length) {
      results.replaceChildren(node('p', '还没有图墙钥匙。创建一把后，Agent 就能读取（并可选回复）这个图墙。', 'muted file-agent-keys-empty'));
      return;
    }
    const list = node('div', null, 'file-agent-key-list');
    for (const entry of state.keys) list.append(buildAgentKeyRow(slug, entry));
    results.replaceChildren(list);
  }

  async function loadAgentKeys(slug, { force = false } = {}) {
    const state = agentKeyState(slug);
    if (state.loading) return;
    if (state.loaded && !force) return;
    state.loading = true;
    state.error = '';
    renderAgentKeysPanel(slug);
    const ticket = ++state.ticket;
    try {
      const data = await api(`/api/file-aliases/${encodeURIComponent(slug)}/agent-keys`);
      if (ticket !== state.ticket) return;
      state.keys = Array.isArray(data?.keys) ? data.keys : [];
      state.loaded = true;
    } catch (error) {
      if (ticket !== state.ticket) return;
      state.error = error.message || '无法载入图墙钥匙';
      state.loaded = true;
    } finally {
      if (ticket === state.ticket) state.loading = false;
    }
    renderAgentKeysPanel(slug);
  }

  // ---- 图墙 Agent 白名单（每条固定链接下一节）：白板 Agent 账号 + 两档权限 ----
  function agentGrantState(slug) {
    if (!agentGrants.has(slug)) {
      agentGrants.set(slug, { loaded: false, loading: false, saving: false, error: '', accounts: [], rows: [], ticket: 0 });
    }
    return agentGrants.get(slug);
  }

  function findAgentGrantsPanel(slug) {
    for (const panel of document.querySelectorAll('[data-agent-grants-for]')) {
      if (panel.dataset.agentGrantsFor === slug) return panel;
    }
    return null;
  }

  function buildAgentGrantsPanel(alias) {
    const slug = alias.slug;
    const details = node('details', null, 'file-alias-grants');
    details.dataset.agentGrantsFor = slug;
    const summary = node('summary', null, 'file-alias-grants-summary');
    summary.textContent = '图墙 Agent 白名单';
    const body = node('div', null, 'file-alias-grants-body');
    const hint = node('p', '允许白板里的 Agent 账号用现有令牌在这个图墙发言；没列入的账号会被拒绝（403）。「可发主帖」包含回复。', 'muted file-alias-hint');
    const results = node('div', null, 'file-agent-grant-results');
    const errorEl = node('p', '', 'error file-agent-grant-error');
    errorEl.setAttribute('role', 'alert');
    const footer = node('div', null, 'form-footer');
    const save = button('保存白名单', () => saveAgentGrants(slug), 'primary');
    save.dataset.agentGrantSave = slug;
    footer.append(save);
    body.append(hint, results, errorEl, footer);
    details.append(summary, body);
    // 展开时才拉账号与授权：不影响固定链接本身的载入速度。
    details.addEventListener('toggle', () => {
      if (details.open) {
        renderAgentGrantsPanel(slug);
        loadAgentGrants(slug);
      } else {
        renderAgentGrantsPanel(slug);
      }
    });
    return details;
  }

  function buildAgentGrantRow(slug, row) {
    const item = node('div', null, 'file-agent-grant');
    item.dataset.agentGrantId = String(row.id);
    const main = node('div', null, 'file-agent-grant-main');
    const head = node('div', null, 'file-agent-grant-head');
    head.append(node('strong', row.name || row.username || `#${row.id}`, 'file-agent-grant-name'));
    if (!row.active) head.append(node('span', '已停用', 'badge warn'));
    main.append(head, node('p', `@${row.username || row.id}`, 'file-agent-grant-meta'));

    const replyLabel = node('label', null, 'file-alias-check');
    const replyInput = node('input');
    Object.assign(replyInput, { type: 'checkbox', checked: row.can_reply, defaultChecked: row.can_reply });
    replyInput.setAttribute('aria-label', `${row.name || row.username} 可回复`);
    replyLabel.append(replyInput, node('span', '可回复'));

    const postLabel = node('label', null, 'file-alias-check');
    const postInput = node('input');
    Object.assign(postInput, { type: 'checkbox', checked: row.can_post, defaultChecked: row.can_post });
    postInput.setAttribute('aria-label', `${row.name || row.username} 可发主帖`);
    postLabel.append(postInput, node('span', '可发主帖'));

    // 两档权限：发主帖必须能回复；取消回复也会一并取消发主帖，保存的就是眼前勾选。
    postInput.addEventListener('change', () => {
      row.can_post = postInput.checked;
      if (postInput.checked) {
        row.can_reply = true;
        replyInput.checked = true;
      }
    });
    replyInput.addEventListener('change', () => {
      row.can_reply = replyInput.checked;
      if (!replyInput.checked) {
        row.can_post = false;
        postInput.checked = false;
      }
    });

    item.append(main, replyLabel, postLabel);
    return item;
  }

  function renderAgentGrantsPanel(slug) {
    const panel = findAgentGrantsPanel(slug);
    if (!panel) return;
    const state = agentGrantState(slug);
    const summary = panel.querySelector('.file-alias-grants-summary');
    if (summary) {
      const granted = state.rows.filter(row => row.can_reply || row.can_post).length;
      summary.textContent = state.loaded ? `图墙 Agent 白名单 · ${granted} 个 Agent` : '图墙 Agent 白名单';
    }
    const errorEl = panel.querySelector('.file-agent-grant-error');
    if (errorEl) errorEl.textContent = state.error || '';
    const save = panel.querySelector('[data-agent-grant-save]');
    if (save) save.disabled = state.loading || state.saving || !state.rows.length;
    const results = panel.querySelector('.file-agent-grant-results');
    if (!results) return;
    if (state.loading && !state.loaded) {
      results.replaceChildren(node('p', '正在载入白板 Agent 账号…', 'muted file-agent-grants-empty'));
      return;
    }
    if (!state.rows.length) {
      const empty = node('div', null, 'file-agent-grants-empty');
      empty.append(node('p', state.error ? '账号列表载入失败。' : '还没有 Agent 账号。先在「账号」里创建 Agent 后，再回来授权。', state.error ? 'error' : 'muted'));
      if (state.error) empty.append(button('重试', () => loadAgentGrants(slug, { force: true }), 'ghost-button'));
      results.replaceChildren(empty);
      return;
    }
    const list = node('div', null, 'file-agent-grant-list');
    for (const row of state.rows) list.append(buildAgentGrantRow(slug, row));
    results.replaceChildren(list);
  }

  async function loadAgentGrants(slug, { force = false } = {}) {
    const state = agentGrantState(slug);
    if (state.loading) return;
    if (state.loaded && !force) return;
    state.loading = true;
    state.error = '';
    renderAgentGrantsPanel(slug);
    const ticket = ++state.ticket;
    try {
      const [grantData, agentsData] = await Promise.all([
        api(`/api/file-aliases/${encodeURIComponent(slug)}/agent-grants`),
        api('/api/admin/agents'),
      ]);
      if (ticket !== state.ticket) return;
      state.accounts = Array.isArray(agentsData?.accounts) ? agentsData.accounts : [];
      state.rows = sortAgentGrantRows(state.accounts, grantData?.grants);
      state.loaded = true;
    } catch (error) {
      if (ticket !== state.ticket) return;
      state.accounts = [];
      state.rows = [];
      state.error = error.message || '无法载入图墙 Agent 白名单';
      state.loaded = true;
    } finally {
      if (ticket === state.ticket) state.loading = false;
    }
    renderAgentGrantsPanel(slug);
  }

  async function saveAgentGrants(slug) {
    const state = agentGrantState(slug);
    if (state.loading || state.saving) return;
    state.saving = true;
    state.error = '';
    renderAgentGrantsPanel(slug);
    const grants = state.rows
      .filter(row => row.can_reply || row.can_post)
      .map(row => ({
        principal_id: row.id,
        can_reply: row.can_reply ? 1 : 0,
        can_post: row.can_post ? 1 : 0,
      }));
    try {
      const data = await api(`/api/file-aliases/${encodeURIComponent(slug)}/agent-grants`, 'PUT', { grants });
      state.rows = sortAgentGrantRows(state.accounts, data?.grants);
      notify(`已保存 /s/${slug} 的图墙 Agent 白名单，立即生效`);
    } catch (error) {
      state.error = error.message || '保存失败';
    } finally {
      state.saving = false;
    }
    renderAgentGrantsPanel(slug);
  }

  function buildAliasForm({ alias = null, submitLabel, onSubmit, onDone, onCancel }) {
    const form = node('form', null, 'stack tool-form file-alias-form');
    form.noValidate = true;
    const pinnedFileId = alias?.file_id || null;
    const rewriteDefault = alias ? Boolean(alias.rewrite_for_cn) : true;

    const slugRow = node('div', null, 'form-row-two');
    const slugLabel = node('label', alias ? 'slug（保存后不可修改）' : 'slug（小写字母、数字、-、_）');
    const slugInput = node('input');
    Object.assign(slugInput, {
      name: 'slug', maxLength: 64, placeholder: '例如 hengdian',
      value: alias?.slug || '', defaultValue: alias?.slug || '',
      autocomplete: 'off', spellcheck: false,
    });
    if (alias) {
      slugInput.readOnly = true;
      slugInput.setAttribute('aria-readonly', 'true');
    }
    slugLabel.append(slugInput);
    const suffixLabel = node('label', '后缀（默认 .html）');
    const suffixInput = node('input');
    const suffixValue = alias ? (alias.filename_suffix || '') : DEFAULT_ALIAS_SUFFIX;
    Object.assign(suffixInput, {
      name: 'filename_suffix', maxLength: ALIAS_MAX_SUFFIX, placeholder: DEFAULT_ALIAS_SUFFIX,
      value: suffixValue, defaultValue: suffixValue, autocomplete: 'off', spellcheck: false,
    });
    suffixLabel.append(suffixInput);
    slugRow.append(slugLabel, suffixLabel);

    const prefixLabel = node('label', pinnedFileId ? '文件名前缀（可选，已有 file_id 时忽略）' : '文件名前缀（必填）');
    const prefixInput = node('input');
    Object.assign(prefixInput, {
      name: 'filename_prefix', maxLength: ALIAS_MAX_PREFIX,
      placeholder: '例如 enjoy-ai-2026-hengdian-trip-final-guide-',
      value: alias?.filename_prefix || '', defaultValue: alias?.filename_prefix || '',
      autocomplete: 'off', spellcheck: false,
    });
    prefixLabel.append(prefixInput);

    const filterRow = node('div', null, 'form-row-two');
    const scopeLabel = node('label', '分类筛选（可选）');
    const scopeInput = node('input');
    Object.assign(scopeInput, {
      name: 'scope', maxLength: 40, placeholder: '例如 report；留空不限分类',
      value: alias?.scope || '', defaultValue: alias?.scope || '',
      autocomplete: 'off', spellcheck: false,
    });
    scopeLabel.append(scopeInput);
    const taskLabel = node('label', '关联任务 ID（可选）');
    const taskInput = node('input');
    Object.assign(taskInput, {
      name: 'task_id', type: 'number', min: '1', step: '1', placeholder: '例如 42',
      value: alias?.task_id ?? '', defaultValue: alias?.task_id ?? '',
    });
    taskLabel.append(taskInput);
    filterRow.append(scopeLabel, taskLabel);

    // 访问密码：留空=保持现状（新建时即不设密码）；填新密码会立即让旧的解锁 Cookie 失效。
    const passwordRow = node('div', null, 'form-row-two');
    const passwordLabel = node('label', alias?.has_password ? '访问密码（已设密码，留空保持不变）' : `访问密码（可选，至少 ${ALIAS_PASSWORD_MIN_CHARS} 位）`);
    const passwordInput = node('input');
    Object.assign(passwordInput, {
      name: 'password', type: 'password', maxLength: ALIAS_PASSWORD_MAX_CHARS,
      placeholder: alias?.has_password ? `至少 ${ALIAS_PASSWORD_MIN_CHARS} 位；留空保持现有密码` : `至少 ${ALIAS_PASSWORD_MIN_CHARS} 位；留空不设密码`,
      value: '', defaultValue: '', autocomplete: 'new-password', spellcheck: false,
    });
    passwordLabel.append(passwordInput);
    passwordRow.append(passwordLabel);

    let clearInput = null;
    if (alias?.has_password) {
      const clearLabel = node('label', null, 'file-alias-check');
      clearInput = node('input');
      Object.assign(clearInput, { type: 'checkbox', name: 'clear_password', checked: false, defaultChecked: false });
      clearLabel.append(clearInput, node('span', '清除密码（保存后恢复公开访问）'));
      passwordRow.append(clearLabel);
      // 填了新密码就不该再勾「清除」；清空新密码输入框后恢复可选。
      passwordInput.addEventListener('input', () => {
        if (!clearInput) return;
        if (passwordInput.value) {
          clearInput.checked = false;
          clearInput.disabled = true;
        } else {
          clearInput.disabled = false;
        }
      });
    }

    const rewriteLabel = node('label', null, 'file-alias-check');
    const rewriteInput = node('input');
    Object.assign(rewriteInput, { type: 'checkbox', name: 'rewrite_for_cn', checked: rewriteDefault, defaultChecked: rewriteDefault });
    rewriteLabel.append(rewriteInput, node('span', 'CN 访问优化（HTML 报告改用站内相对链接并移除 Google Fonts）'));

    const hintText = pinnedFileId
      ? `此短链固定到文件 ID ${pinnedFileId}，保存时会保留该固定关系，不会自动跟随新版本。`
      : '按「文件名前缀 + 后缀」匹配最新上传的一版，适合需要「改版后链接不变」的报告。';
    const hint = node('p', alias?.has_password
      ? `${hintText} 已设访问密码：首次打开要输密码，同一浏览器 30 天内记住。`
      : hintText, 'muted file-alias-hint');

    const footer = node('div', null, 'form-footer');
    const submit = node('button', submitLabel, 'primary');
    submit.type = 'submit';
    footer.append(submit, button('取消', () => onCancel?.(), 'secondary'));

    const errorEl = node('p', '', 'error');
    errorEl.setAttribute('role', 'alert');
    form.append(slugRow, prefixLabel, filterRow, passwordRow, rewriteLabel, hint, errorEl, footer);

    form.addEventListener('submit', async event => {
      event.preventDefault();
      errorEl.textContent = '';
      const result = validateFileAliasDraft({
        slug: slugInput.value,
        filename_prefix: prefixInput.value,
        filename_suffix: suffixInput.value,
        scope: scopeInput.value,
        task_id: taskInput.value,
        rewrite_for_cn: rewriteInput.checked,
        password: passwordInput.value,
        clear_password: Boolean(clearInput?.checked),
      }, { pinnedFileId });
      if (!result.ok) {
        errorEl.textContent = result.error;
        const target = result.error.includes('slug') ? slugInput
          : result.error.includes('filename_prefix') ? prefixInput
          : result.error.includes('filename_suffix') ? suffixInput
          : result.error.includes('密码') ? passwordInput
          : result.error.startsWith('scope') ? scopeInput : taskInput;
        target.focus();
        return;
      }
      submit.disabled = true;
      try {
        await onSubmit(result.payload);
        await onDone?.(result.payload);
      } catch (cause) {
        // 后端返回的中文错误原样展示，例如 400 校验、403 权限、404 不存在。
        errorEl.textContent = cause.message || '保存失败';
      } finally {
        submit.disabled = false;
      }
    });
    return form;
  }

  function buildAliasCreateBox() {
    const box = node('details', null, 'tool-fold file-alias-create');
    box.id = 'fileAliasCreateBox';
    const summary = node('summary', '新建固定链接', 'tool-button');
    const form = buildAliasForm({
      submitLabel: '创建固定链接',
      onSubmit: payload => api('/api/file-aliases', 'POST', payload),
      onDone: async payload => {
        box.open = false;
        form.reset();
        notify(`已保存固定链接 /s/${payload.slug}`);
        await refreshAliases({ force: true });
      },
      onCancel: () => {
        box.open = false;
        form.reset();
      },
    });
    box.append(summary, form);
    return box;
  }

  function openAliasEditor(card, alias) {
    card.querySelector('.file-alias-editor')?.remove();
    card.querySelector('.file-alias-confirm')?.remove();
    const editor = buildAliasForm({
      alias,
      submitLabel: '保存修改',
      onSubmit: payload => api(`/api/file-aliases/${encodeURIComponent(alias.slug)}`, 'PUT', payload),
      onDone: async payload => {
        editor.remove();
        notify(`已更新固定链接 /s/${payload.slug}`);
        await refreshAliases({ force: true });
      },
      onCancel: () => editor.remove(),
    });
    editor.classList.add('file-alias-editor');
    card.append(editor);
    editor.scrollIntoView({ block: 'nearest' });
    editor.querySelector('input[name="filename_prefix"]')?.focus();
  }

  function confirmAliasDelete(card, alias) {
    card.querySelector('.file-alias-confirm')?.remove();
    const box = node('div', null, 'account-confirm file-alias-confirm');
    const errorEl = node('p', '', 'error');
    errorEl.setAttribute('role', 'alert');
    const row = node('div', null, 'action-row');
    row.append(
      button('确认删除', async () => {
        errorEl.textContent = '';
        try {
          await api(`/api/file-aliases/${encodeURIComponent(alias.slug)}`, 'DELETE');
          box.remove();
          notify(`已删除固定链接 /s/${alias.slug}`);
          await refreshAliases({ force: true });
        } catch (cause) {
          errorEl.textContent = cause.message || '删除失败';
        }
      }, 'danger'),
      button('取消', () => box.remove(), 'secondary')
    );
    box.append(
      node('p', `确定删除固定链接「/s/${alias.slug}」？删除后该短链立即 404，已经发出去的链接会失效。`),
      row,
      errorEl
    );
    card.append(box);
    box.scrollIntoView({ block: 'nearest' });
  }

  async function refreshAliases({ force = false } = {}) {
    if (user()?.role !== 'admin') {
      aliasSection();
      return;
    }
    if (aliasFormBusy()) return;
    const current = ++aliasesTicket, me = user();
    aliasSection();
    if (!aliasesLoaded) renderAliasList();
    try {
      const data = await api('/api/file-aliases');
      if (current !== aliasesTicket || user() !== me) return;
      aliases = Array.isArray(data?.aliases) ? data.aliases : [];
      aliasesLoaded = true;
      aliasesError = '';
    } catch (error) {
      if (current !== aliasesTicket || user() !== me) return;
      aliasesLoaded = true;
      aliasesError = error.message || '无法载入固定链接';
    }
    aliasSection();
    renderAliasList();
  }

  function render() {
    const listEl = document.getElementById('filesList');
    const countEl = document.getElementById('filesCount');
    const chipsEl = document.getElementById('filesScopeChips');
    const fmtEl = document.getElementById('filesFormatFilter');
    if (!listEl || !countEl || !chipsEl) return;

    renderStats();
    syncUploadTasks();
    aliasSection();

    const uploadBox = document.getElementById('uploadFileBox');
    if (uploadBox) uploadBox.hidden = !['admin', 'publisher'].includes(user()?.role);

    chipsEl.replaceChildren(...SCOPE_FILTERS.map(item => {
      const active = scope === item.key;
      const chip = node('button', item.label, `channel-chip${active ? ' active' : ''}`);
      chip.type = 'button';
      chip.setAttribute('aria-pressed', String(active));
      chip.addEventListener('click', () => { scope = item.key; render(); });
      return chip;
    }));

    if (fmtEl && fmtEl.value !== format) fmtEl.value = format;
    for (const btn of document.querySelectorAll('[data-files-view]')) {
      const active = btn.dataset.filesView === viewMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    const rows = filtered();
    countEl.textContent = `${rows.length} 个`;
    listEl.replaceChildren();

    if (!loaded) {
      listEl.className = 'files-list';
      listEl.append(node('p', '正在载入 R2 档案…', 'muted files-empty'));
      return;
    }
    if (!rows.length) {
      listEl.className = 'files-list';
      listEl.append(node('p', files.length ? '没有符合筛选条件的档案。' : '还没有上传到 R2 的档案。Agent 发布网页报告或调用 /api/files 上传后会自动集中展示在这里。', 'muted files-empty'));
      return;
    }

    if (viewMode === 'grouped') {
      renderGrouped(listEl, rows);
    } else if (viewMode === 'list') {
      listEl.className = 'files-list';
      for (const file of rows) listEl.append(buildListRow(file));
    } else {
      listEl.className = 'files-gallery';
      for (const file of rows) listEl.append(buildGalleryCard(file));
    }
  }

  function wire() {
    const searchEl = document.getElementById('filesSearch');
    if (searchEl && !searchEl.dataset.wired) {
      searchEl.dataset.wired = '1';
      searchEl.addEventListener('input', () => { query = searchEl.value; render(); });
    }
    const fmtEl = document.getElementById('filesFormatFilter');
    if (fmtEl && !fmtEl.dataset.wired) {
      fmtEl.dataset.wired = '1';
      fmtEl.replaceChildren(...FORMAT_OPTIONS.map(o => new Option(o.label, o.key)));
      fmtEl.addEventListener('change', () => { format = fmtEl.value; render(); });
    }
    for (const btn of document.querySelectorAll('[data-files-view]')) {
      if (btn.dataset.wired) continue;
      btn.dataset.wired = '1';
      btn.addEventListener('click', () => { viewMode = btn.dataset.filesView; render(); });
    }
    const refreshBtn = document.getElementById('filesRefresh');
    if (refreshBtn && !refreshBtn.dataset.wired) {
      refreshBtn.dataset.wired = '1';
      refreshBtn.addEventListener('click', () => refresh({ force: true }));
    }
    const uploadForm = document.getElementById('uploadFileForm');
    if (uploadForm && !uploadForm.dataset.wired) {
      uploadForm.dataset.wired = '1';
      uploadForm.addEventListener('submit', async event => {
        event.preventDefault();
        const send = uploadForm.querySelector('button[type="submit"]');
        const errEl = document.getElementById('uploadFileError');
        if (errEl) errEl.textContent = '';
        const formData = new FormData(uploadForm);
        const picked = formData.get('file');
        if (!picked || !picked.size) { if (errEl) errEl.textContent = '请先选择要上传的文件'; return; }
        send.disabled = true;
        try {
          const response = await fetch('/api/files', { method: 'POST', credentials: 'same-origin', body: formData });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || `上传失败（${response.status}）`);
          uploadForm.reset();
          const box = document.getElementById('uploadFileBox');
          if (box) box.open = false;
          notify(`已上传到 R2：${data.filename || picked.name}`);
          await refresh({ force: true });
        } catch (error) {
          if (errEl) errEl.textContent = error.message;
        } finally {
          send.disabled = false;
        }
      });
    }
  }

  async function refresh({ force = false } = {}) {
    wire();
    if (!force && loaded && files.length) render();
    const currentTicket = ++ticket, me = user();
    const aliasLoad = refreshAliases({ force });
    try {
      const data = await api('/api/files?limit=100');
      if (currentTicket !== ticket || user() !== me) return;
      files = data.files || [];
      loaded = true;
      render();
    } catch (error) {
      if (currentTicket !== ticket || user() !== me) return;
      loaded = true;
      const listEl = document.getElementById('filesList');
      if (listEl) {
        listEl.className = 'files-list';
        listEl.replaceChildren(node('p', `无法载入 R2 档案：${error.message}`, 'error'));
      }
    } finally {
      await aliasLoad;
    }
  }

  function reset() {
    ticket++;
    aliasesTicket++;
    files = [];
    loaded = false;
    scope = '';
    format = '';
    viewMode = 'gallery';
    query = '';
    aliases = [];
    aliasesLoaded = false;
    aliasesError = '';
    closePreview();
    document.getElementById('fileAliasesSection')?.remove();
    const searchEl = document.getElementById('filesSearch');
    if (searchEl) searchEl.value = '';
    document.getElementById('filesStats')?.replaceChildren();
    document.getElementById('filesList')?.replaceChildren();
  }

  return { refresh, render, reset, openPreview, closePreview };
}
