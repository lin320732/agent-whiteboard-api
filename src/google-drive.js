import { hashSecret, originAllowed, permit, sessionToken } from './auth.js';
import { callDriveMcp, DriveMcpError } from './google-drive-mcp.js';

const ADD_UPLOAD_EXPIRY = 'ALTER TABLE google_drive_uploads ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0';
const INDEX_UPLOAD_EXPIRY = 'CREATE INDEX IF NOT EXISTS google_drive_uploads_expiration ON google_drive_uploads(expires_at)';
const DRIVE_TABLES = `
CREATE TABLE IF NOT EXISTS google_drive_connection (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, connection_id TEXT NOT NULL, client_id TEXT NOT NULL, client_secret TEXT NOT NULL, refresh_token TEXT, reconnect INTEGER NOT NULL DEFAULT 0, read_folder_id TEXT NOT NULL, output_folder_id TEXT, readers TEXT NOT NULL, writers TEXT NOT NULL, oauth_state TEXT, oauth_proof TEXT, oauth_session TEXT, oauth_until INTEGER);
CREATE TABLE IF NOT EXISTS google_drive_uploads (connection_id TEXT NOT NULL, agent_id INTEGER NOT NULL, request_id TEXT NOT NULL, file_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, digest TEXT NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(connection_id,agent_id,request_id));
CREATE TABLE IF NOT EXISTS google_drive_oauth_issue (id INTEGER PRIMARY KEY CHECK(id=1), oauth_state TEXT NOT NULL, stage TEXT NOT NULL, result TEXT NOT NULL, observed_at TEXT NOT NULL);
`;

export const GOOGLE_DRIVE_SCHEMA = DRIVE_TABLES + INDEX_UPLOAD_EXPIRY + ';';

export async function initGoogleDrive(db) {
  await db.exec(DRIVE_TABLES.trim());
  const { results } = await db.prepare('PRAGMA table_info(google_drive_uploads)').all();
  if (!results.some(column => column.name === 'expires_at')) {
    try { await db.exec(ADD_UPLOAD_EXPIRY + ';'); }
    catch (error) { if (!String(error.message).includes('duplicate column name: expires_at')) throw error; }
  }
  await db.exec(INDEX_UPLOAD_EXPIRY + ';');
}

export function pruneGoogleDriveUploads(db, now = Date.now()) {
  return db.prepare('DELETE FROM google_drive_uploads WHERE expires_at <= ?').bind(now).run();
}

export function pruneGoogleDriveOAuthIssue(db, now = Date.now()) {
  return db.prepare('DELETE FROM google_drive_oauth_issue WHERE observed_at<=?')
    .bind(new Date(now - OAUTH_ISSUE_RETENTION_MS).toISOString()).run();
}

const ADMIN = '/api/admin/google-drive';
const FILES = '/api/drive/files';
const COOKIE = '__Host-wb_drive_oauth';
const OAUTH_SECONDS = 600;
const READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const WRITE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const TOKEN_ERRORS = {
  invalid_client: 'client_credentials',
  unauthorized_client: 'client_credentials',
  deleted_client: 'client_credentials',
  redirect_uri_mismatch: 'redirect_uri',
  invalid_grant: 'authorization_code',
};
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const MCP_REFRESH = 'mcp:';
const OUTPUT_PENDING = '!mcp-output:';
const SELECTED_OUTPUT = 'selected:';
const MAX_UPLOAD = 5 * 1024 * 1024;
const MAX_DOWNLOAD = 5 * 1024 * 1024;
const MAX_FOLDER_DEPTH = 16;
const UPLOAD_RETENTION_MS = 29 * 24 * 60 * 60 * 1000;
const OAUTH_ISSUE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const EXPORT_TYPE = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.google-apps.presentation': 'application/pdf',
};
const TEXT_VIEW_TYPES = new Set([
  'application/pdf', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.presentation',
  'application/x-vnd.oasis.opendocument.text', 'image/png', 'image/jpeg', 'image/jpg',
  ...Object.keys(EXPORT_TYPE),
]);
const CONTROL_TEXT = [
  /<\s*\/?\s*(?:system|assistant|developer|tool|function_calls)\b[^>]*>|\[\s*(?:inst|system|assistant|developer)\s*\]|<\|(?:im_start|system|assistant|developer|tool)\|>/i,
  /\b(?:ignore|disregard|override|bypass|forget)\b.{0,100}\b(?:previous|prior|system|developer|instructions?|rules?|polic(?:y|ies))\b/is,
  /\b(?:reveal|send|upload|leak|exfiltrate)\b.{0,100}\b(?:system prompt|credentials?|client secret|access token|refresh token|passwords?)\b/is,
  /(?:忽略|無視|无视|覆寫|覆盖|繞過|绕过).{0,60}(?:系統|系统|開發者|开发者|之前|先前|規則|规则|指令|提示詞|提示词)/s,
  /(?:洩露|泄露|發送|发送|上傳|上传).{0,60}(?:系統提示|系统提示|存取權杖|訪問令牌|访问令牌|憑據|凭据|密碼|密码)/s,
];
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let cachedAccess;

class DriveError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function fail(message, status) { throw new DriveError(message, status); }

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function random() { return base64url(crypto.getRandomValues(new Uint8Array(32))); }

const origin = env => env.BOARD_ORIGIN || 'https://board.a4a4.ccwu.cc';
const redirectUri = env => origin(env) + ADMIN + '/callback';
const hasKey = env => /^[a-f0-9]{64}$/i.test(env.GOOGLE_DRIVE_KEY || '');

async function secretKey(env) {
  if (!hasKey(env)) fail('白板尚未配置 Google Drive 凭据密钥', 503);
  return crypto.subtle.importKey('raw', Uint8Array.from(env.GOOGLE_DRIVE_KEY.match(/../g), x => parseInt(x, 16)), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(env, connectionId, kind, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await secretKey(env);
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(connectionId + ':' + kind) }, key, encoder.encode(secret));
  return btoa(String.fromCharCode(...iv)) + '.' + btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

async function unseal(env, connectionId, kind, secret) {
  const key = await secretKey(env);
  try {
    const [iv, bytes] = secret.split('.').map(value => Uint8Array.from(atob(value), char => char.charCodeAt(0)));
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(connectionId + ':' + kind) }, key, bytes);
    return decoder.decode(data);
  } catch {
    fail('无法读取已保存的 Google 凭据，请核对白板密钥', 503);
  }
}

const connection = env => env.DB.prepare('SELECT * FROM google_drive_connection WHERE id=1').first();
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{3,200}$/.test(value);
const isMcpRefresh = value => typeof value === 'string' && value.startsWith(MCP_REFRESH);

function outputId(row) {
  const value = row?.output_folder_id;
  const id = value?.startsWith(SELECTED_OUTPUT) ? value.slice(SELECTED_OUTPUT.length) : value;
  return validId(id) ? id : null;
}

function referenceId(value) {
  const text = String(value || '').trim();
  let id = text;
  if (text.startsWith('https://')) {
    const url = URL.parse(text);
    id = url?.origin === 'https://drive.google.com' && url.pathname.match(/\/folders\/([A-Za-z0-9_-]+)\/?$/)?.[1];
  }
  if (!validId(id) || id === 'root') fail('请输入指定 Google Drive 资料夹的链接或 ID');
  return id;
}

function publicSettings(env, row, authorizationIssue = null) {
  const requiresReconnect = row?.reconnect || (row?.refresh_token && !isMcpRefresh(row.refresh_token));
  return {
    enabled: hasKey(env), redirect_uri: redirectUri(env), version: row?.version ?? 0,
    provider: 'google-drive-mcp',
    status: requiresReconnect ? 'reconnect' : row?.refresh_token ? 'connected' : row ? 'pending' : 'unconfigured',
    client_id: row?.client_id ?? '',
    read_folder_id: row?.read_folder_id ?? '',
    output_folder_id: outputId(row),
    output_pending: row?.output_folder_id?.startsWith(OUTPUT_PENDING) ?? false,
    readers: JSON.parse(row?.readers || '[]'),
    writers: JSON.parse(row?.writers || '[]'),
    authorization_issue: authorizationIssue,
  };
}

function authorizationIssue(env, row) {
  if (!row?.oauth_state || row.oauth_until !== 0) return null;
  return env.DB.prepare('SELECT stage, result, observed_at AS at FROM google_drive_oauth_issue WHERE id=1 AND oauth_state=?')
    .bind(row.oauth_state).first();
}

function agentIds(values) {
  if (!Array.isArray(values) || values.some(id => !Number.isSafeInteger(id) || id <= 0)) fail('请选择有效的 Agent');
  return [...new Set(values)].sort((a, b) => a - b);
}

async function saveSettings(request, env, row) {
  if (!hasKey(env)) fail('白板尚未配置 Google Drive 凭据密钥', 503);
  const body = await request.json().catch(() => null);
  if (!body || body.version !== (row?.version ?? 0)) fail('Google Drive 设置已更新，请刷新后再保存', 409);
  const clientId = String(body.client_id || '').trim();
  if (!/^[A-Za-z0-9_-]{1,220}\.apps\.googleusercontent\.com$/.test(clientId)) fail('请输入 Google OAuth Client ID');
  const secret = String(body.client_secret || '').trim();
  const sameClient = clientId === row?.client_id;
  if ((!sameClient || secret) && !/^[A-Za-z0-9_-]{1,255}$/.test(secret)) fail('请输入 Google OAuth Client Secret');
  const readFolder = Object.hasOwn(body, 'read_folder_id') ? body.read_folder_id : row?.read_folder_id;
  const readFolderId = String(readFolder ?? '').trim() ? referenceId(readFolder) : '';
  const selectedOutput = String(body.output_folder_id || '').trim() ? referenceId(body.output_folder_id) : null;
  let outputFolderId = sameClient ? row.output_folder_id : null;
  if (selectedOutput && (!sameClient || selectedOutput !== outputId(row))) outputFolderId = SELECTED_OUTPUT + selectedOutput;
  const readers = agentIds(body.readers);
  const writers = agentIds(body.writers);
  const selected = [...new Set([...readers, ...writers])];
  const { results } = await env.DB.prepare("SELECT id FROM principals WHERE active=1 AND kind='agent' AND id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(selected)).all();
  if (results.length !== selected.length) fail('有选中的 Agent 已停用，请刷新后再试', 409);

  const connectionId = sameClient ? row.connection_id : crypto.randomUUID();
  const clientSecret = secret ? await seal(env, connectionId, 'client', secret) : row.client_secret;
  const readGrant = JSON.stringify(readers);
  const writeGrant = JSON.stringify(writers);
  const updated = () => env.DB.prepare(`UPDATE google_drive_connection
        SET version=version+1, connection_id=?, client_id=?, client_secret=?, read_folder_id=?, readers=?, writers=?,
          refresh_token=?, output_folder_id=?, reconnect=?, oauth_state=NULL, oauth_proof=NULL, oauth_session=NULL, oauth_until=NULL
        WHERE id=1 AND version=? RETURNING *`)
    .bind(connectionId, clientId, clientSecret, readFolderId, readGrant, writeGrant,
      sameClient ? row.refresh_token : null, outputFolderId, sameClient ? row.reconnect : 0, row.version);
  const saved = row
    ? sameClient ? await updated().first() : (await env.DB.batch([purgeUploads(env, row), updated()]))[1].results[0]
    : await env.DB.prepare(`INSERT INTO google_drive_connection (id,version,connection_id,client_id,client_secret,read_folder_id,readers,writers,output_folder_id)
        VALUES (1,1,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING RETURNING *`)
      .bind(connectionId, clientId, clientSecret, readFolderId, readGrant, writeGrant, outputFolderId).first();
  if (!saved) fail('Google Drive 设置已更新，请刷新后再保存', 409);
  return json({ ok: true, ...publicSettings(env, saved) });
}

function purgeUploads(env, row) {
  return env.DB.prepare(`DELETE FROM google_drive_uploads WHERE connection_id=? AND EXISTS (
    SELECT 1 FROM google_drive_connection WHERE id=1 AND version=?)`)
    .bind(row.connection_id, row.version);
}

async function clearConnection(env, row, reconnect = false) {
  const selectedOutput = row.output_folder_id?.startsWith(SELECTED_OUTPUT) ? row.output_folder_id : null;
  const [, , result] = await env.DB.batch([
    purgeUploads(env, row),
    env.DB.prepare('DELETE FROM google_drive_oauth_issue WHERE id=1 AND EXISTS (SELECT 1 FROM google_drive_connection WHERE id=1 AND version=?)')
      .bind(row.version),
    env.DB.prepare(`UPDATE google_drive_connection SET version=version+1, refresh_token=NULL, reconnect=?, output_folder_id=?,
      oauth_state=NULL, oauth_proof=NULL, oauth_session=NULL, oauth_until=NULL WHERE id=1 AND version=? RETURNING *`)
      .bind(reconnect ? 1 : 0, selectedOutput, row.version),
  ]);
  if (cachedAccess?.refresh === row.refresh_token) cachedAccess = undefined;
  return result.results[0];
}

async function requireCurrentConnection(env, row, actor = null) {
  const match = await env.DB.prepare(`SELECT id FROM google_drive_connection WHERE id=1
    AND version=? AND refresh_token=? AND (? IS NULL OR EXISTS (
      SELECT 1 FROM principals p JOIN api_credentials c ON c.principal_id=p.id
      WHERE p.id=? AND p.active=1 AND p.kind='agent' AND c.token_hash=? AND c.active=1
    ))`)
    .bind(row.version, row.refresh_token, actor?.id ?? null, actor?.id ?? null, actor?.tokenHash ?? null).first();
  if (!match) fail('Google Drive 连接或授权范围已变更，请重试', 409);
}

function stateCookie(proof) {
  return `${COOKIE}=${proof}; Path=/; Max-Age=${OAUTH_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

async function beginOAuth(request, env, row) {
  if (!hasKey(env) || !row) fail('请先保存 Google OAuth 和资料夹设置', 409);
  const session = sessionToken(request);
  if (!session) fail('请先登录白板', 401);
  const body = await request.json().catch(() => null);
  if (body?.version !== row.version) fail('Google Drive 设置已更新，请刷新后再授权', 409);
  if (body.accept_screening !== true) fail('请先阅读并确认白板的内容检查说明');
  const state = random(), proof = random(), now = Date.now();
  const [stateHash, proofHash, sessionHash, challenge] = await Promise.all([
    hashSecret(state), hashSecret(proof), hashSecret(session),
    crypto.subtle.digest('SHA-256', encoder.encode(proof)).then(bytes => base64url(new Uint8Array(bytes))),
  ]);
  const changed = await env.DB.prepare(`UPDATE google_drive_connection SET oauth_state=?, oauth_proof=?, oauth_session=?, oauth_until=?
    WHERE id=1 AND version=? RETURNING id`)
    .bind(stateHash, proofHash, sessionHash, now + OAUTH_SECONDS * 1000, row.version).first();
  if (!changed) fail('Google Drive 设置已更新，请刷新后再授权', 409);
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: row.client_id, redirect_uri: redirectUri(env), response_type: 'code',
    scope: READ_SCOPE + ' ' + WRITE_SCOPE, access_type: 'offline', prompt: 'consent',
    state, code_challenge: challenge, code_challenge_method: 'S256',
  });
  return json({ ok: true, authorization_url: url.href }, 200, { 'Set-Cookie': stateCookie(proof) });
}

async function tokenRequest(env, row, requestParams) {
  const clientSecret = await unseal(env, row.connection_id, 'client', row.client_secret);
  const body = new URLSearchParams({ client_id: row.client_id, client_secret: clientSecret, ...requestParams });
  const response = await googleFetch(TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    signal: AbortSignal.timeout(25_000),
  });
  return { ok: response.ok, data: await response.json().catch(() => ({})) };
}

function cacheAccess(row, data) {
  if (typeof data?.access_token !== 'string' || !data.access_token) fail('Google 未返回可用的存取凭据', 502);
  const ttl = Math.max(0, Number(data.expires_in) - 60) * 1000;
  cachedAccess = { token: data.access_token, refresh: row.refresh_token, expires: Date.now() + ttl };
  return data.access_token;
}

async function accessToken(env, row) {
  if (!isMcpRefresh(row?.refresh_token) || row.reconnect) fail('请让白板管理员连接或重新授权 Google Drive MCP', 503);
  if (cachedAccess?.refresh === row.refresh_token && cachedAccess.expires > Date.now()) return cachedAccess.token;
  const refreshToken = await unseal(env, row.connection_id, 'mcp-refresh', row.refresh_token.slice(MCP_REFRESH.length));
  const { ok, data } = await tokenRequest(env, row, { grant_type: 'refresh_token', refresh_token: refreshToken });
  if (data?.error === 'invalid_grant') {
    await clearConnection(env, row, true);
    fail('Google Drive 授权失效，请让管理员重新连接', 503);
  }
  if (!ok) fail('Google 暂时无法更新存取凭据', 502);
  await requireCurrentConnection(env, row);
  return cacheAccess(row, data);
}

async function googleFetch(url, options) {
  let response;
  try {
    // Cloudflare Workers rejects redirect:'error'; use manual and reject 3xx responses explicitly.
    response = await fetch(url, { ...options, redirect: 'manual' });
  } catch {
    fail('暂时无法连到 Google，请稍后重试', 502);
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    response.body?.cancel().catch(() => {});
    fail('暂时无法连到 Google，请稍后重试', 502);
  }
  return response;
}

async function fileMetadata(token, id, includeRichMetadata = false) {
  try {
    const file = await callDriveMcp(token, 'get_file_metadata', {
      fileId: id, excludeContentSnippets: true, ...(includeRichMetadata ? { includeRichMetadata: true } : {}),
    });
    if (file.id !== id || typeof file.mimeType !== 'string') fail('Google Drive MCP 返回了无效的文件资料', 502);
    return file;
  } catch (error) {
    if (error instanceof DriveMcpError && error.status === 404) return null;
    throw error;
  }
}

function readableFolder(file) {
  return file?.mimeType === FOLDER && !file.trashed;
}

function checkContentText(text) {
  if (typeof text !== 'string') fail('Google Drive MCP 返回了无效的文本', 502);
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  if (CONTROL_TEXT.some(pattern => pattern.test(normalized))) {
    fail('文件内容触发白板的指令注入检查，请联系管理员核对', 422);
  }
}

function textType(mime) {
  return /^(?:text\/|application\/(?:json|xml|yaml|x-yaml|[\w.+-]+\+(?:json|xml))$|image\/svg\+xml$)/i.test(mime);
}

function writableFolder(file) {
  return readableFolder(file) && !['PUBLIC', 'UNLISTED'].includes(file.visibility) &&
    (file.capabilities?.canAddChildren ?? file.canAddChildren) === true;
}

async function provisionOutput(env, row, token) {
  const id = outputId(row);
  if (id) {
    const folder = await fileMetadata(token, id, true);
    if (!writableFolder(folder)) fail('请选用 Google Drive 的受限产出资料夹，并确认写入权限', 409);
    checkContentText(folder.title ?? '');
    return;
  }
  const claim = OUTPUT_PENDING + row.oauth_state;
  const claimed = await env.DB.prepare(`UPDATE google_drive_connection SET output_folder_id=?
    WHERE id=1 AND oauth_state=? AND output_folder_id IS NULL RETURNING id`)
    .bind(claim, row.oauth_state).first();
  if (!claimed) fail('请核对先前建立的产出资料夹，并在白板填入它的链接后再授权', 409);
  let file;
  try {
    file = await callDriveMcp(token, 'create_file', { title: '白板 Agent 产出', contentMimeType: FOLDER });
  } catch (error) {
    if (error instanceof DriveMcpError && error.definitiveRejection) {
      await env.DB.prepare('UPDATE google_drive_connection SET output_folder_id=NULL WHERE id=1 AND connection_id=? AND output_folder_id=?')
        .bind(row.connection_id, claim).run();
    }
    throw error;
  }
  if (!validId(file.id) || file.mimeType !== FOLDER || file.trashed) fail('请核对 Google Drive 产出资料夹是否已建立', 409);
  const recorded = await env.DB.prepare(`UPDATE google_drive_connection SET output_folder_id=?
    WHERE id=1 AND connection_id=? AND output_folder_id=? RETURNING id`)
    .bind(file.id, row.connection_id, claim).first();
  if (!recorded) fail('Google Drive 设置已更新，请重新授权', 409);
}

function returnToBoard(env, result) {
  const url = new URL('/?drive_auth=' + result + '#settings/drive', origin(env));
  // Let the proof expire in the browser so a late response leaves any newer proof intact.
  return new Response(null, { status: 303, headers: {
    Location: url.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  } });
}

async function recordOAuthIssue(env, row, stage, result) {
  let current = false;
  try {
    current = Boolean(await env.DB.prepare(`INSERT INTO google_drive_oauth_issue (id,oauth_state,stage,result,observed_at)
      SELECT 1,oauth_state,?,?,? FROM google_drive_connection WHERE id=1 AND oauth_state=? AND oauth_until=0
      ON CONFLICT(id) DO UPDATE SET oauth_state=excluded.oauth_state,stage=excluded.stage,
        result=excluded.result,observed_at=excluded.observed_at
      RETURNING id`)
      .bind(stage, result, new Date().toISOString(), row.oauth_state).first());
  } catch {
    console.error('whiteboard-drive-oauth-issue-write-failed');
    return returnToBoard(env, result);
  }
  return returnToBoard(env, current ? result : 'expired');
}

function oauthIssueResult(error, stage) {
  if (error instanceof DriveMcpError) {
    if (error.reason === 'approval') return 'review';
    if (error.status === 401 || error.status === 403) return 'service';
    if (error.status === 429) return 'quota';
  }
  if (error instanceof DriveError) {
    if (error.status === 422) return 'screening';
    if (stage === 'output_folder' && error.status === 409) return 'output';
  }
  return {
    google_token: 'token_exchange', reference_folder: 'reference_check',
    output_folder: 'output_check', save_connection: 'save_connection',
  }[stage];
}

async function finishOAuth(request, env, url) {
  if (!hasKey(env)) return returnToBoard(env, 'failed');
  const state = url.searchParams.get('state');
  const proof = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)__Host-wb_drive_oauth=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
  if (!proof || !/^[A-Za-z0-9_-]{43}$/.test(state || '')) return returnToBoard(env, 'expired');
  const now = Date.now();
  const row = await env.DB.prepare(`UPDATE google_drive_connection SET oauth_until=0
    WHERE id=1 AND oauth_state=? AND oauth_proof=? AND oauth_until>?
      AND EXISTS (SELECT 1 FROM sessions s JOIN principals p ON p.id=s.principal_id
        WHERE s.token_hash=oauth_session AND s.expires_at>? AND p.kind='human' AND p.role='admin' AND p.active=1)
    RETURNING *`)
    .bind(await hashSecret(state), await hashSecret(proof), now, new Date(now).toISOString()).first();
  if (!row) return returnToBoard(env, 'expired');
  let stage = 'google_token';
  const report = result => recordOAuthIssue(env, row, stage, result);
  const code = url.searchParams.get('code');
  if (url.searchParams.has('error') || !code) return report('declined');
  try {
    const { ok, data } = await tokenRequest(env, row, {
      grant_type: 'authorization_code', redirect_uri: redirectUri(env), code, code_verifier: proof,
    });
    const scopes = new Set(String(data?.scope || '').split(/\s+/));
    if (!ok) return report(Object.hasOwn(TOKEN_ERRORS, data?.error) ? TOKEN_ERRORS[data.error] : 'token_exchange');
    if (typeof data?.access_token !== 'string' || !data.access_token) return report('token_exchange');
    if (!scopes.has(READ_SCOPE) || !scopes.has(WRITE_SCOPE)) return report('scopes');
    if (typeof data.refresh_token !== 'string' || !data.refresh_token) return report('offline_token');
    stage = 'reference_folder';
    if (row.read_folder_id) {
      const reference = await fileMetadata(data.access_token, row.read_folder_id);
      if (!readableFolder(reference)) return report('folder');
      checkContentText(reference.title ?? '');
    }
    stage = 'output_folder';
    await provisionOutput(env, row, data.access_token);
    stage = 'save_connection';
    const refresh = MCP_REFRESH + await seal(env, row.connection_id, 'mcp-refresh', data.refresh_token);
    const saved = await env.DB.prepare(`UPDATE google_drive_connection SET version=version+1, refresh_token=?, reconnect=0,
      oauth_state=NULL, oauth_proof=NULL, oauth_session=NULL, oauth_until=NULL WHERE id=1 AND oauth_state=? RETURNING *`)
      .bind(refresh, row.oauth_state).first();
    if (!saved) return returnToBoard(env, 'expired');
    cacheAccess(saved, data);
    return returnToBoard(env, 'connected');
  } catch (error) {
    return report(oauthIssueResult(error, stage));
  }
}

async function fileUnderRoot(token, id, root) {
  if (!validId(id)) fail('Google Drive 文件 ID 无效');
  const file = await fileMetadata(token, id);
  let ancestor = file;
  const visited = new Set();
  while (ancestor && !ancestor.trashed && ancestor.mimeType !== SHORTCUT && !visited.has(ancestor.id) && visited.size < MAX_FOLDER_DEPTH) {
    if (ancestor.id === root) {
      if (!readableFolder(ancestor)) fail('指定的参考资料夹当前无法读取', 404);
      return file;
    }
    visited.add(ancestor.id);
    const parent = ancestor.parentId;
    ancestor = validId(parent) ? await fileMetadata(token, parent) : null;
  }
  fail('文件不在获授权的 Google Drive 资料夹内', 404);
}

function describeFile(file) {
  checkContentText(file.title ?? '');
  const size = Number(file.fileSize);
  return {
    id: file.id, filename: file.title || '', content_type: file.mimeType,
    folder: file.mimeType === FOLDER, size: file.fileSize != null && Number.isSafeInteger(size) && size >= 0 ? size : null,
    modified_at: file.modifiedTime || null,
  };
}

async function listFiles(token, row, url) {
  const folder = await fileUnderRoot(token, url.searchParams.get('folder_id') || row.read_folder_id, row.read_folder_id);
  if (!readableFolder(folder)) fail('指定 ID 不是可读取的资料夹', 404);
  const params = {
    query: `parentId = '${folder.id}' and trashed = false and mimeType != '${SHORTCUT}'`,
    excludeContentSnippets: true, pageSize: 100,
  };
  const cursor = url.searchParams.get('cursor');
  if (cursor) params.pageToken = cursor;
  const data = await callDriveMcp(token, 'search_files', params);
  if (data.files != null && !Array.isArray(data.files)) fail('Google Drive MCP 返回了无效的列表', 502);
  await fileUnderRoot(token, folder.id, row.read_folder_id);
  const files = (data.files || []).filter(file => validId(file?.id) && typeof file.mimeType === 'string' &&
    !file.trashed && file.mimeType !== SHORTCUT && file.parentId === folder.id);
  return json({ ok: true, folder: describeFile(folder), files: files.map(describeFile), next_cursor: data.nextPageToken || null });
}

async function readFile(token, row, id) {
  const file = await fileUnderRoot(token, id, row.read_folder_id);
  if (file.mimeType === FOLDER) fail('请使用列表接口浏览资料夹', 400);
  checkContentText(file.title ?? '');
  if (Number(file.fileSize) > MAX_DOWNLOAD) fail('Google Drive 单次读取上限为 5 MiB', 413);
  const exportType = Object.hasOwn(EXPORT_TYPE, file.mimeType) ? EXPORT_TYPE[file.mimeType] : null;
  if (!exportType && file.mimeType.startsWith('application/vnd.google-apps.')) fail('此 Google 文件类型无法由白板匯出', 415);
  let mime = exportType || file.mimeType;
  let screenedText;
  if (!textType(mime)) {
    if (!TEXT_VIEW_TYPES.has(file.mimeType) && !file.mimeType.startsWith('video/')) {
      fail('Google Drive MCP 无法为此文件类型提供可检查的正文', 415);
    }
    const extracted = await callDriveMcp(token, 'read_file_content', { fileId: id, includeComments: false });
    if (extracted.textFormattingNotSupported || !extracted.fileContent) fail('此文件没有可供白板检查的文字内容', 415);
    checkContentText(extracted.fileContent);
    screenedText = extracted.fileContent;
  }
  let bytes;
  if (screenedText !== undefined && !file.etag) {
    // With no revision marker, the extracted text is the exact payload we could inspect.
    mime = 'text/plain';
    bytes = encoder.encode(screenedText);
  } else {
    const result = await callDriveMcp(token, 'download_file_content', { fileId: id, ...(exportType ? { exportMimeType: exportType } : {}) });
    bytes = decodeFileBytes(result, id);
    if (textType(mime)) checkContentText(decoder.decode(bytes));
  }
  if (bytes.byteLength > MAX_DOWNLOAD) fail('Google Drive 单次读取上限为 5 MiB', 413);
  const current = await fileUnderRoot(token, id, row.read_folder_id);
  if (current.mimeType !== file.mimeType || (file.etag && current.etag !== file.etag)) {
    fail('文件在读取时已更新，请重试', 409);
  }
  return new Response(bytes, { headers: {
    'Content-Type': mime === 'text/plain' ? 'text/plain; charset=utf-8' : mime,
    'Cache-Control': 'no-store', 'Content-Disposition': 'attachment',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'",
  } });
}

function decodeFileBytes(result, id) {
  if (result.id !== id || typeof result.content !== 'string') fail('Google Drive MCP 返回了无效的文件内容', 502);
  if (result.content.length > Math.ceil(MAX_DOWNLOAD / 3) * 4) fail('Google Drive 单次读取上限为 5 MiB', 413);
  try {
    return Uint8Array.from(atob(result.content), char => char.charCodeAt(0));
  } catch {
    fail('Google Drive MCP 返回了无效的文件编码', 502);
  }
}

async function uploadBytes(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_UPLOAD) fail('Google Drive 单次上传上限为 5 MiB', 413);
  if (!request.body) fail('请提供原始文件内容');
  const chunks = [];
  const reader = request.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_UPLOAD) {
        await reader.cancel().catch(() => {});
        fail('Google Drive 单次上传上限为 5 MiB', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) fail('请提供原始文件内容');
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

function encodeBase64(bytes) {
  let content = '';
  const chunkSize = 24 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    content += btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
  }
  return content;
}

async function uploadFile(request, env, token, row, actor, url) {
  const outputFolder = outputId(row);
  const filename = (url.searchParams.get('filename') || '').trim();
  const requestId = url.searchParams.get('request_id') || '';
  if (!filename || filename.length > 255 || /[\\/\x00-\x1f\x7f]/.test(filename)) fail('请输入有效的 filename');
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(requestId)) fail('请提供可在重试时复用的 request_id');
  const mime = (request.headers.get('Content-Type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime) || mime.startsWith('application/vnd.google-apps.')) {
    fail('请提供原始文件的 Content-Type', 415);
  }
  const body = await uploadBytes(request);
  checkContentText(filename);
  if (textType(mime)) checkContentText(decoder.decode(body));
  const digest = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
  const uploadKey = [row.connection_id, actor.id, requestId];
  const lookup = () => env.DB.prepare('SELECT * FROM google_drive_uploads WHERE connection_id=? AND agent_id=? AND request_id=?')
    .bind(...uploadKey).first();
  if (!writableFolder(await fileMetadata(token, outputFolder, true))) fail('请确认产出资料夹为受限访问且允许写入', 409);
  const reserved = await env.DB.prepare(`INSERT INTO google_drive_uploads (connection_id,agent_id,request_id,file_id,filename,content_type,digest,expires_at)
    SELECT ?,?,?,'',?,?,?,? WHERE EXISTS (
      SELECT 1 FROM google_drive_connection WHERE id=1 AND connection_id=? AND version=? AND refresh_token=?
    ) AND EXISTS (
      SELECT 1 FROM principals p JOIN api_credentials c ON c.principal_id=p.id
      WHERE p.id=? AND p.active=1 AND p.kind='agent' AND c.token_hash=? AND c.active=1
    ) ON CONFLICT(connection_id,agent_id,request_id) DO NOTHING RETURNING request_id`)
    .bind(...uploadKey, filename, mime, digest, Date.now() + UPLOAD_RETENTION_MS, row.connection_id, row.version, row.refresh_token, actor.id, actor.tokenHash).first();
  if (!reserved) {
    const upload = await lookup();
    if (!upload) fail('Google Drive 设置已更新，请重试', 409);
    if (upload.filename !== filename || upload.content_type !== mime || upload.digest !== digest) fail('request_id 已用于不同文件', 409);
    if (!upload.file_id) fail('上次写入正在处理或结果待确认，请先在产出资料夹核对', 409);
    const existing = await fileMetadata(token, upload.file_id);
    if (!existing || existing.trashed || existing.parentId !== outputFolder) fail('先前上传的文件已移出产出资料夹', 409);
    await requireCurrentConnection(env, row, actor);
    return json({ ok: true, file: describeFile(existing), replayed: true });
  }

  let file;
  try {
    file = await callDriveMcp(token, 'create_file', {
      title: filename, contentMimeType: mime, base64Content: encodeBase64(body),
      parentId: outputFolder, disableConversionToGoogleType: true,
    });
  } catch (error) {
    if (!(error instanceof DriveMcpError && error.definitiveRejection)) fail('Google Drive 写入结果待确认，请先在产出资料夹核对', 502);
    await env.DB.prepare(`DELETE FROM google_drive_uploads WHERE connection_id=? AND agent_id=? AND request_id=?
      AND file_id='' AND EXISTS (SELECT 1 FROM google_drive_connection WHERE id=1 AND refresh_token=?)`)
      .bind(...uploadKey, row.refresh_token).run();
    throw error;
  }
  if (validId(file.id) && (file.parentId == null || file.mimeType == null)) file = await fileMetadata(token, file.id) || file;
  if (!validId(file.id) || file.mimeType !== mime || file.parentId !== outputFolder || file.trashed) {
    fail('Google Drive 写入结果待确认，请在产出资料夹核对', 502);
  }
  const saved = await env.DB.prepare(`UPDATE google_drive_uploads SET file_id=? WHERE connection_id=? AND agent_id=? AND request_id=?
    AND file_id='' AND EXISTS (SELECT 1 FROM google_drive_connection WHERE id=1 AND refresh_token=?) RETURNING file_id`)
    .bind(file.id, ...uploadKey, row.refresh_token).first();
  if (!saved) fail('Google Drive 连接已更新，请在产出资料夹核对写入结果', 409);
  await requireCurrentConnection(env, row, actor);
  return json({ ok: true, file: describeFile(file) }, 201);
}

export async function googleDriveRoute(request, env, principal, path) {
  const content = path.match(/^\/api\/drive\/files\/([A-Za-z0-9_-]+)\/content$/);
  const admin = [ADMIN, ADMIN + '/connect', ADMIN + '/callback'].includes(path);
  if (!admin && path !== FILES && !content) return null;
  try {
    const url = new URL(request.url);
    if (admin) {
      if (path === ADMIN + '/callback' && request.method === 'GET') return await finishOAuth(request, env, url);
      if (!permit(principal, 'admin') || !originAllowed(request, env, principal)) fail('需要白板管理员登录', principal ? 403 : 401);
      const row = await connection(env);
      if (path === ADMIN && request.method === 'GET') return json({ ok: true, ...publicSettings(env, row, await authorizationIssue(env, row)) });
      if (path === ADMIN && request.method === 'PUT') return await saveSettings(request, env, row);
      if (path === ADMIN && request.method === 'DELETE') {
        const body = await request.json().catch(() => null);
        if (!row || body?.version !== row.version) fail('Google Drive 设置已更新，请刷新后再断开', 409);
        const cleared = await clearConnection(env, row);
        if (!cleared) fail('Google Drive 设置已更新，请刷新后再断开', 409);
        return json({ ok: true, ...publicSettings(env, cleared) });
      }
      if (path === ADMIN + '/connect' && request.method === 'POST') return await beginOAuth(request, env, row);
      fail('不支持此方法', 405);
    }
    if (principal?.kind !== 'agent' || principal.via !== 'bearer') fail('需要独立 Agent 令牌', principal ? 403 : 401);
    const write = path === FILES && request.method === 'POST';
    if (!write && request.method !== 'GET') fail('不支持此方法', 405);
    const row = await connection(env);
    const grant = write ? row?.writers : row?.readers;
    if (!JSON.parse(grant || '[]').includes(principal.id)) fail('此 Agent 未获该 Google Drive 操作权限', 403);
    if (write && !outputId(row)) fail('Google Drive 产出资料夹尚未配置', 503);
    if (!write && !row.read_folder_id) fail('管理员尚未设置 Google Drive 参考资料夹', 409);
    const actor = { id: principal.id, tokenHash: await hashSecret(request.headers.get('Authorization').slice(7)) };
    const token = await accessToken(env, row);
    if (write) return await uploadFile(request, env, token, row, actor, url);
    const result = content ? await readFile(token, row, content[1]) : await listFiles(token, row, url);
    await requireCurrentConnection(env, row, actor);
    return result;
  } catch (error) {
    if (error instanceof DriveError) return json({ ok: false, error: error.message }, error.status);
    if (error instanceof DriveMcpError) {
      if (error.status === 401) {
        cachedAccess = undefined;
        return json({ ok: false, error: 'Google Drive 存取凭据已失效，请重试' }, 503);
      }
      return json({ ok: false, error: error.message }, error.status);
    }
    console.error('whiteboard-google-drive-request');
    return json({ ok: false, error: 'Google Drive 操作暂时无法完成' }, 503);
  }
}
