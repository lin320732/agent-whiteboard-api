import test from "node:test";
import assert from "node:assert/strict";
import board from "../src/board.js";
import worker from "../src/index.js";
import { fixture } from "./helpers.mjs";

test("board proxies /api to the bound API and forwards cookies without cache", async () => {
  let received;
  const env = {
    API: { async fetch(req) { received = req; return new Response('{"ok":true}', { headers: { "Content-Type": "application/json", "Set-Cookie": "wb_session=x; HttpOnly" } }); } },
    ASSETS: { async fetch() { throw Error("API must not reach static assets"); } },
  };
  const res = await board.fetch(new Request("https://board.example.test/api/tasks?status=open", { headers: { Cookie: "wb_session=existing", Origin: "https://board.example.test" } }), env);
  assert.equal(new URL(received.url).pathname, "/api/tasks");
  assert.equal(new URL(received.url).search, "?status=open");
  assert.equal(received.headers.get("Cookie"), "wb_session=existing");
  assert.equal(received.headers.get("Origin"), "https://board.example.test");
  assert.equal(received.headers.get("X-Whiteboard-Require-Auth"), "1");
  assert.equal(res.headers.get("Set-Cookie"), "wb_session=x; HttpOnly");
  assert.equal(res.headers.get("Cache-Control"), "no-store");

  // Capability R2 file reads preserve immutable caching for 200/206/304 while keeping 404/416/json no-store
  const fileUrl = "https://board.example.test/api/files/f_1234567890abcdef12345678/chart.png";
  for (const [status, extraHeaders, query, expectedCache] of [
    [200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=31536000, immutable", "Accept-Ranges": "bytes" }, "", "public, max-age=31536000, immutable"],
    [206, { "Content-Type": "video/mp4", "Cache-Control": "public, max-age=31536000, immutable", "Content-Range": "bytes 0-15/64", "Accept-Ranges": "bytes" }, "", "public, max-age=31536000, immutable"],
    [304, { "Cache-Control": "public, max-age=31536000, immutable", "ETag": '"etag-1"' }, "", "public, max-age=31536000, immutable"],
    [404, { "Content-Type": "application/json", "Cache-Control": "public, max-age=31536000, immutable" }, "", "no-store"],
    [416, { "Content-Range": "bytes */64", "Cache-Control": "public, max-age=31536000, immutable" }, "", "no-store"],
    [200, { "Content-Type": "application/json", "Cache-Control": "public, max-age=31536000, immutable" }, "?format=json", "no-store"],
  ]) {
    const fileEnv = {
      API: { async fetch() { return new Response(status === 304 ? null : "<img>", { status, headers: extraHeaders }); } },
      ASSETS: { async fetch() { throw Error("API must not reach static assets"); } },
    };
    const fileRes = await board.fetch(new Request(`${fileUrl}${query}`), fileEnv);
    assert.equal(fileRes.status, status, `${status}${query}`);
    assert.equal(fileRes.headers.get("Cache-Control"), expectedCache, `${status}${query}`);
    if (status === 206) {
      assert.equal(fileRes.headers.get("Content-Range"), "bytes 0-15/64");
      assert.equal(await fileRes.text(), "<img>");
    }
    if (status === 304) assert.equal(await fileRes.text(), "");
  }

  // Board proxy forwards HTML report sandbox CSP and HEAD method intact
  let seenMethod = null;
  const htmlEnv = {
    API: {
      async fetch(req) {
        seenMethod = req.method;
        return new Response(req.method === "HEAD" ? null : "<h1>report</h1>", {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=31536000, immutable",
            "Content-Security-Policy": "default-src 'none'; sandbox allow-scripts;",
          },
        });
      },
    },
    ASSETS: { async fetch() { throw Error("API must not reach static assets"); } },
  };
  const htmlRes = await board.fetch(new Request("https://board.example.test/api/files/f_1234567890abcdef12345678/report.html"), htmlEnv);
  assert.equal(htmlRes.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox allow-scripts;");
  assert.equal(await htmlRes.text(), "<h1>report</h1>");
  const headRes = await board.fetch(new Request("https://board.example.test/api/files/f_1234567890abcdef12345678/report.html", { method: "HEAD" }), htmlEnv);
  assert.equal(seenMethod, "HEAD");
  assert.equal(headRes.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(await headRes.text(), "");
});

test("board preserves DOCX attachment security, immutable caching and binary JSON metadata through the API binding", async () => {
  const f = await fixture();
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x80, 0x01]);
  const uploaded = await f.request('POST', '/api/files', {
    filename: '季度报告.docx', content_type: mime, base64: bytes.toString('base64'),
  }, f.worker.auth);
  assert.equal(uploaded.status, 201);
  // Keep the Chinese filename while modeling R2's ASCII etag, rather than the
  // memory fixture's key-based etag which cannot be serialized as an HTTP header.
  f.FILES.store.get(`files/${uploaded.data.id}/${uploaded.data.filename}`).httpEtag = `"etag-${uploaded.data.id}"`;
  const url = 'https://board.example.test' + uploaded.data.path;
  let forwarded;
  const env = {
    API: { async fetch(request) {
      forwarded = request;
      return worker.fetch(request, f.env, {});
    } },
    ASSETS: { async fetch() { assert.fail('file requests must not reach static assets'); } },
  };
  let etag;
  for (const init of [{}, { method: 'HEAD' }, { headers: { Range: 'bytes=0-3' } }]) {
    const response = await board.fetch(new Request(url, init), env);
    const ranged = !!init.headers?.Range;
    assert.equal(forwarded.method, init.method || 'GET');
    assert.equal(forwarded.headers.get('Range'), init.headers?.Range || null);
    assert.equal(response.status, ranged ? 206 : 200);
    assert.equal(response.headers.get('Content-Type'), mime);
    assert.match(response.headers.get('Content-Disposition'), /^attachment; filename="[A-Za-z0-9._-]+\.docx"; filename\*=UTF-8''/);
    assert.equal(decodeURIComponent(response.headers.get('Content-Disposition').split("filename*=UTF-8''")[1]), uploaded.data.filename);
    assert.equal(response.headers.get('Content-Security-Policy'), "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('Content-Length'), String(ranged ? 4 : bytes.length));
    if (ranged) assert.equal(response.headers.get('Content-Range'), `bytes 0-3/${bytes.length}`);
    etag ||= response.headers.get('ETag');
    assert.ok(etag);
    assert.equal(response.headers.get('ETag'), etag);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), init.method === 'HEAD' ? Buffer.alloc(0) : ranged ? bytes.subarray(0, 4) : bytes);
  }
  const unchanged = await board.fetch(new Request(url, { headers: { 'If-None-Match': etag } }), env);
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('Content-Disposition'), null);
  assert.equal(unchanged.headers.get('Content-Length'), null);
  assert.equal(unchanged.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal(await unchanged.text(), '');
  for (const method of ['GET', 'HEAD']) {
    const response = await board.fetch(new Request(url + '?format=json', {
      method, headers: { 'If-None-Match': etag, Range: 'bytes=0-3' },
    }), env);
    assert.equal(forwarded.method, method);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Content-Disposition'), null);
    assert.equal(response.headers.get('ETag'), null);
    if (method === 'GET') {
      const data = await response.json();
      assert.equal(data.file.content_type, mime);
      assert.equal(data.file.size, bytes.length);
      assert.equal(Object.hasOwn(data.file, 'content'), false);
    } else {
      assert.equal(await response.text(), '');
    }
  }
});

test("board static content is served with script protections", async () => {
  const env = {
    API: { async fetch() { throw Error("static page must not reach API"); } },
    ASSETS: { async fetch() { return new Response("<html>board</html>", { headers: { "Content-Type": "text/html" } }); } },
  };
  const res = await board.fetch(new Request("https://board.example.test/"), env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Security-Policy"), /script-src 'self'/);
  assert.match(res.headers.get("Content-Security-Policy"), /img-src 'self' data: https:/);
  assert.match(res.headers.get("Content-Security-Policy"), /media-src 'self' https:/);
  assert.match(res.headers.get("Content-Security-Policy"), /frame-src 'self' https:\/\/www.youtube-nocookie.com https:\/\/player.bilibili.com https:\/\/www.bilibili.com(?:;|$)/);
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("fingerprinted bundles are immutable while HTML, errors and stable URLs stay fresh", async () => {
  for (const [pathname, status, contentType, expected] of [
    ['/assets/app-ABCDEFG2.js', 200, 'text/javascript', 'public, max-age=31536000, immutable'],
    ['/assets/chunks/reading-ABCDEFG2.js', 200, 'application/javascript', 'public, max-age=31536000, immutable'],
    ['/assets/style-ABCDEFG2.css', 200, 'text/css', 'public, max-age=31536000, immutable'],
    ['/assets/app-ABCDEFG2.js', 304, '', 'public, max-age=31536000, immutable'],
    ['/assets/app-ABCDEFG2.js', 404, 'text/javascript', 'no-store'],
    ['/assets/app-ABCDEFG2.js', 200, 'text/html', 'no-store'],
    ['/app.js', 200, 'text/javascript', 'public, max-age=0, must-revalidate'],
    ['/assets/app.js', 200, 'text/javascript', 'public, max-age=0, must-revalidate'],
  ]) {
    const env = { ASSETS: { fetch: async () => new Response(status === 304 ? null : 'asset', {
      status, headers: { 'Content-Type': contentType, 'ETag': '"version"', 'Cache-Control': 'public, max-age=0, must-revalidate' },
    }) } };
    const res = await board.fetch(new Request(`https://board.example.test${pathname}`), env);
    assert.equal(res.headers.get('Cache-Control'), expected, `${pathname} (${status})`);
    assert.equal(res.headers.get('ETag'), '"version"');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  }
});


test("Bilibili metadata page isolates provider scripts from the board", async () => {
  const env = {
    API: { async fetch() { throw Error("metadata page must not reach API"); } },
    ASSETS: { async fetch() { return new Response("<html>metadata</html>", {headers: {"Content-Type": "text/html"}}); } },
  };
  const res = await board.fetch(new Request("https://board.example.test/bilibili-metadata.html?bvid=BV1B7411m7LV"), env);
  const policy = res.headers.get("Content-Security-Policy");
  assert.match(policy, /sandbox allow-scripts;/);
  assert.doesNotMatch(policy, /allow-same-origin|unsafe-inline|unsafe-eval/);
  assert.match(policy, /script-src 'self' https:\/\/api.bilibili.com\/x\/web-interface\/wbi\/view$/);
  assert.match(policy, /frame-ancestors 'self'/);
  assert.equal(res.headers.get("X-Frame-Options"), "SAMEORIGIN");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  const boardRes = await board.fetch(new Request("https://board.example.test/"), env);
  assert.doesNotMatch(boardRes.headers.get("Content-Security-Policy"), /api.bilibili.com/);
  assert.equal(boardRes.headers.get("X-Frame-Options"), "DENY");
  const canonical = await board.fetch(new Request("https://board.example.test/bilibili-metadata?bvid=BV1B7411m7LV"), env);
  assert.equal(canonical.headers.get("Content-Security-Policy"), policy, "Cloudflare Assets redirects HTML files to an extensionless URL");
});

test("board proxies /s/* to API, forwards only alias gate cookies, and keeps no-cache/no-store faithfully", async () => {
  // 运行时拼出短链解锁 Cookie，避免测试夹具里出现形似真实 Cookie 的固定串。
  const gateName = ["wba", "hengdian"].join("_");
  const gateValue = ["dead", "beef"].join("");
  const gateCookie = `${gateName}=${gateValue}`;
  for (const [pathname, method, status, expectedCache, upstreamCache] of [
    ["/s/hengdian", "GET", 200, "no-cache"],
    ["/s/hengdian/", "HEAD", 200, "no-cache"],
    ["/s/hengdian", "GET", 206, "no-cache"],
    ["/s/hengdian", "GET", 304, "no-cache"],
    ["/s/hengdian", "GET", 200, "no-store", "no-store"],
    ["/s/hengdian", "HEAD", 401, "no-store", "no-store"],
    ["/s/hengdian/unlock", "POST", 303, "no-store"],
    ["/s/hengdian", "GET", 404, "no-store"],
    ["/s/hengdian", "POST", 405, "no-store"],
    ["/s", "GET", 404, "no-store"],
    ["/s/", "GET", 404, "no-store"],
    ["/s/UPPER", "GET", 404, "no-store"],
    ["/s/hengdian/extra", "GET", 404, "no-store"],
  ]) {
    let forwarded;
    const env = {
      API: {
        async fetch(req) {
          forwarded = req;
          return new Response(status === 304 || method === "HEAD" || status === 303 ? null : "body", {
            status,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": upstreamCache || "public, max-age=31536000, immutable",
              "Content-Security-Policy": "default-src 'none'; sandbox allow-scripts;",
              "ETag": '"s-f_1234-abcdef"',
            },
          });
        },
      },
      ASSETS: { async fetch() { throw Error("/s/* must never fall back to static assets"); } },
    };
    const res = await board.fetch(new Request(`https://board.a4a4.ccwu.cc${pathname}`, {
      method,
      headers: {
        Cookie: `wb_session=secret-session; ${gateCookie}; theme=dark`,
        Authorization: "Bearer secret-token",
      },
    }), env);
    assert.equal(new URL(forwarded.url).hostname, "api.internal");
    assert.equal(new URL(forwarded.url).pathname, pathname);
    assert.equal(forwarded.headers.get("Cookie"), gateCookie, `${method} ${pathname} must forward only the alias gate cookie`);
    assert.equal(forwarded.headers.get("Authorization"), null, `${method} ${pathname} must strip Authorization`);
    assert.equal(forwarded.headers.get("X-Whiteboard-Require-Auth"), "1");
    assert.equal(res.status, status);
    assert.equal(res.headers.get("Cache-Control"), expectedCache, `${method} ${pathname} (${status})`);
    assert.equal(res.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox allow-scripts;");
  }

  // 没有解锁 Cookie 时不向 API 转发空 Cookie 头，wb_session 永远不出代理
  let forwarded;
  const env = {
    API: { async fetch(req) { forwarded = req; return new Response("page", { status: 200, headers: { "Cache-Control": "no-store" } }); } },
    ASSETS: { async fetch() { throw Error("/s/* must not reach ASSETS"); } },
  };
  const res = await board.fetch(new Request("https://board.a4a4.ccwu.cc/s/hengdian", {
    headers: { Cookie: "wb_session=secret-session; theme=dark" },
  }), env);
  assert.equal(forwarded.headers.get("Cookie"), null);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("board end-to-end /s/hengdian serves CN-rewritten HTML, follows rewritten PDF links, and switches to v19 immediately", async () => {
  const f = await fixture();
  f.env.ALLOW_PUBLIC_READ = "false";
  f.env.BOARD_ORIGIN = "https://board.a4a4.ccwu.cc";
  f.env.PUBLIC_API_ORIGIN = "https://agent-whiteboard-api.penzibdc.workers.dev";

  const pdfFixtures = [
    ["hengdian-handbook.pdf", Buffer.from("%PDF-1.4\n%handbook-bytes\n%%EOF\n")],
    ["hengdian-map.pdf", Buffer.from("%PDF-1.4\n%map-bytes\n%%EOF\n")],
    ["hengdian-schedule.pdf", Buffer.from("%PDF-1.4\n%schedule-bytes\n%%EOF\n")],
  ];
  const uploadedPdfs = [];
  for (const [filename, bytes] of pdfFixtures) {
    const up = await f.request("POST", "/api/files", {
      filename,
      content_type: "application/pdf",
      base64: bytes.toString("base64"),
    }, f.worker.auth);
    assert.equal(up.status, 201);
    uploadedPdfs.push({ ...up.data, bytes });
  }

  const v18Html = `<!DOCTYPE html>
<html>
<head>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;700&display=swap">
  <style>@import url("https://fonts.googleapis.com/css2?family=Inter:wght@400;700"); body { margin: 0; }</style>
</head>
<body>
  <h1>横店攻略 V18</h1>
  ${uploadedPdfs.map((pdf, i) => `<a class="dl" href="https://agent-whiteboard-api.penzibdc.workers.dev${pdf.path}">PDF ${i + 1}</a>`).join("\n  ")}
</body>
</html>`;

  const v18 = await f.request("POST", "/api/files", {
    filename: "enjoy-ai-2026-hengdian-trip-final-guide-v18.html",
    html: v18Html,
  }, f.worker.auth);
  assert.equal(v18.status, 201);

  const adminAuth = { Cookie: f.admin.Cookie, Origin: "https://board.a4a4.ccwu.cc" };
  const aliasRes = await f.request("POST", "/api/file-aliases", {
    slug: "hengdian",
    filename_prefix: "enjoy-ai-2026-hengdian-trip-final-guide-",
    filename_suffix: ".html",
    rewrite_for_cn: true,
  }, adminAuth);
  assert.equal(aliasRes.status, 201);
  assert.equal(aliasRes.data.alias.url, "https://board.a4a4.ccwu.cc/s/hengdian");

  let lastForwarded;
  const boardEnv = {
    API: {
      async fetch(req) {
        lastForwarded = req;
        return worker.fetch(req, f.env, {});
      },
    },
    ASSETS: { async fetch() { throw Error("alias and file requests must not reach ASSETS"); } },
  };

  // 1. Request /s/hengdian with session Cookie & Authorization -> stripped, returns rewritten HTML
  const res18 = await board.fetch(new Request("https://board.a4a4.ccwu.cc/s/hengdian", {
    headers: { Cookie: f.admin.Cookie, Authorization: "Bearer should-be-stripped" },
  }), boardEnv);
  assert.equal(lastForwarded.headers.get("Cookie"), null);
  assert.equal(lastForwarded.headers.get("Authorization"), null);
  assert.equal(res18.status, 200);
  assert.equal(res18.headers.get("Cache-Control"), "no-cache");
  assert.match(res18.headers.get("Content-Security-Policy"), /sandbox allow-scripts/);
  const etag18 = res18.headers.get("ETag");
  assert.ok(etag18 && etag18.includes(v18.data.id));
  const body18 = await res18.text();
  assert.match(body18, /横店攻略 V18/);
  assert.doesNotMatch(body18, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.doesNotMatch(body18, /workers\.dev\/api\/files\//);

  // 2. Extract and follow all 3 rewritten relative PDF links through board.a4a4.ccwu.cc
  const links = [...body18.matchAll(/<a class="dl" href="([^"]+)">/g)].map(m => m[1]);
  assert.equal(links.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.ok(links[i].startsWith("/api/files/"), links[i]);
    const pdfRes = await board.fetch(new Request(`https://board.a4a4.ccwu.cc${links[i]}`), boardEnv);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get("Content-Type"), "application/pdf");
    assert.equal(pdfRes.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    assert.deepEqual(Buffer.from(await pdfRes.arrayBuffer()), uploadedPdfs[i].bytes);
  }

  // 3. Upload v19 -> /s/hengdian with old v18 ETag immediately returns 200 with v19 HTML
  const v19 = await f.request("POST", "/api/files", {
    filename: "enjoy-ai-2026-hengdian-trip-final-guide-v19.html",
    html: "<!DOCTYPE html><html><body><h1>横店攻略 V19</h1></body></html>",
  }, f.worker.auth);
  assert.equal(v19.status, 201);

  const res19 = await board.fetch(new Request("https://board.a4a4.ccwu.cc/s/hengdian", {
    headers: { "If-None-Match": etag18 },
  }), boardEnv);
  assert.equal(res19.status, 200);
  assert.equal(res19.headers.get("Cache-Control"), "no-cache");
  assert.notEqual(res19.headers.get("ETag"), etag18);
  assert.ok(res19.headers.get("ETag").includes(v19.data.id));
  assert.match(await res19.text(), /横店攻略 V19/);
});

test("board end-to-end password alias keeps no-store on the gate, forwards Set-Cookie, and unlocks on the board origin", async () => {
  const f = await fixture();
  f.env.ALIAS_GATE_SECRET = "test-alias-gate-secret";
  f.env.BOARD_ORIGIN = "https://board.a4a4.ccwu.cc";
  const reportBody = "BOARD-GATED-REPORT-BODY";
  const html = `<!DOCTYPE html><html><body><h1>${reportBody}</h1></body></html>`;
  const upload = await f.request("POST", "/api/files", {
    filename: "board-gated-v1.html",
    html,
  }, f.worker.auth);
  assert.equal(upload.status, 201);
  const created = await f.request("POST", "/api/file-aliases", {
    slug: "board-gated",
    filename_prefix: "board-gated-",
    filename_suffix: ".html",
    rewrite_for_cn: false,
    password: "board-unlock-secret",
  }, { Cookie: f.admin.Cookie, Origin: "https://board.a4a4.ccwu.cc" });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.alias.has_password, true);

  const boardEnv = {
    API: { async fetch(req) { return worker.fetch(req, f.env, {}); } },
    ASSETS: { async fetch() { throw Error("/s/* must not reach ASSETS"); } },
  };

  const gate = await board.fetch(new Request("https://board.a4a4.ccwu.cc/s/board-gated", {
    headers: { Cookie: f.admin.Cookie },
  }), boardEnv);
  assert.equal(gate.status, 200);
  assert.equal(gate.headers.get("Cache-Control"), "no-store");
  const gateHtml = await gate.text();
  assert.doesNotMatch(gateHtml, new RegExp(reportBody));
  assert.match(gateHtml, /\/s\/board-gated\/unlock/);

  const unlocked = await board.fetch(new Request("https://board.a4a4.ccwu.cc/s/board-gated/unlock", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "https://board.a4a4.ccwu.cc",
      "Sec-Fetch-Site": "same-origin",
    },
    body: "password=board-unlock-secret",
  }), boardEnv);
  assert.equal(unlocked.status, 303);
  assert.equal(unlocked.headers.get("Location"), "/s/board-gated");
  const gateCookie = unlocked.headers.get("Set-Cookie").split(";")[0];

  const read = await board.fetch(new Request("https://board.a4a4.ccwu.cc/s/board-gated", {
    headers: { Cookie: `${f.admin.Cookie}; ${gateCookie}` },
  }), boardEnv);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("Cache-Control"), "no-cache");
  const served = await read.text();
  assert.match(served, /data-wall-entry/);
  assert.equal(served.replace(/<details data-wall-entry[\s\S]*?<\/details>/, ""), html);
});
