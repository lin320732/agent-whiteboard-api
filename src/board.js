// The dashboard uses a same-origin API proxy; the API Worker enforces every role.
import { FILE_ALIAS_SLUG_RE, parsePublicAliasPath, parsePublicFilePath } from "./public-file-path.js";

const SECURITY = {
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: https:; media-src 'self' https:; frame-src 'self' https://www.youtube-nocookie.com https://player.bilibili.com https://www.bilibili.com",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

// /s/* 只转发短链访问密码 Cookie；同一浏览器的管理台会话（wb_session）不出这个代理。
const ALIAS_GATE_COOKIE_RE = /^wba_[a-z0-9][a-z0-9_-]{0,63}=[A-Za-z0-9._-]{1,256}$/;
function aliasGateCookies(header) {
  return String(header || "")
    .split(";")
    .map(part => part.trim())
    .filter(part => ALIAS_GATE_COOKIE_RE.test(part))
    .join("; ");
}

// 图墙页面是 Board 的静态构建产物（/wall.html），本身不含任何帖子内容。
// 进页面前先用同一个 wba_<slug> Cookie 向 API 确认别名已解锁；未解锁就 302 到
// /s/<slug>?next=... 的密码页，解锁后回到图墙。密码页与接口的门禁仍由 API 决定。
const WALL_PAGE_RE = /^\/s\/([^/]+)\/wall\/?$/;
// 图墙接口接受白板现有 Agent 令牌：只有这些路径会把 Authorization 转给 API。
const WALL_API_PATH_RE = /^\/s\/[^/]+\/wall(?:\/|$)/;

async function serveWallPage(request, env, rawSlug, url) {
  let slug;
  try {
    slug = decodeURIComponent(rawSlug);
  } catch {
    return null;
  }
  if (!FILE_ALIAS_SLUG_RE.test(slug)) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" } });
  }

  const target = new URL(`/s/${slug}/wall/session`, url);
  target.hostname = "api.internal";
  target.protocol = "https:";
  const gateRequest = new Request(target, { method: "GET", headers: { Accept: "application/json" } });
  const gateCookies = aliasGateCookies(request.headers.get("Cookie"));
  if (gateCookies) gateRequest.headers.set("Cookie", gateCookies);
  // 图墙页面本身也接受白板 Agent 令牌：只在图墙路径上把 Authorization 交给 API 的判断。
  const authorization = String(request.headers.get("Authorization") || "").trim();
  if (authorization) gateRequest.headers.set("Authorization", authorization);
  const agentKey = String(request.headers.get("X-Wall-Agent-Key") || "").trim();
  if (agentKey) gateRequest.headers.set("X-Wall-Agent-Key", agentKey);
  gateRequest.headers.set("X-Whiteboard-Require-Auth", "1");
  const gate = await env.API.fetch(gateRequest);

  if (gate.status === 401) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `/s/${slug}?next=/s/${slug}/wall`,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
  if (gate.status !== 200) {
    const headers = new Headers(gate.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(gate.status === 204 ? null : gate.body, { status: gate.status, headers });
  }

  const assetRequest = new Request(new URL("/wall.html", url), {
    method: request.method,
    headers: { Accept: "text/html" },
  });
  const res = await env.ASSETS.fetch(assetRequest);
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(SECURITY)) headers.set(name, value);
  headers.set("Cache-Control", "no-store");
  return new Response(request.method === "HEAD" ? null : res.body, { status: res.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      const target = new URL(request.url);
      target.hostname = "api.internal";
      target.protocol = "https:";
      const forwarded = new Request(target, request);
      forwarded.headers.set("X-Whiteboard-Require-Auth", "1");
      const res = await env.API.fetch(forwarded);
      const headers = new Headers(res.headers);
      const publicFile = parsePublicFilePath(url.pathname);
      const isImmutableFile = (request.method === "GET" || request.method === "HEAD")
        && !!publicFile && !publicFile.invalidEncoding
        && (res.status === 200 || res.status === 206 || res.status === 304)
        && url.searchParams.get("format") !== "json";
      if (!isImmutableFile) headers.set("Cache-Control", "no-store");
      return new Response(res.status === 204 || res.status === 304 ? null : res.body, { status: res.status, headers });
    }
    const wallPage = WALL_PAGE_RE.exec(url.pathname);
    if (wallPage) {
      const page = await serveWallPage(request, env, wallPage[1], url);
      if (page) return page;
    }
    if (url.pathname === "/s" || url.pathname.startsWith("/s/")) {
      const target = new URL(request.url);
      target.hostname = "api.internal";
      target.protocol = "https:";
      const forwarded = new Request(target, request);
      // 只转发短链自己的解锁 Cookie（wba_<slug>）；wb_session 等管理台凭据仍留在本域。
      const gateCookies = aliasGateCookies(request.headers.get("Cookie"));
      if (gateCookies) forwarded.headers.set("Cookie", gateCookies);
      else forwarded.headers.delete("Cookie");
      // 图墙 Agent 钥匙（wak_）例外：它本来就是给外部 Agent 用的短链凭据，可以走 Board 域名；
      // 图墙接口另外接受白板现有 Agent 令牌，所以只在 /s/<slug>/wall 与 /s/<slug>/wall/...
      // 转发 Authorization。其它 /s/*（报告页、密码页）继续剥掉，避免把管理台令牌泄漏出去。
      const authorization = String(request.headers.get("Authorization") || "").trim();
      if (WALL_API_PATH_RE.test(url.pathname)) {
        if (authorization) forwarded.headers.set("Authorization", authorization);
        else forwarded.headers.delete("Authorization");
      } else if (/^Bearer\s+wak_[a-f0-9]{48}$/i.test(authorization)) {
        forwarded.headers.set("Authorization", authorization);
      } else {
        forwarded.headers.delete("Authorization");
      }
      if (!String(request.headers.get("X-Wall-Agent-Key") || "").trim()) forwarded.headers.delete("X-Wall-Agent-Key");
      forwarded.headers.set("X-Whiteboard-Require-Auth", "1");
      const res = await env.API.fetch(forwarded);
      const headers = new Headers(res.headers);
      const publicAlias = parsePublicAliasPath(url.pathname);
      const isPublicAlias = (request.method === "GET" || request.method === "HEAD")
        && !!publicAlias && !publicAlias.invalid
        && (res.status === 200 || res.status === 206 || res.status === 304);
      // 密码页、401/429/503 必须保持 API 给的 no-store；只有命中已发布短链才放宽成 no-cache。
      headers.set("Cache-Control", res.headers.get("Cache-Control") === "no-store" ? "no-store" : isPublicAlias ? "no-cache" : "no-store");
      return new Response(res.status === 204 || res.status === 304 ? null : res.body, { status: res.status, headers });
    }
    const res = await env.ASSETS.fetch(request);
    const headers = new Headers(res.headers);
    for (const [name, value] of Object.entries(SECURITY)) headers.set(name, value);
    if (["/bilibili-metadata", "/bilibili-metadata.html"].includes(url.pathname)) {
      // JSONP runs in an opaque sandbox, isolated from board content/cookies.
      headers.set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts; script-src 'self' https://api.bilibili.com/x/web-interface/wbi/view");
      headers.set("X-Frame-Options", "SAMEORIGIN");
    }
    const contentType = headers.get("Content-Type") || "";
    if (contentType.includes("text/html") || res.status >= 400) {
      headers.set("Cache-Control", "no-store");
    } else if ((res.status === 200 || res.status === 304)
      && /^\/assets\/(?:chunks\/)?[\w-]+-[A-Z0-9]{8}\.(?:js|css)$/.test(url.pathname)
      && (res.status === 304 || /(?:javascript|text\/css)/.test(contentType))) {
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
    }
    return new Response(res.body, { status: res.status, headers });
  },
};
