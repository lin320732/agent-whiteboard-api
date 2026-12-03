import { originAllowed, permit } from './auth.js';
import { FILE_ALIAS_SLUG_RE, parsePublicAliasPath, parsePublicFilePath } from './public-file-path.js';

export { FILE_ALIAS_SLUG_RE, parsePublicAliasPath, parsePublicFilePath };

function randomToken(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return `${prefix}${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
}

export const FILES_SCHEMA = `
CREATE TABLE IF NOT EXISTS stored_files (id TEXT PRIMARY KEY, r2_key TEXT NOT NULL UNIQUE, filename TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', content_type TEXT NOT NULL, size INTEGER NOT NULL, uploader_id INTEGER NOT NULL, task_id INTEGER, scope TEXT NOT NULL DEFAULT 'general', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS stored_files_task ON stored_files(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stored_files_uploader ON stored_files(uploader_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stored_files_created ON stored_files(created_at DESC);
CREATE TABLE IF NOT EXISTS file_aliases (slug TEXT PRIMARY KEY, file_id TEXT, filename_prefix TEXT NOT NULL DEFAULT '', filename_suffix TEXT NOT NULL DEFAULT '', task_id INTEGER, scope TEXT NOT NULL DEFAULT '', rewrite_for_cn INTEGER NOT NULL DEFAULT 1, created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, password_hash TEXT NOT NULL DEFAULT '', password_salt TEXT NOT NULL DEFAULT '', password_iterations INTEGER NOT NULL DEFAULT 0, password_updated_at TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS file_aliases_updated ON file_aliases(updated_at DESC, slug ASC);
CREATE TABLE IF NOT EXISTS wall_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '', images TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'visible', author_token_hash TEXT NOT NULL DEFAULT '', ip_hash TEXT NOT NULL DEFAULT '', parent_id INTEGER NOT NULL DEFAULT 0, attachments TEXT NOT NULL DEFAULT '[]', author_kind TEXT NOT NULL DEFAULT 'human', agent_principal_id INTEGER);
CREATE INDEX IF NOT EXISTS wall_posts_slug_created ON wall_posts(slug, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS wall_posts_slug_parent_created ON wall_posts(slug, parent_id, created_at ASC, id ASC);
CREATE TABLE IF NOT EXISTS wall_agent_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL, name TEXT NOT NULL, key_hash TEXT NOT NULL, scopes TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT NOT NULL DEFAULT '', last_used_at TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS wall_agent_keys_slug ON wall_agent_keys(slug);
CREATE INDEX IF NOT EXISTS wall_agent_keys_hash ON wall_agent_keys(key_hash);
CREATE TABLE IF NOT EXISTS wall_agent_grants (slug TEXT NOT NULL, principal_id INTEGER NOT NULL, can_reply INTEGER NOT NULL DEFAULT 1, can_post INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY(slug, principal_id));
CREATE INDEX IF NOT EXISTS wall_agent_grants_principal ON wall_agent_grants(principal_id);
`;

export async function initFilesSchema(db) {
  for (const sql of FILES_SCHEMA.split(';')) {
    const statement = sql.replace(/\s+/g, ' ').trim();
    if (statement) await db.exec(`${statement};`);
  }
}

export class FileError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
const fail = (message, status = 400) => { throw new FileError(message, status); };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, If-None-Match, Range, X-File-Name, X-File-Title, X-Task-Id',
  'Access-Control-Expose-Headers': 'ETag, Accept-Ranges, Content-Range, Content-Length',
};

const json = (data, status = 200) => new Response(JSON.stringify({ ok: true, ...data }, null, 2), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
});

const MIME_BY_EXT = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  xml: 'application/xml; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  pdf: 'application/pdf',
};

const EXT_BY_MIME = {
  'text/html': 'html',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'application/json': 'json',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'application/yaml': 'yaml',
  'application/xml': 'xml',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/svg+xml': 'svg',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
};

// Browser/system aliases are valid only for their matching extension.
const MIME_ALIASES_BY_EXT = {
  csv: ['application/vnd.ms-excel', 'text/plain'],
  tsv: ['text/plain'],
  yaml: ['text/yaml', 'text/x-yaml', 'application/x-yaml', 'text/plain'],
  yml: ['text/yaml', 'text/x-yaml', 'application/x-yaml', 'text/plain'],
  xml: ['text/xml'],
  md: ['text/x-markdown', 'text/plain'],
  jpg: ['image/jpg'],
  jpeg: ['image/jpg'],
};

// Unambiguous aliases allowed when a filename has no extension (never ms-excel or text/plain).
const EXTENSIONLESS_MIME_ALIASES = {
  'text/yaml': 'application/yaml',
  'text/x-yaml': 'application/yaml',
  'application/x-yaml': 'application/yaml',
  'text/xml': 'application/xml',
  'text/x-markdown': 'text/markdown',
  'image/jpg': 'image/jpeg',
};

const MAX_FILENAME_CHARS = 120;
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_OFFICE_BYTES = 20 * 1024 * 1024;
const MAX_MEDIA_BYTES = 80 * 1024 * 1024;
const OFFICE_MIMES = new Set([MIME_BY_EXT.docx, MIME_BY_EXT.xlsx, MIME_BY_EXT.pptx]);
const ATTACHMENT_ONLY_MIMES = new Set([
  ...OFFICE_MIMES, 'text/tab-separated-values', 'application/yaml', 'application/xml',
]);
const DOWNLOAD_ONLY_CSP = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// Hosted HTML reports run inside an opaque sandbox so they can render charts, styles
// and external libraries without ever accessing dashboard cookies or origin storage.
// allow-downloads lets mobile Safari/Chrome actually save PDFs from inside the sandbox;
// allow-popups-to-escape-sandbox keeps the target="_blank" PDF tab out of the sandbox so
// the browser's own viewer can display and save it. Browsers that do not know a keyword
// ignore it, so neither addition can break an existing client.
const REPORT_HTML_CSP = "default-src 'none'; base-uri 'none'; sandbox allow-scripts allow-forms allow-popups allow-downloads allow-popups-to-escape-sandbox; script-src 'unsafe-inline' 'unsafe-eval' https: blob:; style-src 'unsafe-inline' https:; img-src * data: blob:; font-src * data:; media-src * data: blob:; connect-src https:; frame-src https:;";
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:;";

function baseMime(raw) {
  return String(raw || '').split(';')[0].trim().toLowerCase();
}

function cleanBasename(raw) {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\x00-\x1f\x7f<>:"|?*#%]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.+$/, '');
}

function filenameExtension(filename) {
  const name = String(filename || '');
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function truncateWithExtension(stem, ext) {
  const suffix = `.${ext}`;
  const maxStem = Math.max(1, MAX_FILENAME_CHARS - suffix.length);
  const safeStem = Array.from(stem).slice(0, maxStem).join('').replace(/[-.]+$/, '') || 'file';
  return `${safeStem}${suffix}`;
}

export function sanitizeFilename(raw, fallbackMime = '') {
  const cleaned = cleanBasename(raw);
  if (!fallbackMime) return cleaned;
  const base = baseMime(fallbackMime);
  const defaultExt = EXT_BY_MIME[base] || 'bin';
  if (!cleaned) return `file.${defaultExt}`;
  const dot = cleaned.lastIndexOf('.');
  if (dot < 0) return truncateWithExtension(cleaned, defaultExt);
  const stem = cleaned.slice(0, dot);
  const ext = cleaned.slice(dot + 1);
  return truncateWithExtension(stem || 'file', ext || defaultExt);
}

function filenameContentType(filename) {
  const ext = filenameExtension(filename);
  return Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : '';
}

function isTextContentType(contentType) {
  const mime = baseMime(contentType);
  return mime.startsWith('text/') || mime === 'application/json' || mime === 'application/yaml' || mime === 'application/xml' || mime === 'image/svg+xml';
}

function resolveContentType(rawType, filename) {
  const unsupported = () => fail('不支持的档案类型；支持 HTML、Markdown、TXT、JSON、CSV、TSV、YAML、XML、Office 文档（DOCX/XLSX/PPTX）、图片（PNG/JPG/WebP/GIF/SVG/AVIF）、视频（MP4/WebM/MOV）、音频（MP3/WAV/OGG/M4A）与 PDF');
  const ext = filenameExtension(filename);
  const inferredType = filenameContentType(filename);
  // A supported MIME must never allow an unsupported extension into storage.
  if (ext && !inferredType) unsupported();
  let mime = baseMime(rawType);
  if ((!mime || mime === 'application/octet-stream') && inferredType) return inferredType;
  if (ext) {
    if (Object.hasOwn(MIME_ALIASES_BY_EXT, ext) && MIME_ALIASES_BY_EXT[ext].includes(mime)) mime = baseMime(inferredType);
  } else if (Object.hasOwn(EXTENSIONLESS_MIME_ALIASES, mime)) {
    mime = EXTENSIONLESS_MIME_ALIASES[mime];
  }
  if (!Object.hasOwn(EXT_BY_MIME, mime)) unsupported();
  if (inferredType && baseMime(inferredType) !== mime) fail('声明的档案类型与文件扩展名不符，请使用对应的 content_type');
  return MIME_BY_EXT[EXT_BY_MIME[mime]];
}

function maxBytesForMime(contentType) {
  const mime = baseMime(contentType);
  if (isTextContentType(contentType)) return MAX_TEXT_BYTES;
  if (OFFICE_MIMES.has(mime)) return MAX_OFFICE_BYTES;
  if (mime.startsWith('image/')) return MAX_IMAGE_BYTES;
  return MAX_MEDIA_BYTES;
}

function decodeBase64(b64) {
  const cleaned = String(b64 || '').trim().replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (!cleaned) fail('base64 内容不能为空');
  let binary;
  try {
    binary = atob(cleaned);
  } catch {
    fail('无效的 base64 编码');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseTaskId(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) fail('task_id 须为正整数');
  return n;
}

function parseScope(raw, hasTask) {
  if (raw == null || raw === '') return hasTask ? 'task' : 'general';
  const s = String(raw).trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(s)) fail('scope 仅支持 1–40 位英数字、下划线或连字符');
  return s;
}

export const DEFAULT_PUBLIC_API_ORIGIN = 'https://agent-whiteboard-api.penzibdc.workers.dev';

export function buildFilePath(id, filename) {
  return `/api/files/${id}/${encodeURIComponent(filename)}`;
}

export function buildFileUrl(requestUrl, id, filename, env = null) {
  const u = new URL(requestUrl);
  const origin = u.hostname === 'api.internal'
    ? String(env?.PUBLIC_API_ORIGIN || DEFAULT_PUBLIC_API_ORIGIN).replace(/\/$/, '')
    : u.origin;
  return `${origin}${buildFilePath(id, filename)}`;
}

export function buildMarkdownEmbed(title, url, contentType) {
  const label = String(title || '文件').replace(/[\[\]\r\n]/g, ' ').trim() || '文件';
  const mime = baseMime(contentType);
  if (mime.startsWith('image/')) return `![${label}](${url})`;
  if (mime.startsWith('video/')) return `![video: ${label}](${url})`;
  if (mime.startsWith('audio/')) return `![audio: ${label}](${url})`;
  return `[${label}](${url})`;
}

export async function storeUploadedFile(env, principal, requestUrl, {
  filename,
  title = '',
  contentType,
  bytes,
  taskId = null,
  scope = null,
}) {
  if (!env.FILES) fail('R2 存储桶未配置（env.FILES）', 503);
  if (!(bytes instanceof Uint8Array)) fail('无效档案内容');
  if (bytes.byteLength === 0) fail('档案内容不能为空');
  const cleanedName = sanitizeFilename(filename);
  const resolvedType = resolveContentType(contentType, cleanedName);
  const safeName = sanitizeFilename(cleanedName, resolvedType);
  const limit = maxBytesForMime(resolvedType);
  if (bytes.byteLength > limit) {
    fail(`档案大小超过上限（当前 ${bytes.byteLength} 字节，该类型上限为 ${Math.round(limit / 1024 / 1024)} MB）`, 413);
  }
  const parsedTaskId = parseTaskId(taskId);
  if (parsedTaskId != null) {
    const task = await env.DB.prepare('SELECT id FROM tasks WHERE id=?').bind(parsedTaskId).first();
    if (!task) fail('关联的任务不存在', 404);
  }
  const resolvedScope = parseScope(scope, parsedTaskId != null);
  const safeTitle = String(title || '').trim().slice(0, 200) || safeName;
  const id = randomToken('f_');
  const r2Key = `files/${id}/${safeName}`;
  const createdAt = new Date().toISOString();

  await env.FILES.put(r2Key, bytes, {
    httpMetadata: { contentType: resolvedType },
    customMetadata: {
      id,
      filename: safeName,
      title: safeTitle,
      uploader_id: String(principal.id),
      ...(parsedTaskId ? { task_id: String(parsedTaskId) } : {}),
      scope: resolvedScope,
      created_at: createdAt,
    },
  });

  await env.DB.prepare(
    'INSERT INTO stored_files (id, r2_key, filename, title, content_type, size, uploader_id, task_id, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, r2Key, safeName, safeTitle, resolvedType, bytes.byteLength, principal.id, parsedTaskId, resolvedScope, createdAt).run();

  const path = buildFilePath(id, safeName);
  const url = buildFileUrl(requestUrl, id, safeName, env);
  return {
    id,
    path,
    url,
    raw_url: url,
    json_url: `${url}?format=json`,
    markdown_embed: buildMarkdownEmbed(safeTitle, url, resolvedType),
    filename: safeName,
    title: safeTitle,
    content_type: resolvedType,
    size: bytes.byteLength,
    size_bytes: bytes.byteLength,
    task_id: parsedTaskId,
    scope: resolvedScope,
    created_at: createdAt,
  };
}

async function parseUploadRequest(request, url, pathFilename = null) {
  const headerType = baseMime(request.headers.get('Content-Type'));
  const queryName = pathFilename || url.searchParams.get('filename') || request.headers.get('X-File-Name') || '';
  const queryTitle = url.searchParams.get('title') || request.headers.get('X-File-Title') || '';
  const queryTaskId = url.searchParams.get('task_id') ?? url.searchParams.get('taskId') ?? request.headers.get('X-Task-Id');
  const queryScope = url.searchParams.get('scope');

  if (headerType === 'multipart/form-data') {
    const form = await request.formData().catch(() => null);
    if (!form) fail('无效的表单上传数据');
    const file = form.get('file');
    const textContent = form.get('content') ?? form.get('html');
    const filename = String(form.get('filename') || (file && typeof file.name === 'string' ? file.name : '') || queryName || 'report.html');
    const title = String(form.get('title') || queryTitle || '');
    const taskId = form.get('task_id') ?? form.get('taskId') ?? queryTaskId;
    const scope = form.get('scope') ?? queryScope;
    const explicitType = form.get('content_type') || (file && file.type) || '';
    let bytes;
    if (file && typeof file.arrayBuffer === 'function') {
      bytes = new Uint8Array(await file.arrayBuffer());
    } else if (typeof textContent === 'string') {
      bytes = new TextEncoder().encode(textContent);
    } else {
      fail('请在表单中提供 file 或 content 字段');
    }
    return { filename, title, contentType: explicitType, bytes, taskId, scope };
  }

  // Raw JSON upload: either a JSON API envelope {content/html/base64, filename, ...}
  // or raw body when X-File-Name / pathFilename is explicitly non-JSON or envelope fields exist.
  if (headerType === 'application/json' && !pathFilename) {
    const b = await request.json().catch(() => null);
    if (!b || typeof b !== 'object' || Array.isArray(b)) fail('无效 JSON');
    const hasContent = typeof b.content === 'string' || typeof b.html === 'string' || typeof b.base64 === 'string';
    if (!hasContent) fail('请提供 content（或 html）文本，或 base64 编码内容');
    const isBase64 = typeof b.base64 === 'string';
    const isHtml = typeof b.html === 'string';
    const filename = sanitizeFilename(b.filename || queryName || (isHtml ? 'report.html' : 'file'));
    const dataUrlType = isBase64 ? /^data:([^;,]+)(?:;[^,]*)?;base64,/i.exec(b.base64.trim())?.[1] : '';
    // application/json describes the envelope. Resolve the file's own MIME before
    // naming it or applying size limits; Base64 media must never default to HTML.
    const contentType = b.content_type || dataUrlType || (isHtml ? 'text/html' : filenameContentType(filename)) || (isBase64 ? '' : 'text/html');
    if (isBase64 && !contentType) fail('base64 档案须提供 content_type、带类型的 Data URL 或可识别的文件扩展名');
    const resolvedType = resolveContentType(contentType, filename);
    if (b.content_type && dataUrlType && resolvedType !== resolveContentType(dataUrlType, filename)) fail('声明的档案类型与 Data URL 类型不符，请使用对应的 content_type');
    if (!isBase64 && !isTextContentType(resolvedType)) fail('二进制档案请使用 base64 字段或二进制直传，不能放在 content/html 文本字段');
    const bytes = isBase64
      ? decodeBase64(b.base64)
      : new TextEncoder().encode(isHtml ? b.html : b.content);
    return {
      filename,
      title: b.title || queryTitle || '',
      contentType: resolvedType,
      bytes,
      taskId: b.task_id ?? b.taskId ?? queryTaskId,
      scope: b.scope ?? queryScope,
    };
  }

  // Direct binary / raw text body upload (POST /api/files or PUT /api/files/:filename)
  const buf = await request.arrayBuffer().catch(() => null);
  if (!buf) fail('无法读取上传内容');
  return {
    filename: queryName || 'file',
    title: queryTitle,
    contentType: headerType || '',
    bytes: new Uint8Array(buf),
    taskId: queryTaskId,
    scope: queryScope,
  };
}

function normalizeEtag(raw) {
  const trimmed = String(raw || '').trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
}

function etagMatches(ifNoneMatch, currentEtag) {
  if (!ifNoneMatch || !currentEtag) return false;
  const target = normalizeEtag(currentEtag);
  if (!target) return false;
  for (const part of String(ifNoneMatch).split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token === '*') return true;
    if (normalizeEtag(token) === target) return true;
  }
  return false;
}

function parseSingleRange(rangeHeader, totalSize) {
  const match = /^\s*bytes\s*=\s*(.+?)\s*$/i.exec(String(rangeHeader || ''));
  if (!match || match[1].includes(',')) return { kind: 'ignore' };
  const spec = /^(\d*)-(\d*)$/.exec(match[1]);
  if (!spec || (!spec[1] && !spec[2])) return { kind: 'ignore' };
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return { kind: 'unsatisfiable' };
  const total = BigInt(totalSize);
  if (!spec[1]) {
    const suffix = BigInt(spec[2]);
    if (suffix <= 0n) return { kind: 'unsatisfiable' };
    const length = suffix >= total ? totalSize : Number(suffix);
    return { kind: 'range', start: totalSize - length, end: totalSize - 1, length };
  }
  const startBig = BigInt(spec[1]);
  if (startBig >= total) return { kind: 'unsatisfiable' };
  const start = Number(startBig);
  if (!spec[2]) {
    return { kind: 'range', start, end: totalSize - 1, length: totalSize - start };
  }
  const endBig = BigInt(spec[2]);
  if (endBig < startBig) return { kind: 'unsatisfiable' };
  const end = endBig >= total ? totalSize - 1 : Number(endBig);
  return { kind: 'range', start, end, length: end - start + 1 };
}

function errorResponse(e) {
  return new Response(JSON.stringify({ ok: false, error: e.message }), {
    status: e.status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...CORS,
    },
  });
}

function buildCommonFileHeaders({
  contentType,
  filename,
  download = false,
  cacheControl,
  acceptRanges,
  etag = null,
  contentLength = null,
  rangeSpec = null,
  totalSize = null,
}) {
  const mime = baseMime(contentType);
  const headers = new Headers(CORS);
  headers.set('Content-Type', contentType);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cache-Control', cacheControl);
  headers.set('Accept-Ranges', acceptRanges);
  if (etag) headers.set('ETag', etag);
  if (Number.isFinite(contentLength)) headers.set('Content-Length', String(contentLength));
  if (rangeSpec) headers.set('Content-Range', `bytes ${rangeSpec.start}-${rangeSpec.end}/${totalSize}`);

  const isAttachment = download || ATTACHMENT_ONLY_MIMES.has(mime);
  const disposition = isAttachment ? 'attachment' : 'inline';
  const asciiName = filename.replace(/[^A-Za-z0-9._-]/g, '_') || 'file';
  const encodedName = encodeURIComponent(filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  headers.set('Content-Disposition', `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`);

  if (mime === 'text/html') {
    headers.set('Content-Security-Policy', REPORT_HTML_CSP);
  } else if (mime === 'image/svg+xml') {
    headers.set('Content-Security-Policy', SVG_CSP);
  } else if (ATTACHMENT_ONLY_MIMES.has(mime)) {
    headers.set('Content-Security-Policy', DOWNLOAD_ONLY_CSP);
  }
  return headers;
}

async function fetchR2Object(filesBinding, key, mode) {
  if (mode === 'head') {
    if (typeof filesBinding.head === 'function') return filesBinding.head(key);
    const fallback = await filesBinding.get(key);
    if (fallback && typeof fallback.body?.cancel === 'function') {
      await fallback.body.cancel().catch(() => {});
    }
    return fallback;
  }
  return filesBinding.get(key);
}

const GOOGLE_FONTS_URL_RE = /^(?:https?:)?\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com)(?:[/?#]|$)/i;
const SCRIPT_OR_LINK_RE = /(<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/script>)|(<link\b(?:"[^"]*"|'[^']*'|[^>"'])*>)/gi;
const LINK_HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const STYLE_BLOCK_RE = /(<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)(<\/style>)/gi;
const CSS_IMPORT_RE = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)|"([^"]*)"|'([^']*)')[^;{}]*(?:;|$)/gi;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cnRewriteOrigins(env = null) {
  const candidates = [DEFAULT_PUBLIC_API_ORIGIN];
  if (env?.PUBLIC_API_ORIGIN) candidates.push(String(env.PUBLIC_API_ORIGIN));
  const origins = [];
  const seen = new Set();
  for (const raw of candidates) {
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    origins.push(trimmed);
  }
  return origins;
}

function isGoogleFontsUrl(rawUrl) {
  const cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
  return GOOGLE_FONTS_URL_RE.test(cleaned);
}

// One pass over content that must not be rewritten verbatim (<script>, <style>, comments)
// plus the <a> opening tags we do normalise, so anchors inside scripts/styles are skipped.
const PROTECTED_OR_ANCHOR_RE = /(<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/script>)|(<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/style>)|(<!--[\s\S]*?-->)|(<a\b(?:"[^"]*"|'[^']*'|[^>"'])*>)/gi;
const QUERY_SEGMENT_ENTITY_RE = /^&(?:amp|#0*38|#x0*26);/i;
const DOWNLOAD_FLAG_VALUES = new Set(['', '1', 'true']);

function isApiFilesHref(rawHref) {
  const href = String(rawHref || '').trim();
  if (!href) return false;
  if (href.startsWith('/api/files/')) return true;
  try {
    return new URL(href, 'https://relative.invalid').pathname.startsWith('/api/files/');
  } catch {
    return false;
  }
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// `?download=1` / `?download=true` (and the bare flag) force an attachment response on
// /api/files/; mobile browsers then fail to preview or save the PDF. Keep every other param.
function isDownloadQuerySegment(segment) {
  const eq = segment.indexOf('=');
  const rawKey = eq < 0 ? segment : segment.slice(0, eq);
  const rawValue = eq < 0 ? '' : segment.slice(eq + 1);
  if (safeDecode(rawKey).trim().toLowerCase() !== 'download') return false;
  return DOWNLOAD_FLAG_VALUES.has(safeDecode(rawValue).trim().toLowerCase());
}

function splitQuerySegments(query) {
  const segments = [];
  let i = 0;
  while (i <= query.length) {
    let j = i;
    while (j < query.length && query[j] !== '&') j++;
    const value = query.slice(i, j);
    let sep = '';
    if (j < query.length) {
      const entity = QUERY_SEGMENT_ENTITY_RE.exec(query.slice(j));
      sep = entity ? entity[0] : '&';
      j += sep.length;
    }
    segments.push({ value, sep });
    if (!sep) break;
    i = j;
  }
  return segments;
}

function stripDownloadQueryParams(href) {
  const hashIndex = href.indexOf('#');
  const hash = hashIndex >= 0 ? href.slice(hashIndex) : '';
  const base = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
  const qIndex = base.indexOf('?');
  if (qIndex < 0) return href;
  const path = base.slice(0, qIndex);
  const query = base.slice(qIndex + 1);
  if (!query) return href;
  const segments = splitQuerySegments(query);
  const kept = segments.filter(segment => !isDownloadQuerySegment(segment.value));
  if (kept.length === segments.length) return href;
  const rebuilt = kept
    .map((segment, index) => (index < kept.length - 1 ? `${segment.value}${segment.sep || '&'}` : segment.value))
    .join('');
  return `${path}${rebuilt ? `?${rebuilt}` : ''}${hash}`;
}

function replaceAttributeValue(rawAttribute, nextValue) {
  const eq = rawAttribute.indexOf('=');
  if (eq < 0) return rawAttribute;
  const head = rawAttribute.slice(0, eq + 1);
  const rest = rawAttribute.slice(eq + 1);
  const leading = /^\s*/.exec(rest)[0];
  const body = rest.slice(leading.length);
  const quote = body[0] === '"' || body[0] === "'" ? body[0] : '"';
  const safe = String(nextValue).replaceAll(quote, quote === '"' ? '&quot;' : '&#39;');
  return `${head}${leading}${quote}${safe}${quote}`;
}

function rewriteAnchorTagForApiFiles(tag) {
  const attributes = [];
  const attributeRe = /\s+([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attributeRe.exec(tag)) !== null) {
    attributes.push({
      name: match[1].toLowerCase(),
      raw: match[0],
      value: match[2] ?? match[3] ?? match[4] ?? null,
    });
    if (match[0].length === 0) attributeRe.lastIndex += 1;
  }
  const hrefAttribute = attributes.find(attribute => attribute.name === 'href' && attribute.value !== null);
  if (!hrefAttribute || !isApiFilesHref(hrefAttribute.value)) return tag;
  const nextHref = stripDownloadQueryParams(hrefAttribute.value);
  const hasDownloadAttribute = attributes.some(attribute => attribute.name === 'download');
  if (!hasDownloadAttribute && nextHref === hrefAttribute.value) return tag;
  const parts = [];
  for (const attribute of attributes) {
    if (attribute.name === 'download') continue;
    parts.push(attribute.name === 'href' ? replaceAttributeValue(attribute.raw, nextHref) : attribute.raw);
  }
  return `${tag.slice(0, 2)}${parts.join('')}${tag.endsWith('/>') ? '/>' : '>'}`;
}

// 报告页右下角的「图墙 · 足迹」悬浮入口：固定定位、纯内联样式 + 普通 <a>，
// 不用脚本；折叠靠原生 <details>，所以沙盒 CSP 不需要放行任何脚本或外部资源。
const WALL_ENTRY_MARKER = 'data-wall-entry';
const WALL_ENTRY_RE = new RegExp(`\\s${WALL_ENTRY_MARKER}(?=[\\s=>/])`, 'i');

function wallEntryBlock(slug) {
  const href = `/s/${encodeURIComponent(slug)}/wall`;
  const shell = "position:fixed;right:16px;bottom:16px;z-index:2147483000;margin:0;padding:0;text-align:right;font:13px/1.4 -apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif";
  const closer = "list-style:none;display:flex;align-items:center;justify-content:center;width:22px;height:22px;margin:0 0 4px auto;padding:0;border:0;border-radius:999px;background:rgba(17,24,39,.55);color:#fff;cursor:pointer;font-size:14px;line-height:1";
  const button = "display:inline-flex;align-items:center;gap:6px;padding:10px 14px;border-radius:999px;background:#0d7a6b;color:#fff;font-weight:600;text-decoration:none;box-shadow:0 6px 18px rgba(15,23,42,.22)";
  return `<details ${WALL_ENTRY_MARKER} open style="${shell}">`
    + `<summary style="${closer}" title="收起图墙入口" aria-label="收起图墙入口">×</summary>`
    + `<a href="${href}" target="_blank" rel="noopener" style="${button}">图墙 · 足迹</a>`
    + '</details>';
}

// 必须插在最后一个 </body> 之前（而不是之后），避免产出 </body> 之后的非法结构；
// 文档没有 body 结束标签时才追加到末尾。原文其余字节一律不动。
function appendWallEntry(html, slug) {
  const closeRe = /<\/body\s*>/gi;
  let lastClose = null;
  let match;
  while ((match = closeRe.exec(html)) !== null) lastClose = match;
  if (lastClose) return `${html.slice(0, lastClose.index)}${wallEntryBlock(slug)}${html.slice(lastClose.index)}`;
  return `${html}${wallEntryBlock(slug)}`;
}

// 入口与 rewrite_for_cn 无关：只要别名存在、HTML 报告可访问，就应该带上它。
// 幂等：报告里已经有 data-wall-entry 时不再重复插入。
export function injectWallEntry(html, slug) {
  const out = String(html ?? '');
  if (!slug || !FILE_ALIAS_SLUG_RE.test(slug) || WALL_ENTRY_RE.test(out)) return out;
  return appendWallEntry(out, slug);
}

export function rewriteHtmlForCn(html, env = null, { slug = '' } = {}) {
  let out = String(html ?? '');

  // 1. Rewrite R2 file links from workers.dev / PUBLIC_API_ORIGIN to relative /api/files/
  for (const origin of cnRewriteOrigins(env)) {
    const schemeMatch = /^https?:\/\/(.+)$/i.exec(origin);
    const pattern = schemeMatch
      ? `https?:\\/\\/${escapeRegex(schemeMatch[1])}\\/api\\/files\\/`
      : `${escapeRegex(origin)}\\/api\\/files\\/`;
    out = out.replace(new RegExp(pattern, 'gi'), '/api/files/');
  }

  // 2. Defensive fix: /api/files/ anchors must open inline with target="_blank" instead of
  // forcing an attachment, so keep downloaded links out of the sandbox CSP's way even if a
  // future report still renders download attributes or ?download=1.
  out = out.replace(PROTECTED_OR_ANCHOR_RE, (block, scriptBlock, styleBlock, comment, anchorTag) => {
    if (scriptBlock || styleBlock || comment) return block;
    return rewriteAnchorTagForApiFiles(anchorTag);
  });

  // 3. Remove Google Fonts <link ...> tags (never touching <script> blocks or unrelated <link> tags)
  out = out.replace(SCRIPT_OR_LINK_RE, (full, scriptBlock, linkTag) => {
    if (scriptBlock) return scriptBlock;
    const hrefMatch = LINK_HREF_RE.exec(linkTag);
    if (!hrefMatch) return linkTag;
    let rawHref = hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '';
    if (hrefMatch[3] && rawHref.endsWith('/') && linkTag.endsWith('/>')) {
      rawHref = rawHref.slice(0, -1);
    }
    return isGoogleFontsUrl(rawHref) ? '' : linkTag;
  });

  // 3. Remove @import rules targeting Google Fonts inside <style> blocks
  out = out.replace(STYLE_BLOCK_RE, (full, openTag, cssBody, closeTag) => {
    const cleanedCss = cssBody.replace(CSS_IMPORT_RE, (imp, u1, u2, u3, u4, u5) => {
      const rawUrl = u1 ?? u2 ?? u3 ?? u4 ?? u5 ?? '';
      return isGoogleFontsUrl(rawUrl) ? '' : imp;
    });
    return `${openTag}${cleanedCss}${closeTag}`;
  });

  // 4. 追加图墙入口（仅别名报告；报告正文一个字都不改，已有入口时不重复插入）
  return injectWallEntry(out, slug);
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// variant: 'cn3' 改写 + 入口、'cn3w' 只注入图墙入口（rewrite_for_cn=0 的 HTML）、'cn0' 原样字节。
// 三种响应的正文互不相同，所以校验值也必须不同；304 不会重发正文或 CSP，升级时必须换种子，
// 让缓存客户端重新取一次 200。
async function buildAliasEtag(row, object, variant, env = null) {
  const originSig = variant === 'cn3' ? cnRewriteOrigins(env).map(o => o.toLowerCase()).join('|') : '';
  const seed = [
    'alias-v2',
    row.id,
    object.httpEtag || `${row.r2_key}:${object.size ?? row.size ?? 0}`,
    variant,
    originSig,
  ].join('\0');
  const hex16 = (await sha256Hex(seed)).slice(0, 16);
  return `"s-${row.id}-${hex16}"`;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

export async function resolveAliasFile(db, alias) {
  if (alias.file_id) {
    return db.prepare('SELECT * FROM stored_files WHERE id=?').bind(alias.file_id).first();
  }
  if (!alias.filename_prefix) return null;
  let sql = "SELECT * FROM stored_files WHERE filename LIKE ? ESCAPE '\\' AND substr(filename, 1, length(?)) = ?";
  const args = [`${escapeLike(alias.filename_prefix)}%`, alias.filename_prefix, alias.filename_prefix];
  if (alias.filename_suffix) {
    sql += " AND filename LIKE ? ESCAPE '\\' AND length(filename) >= length(?) + length(?) AND substr(filename, -length(?)) = ?";
    args.push(`%${escapeLike(alias.filename_suffix)}`, alias.filename_prefix, alias.filename_suffix, alias.filename_suffix, alias.filename_suffix);
  }
  if (alias.task_id != null) {
    sql += ' AND task_id=?';
    args.push(alias.task_id);
  }
  if (alias.scope) {
    sql += ' AND scope=?';
    args.push(alias.scope);
  }
  sql += ' ORDER BY created_at DESC, rowid DESC LIMIT 1';
  return db.prepare(sql).bind(...args).first();
}

function buildAliasUrl(requestUrl, slug, env = null) {
  const boardOrigin = String(env?.BOARD_ORIGIN || '').trim().replace(/\/+$/, '');
  if (boardOrigin) return `${boardOrigin}/s/${slug}`;
  const u = new URL(requestUrl);
  const origin = u.hostname === 'api.internal'
    ? String(env?.PUBLIC_API_ORIGIN || DEFAULT_PUBLIC_API_ORIGIN).replace(/\/+$/, '')
    : u.origin;
  return `${origin}/s/${slug}`;
}

function formatAlias(row, requestUrl, env, resolved = null) {
  return {
    slug: row.slug,
    path: `/s/${row.slug}`,
    url: buildAliasUrl(requestUrl, row.slug, env),
    file_id: row.file_id || null,
    filename_prefix: row.filename_prefix || '',
    filename_suffix: row.filename_suffix || '',
    task_id: row.task_id ?? null,
    scope: row.scope || '',
    rewrite_for_cn: Boolean(row.rewrite_for_cn),
    // 只回「是否已设密码」；password_hash / password_salt / 迭代次数一律不出管理接口。
    has_password: Boolean(row.password_hash),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    resolved_file: resolved ? {
      id: resolved.id,
      filename: resolved.filename,
      title: resolved.title,
      content_type: resolved.content_type,
      size: resolved.size,
      created_at: resolved.created_at,
      path: buildFilePath(resolved.id, resolved.filename),
      url: buildFileUrl(requestUrl, resolved.id, resolved.filename, env),
    } : null,
  };
}

// ---- 固定短链访问密码（/s/:slug 门禁） ----
// 密码只保存 PBKDF2-SHA256 验证值（每别名随机盐、100000 次迭代，Workers 平台的 PBKDF2 上限）；明文密码不进数据库、
// 不进日志、不进错误信息，也不由任何管理接口回传。解锁 Cookie 是用 ALIAS_GATE_SECRET 作
// 密钥的 HMAC-SHA256（消息 = slug + 当前密码验证值），因此改密码后旧 Cookie 自动失效。
const ALIAS_PASSWORD_MIN_CHARS = 4;
const ALIAS_PASSWORD_MAX_CHARS = 256;
// Cloudflare Workers 的 WebCrypto 把 PBKDF2 迭代次数上限卡在 100000（150000 会抛
// NotSupportedError 变成 500），所以取平台允许的最大值；本地 miniflare 不限，测不出这个问题。
const ALIAS_PASSWORD_ITERATIONS = 100000;
const ALIAS_GATE_COOKIE_PREFIX = 'wba_';
const ALIAS_GATE_COOKIE_MAX_AGE = 2592000;
const ALIAS_GATE_FAIL_LIMIT = 5;
const ALIAS_GATE_LOCK_MS = 60 * 1000;
const ALIAS_GATE_BODY_MAX_BYTES = 4096;
const ALIAS_GATE_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'";
const ALIAS_UNLOCK_PATH_RE = /^\/s\/([^/]+)\/unlock\/?$/;
// best-effort 限速：isolate 内存级，重启即清零，只用来挡住同一 IP 对同一 slug 的连续试密码。
const gateFailures = new Map();

function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function constantTimeEqualHex(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function deriveAliasPasswordHash(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

function aliasGateSecret(env) {
  return String(env?.ALIAS_GATE_SECRET || '').trim();
}

function parseAliasPasswordChange(body) {
  const clearFlag = body.clear_password;
  if (clearFlag !== undefined && clearFlag !== true && clearFlag !== false) fail('clear_password 须为布尔值', 400);
  const wantsClear = clearFlag === true;
  if (body.password === undefined) return wantsClear ? { mode: 'clear' } : { mode: 'keep' };
  if (typeof body.password !== 'string') fail('password 须为字符串', 400);
  if (wantsClear) fail('password 与 clear_password 不能同时设置', 400);
  if (body.password === '') return { mode: 'clear' };
  if (body.password.includes('\u0000')) fail('password 不能包含空字符', 400);
  const length = [...body.password].length;
  if (length < ALIAS_PASSWORD_MIN_CHARS) fail(`访问密码至少 ${ALIAS_PASSWORD_MIN_CHARS} 个字符`, 400);
  if (length > ALIAS_PASSWORD_MAX_CHARS) fail(`password 不能超过 ${ALIAS_PASSWORD_MAX_CHARS} 个字符`, 400);
  return { mode: 'set', password: body.password };
}

// 校验通过后才做 PBKDF2，避免无效请求白跑 100000 次迭代；返回值不含明文密码。
async function resolveAliasPasswordChange(env, change, now) {
  if (change.mode !== 'set') return change;
  if (!aliasGateSecret(env)) fail('服务器未配置访问密码密钥（ALIAS_GATE_SECRET），暂时不能设置访问密码', 503);
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  return {
    mode: 'set',
    record: {
      password_hash: await deriveAliasPasswordHash(change.password, salt, ALIAS_PASSWORD_ITERATIONS),
      password_salt: salt,
      password_iterations: ALIAS_PASSWORD_ITERATIONS,
      password_updated_at: now,
    },
  };
}

function readCookieValue(request, name) {
  for (const part of String(request.headers.get('Cookie') || '').split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0 && trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
  return null;
}

async function aliasGateCookieValue(secret, slug, passwordHash) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${slug}\u0000${passwordHash}`));
  return bytesToHex(new Uint8Array(signature));
}

async function aliasGateCookieValid(request, alias, secret) {
  if (!alias.password_hash) return true;
  const raw = readCookieValue(request, `${ALIAS_GATE_COOKIE_PREFIX}${alias.slug}`);
  if (!raw || !/^[a-f0-9]{64}$/.test(raw)) return false;
  return constantTimeEqualHex(raw, await aliasGateCookieValue(secret, alias.slug, alias.password_hash));
}

// /s/:slug 下的其它子路径（图墙）复用同一把锁：同一 wba_<slug> Cookie、同一密钥、同一失效规则。
// 受密码保护但服务端未配置密钥时抛 503，宁可失败关闭也不静默放行。
export async function requireAliasAccess(request, env, alias) {
  if (!alias.password_hash) return true;
  const secret = aliasGateSecret(env);
  if (!secret) fail('服务器未配置访问密码密钥（ALIAS_GATE_SECRET），暂时不能访问这个短链', 503);
  return aliasGateCookieValid(request, alias, secret);
}

// 图墙页面本身由 Board 静态资源提供，但直接打到 API 域名且未解锁时仍要给出同一张密码页。
export function aliasGatePageResponse(slug, options = {}) {
  return aliasGatePage(slug, options);
}

function aliasGateCookieHeader(slug, value) {
  return `${ALIAS_GATE_COOKIE_PREFIX}${slug}=${value}; Path=/s/${slug}; Max-Age=${ALIAS_GATE_COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`;
}

function escapeHtmlText(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

// 解锁后回跳的目标只接受本别名自己的子路径（例如图墙 /s/<slug>/wall），
// 不许带查询、协议相对地址或任何跨域值，避免密码页变成开放重定向。
function sanitizeAliasNext(slug, raw) {
  const value = String(raw || '').trim();
  if (!value || value.length > 200 || /[\x00-\x1f\x7f\\?#]/.test(value) || value.includes('//')) return '';
  const base = `/s/${slug}`;
  return value === base || value.startsWith(`${base}/`) ? value : '';
}

// 密码页只有标题、一个密码输入框和提交按钮：不引用报告资源、不夹带任何正文片段。
function aliasGatePage(slug, { status = 200, message = '', next = '' } = {}) {
  const action = `/s/${encodeURIComponent(slug)}/unlock`;
  const errorBlock = message ? `<p class="error" role="alert">${escapeHtmlText(message)}</p>` : '';
  const nextInput = next ? `<input type="hidden" name="next" value="${escapeHtmlText(next)}">` : '';
  // 图墙入口过来时换一套文案，别让人以为输完密码会进报告。
  const wallTarget = /\/wall$/.test(next);
  const heading = wallTarget ? '此图墙需要访问密码' : '此报告需要访问密码';
  const submitLabel = wallTarget ? '进入图墙' : '进入报告';
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>需要访问密码</title>
<style>
:root { color-scheme: light; }
body { margin: 0; min-height: 100vh; box-sizing: border-box; display: flex; align-items: center; justify-content: center; padding: 24px; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; background: #f6f7f9; color: #1f2329; }
main { box-sizing: border-box; width: 100%; max-width: 360px; display: grid; gap: 14px; padding: 24px; border-radius: 12px; background: #fff; box-shadow: 0 6px 24px rgba(21, 25, 34, .08); }
h1 { margin: 0; font-size: 17px; }
form { display: grid; gap: 10px; }
label { font-size: 13px; color: #5a6472; }
input { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #d5d9e0; border-radius: 8px; font: inherit; }
input:focus { outline: 2px solid #2f6fed; outline-offset: 1px; }
button { padding: 10px 14px; border: 0; border-radius: 8px; background: #2f6fed; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
button:hover { background: #255bd0; }
.error { margin: 0; color: #c0262d; font-size: 13px; }
</style>
</head>
<body>
<main>
<h1>${heading}</h1>
${errorBlock}
<form method="post" action="${action}">
<label for="aliasPassword">访问密码</label>
<input id="aliasPassword" name="password" type="password" autocomplete="current-password" maxlength="${ALIAS_PASSWORD_MAX_CHARS}" required autofocus>
${nextInput}
<button type="submit">${submitLabel}</button>
</form>
</main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': ALIAS_GATE_PAGE_CSP,
    },
  });
}

// HEAD 无法呈现密码表单：用 401 表明「需要凭据」，并且不返回 Content-Type / Content-Length /
// ETag，连受保护报告的正文长度也不透露，避免它看起来像可匿名 HEAD 的资源。
function aliasGateHeadResponse() {
  return new Response(null, {
    status: 401,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

function aliasGateFailureKey(request, slug) {
  const ip = String(request.headers.get('CF-Connecting-IP') || '').trim() || 'unknown';
  return `${ip}\n${slug}`;
}

function aliasGateRetryAfter(key, now = Date.now()) {
  const entry = gateFailures.get(key);
  if (!entry?.lockedUntil) return 0;
  if (now >= entry.lockedUntil) {
    gateFailures.delete(key);
    return 0;
  }
  return Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
}

function recordAliasGateFailure(key, now = Date.now()) {
  if (gateFailures.size > 2000) gateFailures.clear();
  let entry = gateFailures.get(key);
  if (!entry || (entry.lockedUntil && now >= entry.lockedUntil)) entry = { failures: 0, lockedUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= ALIAS_GATE_FAIL_LIMIT) entry.lockedUntil = now + ALIAS_GATE_LOCK_MS;
  gateFailures.set(key, entry);
}

// 解锁提交（POST /s/:slug/unlock）刻意不做 Origin / Sec-Fetch-Site 校验：
// 手机端的沙盒 WebView 会发 `Origin: null`，从聊天应用里点进来常被标成
// `Sec-Fetch-Site: cross-site`，部分内嵌浏览器干脆不带 Origin。这些都是正常用户
// 提交密码的常见情形，按「疑似跨站伪造」拒绝会让人完全进不去（2026-12-03 线上报障）。
// 安全边界：该接口唯一的副作用是「密码正确时给该 slug 种一个 HttpOnly cookie」。
// 攻击者不知道密码，跨站提交只能拿到 401 密码页，而密码页不含正文、也不透露别名/文件
// 是否存在，加上浏览器的跨源读取限制，伪造提交既拿不到正文也猜不到密码，CSRF 在这里
// 没有收益。因此保护改由其余机制承担，不要放宽它们：
//   - 同 IP + slug 连错 5 次锁 60 秒（429 + Retry-After）；
//   - cookie 作用域收窄到 Path=/s/<slug>，并且 HttpOnly + Secure + SameSite=Lax；
//   - 缺 ALIAS_GATE_SECRET 时 503 失败关闭；密码页不含受保护正文。
function parseAliasUnlockPath(path) {
  const match = ALIAS_UNLOCK_PATH_RE.exec(String(path || ''));
  if (!match) return null;
  return parsePublicAliasPath(`/s/${match[1]}`);
}

function aliasRedirectResponse(slug, next = '') {
  return new Response(null, {
    status: 303,
    headers: { Location: next || `/s/${slug}`, 'Cache-Control': 'no-store' },
  });
}

// 不做来源校验的原因见上面 parseAliasUnlockPath 附近的注释。
async function serveAliasUnlock(request, env, slug, ensureDb = null) {
  const failureKey = aliasGateFailureKey(request, slug);
  const retryAfter = aliasGateRetryAfter(failureKey);
  if (retryAfter) {
    const res = errorResponse(new FileError('密码尝试次数过多，请稍后再试', 429));
    res.headers.set('Retry-After', String(retryAfter));
    return res;
  }

  if (!env.DB || !env.FILES) fail('存储服务未配置', 503);
  if (ensureDb && !await ensureDb()) fail('D1 暫時不可用，請稍後再試', 503);

  const alias = await env.DB.prepare('SELECT * FROM file_aliases WHERE slug=?').bind(slug).first();
  if (!alias) fail('短链别名不存在', 404);

  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  if (contentType && !contentType.startsWith('application/x-www-form-urlencoded')) {
    fail('解锁请求须使用表单提交', 415);
  }
  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > ALIAS_GATE_BODY_MAX_BYTES) fail('请求内容过大', 413);
  const fields = new URLSearchParams(rawBody);
  const password = fields.get('password') || '';
  // 解锁后回跳目标（例如 /s/<slug>/wall）：只接受本别名自己的子路径。
  const next = sanitizeAliasNext(slug, fields.get('next'));

  if (!alias.password_hash) return aliasRedirectResponse(slug, next);

  const secret = aliasGateSecret(env);
  if (!secret) fail('服务器未配置访问密码密钥（ALIAS_GATE_SECRET），暂时不能访问这个短链', 503);

  const salt = String(alias.password_salt || '');
  const iterations = Number(alias.password_iterations);
  if (!salt || !Number.isSafeInteger(iterations) || iterations < 1 || iterations > 100000) {
    fail('短链访问密码配置异常，请联系管理员', 503);
  }

  const actual = await deriveAliasPasswordHash(password, salt, iterations);
  if (!constantTimeEqualHex(actual, String(alias.password_hash))) {
    recordAliasGateFailure(failureKey);
    return aliasGatePage(slug, { status: 401, message: '密码不正确，请重试', next });
  }

  gateFailures.delete(failureKey);
  const cookieValue = await aliasGateCookieValue(secret, slug, alias.password_hash);
  return new Response(null, {
    status: 303,
    headers: {
      Location: next || `/s/${slug}`,
      'Cache-Control': 'no-store',
      'Set-Cookie': aliasGateCookieHeader(slug, cookieValue),
    },
  });
}

const FILE_ID_RE = /^f_[A-Za-z0-9_-]{16,}$/;
const ALIAS_SCOPE_RE = /^[a-z0-9_-]{1,40}$/;
const INVALID_PATTERN_CHARS_RE = /[\x00-\x1f\x7f/\\]/;

function parseAliasSlug(raw) {
  if (typeof raw !== 'string' || !FILE_ALIAS_SLUG_RE.test(raw)) {
    fail('别名 slug 须为 1–64 位小写字母、数字、连字符或下划线，且以字母或数字开头', 400);
  }
  return raw;
}

function parseAliasPattern(raw, fieldName, maxLen) {
  if (raw == null || raw === '') return '';
  if (typeof raw !== 'string') fail(`${fieldName} 须为字符串`, 400);
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > maxLen) fail(`${fieldName} 长度不能超过 ${maxLen} 字符`, 400);
  if (INVALID_PATTERN_CHARS_RE.test(trimmed)) fail(`${fieldName} 不能包含控制字符或路径分隔符`, 400);
  return trimmed;
}

function parseAliasScope(raw) {
  if (raw == null || raw === '') return '';
  if (typeof raw !== 'string') fail('scope 须为字符串', 400);
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!ALIAS_SCOPE_RE.test(trimmed)) fail('scope 仅支持 1–40 位小写字母、数字、下划线或连字符', 400);
  return trimmed;
}

function parseAliasRewriteFlag(raw) {
  if (raw === undefined) return 1;
  if (raw === true || raw === 1) return 1;
  if (raw === false || raw === 0) return 0;
  fail('rewrite_for_cn 须为布尔值或 0/1', 400);
}

async function parseAliasPayload(db, body, slugFromPath = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('请求体必须是 JSON 对象', 400);
  let slug;
  if (slugFromPath != null) {
    slug = parseAliasSlug(slugFromPath);
    if (body.slug !== undefined && body.slug !== slug) fail('请求体中的 slug 与路径不一致', 400);
  } else {
    slug = parseAliasSlug(body.slug);
  }

  let fileId = null;
  if (body.file_id != null && body.file_id !== '') {
    if (typeof body.file_id !== 'string' || !FILE_ID_RE.test(body.file_id)) {
      fail('无效的 file_id 格式', 400);
    }
    const target = await db.prepare('SELECT id FROM stored_files WHERE id=?').bind(body.file_id).first();
    if (!target) fail('指定的档案不存在', 404);
    fileId = target.id;
  }

  const filenamePrefix = parseAliasPattern(body.filename_prefix, 'filename_prefix', MAX_FILENAME_CHARS);
  const filenameSuffix = parseAliasPattern(body.filename_suffix, 'filename_suffix', 40);
  if (!fileId && !filenamePrefix) {
    fail('未指定 file_id 时必须提供非空 filename_prefix', 400);
  }

  const taskId = parseTaskId(body.task_id ?? body.taskId);
  const scope = parseAliasScope(body.scope);
  const rewriteForCn = parseAliasRewriteFlag(body.rewrite_for_cn);

  return {
    slug,
    file_id: fileId,
    filename_prefix: filenamePrefix,
    filename_suffix: filenameSuffix,
    task_id: taskId,
    scope,
    rewrite_for_cn: rewriteForCn,
    // 只保存「保留 / 设置 / 清除」意图；明文密码在 serve 前一刻才做 PBKDF2，之后立即丢弃。
    password: parseAliasPasswordChange(body),
  };
}

const MAX_REQUESTED_FILENAME_CHARS = 256;
const MAX_REQUESTED_FILENAME_BYTES = 512;

async function serveFile(request, env, id, requestedName, ensureDb = null) {
  if (!env.FILES) fail('R2 存储桶未配置（env.FILES）', 503);
  if (requestedName && (requestedName.length > MAX_REQUESTED_FILENAME_CHARS || new TextEncoder().encode(requestedName).byteLength > MAX_REQUESTED_FILENAME_BYTES)) {
    fail('档案不存在或已删除', 404);
  }
  const url = new URL(request.url);

  let rowLoaded = false;
  let row = null;
  const loadRow = async () => {
    if (rowLoaded) return row;
    rowLoaded = true;
    if (!env.DB) return null;
    if (ensureDb && !await ensureDb()) fail('D1 暫時不可用，請稍後再試', 503);
    row = await env.DB.prepare('SELECT * FROM stored_files WHERE id=?').bind(id).first();
    return row;
  };

  const fetchObject = (key, mode) => fetchR2Object(env.FILES, key, mode);

  const locateObject = async mode => {
    let r2Key = requestedName ? `files/${id}/${requestedName}` : null;
    let object = r2Key ? await fetchObject(r2Key, mode) : null;
    if (!object) {
      await loadRow();
      if (!row) fail('档案不存在或已删除', 404);
      if (requestedName && row.filename !== requestedName) fail('档案不存在或已删除', 404);
      r2Key = row.r2_key;
      object = await fetchObject(r2Key, mode);
      if (!object) fail('档案内容不存在', 404);
    }
    return { r2Key, object };
  };

  // ?format=json stays uncached (no-store, no file ETag) and ignores Range so
  // dashboard text previews and Agent JSON readers never receive 304/206 slices.
  if (url.searchParams.get('format') === 'json') {
    const { object } = await locateObject(request.method === 'HEAD' ? 'head' : 'get');
    const meta = object.customMetadata || {};
    const needsDbFallback = !meta.filename || !meta.title || !meta.scope || !meta.created_at;
    if (needsDbFallback) await loadRow();

    const contentType = object.httpMetadata?.contentType || row?.content_type || 'application/octet-stream';
    const filename = meta.filename || row?.filename || requestedName || id;
    const title = meta.title || row?.title || filename;
    const taskId = row?.task_id ?? (meta.task_id ? Number(meta.task_id) : null);
    const scope = meta.scope || row?.scope || 'general';
    const createdAt = meta.created_at || row?.created_at || null;
    const isText = isTextContentType(contentType);

    let textContent = null;
    if (request.method === 'GET') {
      if (isText) {
        textContent = new TextDecoder().decode(await object.arrayBuffer());
      } else if (typeof object.body?.cancel === 'function') {
        await object.body.cancel().catch(() => {});
      }
    }

    const bodyText = JSON.stringify({
      ok: true,
      file: {
        id,
        path: buildFilePath(id, filename),
        url: buildFileUrl(request.url, id, filename, env),
        filename,
        title,
        content_type: contentType,
        size: object.size ?? row?.size ?? 0,
        task_id: taskId,
        scope,
        created_at: createdAt,
        ...(textContent != null ? { content: textContent } : {}),
      },
    }, null, 2);
    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...CORS,
    });
    if (request.method === 'GET' || !isText) {
      headers.set('Content-Length', String(new TextEncoder().encode(bodyText).byteLength));
    }
    return new Response(request.method === 'HEAD' ? null : bodyText, { status: 200, headers });
  }

  const buildFileHeaders = (object, contentLength, rangeSpec = null, totalSize = object.size) => {
    const contentType = object.httpMetadata?.contentType || row?.content_type || 'application/octet-stream';
    const filename = object.customMetadata?.filename || row?.filename || requestedName || id;
    return buildCommonFileHeaders({
      contentType,
      filename,
      download: url.searchParams.get('download') === '1',
      cacheControl: 'public, max-age=31536000, immutable',
      acceptRanges: 'bytes',
      etag: object.httpEtag || null,
      contentLength,
      rangeSpec,
      totalSize,
    });
  };

  const ifNoneMatch = request.headers.get('If-None-Match');
  const rangeHeader = request.method === 'GET' ? request.headers.get('Range') : null;

  if (request.method === 'HEAD' || ifNoneMatch || rangeHeader) {
    const { r2Key, object: headObj } = await locateObject('head');

    // RFC 9110 §14.2: conditional validators take precedence over Range.
    if (ifNoneMatch && headObj.httpEtag && etagMatches(ifNoneMatch, headObj.httpEtag)) {
      const headers = new Headers(CORS);
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      headers.set('Accept-Ranges', 'bytes');
      headers.set('ETag', headObj.httpEtag);
      return new Response(null, { status: 304, headers });
    }

    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers: buildFileHeaders(headObj, headObj.size) });
    }

    if (rangeHeader) {
      const parsedRange = parseSingleRange(rangeHeader, headObj.size);
      if (parsedRange.kind === 'unsatisfiable') {
        const headers = new Headers(CORS);
        headers.set('Cache-Control', 'no-store');
        headers.set('Accept-Ranges', 'bytes');
        headers.set('Content-Range', `bytes */${headObj.size}`);
        if (headObj.httpEtag) headers.set('ETag', headObj.httpEtag);
        return new Response(null, { status: 416, headers });
      }
      if (parsedRange.kind === 'range') {
        const rangedObj = await env.FILES.get(r2Key, { range: { offset: parsedRange.start, length: parsedRange.length } });
        if (!rangedObj) fail('档案内容不存在', 404);
        const headers = buildFileHeaders(rangedObj, parsedRange.length, parsedRange, headObj.size);
        if (!headers.get('ETag') && headObj.httpEtag) headers.set('ETag', headObj.httpEtag);
        return new Response(rangedObj.body, { status: 206, headers });
      }
    }

    const fullObj = await env.FILES.get(r2Key);
    if (!fullObj) fail('档案内容不存在', 404);
    return new Response(fullObj.body, { status: 200, headers: buildFileHeaders(fullObj, fullObj.size) });
  }

  const { object } = await locateObject('get');
  return new Response(object.body, { status: 200, headers: buildFileHeaders(object, object.size) });
}

// Fast path called before dbInit / principalFor / recordAgentVisit so
// unauthenticated capability file reads incur 0 D1 reads/writes on R2 hit.
export async function servePublicFileRequest(request, env, path, ensureDb = null) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const parsed = parsePublicFilePath(path);
  if (!parsed) return null;
  try {
    if (parsed.invalidEncoding) fail('无效的文件名编码', 400);
    return await serveFile(request, env, parsed.id, parsed.requestedName, ensureDb);
  } catch (e) {
    if (e instanceof FileError) return errorResponse(e);
    throw e;
  }
}

// Public allowlisted short-link route (/s/:slug) called right after servePublicFileRequest
// and before principalFor / recordAgentVisit so anonymous readers can access published
// aliases without exposing arbitrary R2 keys or requiring dashboard authentication.
export async function servePublicAliasRequest(request, env, path, ensureDb = null) {
  if (path !== '/s' && !path.startsWith('/s/')) return null;
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    if (request.method === 'POST') {
      // 唯一允许的公开 POST 是密码页提交；其余 /s/* 写方法保持原来的 405。
      const unlock = parseAliasUnlockPath(path);
      if (!unlock) {
        const res = errorResponse(new FileError('不支持此方法', 405));
        res.headers.set('Allow', 'GET, HEAD, OPTIONS');
        return res;
      }
      if (unlock.invalid) fail('短链别名不存在', 404);
      return await serveAliasUnlock(request, env, unlock.slug, ensureDb);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const res = errorResponse(new FileError('不支持此方法', 405));
      res.headers.set('Allow', 'GET, HEAD, OPTIONS');
      return res;
    }
    const parsed = parsePublicAliasPath(url.pathname);
    if (!parsed || parsed.invalid) fail('短链别名不存在', 404);
    if (!env.DB || !env.FILES) fail('存储服务未配置', 503);
    if (ensureDb && !await ensureDb()) fail('D1 暫時不可用，請稍後再試', 503);

    const alias = await env.DB.prepare('SELECT * FROM file_aliases WHERE slug=?').bind(parsed.slug).first();
    if (!alias) fail('短链别名不存在', 404);

    // 门禁在读 R2、解析目标文件之前完成：未带有效 Cookie 的请求既拿不到正文，
    // 也不会因为目标文件是否存在而多泄露一点状态。
    if (alias.password_hash) {
      const secret = aliasGateSecret(env);
      if (!secret) fail('服务器未配置访问密码密钥（ALIAS_GATE_SECRET），暂时不能访问这个短链', 503);
      if (!await aliasGateCookieValid(request, alias, secret)) {
        return request.method === 'HEAD'
          ? aliasGateHeadResponse()
          : aliasGatePage(alias.slug, { next: sanitizeAliasNext(alias.slug, url.searchParams.get('next')) });
      }
    }

    const row = await resolveAliasFile(env.DB, alias);
    if (!row) fail('短链目标档案不存在', 404);

    const download = url.searchParams.get('download') === '1';
    const ifNoneMatch = request.headers.get('If-None-Match');
    const rangeHeader = request.method === 'GET' ? request.headers.get('Range') : null;
    const rewriteEnabled = Boolean(alias.rewrite_for_cn);

    // 所有 HTML 报告都要加工：rewrite_for_cn 打开时做 CN 改写，关闭时只注入图墙入口。
    // 加工后的正文与 R2 原对象不同，所以按加工内容给 Content-Length，并关闭 Range。
    const serveHtmlReport = async (fullObj, contentType, etag, rewrite) => {
      const filename = fullObj.customMetadata?.filename || row.filename;
      const rawHtml = new TextDecoder().decode(await fullObj.arrayBuffer());
      const servedHtml = rewrite
        ? rewriteHtmlForCn(rawHtml, env, { slug: alias.slug })
        : injectWallEntry(rawHtml, alias.slug);
      const servedBytes = new TextEncoder().encode(servedHtml);
      const headers = buildCommonFileHeaders({
        contentType,
        filename,
        download,
        cacheControl: 'no-cache',
        acceptRanges: 'none',
        etag,
        contentLength: servedBytes.byteLength,
      });
      return new Response(request.method === 'HEAD' ? null : servedBytes, { status: 200, headers });
    };

    if (request.method === 'HEAD' || ifNoneMatch || rangeHeader) {
      const headObj = await fetchR2Object(env.FILES, row.r2_key, 'head');
      if (!headObj) fail('档案内容不存在', 404);
      const contentType = headObj.httpMetadata?.contentType || row.content_type || 'application/octet-stream';
      const filename = headObj.customMetadata?.filename || row.filename;
      const isHtml = baseMime(contentType) === 'text/html';
      const variant = isHtml ? (rewriteEnabled ? 'cn3' : 'cn3w') : 'cn0';
      const etag = await buildAliasEtag(row, headObj, variant, env);

      // RFC 9110 §14.2: conditional validators take precedence over Range and avoid R2 body reads.
      if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
        const headers = new Headers(CORS);
        headers.set('Cache-Control', 'no-cache');
        headers.set('Accept-Ranges', isHtml ? 'none' : 'bytes');
        headers.set('ETag', etag);
        return new Response(null, { status: 304, headers });
      }

      if (isHtml) {
        const fullObj = await fetchR2Object(env.FILES, row.r2_key, 'get');
        if (!fullObj) fail('档案内容不存在', 404);
        return await serveHtmlReport(fullObj, contentType, etag, rewriteEnabled);
      }

      if (request.method === 'HEAD') {
        const headers = buildCommonFileHeaders({
          contentType,
          filename,
          download,
          cacheControl: 'no-cache',
          acceptRanges: 'bytes',
          etag,
          contentLength: headObj.size,
        });
        return new Response(null, { status: 200, headers });
      }

      if (rangeHeader) {
        const parsedRange = parseSingleRange(rangeHeader, headObj.size);
        if (parsedRange.kind === 'unsatisfiable') {
          const headers = new Headers(CORS);
          headers.set('Cache-Control', 'no-store');
          headers.set('Accept-Ranges', 'bytes');
          headers.set('Content-Range', `bytes */${headObj.size}`);
          headers.set('ETag', etag);
          return new Response(null, { status: 416, headers });
        }
        if (parsedRange.kind === 'range') {
          const rangedObj = await env.FILES.get(row.r2_key, { range: { offset: parsedRange.start, length: parsedRange.length } });
          if (!rangedObj) fail('档案内容不存在', 404);
          const headers = buildCommonFileHeaders({
            contentType: rangedObj.httpMetadata?.contentType || contentType,
            filename: rangedObj.customMetadata?.filename || filename,
            download,
            cacheControl: 'no-cache',
            acceptRanges: 'bytes',
            etag,
            contentLength: parsedRange.length,
            rangeSpec: parsedRange,
            totalSize: headObj.size,
          });
          return new Response(rangedObj.body, { status: 206, headers });
        }
      }

      const fullObj = await fetchR2Object(env.FILES, row.r2_key, 'get');
      if (!fullObj) fail('档案内容不存在', 404);
      const headers = buildCommonFileHeaders({
        contentType: fullObj.httpMetadata?.contentType || contentType,
        filename: fullObj.customMetadata?.filename || filename,
        download,
        cacheControl: 'no-cache',
        acceptRanges: 'bytes',
        etag,
        contentLength: fullObj.size,
      });
      return new Response(fullObj.body, { status: 200, headers });
    }

    const fullObj = await fetchR2Object(env.FILES, row.r2_key, 'get');
    if (!fullObj) fail('档案内容不存在', 404);
    const contentType = fullObj.httpMetadata?.contentType || row.content_type || 'application/octet-stream';
    const filename = fullObj.customMetadata?.filename || row.filename;
    const isHtml = baseMime(contentType) === 'text/html';
    const variant = isHtml ? (rewriteEnabled ? 'cn3' : 'cn3w') : 'cn0';
    const etag = await buildAliasEtag(row, fullObj, variant, env);
    if (isHtml) {
      return await serveHtmlReport(fullObj, contentType, etag, rewriteEnabled);
    }
    const headers = buildCommonFileHeaders({
      contentType,
      filename,
      download,
      cacheControl: 'no-cache',
      acceptRanges: 'bytes',
      etag,
      contentLength: fullObj.size,
    });
    return new Response(fullObj.body, { status: 200, headers });
  } catch (e) {
    if (e instanceof FileError) return errorResponse(e);
    throw e;
  }
}

// 别名写入（POST upsert / PUT）共用：password 省略=保留现有密码，''/clear_password=清除，
// 非空字符串=设新密码（PBKDF2 验证值，明文用后即丢）。
async function saveAliasRecord(env, spec, principalId, now) {
  const existing = await env.DB.prepare('SELECT * FROM file_aliases WHERE slug=?').bind(spec.slug).first();
  const password = await resolveAliasPasswordChange(env, spec.password, now);
  const target = [spec.file_id, spec.filename_prefix, spec.filename_suffix, spec.task_id, spec.scope, spec.rewrite_for_cn];
  if (existing) {
    if (password.mode === 'set') {
      await env.DB.prepare(
        'UPDATE file_aliases SET file_id=?, filename_prefix=?, filename_suffix=?, task_id=?, scope=?, rewrite_for_cn=?, password_hash=?, password_salt=?, password_iterations=?, password_updated_at=?, updated_at=? WHERE slug=?'
      ).bind(...target, password.record.password_hash, password.record.password_salt, password.record.password_iterations, password.record.password_updated_at, now, spec.slug).run();
    } else if (password.mode === 'clear') {
      await env.DB.prepare(
        "UPDATE file_aliases SET file_id=?, filename_prefix=?, filename_suffix=?, task_id=?, scope=?, rewrite_for_cn=?, password_hash='', password_salt='', password_iterations=0, password_updated_at='', updated_at=? WHERE slug=?"
      ).bind(...target, now, spec.slug).run();
    } else {
      await env.DB.prepare(
        'UPDATE file_aliases SET file_id=?, filename_prefix=?, filename_suffix=?, task_id=?, scope=?, rewrite_for_cn=?, updated_at=? WHERE slug=?'
      ).bind(...target, now, spec.slug).run();
    }
  } else if (password.mode === 'set') {
    await env.DB.prepare(
      'INSERT INTO file_aliases (slug, file_id, filename_prefix, filename_suffix, task_id, scope, rewrite_for_cn, password_hash, password_salt, password_iterations, password_updated_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(spec.slug, ...target, password.record.password_hash, password.record.password_salt, password.record.password_iterations, password.record.password_updated_at, principalId, now, now).run();
  } else {
    await env.DB.prepare(
      'INSERT INTO file_aliases (slug, file_id, filename_prefix, filename_suffix, task_id, scope, rewrite_for_cn, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(spec.slug, ...target, principalId, now, now).run();
  }
  return Boolean(existing);
}

export async function fileAliasesRoute(request, env, principal, path) {
  const isRoot = path === '/api/file-aliases';
  const slugMatch = !isRoot ? path.match(/^\/api\/file-aliases\/([^/]+)$/) : null;
  if (!isRoot && !slugMatch) return null;

  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (!principal) fail('需要白板管理员登录', 401);
    if (!permit(principal, 'admin') || !principal.id) fail('仅管理员可管理文件短链别名', 403);
    if (!originAllowed(request, env, principal)) fail('来源不符', 403);

    if (isRoot && request.method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT * FROM file_aliases ORDER BY updated_at DESC, slug ASC'
      ).all();
      const aliases = [];
      for (const row of results) {
        const resolved = await resolveAliasFile(env.DB, row);
        aliases.push(formatAlias(row, request.url, env, resolved));
      }
      return json({ aliases });
    }

    if (isRoot && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      const spec = await parseAliasPayload(env.DB, body);
      const now = new Date().toISOString();
      const existed = await saveAliasRecord(env, spec, principal.id, now);
      const saved = await env.DB.prepare('SELECT * FROM file_aliases WHERE slug=?').bind(spec.slug).first();
      const resolved = await resolveAliasFile(env.DB, saved);
      return json({ alias: formatAlias(saved, request.url, env, resolved) }, existed ? 200 : 201);
    }

    if (slugMatch) {
      let decodedSlug;
      try {
        decodedSlug = decodeURIComponent(slugMatch[1]);
      } catch {
        fail('无效的别名编码', 400);
      }
      const slug = parseAliasSlug(decodedSlug);

      if (request.method === 'GET') {
        const row = await env.DB.prepare('SELECT * FROM file_aliases WHERE slug=?').bind(slug).first();
        if (!row) fail('短链别名不存在', 404);
        const resolved = await resolveAliasFile(env.DB, row);
        return json({ alias: formatAlias(row, request.url, env, resolved) });
      }

      if (request.method === 'PUT') {
        const body = await request.json().catch(() => null);
        const spec = await parseAliasPayload(env.DB, body, slug);
        const now = new Date().toISOString();
        const existed = await saveAliasRecord(env, spec, principal.id, now);
        const saved = await env.DB.prepare('SELECT * FROM file_aliases WHERE slug=?').bind(slug).first();
        const resolved = await resolveAliasFile(env.DB, saved);
        return json({ alias: formatAlias(saved, request.url, env, resolved) }, existed ? 200 : 201);
      }

      if (request.method === 'DELETE') {
        const existing = await env.DB.prepare('SELECT slug FROM file_aliases WHERE slug=?').bind(slug).first();
        if (!existing) fail('短链别名不存在', 404);
        await env.DB.prepare('DELETE FROM file_aliases WHERE slug=?').bind(slug).run();
        // 图墙 Agent 钥匙与白名单跟着短链一起作废：否则重建同名短链时，旧授权会重新生效。
        for (const table of ['wall_agent_keys', 'wall_agent_grants']) {
          try {
            await env.DB.prepare(`DELETE FROM ${table} WHERE slug=?`).bind(slug).run();
          } catch {
            // 还没执行相应迁移的库没有这张表：别名删除照常完成。
          }
        }
        return json({ deleted: slug });
      }
    }

    fail('不支持此方法', 405);
  } catch (e) {
    if (e instanceof FileError) return errorResponse(e);
    throw e;
  }
}

export async function filesRoute(request, env, principal, path) {
  const isRoot = path === '/api/files';
  const parsedPublic = parsePublicFilePath(path);
  const putNamedMatch = (request.method === 'PUT' || request.method === 'POST') && !parsedPublic
    ? path.match(/^\/api\/files\/([^/]+)$/)
    : null;

  if (!isRoot && !parsedPublic && !putNamedMatch) return null;

  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    // Capability link read: unguessable f_<token> allows direct browser viewing, <img>/<video> tags, and Agent fetching.
    if (parsedPublic && (request.method === 'GET' || request.method === 'HEAD')) {
      if (parsedPublic.invalidEncoding) fail('无效的文件名编码', 400);
      return await serveFile(request, env, parsedPublic.id, parsedPublic.requestedName);
    }

    if (!principal?.id) fail('请使用个人账号或独立 Agent 令牌', 401);
    if (!originAllowed(request, env, principal)) fail('来源不符', 403);

    if (isRoot && request.method === 'GET') {
      const url = new URL(request.url);
      const taskId = parseTaskId(url.searchParams.get('task_id') ?? url.searchParams.get('taskId'));
      const scope = url.searchParams.get('scope');
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      let sql = `SELECT f.*, COALESCE(l.display_name, p.name) AS uploader, t.title AS task_title
        FROM stored_files f
        LEFT JOIN principals p ON p.id = f.uploader_id
        LEFT JOIN principal_labels l ON l.principal_id = p.id
        LEFT JOIN tasks t ON t.id = f.task_id
        WHERE 1=1`;
      const args = [];
      if (taskId != null) { sql += ' AND f.task_id=?'; args.push(taskId); }
      if (scope) { sql += ' AND f.scope=?'; args.push(String(scope).trim().toLowerCase()); }
      sql += ' ORDER BY f.created_at DESC, f.rowid DESC LIMIT ?';
      args.push(limit);
      const { results } = await env.DB.prepare(sql).bind(...args).all();
      const files = results.map(row => {
        const filePath = buildFilePath(row.id, row.filename);
        const fileUrl = buildFileUrl(request.url, row.id, row.filename, env);
        return {
          id: row.id,
          path: filePath,
          url: fileUrl,
          raw_url: fileUrl,
          json_url: `${fileUrl}?format=json`,
          markdown_embed: buildMarkdownEmbed(row.title || row.filename, fileUrl, row.content_type),
          filename: row.filename,
          title: row.title,
          content_type: row.content_type,
          size: row.size,
          size_bytes: row.size,
          uploader_id: row.uploader_id,
          uploader: row.uploader || '未知账号',
          task_id: row.task_id,
          task_title: row.task_title || null,
          scope: row.scope,
          created_at: row.created_at,
        };
      });
      return json({ files });
    }

    if ((isRoot && (request.method === 'POST' || request.method === 'PUT')) || putNamedMatch) {
      const canUpload = principal.kind === 'agent' || permit(principal, 'task:create') || permit(principal, 'admin');
      if (!canUpload) fail('需要 Agent、发布者或管理员权限才能上传档案', 403);
      const url = new URL(request.url);
      let named = null;
      if (putNamedMatch) {
        try { named = decodeURIComponent(putNamedMatch[1]); }
        catch { fail('无效的文件名编码', 400); }
      }
      const parsed = await parseUploadRequest(request, url, named);
      const file = await storeUploadedFile(env, principal, request.url, parsed);
      return json({ file, ...file }, 201);
    }

    if (parsedPublic && request.method === 'DELETE') {
      const id = parsedPublic.id;
      const row = await env.DB.prepare('SELECT * FROM stored_files WHERE id=?').bind(id).first();
      if (!row) fail('档案不存在', 404);
      if (!permit(principal, 'admin') && row.uploader_id !== principal.id) {
        fail('只有上传者本人或管理员可删除档案', 403);
      }
      if (env.FILES) await env.FILES.delete(row.r2_key);
      await env.DB.prepare('DELETE FROM stored_files WHERE id=?').bind(id).run();
      return json({ deleted: id });
    }

    fail('不支持此方法', 405);
  } catch (e) {
    if (e instanceof FileError) return errorResponse(e);
    throw e;
  }
}
