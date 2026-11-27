const ENDPOINT = 'https://drivemcp.googleapis.com/mcp/v1self';
const TOOLS = new Set(['get_file_metadata', 'search_files', 'read_file_content', 'download_file_content', 'create_file']);
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const RPC_ID = 1;
const PROTOCOL_VERSION = '2025-11-25';
const GOOGLE_STATUSES = {
  INVALID_ARGUMENT: 400, UNAUTHENTICATED: 401, PERMISSION_DENIED: 403,
  NOT_FOUND: 404, RESOURCE_EXHAUSTED: 429,
};
const ERROR_MESSAGES = {
  400: 'Google Drive MCP 拒绝了请求参数',
  401: 'Google Drive MCP 授权已失效，请重试或重新授权',
  403: 'Google Drive MCP 拒绝此操作或要求人工确认',
  404: 'Google Drive MCP 未找到此文件或文件不可访问',
  413: '文件超过 Google Drive MCP 的请求大小上限',
  429: 'Google Drive MCP 请求过多，请稍后重试',
  502: 'Google Drive MCP 暂时无法完成此操作',
};
const DEFINITE_HTTP_REJECTIONS = new Set([400, 401, 403, 404, 405, 413, 415, 429]);
const APPROVAL_REASONS = new Set(['MissingRequiredClientCapability', 'UserDeniedAction', 'AdminPolicyBlock']);
// With structured errors disabled, Workspace emits these default English messages.
const APPROVAL_MESSAGES = new Set([
  'Action canceled. The user declined the confirmation request.',
  'Action could not be completed. Your administrator has blocked third-party agents from performing this action.',
]);

export class DriveMcpError extends Error {
  constructor(message, status = 502, definitiveRejection = false, reason = null) {
    super(message);
    this.name = 'DriveMcpError';
    this.status = status;
    this.definitiveRejection = definitiveRejection;
    this.reason = reason;
  }
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function fail(status = 502, definitiveRejection = false, reason = null) {
  throw new DriveMcpError(ERROR_MESSAGES[status], status, definitiveRejection, reason);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    fail();
  }
}

function parseEventStream() {
  const partialLine = [];
  const data = [];
  let skipLineFeed = false;
  return text => {
    if (!text) return null;
    if (skipLineFeed && text.startsWith('\n')) text = text.slice(1);
    skipLineFeed = false;
    let offset = 0;
    for (const match of text.matchAll(/\r\n?|\n/g)) {
      const part = text.slice(offset, match.index);
      const line = partialLine.length ? partialLine.join('') + part : part;
      partialLine.length = 0;
      offset = match.index + match[0].length;
      skipLineFeed = match[0] === '\r' && offset === text.length;
      if (!line && data.length) {
        const event = parseJson(data.join('\n'));
        data.length = 0;
        if (event?.id === RPC_ID || (event?.id === null && event?.error)) return event;
      } else if (line.startsWith('data:')) {
        data.push(line.slice(line[5] === ' ' ? 6 : 5));
      }
    }
    if (offset < text.length) partialLine.push(text.slice(offset));
    return null;
  };
}

async function readEnvelope(response) {
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const sse = type === 'text/event-stream' ? parseEventStream() : null;
  const reader = response.body?.getReader();
  if (!reader) fail();
  try {
    if (!sse && type !== 'application/json') fail();
    if (Number(response.headers.get('Content-Length')) > MAX_RESPONSE_BYTES) {
      throw new DriveMcpError('Google Drive MCP 回应超过可处理的大小', 413);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new DriveMcpError('Google Drive MCP 回应超过可处理的大小', 413);
      const text = decoder.decode(value, { stream: true });
      if (sse) {
        const event = sse(text);
        if (event) return event;
      } else chunks.push(text);
    }
    const tail = decoder.decode();
    if (!sse) return parseJson(chunks.join('') + tail);
    const event = sse(tail);
    if (event) return event;
    fail();
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function rejectToolError(error, content) {
  const google = error?._meta?.['google.com/error'] || error?.data || error;
  if (error?.code === -32021 ||
      (Array.isArray(google?.details) && google.details.some(detail => APPROVAL_REASONS.has(detail?.reason))) ||
      (Array.isArray(content) && content.some(item => item?.type === 'text' && APPROVAL_MESSAGES.has(item.text)))) {
    fail(403, true, 'approval');
  }
  if (Object.hasOwn(GOOGLE_STATUSES, google?.status)) fail(GOOGLE_STATUSES[google.status], true);
  // These JSON-RPC errors occur before dispatching the selected tool.
  if ([-32700, -32600, -32601, -32602].includes(error?.code)) fail(400, true);
  fail();
}

function unwrap(envelope) {
  if (envelope?.jsonrpc !== '2.0') fail();
  if (record(envelope.error) && (envelope.id === RPC_ID || envelope.id === null)) rejectToolError(envelope.error);
  if (envelope.id !== RPC_ID || !record(envelope.result)) fail();
  const result = envelope.result;
  if (result.resultType === 'input_required') fail(403, true, 'approval');
  if (result.isError === true) rejectToolError(result, result.content);
  if (result.resultType && result.resultType !== 'complete') fail();
  if (record(result.structuredContent)) return result.structuredContent;
  const blocks = Array.isArray(result.content) ? result.content.filter(item => item?.type === 'text') : [];
  if (blocks.length !== 1 || typeof blocks[0].text !== 'string') fail();
  const payload = parseJson(blocks[0].text);
  if (!record(payload)) fail();
  return payload;
}

export async function callDriveMcp(token, name, args) {
  if (!TOOLS.has(name) || !record(args)) fail(400, true);
  if (typeof token !== 'string' || !token) fail(401, true);
  try {
    // Workspace's stateless endpoint accepts a self-contained tools/call POST.
    // Cloudflare Workers rejects redirect:'error'; use manual and reject 3xx/non-2xx responses.
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: RPC_ID, method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    if (!response.ok) {
      if (response.status === 403 && response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() === 'application/json') {
        try {
          unwrap(await readEnvelope(response));
        } catch (error) {
          if (error instanceof DriveMcpError && error.reason === 'approval') throw error;
        }
      } else {
        response.body?.cancel().catch(() => {});
      }
      const status = Object.hasOwn(ERROR_MESSAGES, response.status) ? response.status : 502;
      fail(status, DEFINITE_HTTP_REJECTIONS.has(response.status));
    }
    return unwrap(await readEnvelope(response));
  } catch (error) {
    if (error instanceof DriveMcpError) throw error;
    fail();
  }
}
