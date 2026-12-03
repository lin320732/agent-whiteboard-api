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
  'Access-Control-Allow-Headers': 'Content-Type, X-Wall-Token',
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
  // 图片上传仍共用每 10 分钟 20 张的那一档。两类帖子各自在 D1 里按 parent_id 计数兜底。
  repliesPerWindow: 10,
  imagesPerWindow: 20,
  windowMs: 10 * 60 * 1000,
  recentReplies: 3,
  replyPageSize: 20,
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

// ---- 限速：isolate 内存滑动窗口 + 帖子的 D1 计数兜底（ip_hash 存在库里，重启也不会归零）----
const wallHits = new Map();

export function resetWallRateLimits() {
  wallHits.clear();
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

function formatWallPost(row, { canDelete = false } = {}) {
  return {
    id: Number(row.id),
    parent_id: Number(row.parent_id) || 0,
    name: row.name || '',
    text: row.text || '',
    images: parseWallImages(row.images),
    created_at: row.created_at,
    status: row.status || 'visible',
    can_delete: Boolean(canDelete),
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

async function serveWallSession(request, env, alias) {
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
    limits: {
      max_text: WALL_LIMITS.maxText,
      max_name: WALL_LIMITS.maxName,
      max_images: WALL_LIMITS.maxImages,
      max_image_bytes: WALL_LIMITS.maxImageBytes,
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
      `SELECT id, parent_id, name, text, images, created_at, status, author_token_hash FROM (
         SELECT id, parent_id, name, text, images, created_at, status, author_token_hash,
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
    repliesById.get(parentId).push(formatWallPost(row, { canDelete: canDeletePost(row, context) }));
  }
  return rows.map(row => ({ ...row, reply_count: countById.get(Number(row.id)) || 0, replies: repliesById.get(Number(row.id)) || [] }));
}

async function listWallPosts(request, env, alias) {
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
  let sql = "SELECT id, parent_id, name, text, images, created_at, status, author_token_hash FROM wall_posts WHERE slug=? AND status='visible' AND parent_id=0";
  const args = [alias.slug];
  if (cursor) {
    sql += ' AND (created_at < ? OR (created_at = ? AND id < ?))';
    args.push(cursor.created_at, cursor.created_at, cursor.id);
  }
  sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
  args.push(limit + 1);

  const { results } = await env.DB.prepare(sql).bind(...args).all();
  const rows = results.slice(0, limit);
  const principal = await wallPrincipal(request, env);
  const admin = permit(principal, 'admin');
  const token = wallToken(request);
  const context = { admin, tokenHash: token ? await hashSecret(token) : '' };
  if (request.method === 'HEAD') return new Response(null, { headers: jsonHeaders() });
  const withReplies = await attachWallReplyPreviews(env.DB, alias.slug, rows, context);
  return wallJson({
    slug: alias.slug,
    posts: withReplies.map(row => ({
      ...formatWallPost(row, { canDelete: canDeletePost(row, context) }),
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
async function listWallReplies(request, env, alias, rawId) {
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

  let sql = "SELECT id, parent_id, name, text, images, created_at, status, author_token_hash FROM wall_posts WHERE slug=? AND parent_id=? AND status='visible'";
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

  const principal = await wallPrincipal(request, env);
  const admin = permit(principal, 'admin');
  const token = wallToken(request);
  const context = { admin, tokenHash: token ? await hashSecret(token) : '' };
  if (request.method === 'HEAD') return new Response(null, { headers: jsonHeaders() });
  return wallJson({
    slug: alias.slug,
    post_id: postId,
    replies: rows.map(row => formatWallPost(row, { canDelete: canDeletePost(row, context) })),
    reply_count: Number(total?.count) || 0,
    next_before: results.length > limit ? Number(newestFirst[newestFirst.length - 1].id) : null,
  });
}

async function createWallPost(request, env, alias) {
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

  const name = normalizeWallName(body.name);
  const text = normalizeWallText(body.text);
  const imageIds = parseWallImageIds(body.image_ids);
  if (!text && !imageIds.length) fail('写点什么或加一张图再发布', 400);
  const parentId = parseWallParentId(body.parent_id);
  const isReply = parentId > 0;
  const now = Date.now();
  const ipHash = await wallIpHash(env, alias.slug, wallClientIp(request));
  // 回复单列 10 条/10 分钟的额度，与主帖的 5 条互不占用；图片上传另有自己的额度。
  const reason = isReply ? 'reply' : 'post';
  const limit = isReply ? WALL_LIMITS.repliesPerWindow : WALL_LIMITS.postsPerWindow;
  const windowed = takeWallHit(`${reason}\u0000${alias.slug}\u0000${ipHash}`, limit, now);
  if (!windowed.allowed) return wallRateLimited(windowed.retryAfter);
  const persisted = await wallPostQuota(env, alias.slug, ipHash, now, { reply: isReply });
  if (!persisted.allowed) return wallRateLimited(persisted.retryAfter);
  // 只允许回复同 slug 的可见主帖；限速通过后再查，超限请求不额外读 D1。
  const parent = await resolveWallParent(env.DB, alias.slug, parentId);
  const images = await resolveWallImages(env.DB, alias.slug, imageIds);

  const createdAt = new Date(now).toISOString();
  const token = `wt_${randomHex(24)}`;
  const tokenHash = await hashSecret(token);
  const result = await env.DB.prepare(
    "INSERT INTO wall_posts (slug, parent_id, name, text, images, created_at, status, author_token_hash, ip_hash) VALUES (?, ?, ?, ?, ?, ?, 'visible', ?, ?)"
  ).bind(alias.slug, parent, name, text, JSON.stringify(images), createdAt, tokenHash, ipHash).run();

  const post = {
    id: Number(result.meta?.last_row_id),
    parent_id: parent,
    name,
    text,
    images: images.map(image => ({ id: image.id, filename: image.filename, url: buildFilePath(image.id, image.filename) })),
    created_at: createdAt,
    status: 'visible',
    can_delete: true,
  };
  // wall_token 只在发帖这一刻回一次；服务端只留哈希，作者靠它删自己的帖子。
  return wallJson({ slug: alias.slug, post, wall_token: token }, 201);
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

async function uploadWallImage(request, env, alias) {
  if (request.method !== 'POST') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'POST, OPTIONS');
    return res;
  }
  if (!env.FILES) fail('R2 存储桶未配置（env.FILES）', 503);
  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('multipart/form-data')) fail('图片须用 multipart/form-data 上传', 415);
  const form = await request.formData().catch(() => null);
  if (!form) fail('无效的表单上传数据', 400);
  const file = form.get('file') || form.get('image');
  if (!file || typeof file.arrayBuffer !== 'function') fail('请在表单中提供 file 字段', 400);

  const now = Date.now();
  const ipHash = await wallIpHash(env, alias.slug, wallClientIp(request));
  const windowed = takeWallHit(`image\u0000${alias.slug}\u0000${ipHash}`, WALL_LIMITS.imagesPerWindow, now);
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

// 删一条帖子的图片（R2 对象 + stored_files 记录），避免留下无法回收的孤儿。
async function deleteWallPostImages(env, images) {
  for (const image of parseWallImages(images)) {
    const file = await env.DB.prepare('SELECT r2_key FROM stored_files WHERE id=?').bind(image.id).first();
    if (file?.r2_key && env.FILES) await env.FILES.delete(file.r2_key).catch(() => {});
    await env.DB.prepare('DELETE FROM stored_files WHERE id=?').bind(image.id).run();
  }
}

// 删帖：删主帖时连带删除其全部回复记录与这些回复的图片；删回复只清这一条。
async function deleteWallPostRecord(env, row) {
  let deletedReplies = 0;
  if (Number(row.parent_id) === 0) {
    const { results } = await env.DB.prepare('SELECT id, images FROM wall_posts WHERE parent_id=? AND slug=?')
      .bind(row.id, row.slug).all();
    for (const reply of results || []) {
      await deleteWallPostImages(env, reply.images);
      await env.DB.prepare('DELETE FROM wall_posts WHERE id=?').bind(reply.id).run();
      deletedReplies += 1;
    }
  }
  await deleteWallPostImages(env, row.images);
  await env.DB.prepare('DELETE FROM wall_posts WHERE id=?').bind(row.id).run();
  return deletedReplies;
}

async function deleteWallPost(request, env, alias, rawId) {
  if (request.method !== 'DELETE') {
    const res = wallError(new FileError('不支持此方法', 405));
    res.headers.set('Allow', 'DELETE, OPTIONS');
    return res;
  }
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
    const unlocked = await requireAliasAccess(request, env, alias);
    const rest = String(match[2] || '');

    // 门禁先于任何内容读取：未解锁时页面给密码页、接口一律 401，连帖子数量都不碰。
    if (!unlocked && rest !== '') return lockedResponse();

    if (rest === '') return await serveWallPage(request, env, slug, !unlocked);
    if (rest === 'session') return await serveWallSession(request, env, alias);
    if (rest === 'posts') {
      if (request.method === 'POST') return await createWallPost(request, env, alias);
      return await listWallPosts(request, env, alias);
    }
    if (rest === 'images') return await uploadWallImage(request, env, alias);
    const repliesMatch = /^posts\/([0-9]{1,15})\/replies$/.exec(rest);
    if (repliesMatch) return await listWallReplies(request, env, alias, repliesMatch[1]);
    const postMatch = /^posts\/([^/]+)$/.exec(rest);
    if (postMatch) return await deleteWallPost(request, env, alias, postMatch[1]);
    fail('不支持此方法', 405);
  } catch (e) {
    if (e instanceof FileError) return wallError(e);
    throw e;
  }
}
