// 图墙「足迹」：挂在固定短链（/s/:slug）下的一组公开图墙接口。
// 与报告共用同一把访问密码（wba_<slug> Cookie、Path=/s/<slug>），因此所有路由都留在
// /s/<slug>/wall/... 之下：Board 代理按前缀转发 Cookie，解锁一次两边都进得去。
// 未解锁时页面由 Board 转去密码页，接口一律 401，且在任何 D1/R2 读取之前返回，不泄露帖子数量或内容。
import { hashSecret, originAllowed, permit, principalFor } from './auth.js';
import {
  FileError,
  aliasGatePageResponse,
  buildFilePath,
  requireAliasAccess,
  resolveAliasFile,
  sanitizeFilename,
} from './files.js';
import { FILE_ALIAS_SLUG_RE } from './public-file-path.js';

const fail = (message, status = 400) => { throw new FileError(message, status); };

const WALL_PATH_RE = /^\/s\/([^/]+)\/wall(?:\/(.*))?$/;
const WALL_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Wall-Token, Authorization, X-Wall-Agent-Key',
  'Access-Control-Expose-Headers': 'Retry-After',
};

export const WALL_LIMITS = Object.freeze({
  maxText: 2000,
  maxName: 20,
  maxImages: 9,
  maxImageBytes: 10 * 1024 * 1024,
  pageSize: 20,
  maxPageSize: 50,
  postsPerWindow: 5,
  // 回复与发帖分开计额度：同一 IP 每 slug 每 10 分钟最多 5 条主帖、10 条回复；
  // 图片与附件上传共用每 10 分钟 20 个的那一档。两类帖子各自在 D1 里按 parent_id 计数兜底。
  repliesPerWindow: 10,
  imagesPerWindow: 20,
  windowMs: 10 * 60 * 1000,
  recentReplies: 3,
  replyPageSize: 20,
  // 附件：每条最多 6 项，其中链接卡片最多 1 张。
  maxAttachments: 6,
  maxLinkCards: 1,
  maxLinkTitle: 120,
  maxLinkUrl: 2048,
  attachmentVideoBytes: 80 * 1024 * 1024,
  attachmentDocBytes: 25 * 1024 * 1024,
  attachmentTextBytes: 5 * 1024 * 1024,
  // Agent 钥匙：每把钥匙每小时最多 30 条内容；last_used_at 最多每 5 分钟写一次。
  agentWritesPerHour: 30,
  agentWriteWindowMs: 60 * 60 * 1000,
  agentTouchMs: 5 * 60 * 1000,
  agentKeyNameMax: 20,
});

const WALL_IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};
const WALL_IMAGE_EXT_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
};
const WALL_IMAGE_HINT = '只支持 JPEG、PNG、WebP、HEIC 图片';

// 附件白名单：只收「能内联播放的视频」「文档」「纯文本」三类，其余一律拒绝。
// HTML、SVG 与脚本/可执行文件即使改扩展名也进不来：类型和扩展名必须对上，内容还要过魔数检查。
const WALL_ATTACHMENT_TYPES = {
  'video/mp4': { ext: 'mp4', limit: 'video' },
  'video/quicktime': { ext: 'mov', limit: 'video' },
  'application/pdf': { ext: 'pdf', limit: 'doc' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { ext: 'docx', limit: 'doc' },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { ext: 'xlsx', limit: 'doc' },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { ext: 'pptx', limit: 'doc' },
  'application/zip': { ext: 'zip', limit: 'doc' },
  'text/plain': { ext: 'txt', limit: 'text' },
  'text/markdown': { ext: 'md', limit: 'text' },
  'text/csv': { ext: 'csv', limit: 'text' },
};
const WALL_ATTACHMENT_EXT_TYPES = {
  ...Object.fromEntries(Object.entries(WALL_ATTACHMENT_TYPES).map(([mime, spec]) => [spec.ext, mime])),
  // Markdown 的另一种常见写法：与 .md 完全同权，按 5 MB 的文本类处理。
  markdown: 'text/markdown',
};
// 浏览器/系统常见的同义类型：只在扩展名对得上时接受，避免「声明 text/plain 传 .html」。
const WALL_ATTACHMENT_ALIASES = {
  txt: ['text/x-plain', 'application/text'],
  md: ['text/x-markdown', 'text/plain'],
  markdown: ['text/x-markdown', 'text/plain'],
  csv: ['application/vnd.ms-excel', 'text/plain'],
  zip: ['application/x-zip-compressed'],
};
const WALL_ATTACHMENT_HINT = '支持 MP4/MOV 视频（≤80 MB）、PDF、DOCX/XLSX/PPTX、ZIP（≤25 MB）与 TXT/Markdown/CSV（≤5 MB）';
const WALL_ATTACHMENT_BLOCKED = new Set([
  'text/html', 'application/xhtml+xml', 'image/svg+xml', 'application/xml', 'text/xml',
  'application/javascript', 'text/javascript', 'application/x-javascript', 'module',
  'application/x-msdownload', 'application/x-msdos-program', 'application/x-executable',
  'application/x-sh', 'application/x-shellscript', 'text/x-shellscript', 'application/x-bat',
  'application/x-httpd-php', 'application/x-php',
]);

function wallJson(data, status = 200) {
  return new Response(JSON.stringify({ ok: true, ...data }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...WALL_CORS },
  });
}

function jsonHeaders() {
  return { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...WALL_CORS };
}

function wallError(e) {
  return new Response(JSON.stringify({ ok: false, error: e.message }), {
    status: e.status || 400,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...WALL_CORS },
  });
}

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

function readCookie(request, name) {
  for (const part of String(request.headers.get('Cookie') || '').split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0 && trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
  return null;
}

function wallToken(request) {
  const raw = String(request.headers.get('X-Wall-Token') || '').trim();
  return /^wt_[a-f0-9]{48}$/.test(raw) ? raw : '';
}

function constantTimeEqualHex(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---- Agent 钥匙：wak_<48 hex>，库里只存 SHA-256；可放在 Authorization: Bearer 或 X-Wall-Agent-Key ----
const WALL_AGENT_KEY_RE = /^wak_[a-f0-9]{48}$/;
const WALL_AGENT_SCOPES = ['read', 'reply', 'post'];
const WALL_KEY_HINT = 'Agent 钥匙无效或已撤销';

// 返回请求里带来的钥匙明文：'' 表示没带；带了 wak_ 形状但不是 48 位十六进制则返回 'invalid'。
// 其它 Bearer（例如管理台 Agent Token）不参与图墙钥匙判断，原样交回密码门禁处理。
function wallAgentKeyHeader(request) {
  const header = String(request.headers.get('Authorization') || '').trim();
  const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1] || '';
  const candidates = [bearer, /^wak_/i.test(header) ? header : '', String(request.headers.get('X-Wall-Agent-Key') || '').trim()];
  const raw = candidates.find(value => value.startsWith('wak_')) || '';
  if (!raw) return '';
  return WALL_AGENT_KEY_RE.test(raw) ? raw : 'invalid';
}

function parseAgentScopes(raw) {
  let list;
  try {
    list = JSON.parse(raw || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.filter(scope => WALL_AGENT_SCOPES.includes(scope));
}

// 有效钥匙可替代短链密码；撤销的、跨 slug 的、格式不对的一律 401（即使同时带着有效密码 Cookie）。
async function resolveWallAgentKey(request, env, slug) {
  const token = wallAgentKeyHeader(request);
  if (!token) return null;
  if (token === 'invalid') fail('Agent 钥匙格式无效', 401);
  const row = await env.DB.prepare(
    "SELECT id, slug, name, scopes, created_at, revoked_at, last_used_at FROM wall_agent_keys WHERE key_hash=? AND slug=?"
  ).bind(await hashSecret(token), slug).first();
  if (!row || String(row.revoked_at || '')) fail(WALL_KEY_HINT, 401);
  const scopes = parseAgentScopes(row.scopes);
  if (!scopes.length) fail(WALL_KEY_HINT, 401);
  const now = Date.now();
  // last_used_at 最多每 5 分钟写一次：每个请求都写会放大 D1 写入。
  const lastUsed = Date.parse(row.last_used_at || '');
  if (!Number.isFinite(lastUsed) || now - lastUsed >= WALL_LIMITS.agentTouchMs) {
    await env.DB.prepare('UPDATE wall_agent_keys SET last_used_at=? WHERE id=?')
      .bind(new Date(now).toISOString(), row.id).run();
  }
  return { id: Number(row.id), name: row.name || '', scopes, slug: row.slug, source: 'key' };
}

function agentCan(agent, action) {
  if (!agent) return false;
  if (action === 'read') return agent.scopes.includes('read');
  if (action === 'upload') return agent.scopes.includes('reply') || agent.scopes.includes('post');
  if (action === 'reply') return agent.scopes.includes('reply') || agent.scopes.includes('post');
  if (action === 'post') return agent.scopes.includes('post');
  return false;
}

// Agent 钥匙与白板 Agent 令牌共用这套能力判断；两条通路的文案分开，避免把账号叫成「钥匙」。
function requireAgentScope(agent, action, keyMessage, principalMessage = keyMessage) {
  if (!agent) return;
  if (!agentCan(agent, action)) fail(agent.source === 'principal' ? principalMessage : keyMessage, 403);
}

// 白板现有 Agent 令牌：标准 Authorization: Bearer <token>，且不是 wak_ 图墙钥匙。
// 每次都重新查 api_credentials 与 principals，所以停用账号、删除或轮换令牌会立即失效。
function wallAccountBearer(request) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(request.headers.get('Authorization') || '').trim())?.[1] || '';
  return bearer && !/^wak_/i.test(bearer) ? bearer : '';
}

async function resolveWallPrincipalAgent(request, env, slug) {
  if (!wallAccountBearer(request)) return null;
  let principal = null;
  try {
    principal = await principalFor(request, env);
  } catch {
    principal = null;
  }
  // 只认启用中的 Agent 账号；人的账号、Legacy Key、无效/已撤销令牌一律 401。
  if (!principal || principal.kind !== 'agent') fail('图墙只接受有效的 Agent 令牌', 401);
  const grant = await env.DB.prepare(
    'SELECT can_reply, can_post FROM wall_agent_grants WHERE slug=? AND principal_id=?'
  ).bind(slug, principal.id).first();
  // 没有白名单记录就明确拒绝，不能悄悄退回密码/匿名通路。
  if (!grant) fail('该 Agent 未获准在此图墙发言', 403);
  const canPost = Number(grant.can_post) === 1;
  const canReply = canPost || Number(grant.can_reply) === 1;
  if (!canReply) fail('该 Agent 未获准在此图墙发言', 403);
  // 两档权限：回复档可读可回复；主帖档包含回复。读列表总在授权范围内。
  const scopes = canPost ? ['read', 'reply', 'post'] : ['read', 'reply'];
  return {
    id: Number(principal.id),
    name: principal.display_name || principal.name,
    scopes,
    slug,
    source: 'principal',
    principalId: Number(principal.id),
  };
}

function wallAgentRateLimited(retryAfter, agent = null) {
  const message = agent?.source === 'principal'
    ? '这个 Agent 发得太频繁了，请过一会儿再试'
    : '这把钥匙发得太频繁了，请过一会儿再试';
  const res = wallError(new FileError(message, 429));
  res.headers.set('Retry-After', String(retryAfter));
  return res;
}

// ---- 限速：isolate 内存滑动窗口 + 帖子的 D1 计数兜底（ip_hash 存在库里，重启也不会归零）----
const wallHits = new Map();
// Agent 钥匙的写额度按钥匙 id 单列：每把钥匙每小时 30 条，与 IP 额度互不占用。
const wallAgentHits = new Map();

export function resetWallRateLimits() {
  wallHits.clear();
  wallAgentHits.clear();
}

function takeWallHit(key, limit, now = Date.now()) {
  const windowStart = now - WALL_LIMITS.windowMs;
  const hits = (wallHits.get(key) || []).filter(at => at > windowStart);
  if (hits.length >= limit) {
    wallHits.set(key, hits);
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((hits[0] + WALL_LIMITS.windowMs - now) / 1000)) };
  }
  hits.push(now);
  if (wallHits.size > 5000) wallHits.clear();
  wallHits.set(key, hits);
  return { allowed: true, retryAfter: 0 };
}

function takeAgentWriteHit(identity, now = Date.now()) {
  // 白板账号与图墙钥匙的 id 会重复，额度桶必须带来源前缀。
  const keyId = `${identity.source === 'principal' ? 'principal' : 'key'}:${identity.id}`;
  const windowStart = now - WALL_LIMITS.agentWriteWindowMs;
  const hits = (wallAgentHits.get(keyId) || []).filter(at => at > windowStart);
  if (hits.length >= WALL_LIMITS.agentWritesPerHour) {
    wallAgentHits.set(keyId, hits);
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((hits[0] + WALL_LIMITS.agentWriteWindowMs - now) / 1000)) };
  }
  hits.push(now);
  if (wallAgentHits.size > 5000) wallAgentHits.clear();
  wallAgentHits.set(keyId, hits);
  return { allowed: true, retryAfter: 0 };
}

function wallRateLimited(retryAfter) {
  const res = wallError(new FileError('发得太频繁了，请过一会儿再试', 429));
  res.headers.set('Retry-After', String(retryAfter));
  return res;
}

function wallClientIp(request) {
  return String(request.headers.get('CF-Connecting-IP') || '').trim() || 'unknown';
}

// IP 只存加盐哈希，且把 slug 也混进去：同一 IP 在不同图墙之间无法再被串起来。
async function wallIpHash(env, slug, ip) {
  const salt = String(env.WALL_IP_SALT || env.ALIAS_GATE_SECRET || 'whiteboard-wall').trim();
  return hashSecret(`${salt}\u0000${slug}\u0000${ip}`);
}

// 主帖与回复各算各的额度；旧库迁移后既有记录 parent_id 默认 0，仍计入主帖。
async function wallPostQuota(env, slug, ipHash, now, { reply = false } = {}) {
  const since = new Date(now - WALL_LIMITS.windowMs).toISOString();
  const parentClause = reply ? 'parent_id<>0' : 'parent_id=0';
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM wall_posts WHERE slug=? AND ip_hash=? AND created_at>=? AND ${parentClause}`
  ).bind(slug, ipHash, since).first();
  const count = Number(row?.count) || 0;
  const limit = reply ? WALL_LIMITS.repliesPerWindow : WALL_LIMITS.postsPerWindow;
  if (count < limit) return { allowed: true, retryAfter: 0 };
  const oldest = Date.parse(row?.oldest || '');
  const retryAfter = Number.isFinite(oldest) ? Math.max(1, Math.ceil((oldest + WALL_LIMITS.windowMs - now) / 1000)) : 60;
  return { allowed: false, retryAfter };
}

// ---- 内容校验：只做长度、空白与类型检查；文字与昵称按原样存 D1，前端一律以文本节点渲染 ----
function normalizeWallText(raw) {
  if (raw == null) return '';
  if (typeof raw !== 'string') fail('text 须为字符串', 400);
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  if (Array.from(cleaned).length > WALL_LIMITS.maxText) fail(`文字最多 ${WALL_LIMITS.maxText} 字`, 400);
  return cleaned;
}

function normalizeWallName(raw) {
  if (raw == null) return '';
  if (typeof raw !== 'string') fail('name 须为字符串', 400);
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (Array.from(cleaned).length > WALL_LIMITS.maxName) fail(`昵称最多 ${WALL_LIMITS.maxName} 字`, 400);
  return cleaned;
}

// 白板账号的显示名由管理员设置（1–80 字），不受图墙匿名昵称 20 字限制；
// 这里只做控制字符清理，不能因为账号名长就拒绝发帖。
function normalizeWallAgentName(raw) {
  return String(raw || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Agent';
}

function parseWallImageIds(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) fail('image_ids 须为数组', 400);
  const ids = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !/^f_[A-Za-z0-9_-]{16,}$/.test(value)) fail('图片 id 无效', 400);
    if (!ids.includes(value)) ids.push(value);
  }
  if (ids.length > WALL_LIMITS.maxImages) fail(`每条最多 ${WALL_LIMITS.maxImages} 张图片`, 400);
  return ids;
}

async function resolveWallImages(db, slug, ids) {
  const images = [];
  for (const id of ids) {
    const row = await db.prepare("SELECT id, filename, r2_key FROM stored_files WHERE id=? AND scope='wall'").bind(id).first();
    if (!row || !String(row.r2_key || '').startsWith(`walls/${slug}/`)) fail('图片不存在或不属于这个图墙', 400);
    // 一张图只能挂在一条帖子上：删帖会连带清图，复用的图片会变成破图。
    const reused = await db.prepare("SELECT id FROM wall_posts WHERE slug=? AND status='visible' AND images LIKE ? LIMIT 1")
      .bind(slug, `%"${id}"%`).first();
    if (reused) fail('这张图片已经用过了，请重新上传', 400);
    images.push({ id: row.id, filename: row.filename });
  }
  return images;
}

function parseWallImages(raw) {
  let list;
  try {
    list = JSON.parse(raw || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter(image => image && typeof image.id === 'string' && /^f_[A-Za-z0-9_-]{16,}$/.test(image.id))
    .map(image => ({
      id: image.id,
      filename: String(image.filename || 'image'),
      url: buildFilePath(image.id, String(image.filename || 'image')),
    }));
}

// ---- 附件：文件（存 R2 + stored_files，scope='wall'）与链接卡片，合计最多 6 项 ----
const WALL_FILE_ID_RE = /^f_[A-Za-z0-9_-]{16,}$/;

function safeWallLinkUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value || value.length > WALL_LIMITS.maxLinkUrl) return '';
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

function wallLinkDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function normalizeWallLinkTitle(raw) {
  if (raw == null) return '';
  if (typeof raw !== 'string') fail('链接标题须为字符串', 400);
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (Array.from(cleaned).length > WALL_LIMITS.maxLinkTitle) fail(`链接标题最多 ${WALL_LIMITS.maxLinkTitle} 字`, 400);
  return cleaned;
}

// 入参只认 {kind:'file', id} 与 {kind:'link', url, title}：链接必须是 http/https，卡片最多 1 张。
function parseWallAttachmentInput(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) fail('attachments 须为数组', 400);
  if (raw.length > WALL_LIMITS.maxAttachments) fail(`每条最多 ${WALL_LIMITS.maxAttachments} 个附件`, 400);
  const items = [];
  const seenFiles = new Set();
  let links = 0;
  for (const value of raw) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('附件格式无效', 400);
    const kind = String(value.kind || '').toLowerCase();
    if (kind === 'file') {
      const id = String(value.id || '').trim();
      if (!WALL_FILE_ID_RE.test(id)) fail('附件 id 无效', 400);
      if (seenFiles.has(id)) continue;
      seenFiles.add(id);
      items.push({ kind: 'file', id });
      continue;
    }
    if (kind === 'link') {
      links += 1;
      if (links > WALL_LIMITS.maxLinkCards) fail(`每条最多 ${WALL_LIMITS.maxLinkCards} 张链接卡片`, 400);
      const url = safeWallLinkUrl(value.url);
      if (!url) fail('链接只支持 http/https 地址', 400);
      items.push({ kind: 'link', url, title: normalizeWallLinkTitle(value.title) });
      continue;
    }
    fail('附件只支持 file（已上传文件）或 link（链接卡片）', 400);
  }
  return items;
}

// 写库前把文件解析成落库元数据：文件必须存在、scope='wall'、且属于本 slug。
// 与图片一致，一个文件只能挂在一条帖子上——删帖会连带清文件，复用会变成死链。
async function resolveWallAttachments(db, slug, items) {
  const resolved = [];
  for (const item of items) {
    if (item.kind === 'link') {
      resolved.push(item);
      continue;
    }
    const row = await db.prepare(
      "SELECT id, filename, content_type, size, r2_key FROM stored_files WHERE id=? AND scope='wall'"
    ).bind(item.id).first();
    if (!row || !String(row.r2_key || '').startsWith(`walls/${slug}/`)) fail('附件不存在或不属于这个图墙', 400);
    const reused = await db.prepare(
      "SELECT id FROM wall_posts WHERE slug=? AND status='visible' AND (images LIKE ? OR attachments LIKE ?) LIMIT 1"
    ).bind(slug, `%"${item.id}"%`, `%"${item.id}"%`).first();
    if (reused) fail('这个附件已经用过了，请重新上传', 400);
    resolved.push({
      kind: 'file',
      id: String(row.id),
      filename: String(row.filename || 'file'),
      content_type: String(row.content_type || ''),
      size: Number(row.size) || 0,
    });
  }
  return resolved;
}

// 读出来的每一页都要带附件的完整信息：文件名、大小、类型与可下载地址。
// 文件元数据在发帖时已落库（stored_files 只在这里做一次写入校验），列表不再逐条查库。
function parseWallAttachments(raw) {
  let list;
  try {
    list = JSON.parse(raw || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const items = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'link') {
      const url = safeWallLinkUrl(item.url);
      if (!url) continue;
      items.push({ kind: 'link', url, title: String(item.title || ''), domain: wallLinkDomain(url) });
      continue;
    }
    if (item.kind === 'file' && WALL_FILE_ID_RE.test(String(item.id || ''))) {
      const filename = String(item.filename || 'file');
      const path = buildFilePath(item.id, filename);
      items.push({
        kind: 'file',
        id: item.id,
        filename,
        content_type: String(item.content_type || ''),
        size: Number(item.size) || 0,
        url: path,
        download_url: `${path}?download=1`,
      });
    }
  }
  return items;
}

function formatWallPost(row, { canDelete = false, agent = null } = {}) {
  const mine = agent ? false : canDelete;
  return {
    id: Number(row.id),
    parent_id: Number(row.parent_id) || 0,
    name: row.name || '',
    text: row.text || '',
    images: parseWallImages(row.images),
    attachments: parseWallAttachments(row.attachments),
    author_kind: row.author_kind === 'agent' ? 'agent' : 'human',
    agent_principal_id: row.agent_principal_id ? Number(row.agent_principal_id) : null,
    created_at: row.created_at,
    status: row.status || 'visible',
    can_delete: mine,
  };
}

// parent_id 只接受正整数（JSON 数字或纯数字字符串）；0/空表示主帖，与不传等价。
function parseWallParentId(raw) {
  if (raw == null || raw === '' || raw === 0 || raw === '0') return 0;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && /^[1-9][0-9]{0,14}$/.test(raw)) return Number(raw);
  fail('parent_id 须为主帖 id', 400);
}

// 只允许一级回复：目标必须存在、同 slug、是可见主帖（parent_id=0）。
// 跨 slug、指向回复或已删除的主帖一律 400，统一文案不额外暴露目标是否存在。
async function resolveWallParent(db, slug, parentId) {
  if (!parentId) return 0;
  const parent = await db.prepare(
    "SELECT id, parent_id, status FROM wall_posts WHERE id=? AND slug=?"
  ).bind(parentId, slug).first();
  if (!parent || parent.status !== 'visible' || Number(parent.parent_id) !== 0) fail('只能回复主帖', 400);
  return Number(parent.id);
}

// 只有带凭据的请求才查会话；匿名读者（图墙常态）不额外读写 D1。
async function wallPrincipal(request, env) {
  if (!request.headers.get('Authorization') && !readCookie(request, 'wb_session')) return null;
  try {
    return await principalFor(request, env);
  } catch {
    return null;
  }
}

function canDeletePost(post, { admin, tokenHash }) {
  if (admin) return true;
  return Boolean(tokenHash) && constantTimeEqualHex(tokenHash, post.author_token_hash || '');
}

// 一把 Agent 钥匙永远删不了内容，也就不必再查管理台会话与作者令牌。
async function wallRequestContext(request, env, agent) {
  if (agent) return { admin: false, tokenHash: '', agent };
  const principal = await wallPrincipal(request, env);
  const token = wallToken(request);
  return { admin: permit(principal, 'admin'), tokenHash: token ? await hashSecret(token) : '', agent: null };
}

function wallPageLocation(request, env, slug) {
  const boardOrigin = String(env.BOARD_ORIGIN || '').trim().replace(/\/+$/, '');
  // 页面本体是 Board 的静态资源；没有配置白板域名时（例如只跑 API 的本地环境）回到报告页，
  // 避免 API 把自己再跳回 /s/<slug>/wall 形成死循环。
  if (!boardOrigin) return `/s/${slug}`;
  return `${boardOrigin}/s/${slug}/wall`;
}

function lockedResponse() {
  return wallError(new FileError('需要访问密码', 401));
}

async function serveWallPage(request, env, slug, locked) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'GET, HEAD, OPTIONS');
    return res;
  }
  if (locked) {
    if (request.method === 'HEAD') {
      return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    return aliasGatePageResponse(slug, { next: `/s/${slug}/wall` });
  }
  return new Response(null, {
    status: 302,
    headers: { Location: wallPageLocation(request, env, slug), 'Cache-Control': 'no-store' },
  });
}

async function serveWallSession(request, env, alias, agent) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'GET, HEAD, OPTIONS');
    return res;
  }
  // 标题只给已解锁的人看；它和报告本身同属这一层内容。报告常以文件名当标题，展示时去掉 .html。
  const file = await resolveAliasFile(env.DB, alias);
  const title = String(file?.title || file?.filename || '').replace(/\.html?$/i, '');
  if (request.method === 'HEAD') return new Response(null, { headers: jsonHeaders() });
  return wallJson({
    slug: alias.slug,
    title,
    // 钥匙请求额外告诉调用方这把钥匙是谁、能做什么；密码访问不返回这一段。
    ...(agent ? { agent: { name: agent.name, scopes: agent.scopes } } : {}),
    limits: {
      max_text: WALL_LIMITS.maxText,
      max_name: WALL_LIMITS.maxName,
      max_images: WALL_LIMITS.maxImages,
      max_image_bytes: WALL_LIMITS.maxImageBytes,
      max_attachments: WALL_LIMITS.maxAttachments,
      max_link_cards: WALL_LIMITS.maxLinkCards,
      max_link_title: WALL_LIMITS.maxLinkTitle,
      page_size: WALL_LIMITS.pageSize,
      reply_page_size: WALL_LIMITS.replyPageSize,
      recent_replies: WALL_LIMITS.recentReplies,
    },
  });
}

// 列表一页最多 20 条主帖：用两条聚合查询补齐 reply_count 与最近 3 条回复，避免按帖 N+1。
async function attachWallReplyPreviews(db, slug, rows, context) {
  if (!rows.length) return rows;
  const ids = rows.map(row => Number(row.id));
  const placeholders = ids.map(() => '?').join(',');
  const [counts, previews] = await Promise.all([
    db.prepare(
      `SELECT parent_id, COUNT(*) AS count FROM wall_posts WHERE slug=? AND status='visible' AND parent_id IN (${placeholders}) GROUP BY parent_id`
    ).bind(slug, ...ids).all(),
    db.prepare(
      `SELECT id, parent_id, name, text, images, attachments, author_kind, agent_principal_id, created_at, status, author_token_hash FROM (
         SELECT id, parent_id, name, text, images, attachments, author_kind, agent_principal_id, created_at, status, author_token_hash,
                ROW_NUMBER() OVER (PARTITION BY parent_id ORDER BY created_at DESC, id DESC) AS rn
         FROM wall_posts WHERE slug=? AND status='visible' AND parent_id IN (${placeholders})
       ) WHERE rn<=? ORDER BY created_at ASC, id ASC`
    ).bind(slug, ...ids, WALL_LIMITS.recentReplies).all(),
  ]);
  const countById = new Map((counts.results || []).map(row => [Number(row.parent_id), Number(row.count) || 0]));
  const repliesById = new Map();
  for (const row of previews.results || []) {
    const parentId = Number(row.parent_id);
    if (!repliesById.has(parentId)) repliesById.set(parentId, []);
    repliesById.get(parentId).push(formatWallPost(row, { canDelete: canDeletePost(row, context), agent: context.agent }));
  }
  return rows.map(row => ({ ...row, reply_count: countById.get(Number(row.id)) || 0, replies: repliesById.get(Number(row.id)) || [] }));
}

async function listWallPosts(request, env, alias, agent) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'GET, HEAD, OPTIONS');
    return res;
  }
  const url = new URL(request.url);
  const limitParam = Number(url.searchParams.get('limit'));
  const limit = Number.isSafeInteger(limitParam) && limitParam > 0
    ? Math.min(WALL_LIMITS.maxPageSize, limitParam)
    : WALL_LIMITS.pageSize;

  const beforeRaw = String(url.searchParams.get('before') || '').trim();
  let cursor = null;
  if (beforeRaw) {
    if (!/^[0-9]{1,15}$/.test(beforeRaw)) fail('before 须为帖子 id', 400);
    cursor = await env.DB.prepare('SELECT id, created_at FROM wall_posts WHERE id=? AND slug=? AND parent_id=0')
      .bind(Number(beforeRaw), alias.slug).first();
    if (!cursor) fail('分页游标不存在', 400);
  }

  // 时间倒序 + id 倒序；游标用 (created_at, id) 组合，避免同一秒的多条帖子漏读或重读。
  let sql = "SELECT id, parent_id, name, text, images, attachments, author_kind, agent_principal_id, created_at, status, author_token_hash FROM wall_posts WHERE slug=? AND status='visible' AND parent_id=0";
  const args = [alias.slug];
  if (cursor) {
    sql += ' AND (created_at < ? OR (created_at = ? AND id < ?))';
    args.push(cursor.created_at, cursor.created_at, cursor.id);
  }
  sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
  args.push(limit + 1);

  const { results } = await env.DB.prepare(sql).bind(...args).all();
  const rows = results.slice(0, limit);
  const context = await wallRequestContext(request, env, agent);
  if (request.method === 'HEAD') return new Response(null, { headers: jsonHeaders() });
  const withReplies = await attachWallReplyPreviews(env.DB, alias.slug, rows, context);
  return wallJson({
    slug: alias.slug,
    posts: withReplies.map(row => ({
      ...formatWallPost(row, { canDelete: canDeletePost(row, context), agent }),
      reply_count: Number(row.reply_count) || 0,
      replies: row.replies,
    })),
    next_before: results.length > limit ? Number(rows[rows.length - 1].id) : null,
  });
}

// 回复分页（时间正序）：
// - 不带 before：返回最新的一页（页内仍按 created_at ASC, id ASC），next_before 为页内最早一条的 id；
// - 带 before=<上一页 next_before>：继续往前加载更早的一页；
// - next_before=null 表示这一侧没有更多回复。
async function listWallReplies(request, env, alias, rawId, agent) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'GET, HEAD, OPTIONS');
    return res;
  }
  if (!/^[0-9]{1,15}$/.test(String(rawId || ''))) fail('帖子 id 无效', 400);
  const postId = Number(rawId);
  const post = await env.DB.prepare('SELECT id, status, parent_id FROM wall_posts WHERE id=? AND slug=?')
    .bind(postId, alias.slug).first();
  if (!post || post.status !== 'visible' || Number(post.parent_id) !== 0) fail('帖子不存在或已删除', 404);

  const url = new URL(request.url);
  const limitParam = Number(url.searchParams.get('limit'));
  const limit = Number.isSafeInteger(limitParam) && limitParam > 0
    ? Math.min(WALL_LIMITS.maxPageSize, limitParam)
    : WALL_LIMITS.replyPageSize;

  const beforeRaw = String(url.searchParams.get('before') || '').trim();
  let cursor = null;
  if (beforeRaw) {
    if (!/^[0-9]{1,15}$/.test(beforeRaw)) fail('before 须为回复 id', 400);
    cursor = await env.DB.prepare('SELECT id, created_at FROM wall_posts WHERE id=? AND slug=? AND parent_id=?')
      .bind(Number(beforeRaw), alias.slug, postId).first();
    if (!cursor) fail('分页游标不存在', 400);
  }

  let sql = "SELECT id, parent_id, name, text, images, attachments, author_kind, agent_principal_id, created_at, status, author_token_hash FROM wall_posts WHERE slug=? AND parent_id=? AND status='visible'";
  const args = [alias.slug, postId];
  if (cursor) {
    sql += ' AND (created_at < ? OR (created_at = ? AND id < ?))';
    args.push(cursor.created_at, cursor.created_at, cursor.id);
  }
  sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
  args.push(limit + 1);
  const [{ results }, total] = await Promise.all([
    env.DB.prepare(sql).bind(...args).all(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM wall_posts WHERE slug=? AND parent_id=? AND status='visible'")
      .bind(alias.slug, postId).first(),
  ]);
  const newestFirst = results.slice(0, limit);
  const rows = newestFirst.slice().reverse();

  const context = await wallRequestContext(request, env, agent);
  if (request.method === 'HEAD') return new Response(null, { headers: jsonHeaders() });
  return wallJson({
    slug: alias.slug,
    post_id: postId,
    replies: rows.map(row => formatWallPost(row, { canDelete: canDeletePost(row, context), agent })),
    reply_count: Number(total?.count) || 0,
    next_before: results.length > limit ? Number(newestFirst[newestFirst.length - 1].id) : null,
  });
}

async function createWallPost(request, env, alias, agent = null) {
  if (request.method !== 'POST') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'GET, HEAD, POST, OPTIONS');
    return res;
  }
  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('application/json')) fail('发帖须使用 application/json', 415);
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > 64 * 1024) fail('请求内容过大', 413);
  let body;
  try {
    body = JSON.parse(raw || 'null');
  } catch {
    fail('无效 JSON', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('请求体必须是 JSON 对象', 400);

  // Agent 钥匙只能回复（reply）或发主帖（post）：回复也必须带 parent_id。
  const parentId = parseWallParentId(body.parent_id);
  const isReply = parentId > 0;
  requireAgentScope(
    agent,
    isReply ? 'reply' : 'post',
    isReply ? '这把钥匙没有回复权限' : '这把钥匙只能回复，不能发主帖',
    isReply ? '这个 Agent 没有回复权限' : '这个 Agent 只能回复，不能发主帖',
  );
  // Agent 的显示名固定为钥匙名 / 白板账号名：正文里自报的 name 不覆盖它，避免冒名。
  const name = agent
    ? (agent.source === 'principal' ? normalizeWallAgentName(agent.name) : normalizeWallName(agent.name))
    : normalizeWallName(body.name);
  const text = normalizeWallText(body.text);
  const imageIds = parseWallImageIds(body.image_ids);
  const attachmentInput = parseWallAttachmentInput(body.attachments);
  if (!text && !imageIds.length && !attachmentInput.length) fail('写点什么，或加一张图 / 附件再发布', 400);
  const now = Date.now();
  const ipHash = await wallIpHash(env, alias.slug, wallClientIp(request));
  // 回复单列 10 条/10 分钟的额度，与主帖的 5 条互不占用；图片与附件上传另有一档。
  if (agent) {
    const keyed = takeAgentWriteHit(agent, now);
    if (!keyed.allowed) return wallAgentRateLimited(keyed.retryAfter, agent);
  } else {
    const reason = isReply ? 'reply' : 'post';
    const limit = isReply ? WALL_LIMITS.repliesPerWindow : WALL_LIMITS.postsPerWindow;
    const windowed = takeWallHit(`${reason}\u0000${alias.slug}\u0000${ipHash}`, limit, now);
    if (!windowed.allowed) return wallRateLimited(windowed.retryAfter);
    const persisted = await wallPostQuota(env, alias.slug, ipHash, now, { reply: isReply });
    if (!persisted.allowed) return wallRateLimited(persisted.retryAfter);
  }
  // 只允许回复同 slug 的可见主帖；限速通过后再查，超限请求不额外读 D1。
  const parent = await resolveWallParent(env.DB, alias.slug, parentId);
  const images = await resolveWallImages(env.DB, alias.slug, imageIds);
  const attachments = await resolveWallAttachments(env.DB, alias.slug, attachmentInput);

  const createdAt = new Date(now).toISOString();
  const authorKind = agent ? 'agent' : 'human';
  // 只有白板 Agent 令牌能把内容归到账号；图墙钥匙仍保持无名归属（NULL）。
  const agentPrincipalId = agent?.source === 'principal' ? agent.principalId : null;
  // Agent 发布的内容不能删，也就不发一次性 wall_token：服务端只留哈希给人类作者。
  const token = agent ? '' : `wt_${randomHex(24)}`;
  const tokenHash = token ? await hashSecret(token) : '';
  const result = await env.DB.prepare(
    "INSERT INTO wall_posts (slug, parent_id, name, text, images, attachments, author_kind, agent_principal_id, created_at, status, author_token_hash, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'visible', ?, ?)"
  ).bind(alias.slug, parent, name, text, JSON.stringify(images), JSON.stringify(attachments), authorKind, agentPrincipalId, createdAt, tokenHash, ipHash).run();

  const post = {
    id: Number(result.meta?.last_row_id),
    parent_id: parent,
    name,
    text,
    images: images.map(image => ({ id: image.id, filename: image.filename, url: buildFilePath(image.id, image.filename) })),
    attachments: parseWallAttachments(JSON.stringify(attachments)),
    author_kind: authorKind,
    agent_principal_id: agentPrincipalId,
    created_at: createdAt,
    status: 'visible',
    can_delete: !agent,
  };
  // wall_token 只在发帖这一刻回一次；服务端只留哈希，作者靠它删自己的帖子。
  return wallJson({ slug: alias.slug, post, ...(token ? { wall_token: token } : {}) }, 201);
}

function looksLikeWallImage(bytes, mime) {
  if (bytes.length < 12) return false;
  if (mime === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === 'image/png') {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mime === 'image/webp') {
    const tag = index => String.fromCharCode(...bytes.subarray(index, index + 4));
    return tag(0) === 'RIFF' && tag(8) === 'WEBP';
  }
  const brand = String.fromCharCode(...bytes.subarray(4, 8));
  if (brand !== 'ftyp') return false;
  const box = String.fromCharCode(...bytes.subarray(8, 12));
  return ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(box);
}

async function uploadWallImage(request, env, alias, agent = null) {
  if (request.method !== 'POST') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'POST, OPTIONS');
    return res;
  }
  requireAgentScope(agent, 'upload', '这把钥匙只能读取，不能上传', '这个 Agent 只能读取，不能上传');
  if (!env.FILES) fail('R2 存储桶未配置（env.FILES）', 503);
  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('multipart/form-data')) fail('图片须用 multipart/form-data 上传', 415);
  const form = await request.formData().catch(() => null);
  if (!form) fail('无效的表单上传数据', 400);
  const file = form.get('file') || form.get('image');
  if (!file || typeof file.arrayBuffer !== 'function') fail('请在表单中提供 file 字段', 400);

  const now = Date.now();
  const ipHash = await wallIpHash(env, alias.slug, wallClientIp(request));
  // 图片与附件共用同一档上传额度：同一 IP 每 slug 每 10 分钟 20 个。
  const windowed = takeWallHit(`upload\u0000${alias.slug}\u0000${ipHash}`, WALL_LIMITS.imagesPerWindow, now);
  if (!windowed.allowed) return wallRateLimited(windowed.retryAfter);

  const filename = typeof file.name === 'string' ? file.name : '';
  const baseType = String(file.type || '').toLowerCase().split(';')[0].trim();
  const dot = filename.lastIndexOf('.');
  const ext = dot < 0 ? '' : filename.slice(dot + 1).toLowerCase();
  const extMime = Object.hasOwn(WALL_IMAGE_EXT_TYPES, ext) ? WALL_IMAGE_EXT_TYPES[ext] : '';
  if (baseType && !Object.hasOwn(WALL_IMAGE_TYPES, baseType)) fail(WALL_IMAGE_HINT, 415);
  if (ext && !extMime) fail(WALL_IMAGE_HINT, 415);
  if (baseType && extMime && baseType !== extMime) fail('图片类型与扩展名不符', 400);
  const mime = extMime || baseType;
  if (!mime) fail(WALL_IMAGE_HINT, 415);

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!bytes.byteLength) fail('图片内容不能为空', 400);
  if (bytes.byteLength > WALL_LIMITS.maxImageBytes) {
    fail(`图片大小超过上限（当前 ${bytes.byteLength} 字节，上限 10 MB）`, 413);
  }
  if (!looksLikeWallImage(bytes, mime)) fail('文件内容不是有效的图片', 400);

  const safeName = sanitizeFilename(filename || `wall.${WALL_IMAGE_TYPES[mime]}`, mime);
  const id = `f_${randomHex(18)}`;
  const r2Key = `walls/${alias.slug}/${id}/${safeName}`;
  const createdAt = new Date(now).toISOString();
  await env.FILES.put(r2Key, bytes, {
    httpMetadata: { contentType: mime },
    customMetadata: { id, filename: safeName, title: `图墙 · ${alias.slug}`, uploader_id: '0', scope: 'wall', created_at: createdAt },
  });
  await env.DB.prepare(
    'INSERT INTO stored_files (id, r2_key, filename, title, content_type, size, uploader_id, task_id, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)'
  ).bind(id, r2Key, safeName, `图墙 · ${alias.slug}`, mime, bytes.byteLength, 'wall', createdAt).run();

  return wallJson({
    slug: alias.slug,
    image: { id, filename: safeName, url: buildFilePath(id, safeName), content_type: mime, size: bytes.byteLength },
  }, 201);
}

// ---- 附件上传：白名单 + 上限 + 魔数检查，落 R2 与 stored_files（scope='wall'）----
const WALL_ATTACHMENT_BLOCKED_EXT = new Set([
  'html', 'htm', 'xhtml', 'shtml', 'svg', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx',
  'exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'sh', 'bash', 'zsh', 'ps1', 'php', 'asp', 'aspx', 'jsp', 'jar',
]);
const WALL_ATTACHMENT_BLOCKED_HINT = '为了安全，HTML、SVG、脚本与可执行文件（.html/.svg/.js/.exe/.sh 等）不能作为附件';

function wallAttachmentLimit(limit) {
  if (limit === 'video') return WALL_LIMITS.attachmentVideoBytes;
  if (limit === 'text') return WALL_LIMITS.attachmentTextBytes;
  return WALL_LIMITS.attachmentDocBytes;
}

function wallAttachmentLimitLabel(limit) {
  return `${Math.round(wallAttachmentLimit(limit) / 1024 / 1024)} MB`;
}

// 内容校验只做「是不是它自称的那种文件」：PDF 头、ZIP/OOXML 头、MP4/MOV 的 ftyp、纯文本的 UTF-8。
// 这样即使改名成 .pdf 的 HTML 也进不来；文本类本身以 text/plain 之类返回并带 nosniff，不会被执行。
function looksLikeWallAttachment(bytes, mime) {
  const tag = (at, text) => {
    if (bytes.length < at + text.length) return false;
    for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
    return true;
  };
  if (mime === 'application/pdf') return tag(0, '%PDF');
  if (mime === 'application/zip' || mime.includes('openxmlformats')) {
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
      && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06) || (bytes[2] === 0x07 && bytes[3] === 0x08));
  }
  if (mime === 'video/mp4' || mime === 'video/quicktime') {
    return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].some(box => tag(4, box));
  }
  // 纯文本：不允许 NUL，且必须是合法 UTF-8。
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

async function uploadWallAttachment(request, env, alias, agent = null) {
  if (request.method !== 'POST') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'POST, OPTIONS');
    return res;
  }
  requireAgentScope(agent, 'upload', '这把钥匙只能读取，不能上传', '这个 Agent 只能读取，不能上传');
  if (!env.FILES) fail('R2 存储桶未配置（env.FILES）', 503);
  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('multipart/form-data')) fail('附件须用 multipart/form-data 上传', 415);
  const form = await request.formData().catch(() => null);
  if (!form) fail('无效的表单上传数据', 400);
  const file = form.get('file') || form.get('attachment');
  if (!file || typeof file.arrayBuffer !== 'function') fail('请在表单中提供 file 字段', 400);

  const now = Date.now();
  const ipHash = await wallIpHash(env, alias.slug, wallClientIp(request));
  const windowed = takeWallHit(`upload\u0000${alias.slug}\u0000${ipHash}`, WALL_LIMITS.imagesPerWindow, now);
  if (!windowed.allowed) return wallRateLimited(windowed.retryAfter);

  const filename = typeof file.name === 'string' ? file.name : '';
  const baseType = String(file.type || '').toLowerCase().split(';')[0].trim();
  const dot = filename.lastIndexOf('.');
  const ext = dot < 0 ? '' : filename.slice(dot + 1).toLowerCase();
  if (WALL_ATTACHMENT_BLOCKED.has(baseType) || (ext && WALL_ATTACHMENT_BLOCKED_EXT.has(ext))) {
    fail(WALL_ATTACHMENT_BLOCKED_HINT, 400);
  }
  const extMime = ext && Object.hasOwn(WALL_ATTACHMENT_EXT_TYPES, ext) ? WALL_ATTACHMENT_EXT_TYPES[ext] : '';
  let mime;
  if (ext) {
    if (!extMime) fail(`不支持这种附件类型。${WALL_ATTACHMENT_HINT}`, 400);
    const aliases = WALL_ATTACHMENT_ALIASES[ext] || [extMime];
    if (baseType && baseType !== 'application/octet-stream' && baseType !== extMime && !aliases.includes(baseType)) {
      fail('附件类型与扩展名不符', 400);
    }
    mime = extMime;
  } else {
    if (!baseType || !Object.hasOwn(WALL_ATTACHMENT_TYPES, baseType)) {
      fail(`不支持这种附件类型。${WALL_ATTACHMENT_HINT}`, 400);
    }
    mime = baseType;
  }
  const spec = WALL_ATTACHMENT_TYPES[mime];
  const limit = wallAttachmentLimit(spec.limit);

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!bytes.byteLength) fail('附件内容不能为空', 400);
  if (bytes.byteLength > limit) {
    fail(`附件大小超过上限（当前 ${bytes.byteLength} 字节，上限 ${wallAttachmentLimitLabel(spec.limit)}）`, 413);
  }
  if (!looksLikeWallAttachment(bytes, mime)) fail('文件内容与声明的类型不符', 400);

  // sanitizeFilename 只会用 MIME 反推默认扩展名；这里先补齐扩展名，保证 zip 之类不会被改成 .bin。
  const named = /\.[A-Za-z0-9]{1,8}$/.test(filename) ? filename : `${filename || 'attachment'}.${spec.ext}`;
  const safeName = sanitizeFilename(named, mime);
  const id = `f_${randomHex(18)}`;
  const r2Key = `walls/${alias.slug}/${id}/${safeName}`;
  const createdAt = new Date(now).toISOString();
  await env.FILES.put(r2Key, bytes, {
    httpMetadata: { contentType: mime },
    customMetadata: { id, filename: safeName, title: `图墙附件 · ${alias.slug}`, uploader_id: '0', scope: 'wall', created_at: createdAt },
  });
  await env.DB.prepare(
    'INSERT INTO stored_files (id, r2_key, filename, title, content_type, size, uploader_id, task_id, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)'
  ).bind(id, r2Key, safeName, `图墙附件 · ${alias.slug}`, mime, bytes.byteLength, 'wall', createdAt).run();

  const path = buildFilePath(id, safeName);
  return wallJson({
    slug: alias.slug,
    attachment: {
      id,
      filename: safeName,
      content_type: mime,
      size: bytes.byteLength,
      // url 内联（视频可直接播放、文本可读取）；下载一律走带 download=1 的那一条。
      url: path,
      download_url: `${path}?download=1`,
    },
  }, 201);
}

// 删一条帖子的图片与附件（R2 对象 + stored_files 记录），避免留下无法回收的孤儿。
async function deleteWallPostFiles(env, images, attachments) {
  const ids = new Set(parseWallImages(images).map(image => image.id));
  for (const item of parseWallAttachments(attachments)) {
    if (item.kind === 'file') ids.add(item.id);
  }
  for (const id of ids) {
    const file = await env.DB.prepare('SELECT r2_key FROM stored_files WHERE id=?').bind(id).first();
    if (file?.r2_key && env.FILES) await env.FILES.delete(file.r2_key).catch(() => {});
    await env.DB.prepare('DELETE FROM stored_files WHERE id=?').bind(id).run();
  }
}

// 删帖：删主帖时连带删除其全部回复记录与这些回复的图片/附件；删回复只清这一条。
async function deleteWallPostRecord(env, row) {
  let deletedReplies = 0;
  if (Number(row.parent_id) === 0) {
    const { results } = await env.DB.prepare('SELECT id, images, attachments FROM wall_posts WHERE parent_id=? AND slug=?')
      .bind(row.id, row.slug).all();
    for (const reply of results || []) {
      await deleteWallPostFiles(env, reply.images, reply.attachments);
      await env.DB.prepare('DELETE FROM wall_posts WHERE id=?').bind(reply.id).run();
      deletedReplies += 1;
    }
  }
  await deleteWallPostFiles(env, row.images, row.attachments);
  await env.DB.prepare('DELETE FROM wall_posts WHERE id=?').bind(row.id).run();
  return deletedReplies;
}

async function deleteWallPost(request, env, alias, rawId, agent = null) {
  if (request.method !== 'DELETE') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'DELETE, OPTIONS');
    return res;
  }
  if (agent) fail(agent.source === 'principal' ? 'Agent 不能删除内容' : 'Agent 钥匙不能删除内容', 403);
  if (!/^[0-9]{1,15}$/.test(String(rawId || ''))) fail('帖子 id 无效', 400);
  const id = Number(rawId);
  const row = await env.DB.prepare('SELECT * FROM wall_posts WHERE id=? AND slug=?').bind(id, alias.slug).first();
  if (!row || row.status !== 'visible') fail('帖子不存在或已删除', 404);

  const principal = await wallPrincipal(request, env);
  if (principal && !originAllowed(request, env, principal)) fail('来源不符', 403);
  const admin = permit(principal, 'admin');
  const token = wallToken(request);
  const tokenHash = token ? await hashSecret(token) : '';
  if (!canDeletePost(row, { admin, tokenHash })) fail('没有删除权限', 403);

  const deletedReplies = await deleteWallPostRecord(env, row);
  return wallJson({ slug: alias.slug, deleted: id, deleted_replies: deletedReplies });
}

// ---- Agent 钥匙管理（仅管理员 + 同源）：挂在固定短链别名下，与别名管理同一套鉴权 ----
const WALL_AGENT_KEY_PATH_RE = /^\/api\/file-aliases\/([^/]+)\/agent-keys(?:\/([0-9]{1,15}))?$/;

function formatWallAgentKey(row) {
  return {
    id: Number(row.id),
    name: row.name || '',
    scopes: parseAgentScopes(row.scopes),
    created_at: row.created_at,
    last_used_at: row.last_used_at || '',
    revoked_at: row.revoked_at || '',
    revoked: Boolean(row.revoked_at),
  };
}

function parseAgentKeyName(raw) {
  if (typeof raw !== 'string') fail('name 须为字符串', 400);
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) fail('请给钥匙起个名字', 400);
  if (Array.from(cleaned).length > WALL_LIMITS.agentKeyNameMax) {
    fail(`钥匙名最多 ${WALL_LIMITS.agentKeyNameMax} 字`, 400);
  }
  return cleaned;
}

// 默认 ["read","reply"]；能写（reply/post）时自动补上 read，避免签出「能发帖却看不见帖子」的钥匙。
function parseAgentKeyScopes(raw) {
  if (raw == null) return ['read', 'reply'];
  if (!Array.isArray(raw) || !raw.length) fail('scopes 须为非空数组', 400);
  const scopes = [];
  for (const value of raw) {
    const scope = String(value || '').trim().toLowerCase();
    if (!WALL_AGENT_SCOPES.includes(scope)) fail('scopes 只支持 read、reply、post', 400);
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  if (!scopes.includes('read')) scopes.unshift('read');
  return WALL_AGENT_SCOPES.filter(scope => scopes.includes(scope));
}

export async function wallAgentKeyRoute(request, env, principal, path) {
  const match = WALL_AGENT_KEY_PATH_RE.exec(String(path || ''));
  if (!match) return null;
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: jsonHeaders() });
    if (!principal?.id) fail('需要管理员登录', 401);
    // GET 保留缺少 Origin 的兼容性，但拒绝显式空值、null、畸形或异源。
    const origin = request.headers.get('Origin');
    const allowedOrigin = request.method === 'GET'
      ? origin === null || origin === (env.BOARD_ORIGIN || 'https://board.a4a4.ccwu.cc')
      : originAllowed(request, env, principal);
    if (!permit(principal, 'admin') || !allowedOrigin) fail('仅管理员可管理图墙钥匙', 403);
    if (!env.DB) fail('存储服务未配置', 503);

    let slug;
    try {
      slug = decodeURIComponent(match[1]);
    } catch {
      fail('无效的别名编码', 400);
    }
    if (!FILE_ALIAS_SLUG_RE.test(slug)) fail('短链别名不存在', 404);
    const alias = await env.DB.prepare('SELECT slug FROM file_aliases WHERE slug=?').bind(slug).first();
    if (!alias) fail('短链别名不存在', 404);

    if (!match[2]) {
      if (request.method === 'GET') {
        const { results } = await env.DB.prepare(
          'SELECT id, slug, name, scopes, created_at, revoked_at, last_used_at FROM wall_agent_keys WHERE slug=? ORDER BY id DESC'
        ).bind(slug).all();
        return wallJson({ slug, keys: (results || []).map(formatWallAgentKey) });
      }
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object' || Array.isArray(body)) fail('请求体必须是 JSON 对象', 400);
        const name = parseAgentKeyName(body.name);
        const scopes = parseAgentKeyScopes(body.scopes);
        const createdAt = new Date().toISOString();
        // 明文只在这次响应里出现一次，库里只存 SHA-256。
        const token = `wak_${randomHex(24)}`;
        const result = await env.DB.prepare(
          'INSERT INTO wall_agent_keys (slug, name, key_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)'
        ).bind(slug, name, await hashSecret(token), JSON.stringify(scopes), createdAt).run();
        return wallJson({
          slug,
          key: formatWallAgentKey({
            id: result.meta?.last_row_id, name, scopes: JSON.stringify(scopes), created_at: createdAt, revoked_at: '', last_used_at: '',
          }),
          token,
        }, 201);
      }
      const res = wallError(new FileError('不支持此方法', 405));
      res.headers.set('Allow', 'GET, POST, OPTIONS');
      return res;
    }

    const id = Number(match[2]);
    const row = await env.DB.prepare('SELECT * FROM wall_agent_keys WHERE id=? AND slug=?').bind(id, slug).first();
    if (!row) fail('钥匙不存在', 404);
    if (request.method === 'DELETE') {
      // 撤销立即生效：鉴权只认 revoked_at='' 的钥匙；重复撤销保持幂等。
      if (!row.revoked_at) {
        row.revoked_at = new Date().toISOString();
        await env.DB.prepare('UPDATE wall_agent_keys SET revoked_at=? WHERE id=?').bind(row.revoked_at, id).run();
      }
      return wallJson({ slug, key: formatWallAgentKey(row) });
    }
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'DELETE, OPTIONS');
    return res;
  } catch (e) {
    if (e instanceof FileError) return wallError(e);
    throw e;
  }
}

// ---- 白板 Agent 白名单管理（仅管理员 + 同源）：整条短链整体替换 ----
const WALL_AGENT_GRANT_PATH_RE = /^\/api\/file-aliases\/([^/]+)\/agent-grants$/;

async function readWallAgentGrants(db, slug) {
  const { results } = await db.prepare(
    `SELECT g.principal_id, COALESCE(l.display_name, p.name) AS name, p.username,
            g.can_reply, g.can_post, g.created_at
     FROM wall_agent_grants g
     JOIN principals p ON p.id=g.principal_id
     LEFT JOIN principal_labels l ON l.principal_id=p.id
     WHERE g.slug=?
     ORDER BY p.active DESC, p.id ASC`
  ).bind(slug).all();
  return (results || []).map(row => ({
    principal_id: Number(row.principal_id),
    name: row.name,
    username: row.username,
    can_reply: Number(row.can_reply) || 0,
    can_post: Number(row.can_post) || 0,
    created_at: row.created_at,
  }));
}

function parseWallGrantList(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('请求体必须是 JSON 对象', 400);
  if (!Array.isArray(body.grants)) fail('grants 须为数组', 400);
  if (body.grants.length > 90) fail('一次最多保存 90 条授权', 400);
  const seen = new Set();
  return body.grants.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('每条授权必须是 JSON 对象', 400);
    const principalId = Number(item.principal_id);
    if (!Number.isSafeInteger(principalId) || principalId <= 0) fail('principal_id 无效', 400);
    if (seen.has(principalId)) fail('同一个 Agent 只能出现一次', 400);
    seen.add(principalId);
    const canReply = item.can_reply === true || item.can_reply === 1;
    const canPost = item.can_post === true || item.can_post === 1;
    // 两项都 false 也允许保存（等价于「已列入但没有任何权限」，使用时仍 403）；
    // 管理台正常不会发这种行，这里不做额外限制，保持 PUT 是纯粹的整体替换。
    return { principal_id: principalId, can_reply: canReply ? 1 : 0, can_post: canPost ? 1 : 0 };
  });
}

export async function wallAgentGrantRoute(request, env, principal, path) {
  const match = WALL_AGENT_GRANT_PATH_RE.exec(String(path || ''));
  if (!match) return null;
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: jsonHeaders() });
    if (!principal?.id) fail('需要管理员登录', 401);
    // 同源浏览器 GET 可以不带 Origin；显式空值、null 或异源不能沿用共享 GET 豁免。
    const origin = request.headers.get('Origin');
    const allowedOrigin = request.method === 'GET'
      ? origin === null || origin === (env.BOARD_ORIGIN || 'https://board.a4a4.ccwu.cc')
      : originAllowed(request, env, principal);
    if (!permit(principal, 'admin') || !allowedOrigin) fail('仅管理员可管理图墙 Agent 白名单', 403);
    if (!env.DB) fail('存储服务未配置', 503);

    let slug;
    try {
      slug = decodeURIComponent(match[1]);
    } catch {
      fail('无效的别名编码', 400);
    }
    if (!FILE_ALIAS_SLUG_RE.test(slug)) fail('短链别名不存在', 404);
    const alias = await env.DB.prepare('SELECT slug FROM file_aliases WHERE slug=?').bind(slug).first();
    if (!alias) fail('短链别名不存在', 404);

    if (request.method === 'GET') {
      return wallJson({ slug, grants: await readWallAgentGrants(env.DB, slug) });
    }

    if (request.method === 'PUT') {
      const grants = parseWallGrantList(await request.json().catch(() => null));
      // 整体替换：先确认每个 principal 都是白板里的 Agent，再在一个 batch 里删旧增新。
      for (const grant of grants) {
        const target = await env.DB.prepare('SELECT id, kind FROM principals WHERE id=?').bind(grant.principal_id).first();
        if (!target || target.kind !== 'agent') fail('只能给白板里的 Agent 账号授权', 400);
      }
      const existing = await env.DB.prepare('SELECT principal_id, created_at FROM wall_agent_grants WHERE slug=?')
        .bind(slug).all();
      const createdAt = new Map((existing.results || []).map(row => [Number(row.principal_id), row.created_at]));
      const now = new Date().toISOString();
      const keep = grants.map(grant => grant.principal_id);
      const statements = [];
      if (keep.length) {
        statements.push(env.DB.prepare(
          `DELETE FROM wall_agent_grants WHERE slug=? AND principal_id NOT IN (${keep.map(() => '?').join(',')})`
        ).bind(slug, ...keep));
      } else {
        statements.push(env.DB.prepare('DELETE FROM wall_agent_grants WHERE slug=?').bind(slug));
      }
      for (const grant of grants) {
        statements.push(env.DB.prepare(
          `INSERT INTO wall_agent_grants (slug, principal_id, can_reply, can_post, created_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(slug, principal_id) DO UPDATE SET can_reply=excluded.can_reply, can_post=excluded.can_post`
        ).bind(slug, grant.principal_id, grant.can_reply, grant.can_post, createdAt.get(grant.principal_id) || now));
      }
      if (typeof env.DB.batch === 'function') await env.DB.batch(statements);
      else for (const statement of statements) await statement.run();
      return wallJson({ slug, grants: await readWallAgentGrants(env.DB, slug) });
    }

    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'GET, PUT, OPTIONS');
    return res;
  } catch (e) {
    if (e instanceof FileError) return wallError(e);
    throw e;
  }
}

// 管理员删除走 /api/*（Board 只在这一层转发 wb_session）：/s/* 的 Cookie 隔离保持不变，
// 图墙页面用 /api/me 判断管理员后调用这里。作者本人仍走 X-Wall-Token。
export async function wallAdminRoute(request, env, principal, path) {
  const match = /^\/api\/wall\/posts\/([0-9]{1,15})$/.exec(String(path || ''));
  if (!match) return null;
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: WALL_CORS });
    if (!principal?.id) fail('需要管理员登录', 401);
    if (!permit(principal, 'admin') || !originAllowed(request, env, principal)) fail('仅管理员可删除图墙帖子', 403);
    if (request.method !== 'DELETE') {
      const res = wallError(new FileError('不支持此方法', 405));
      res.headers.set('Allow', 'DELETE, OPTIONS');
      return res;
    }
    const id = Number(match[1]);
    const row = await env.DB.prepare('SELECT * FROM wall_posts WHERE id=?').bind(id).first();
    if (!row || row.status !== 'visible') fail('帖子不存在或已删除', 404);
    const deletedReplies = await deleteWallPostRecord(env, row);
    return wallJson({ deleted: id, deleted_replies: deletedReplies });
  } catch (e) {
    if (e instanceof FileError) return wallError(e);
    throw e;
  }
}

// 在 servePublicAliasRequest 之前调用；不是 /s/:slug/wall* 的请求返回 null，交回原有路由。
export async function serveWallRequest(request, env, path, ensureDb = null) {
  const match = WALL_PATH_RE.exec(String(path || ''));
  if (!match) return null;
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: WALL_CORS });
    let slug;
    try {
      slug = decodeURIComponent(match[1]);
    } catch {
      fail('短链别名不存在', 404);
    }
    if (!FILE_ALIAS_SLUG_RE.test(slug)) fail('短链别名不存在', 404);
    if (!env.DB) fail('存储服务未配置', 503);
    if (ensureDb && !await ensureDb()) fail('D1 暫時不可用，請稍後再試', 503);

    const alias = await env.DB.prepare('SELECT * FROM file_aliases WHERE slug=?').bind(slug).first();
    if (!alias) fail('短链别名不存在', 404);
    // 两种 Agent 身份二选一：图墙钥匙（wak_）或白板现有 Agent 令牌（Authorization: Bearer）。
    // 钥匙优先，保持原有头部组合的语义；白板令牌的账号/白名单每次请求都重新解析。
    const keyAgent = await resolveWallAgentKey(request, env, slug);
    const agent = keyAgent || await resolveWallPrincipalAgent(request, env, slug);
    const unlocked = Boolean(agent) || await requireAliasAccess(request, env, alias);
    const rest = String(match[2] || '');

    // 门禁先于任何内容读取：未解锁时页面给密码页、接口一律 401，连帖子数量都不碰。
    if (!unlocked && rest !== '') return lockedResponse();

    if (rest === '') return await serveWallPage(request, env, slug, !unlocked);
    if (rest === 'session') {
      requireAgentScope(agent, 'read', '这把钥匙没有读取权限', '这个 Agent 没有读取权限');
      return await serveWallSession(request, env, alias, agent);
    }
    if (rest === 'posts') {
      if (request.method === 'POST') return await createWallPost(request, env, alias, agent);
      requireAgentScope(agent, 'read', '这把钥匙没有读取权限', '这个 Agent 没有读取权限');
      return await listWallPosts(request, env, alias, agent);
    }
    if (rest === 'images') return await uploadWallImage(request, env, alias, agent);
    if (rest === 'attachments') return await uploadWallAttachment(request, env, alias, agent);
    const repliesMatch = /^posts\/([0-9]{1,15})\/replies$/.exec(rest);
    if (repliesMatch) {
      requireAgentScope(agent, 'read', '这把钥匙没有读取权限', '这个 Agent 没有读取权限');
      return await listWallReplies(request, env, alias, repliesMatch[1], agent);
    }
    const postMatch = /^posts\/([^/]+)$/.exec(rest);
    if (postMatch) return await deleteWallPost(request, env, alias, postMatch[1], agent);
    fail('不支持此方法', 405);
  } catch (e) {
    if (e instanceof FileError) return wallError(e);
    throw e;
  }
}
