// The dashboard uses a same-origin API proxy; the API Worker enforces every role.
import { parsePublicAliasPath, parsePublicFilePath } from "./public-file-path.js";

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
    if (url.pathname === "/s" || url.pathname.startsWith("/s/")) {
      const target = new URL(request.url);
      target.hostname = "api.internal";
      target.protocol = "https:";
      const forwarded = new Request(target, request);
      // 只转发短链自己的解锁 Cookie（wba_<slug>）；wb_session 等管理台凭据仍留在本域。
      const gateCookies = aliasGateCookies(request.headers.get("Cookie"));
      if (gateCookies) forwarded.headers.set("Cookie", gateCookies);
      else forwarded.headers.delete("Cookie");
      forwarded.headers.delete("Authorization");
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
