// 오느 — Cloudflare Workers 진입점 (2026-11-30, Vercel에서 옮김)
// - 정적 파일(화면·음악·그림)은 Cloudflare가 바로 내준다(wrangler.jsonc의 assets).
// - /api/* 와 공유 링크 /p/:id 만 이 Worker가 받는다(run_worker_first).
// - 서버 함수(api/*.js)는 Vercel 시절의 Node 방식(req, res) 그대로 두고, 여기서 Fetch 방식과 이어 준다.
//   그래서 Vercel과 Cloudflare 양쪽에서 같은 함수 파일을 쓴다.
import buyNicknameTicket from "../api/buy-nickname-ticket.js";
import changeNickname from "../api/change-nickname.js";
import deleteAccount from "../api/delete-account.js";
import jevFreezeHint from "../api/jev-freeze-hint.js";
import linkPreview from "../api/link-preview.js";
import naverUserinfo from "../api/naver-userinfo.js";
import postPreview from "../api/post-preview.js";
import sendPush from "../api/send-push.js";

const ROUTES = {
  "buy-nickname-ticket": buyNicknameTicket,
  "change-nickname": changeNickname,
  "delete-account": deleteAccount,
  "jev-freeze-hint": jevFreezeHint,
  "link-preview": linkPreview,
  "naver-userinfo": naverUserinfo,
  "post-preview": postPreview,
  "send-push": sendPush,
};

// vercel.json과 같은 보안 헤더 — 정적 파일은 _headers가, 함수 응답은 여기서 붙인다
const SECURITY_HEADERS = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

/** Node(req, res) 방식 함수를 Fetch 요청 하나로 실행한다 */
async function runNodeHandler(handler, request, env, query) {
  // 함수들은 process.env.X로 비밀값을 읽는다 — 요청마다 Cloudflare 환경변수로 채운다
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") process.env[k] = v;

  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  let body;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const text = await request.text();
    if ((headers["content-type"] || "").includes("application/json")) {
      try { body = text ? JSON.parse(text) : {}; } catch (_) { body = undefined; }
    } else body = text;
  }
  const req = { method: request.method, headers, query, body, url: new URL(request.url).pathname };

  let status = 200;
  const outHeaders = new Headers();
  let outBody = null;
  let done = false;
  const res = {
    status(code) { status = code; return res; },
    setHeader(k, v) { outHeaders.set(k, String(v)); return res; },
    getHeader(k) { return outHeaders.get(k); },
    json(obj) {
      if (!outHeaders.has("content-type")) outHeaders.set("content-type", "application/json; charset=utf-8");
      outBody = JSON.stringify(obj); done = true; return res;
    },
    send(data) { outBody = data; done = true; return res; },
    end(data) { if (data !== undefined) outBody = data; done = true; return res; },
  };
  await handler(req, res);
  if (!done && outBody === null) status = status === 200 ? 204 : status;
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!outHeaders.has(k)) outHeaders.set(k, v);
  return new Response(status === 204 ? null : outBody, { status, headers: outHeaders });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // 같은 IP가 서버 함수·공유 링크를 짧은 시간에 몰아서 부르면(반복 호출·디도스) 잠깐 막는다.
    // 1분에 60번까지 — 사람이 앱을 쓰면서는 닿지 않는 수. 제한은 클라우드플레어 지역마다 따로 세는 대략적인 값이다.
    // 정적 파일(화면·음악·그림)은 이 Worker를 거치지 않으니 해당 없다.
    if (env.API_LIMITER && (url.pathname.startsWith("/api/") || url.pathname.startsWith("/p/") || url.pathname.startsWith("/s/"))) {
      const ip = request.headers.get("cf-connecting-ip") || "unknown";
      try {
        const { success } = await env.API_LIMITER.limit({ key: ip });
        if (!success) {
          return new Response(JSON.stringify({ error: "too many requests" }), {
            status: 429, headers: { "content-type": "application/json", "retry-after": "60", ...SECURITY_HEADERS },
          });
        }
      } catch (_) { /* 제한 확인이 실패해도 서비스는 계속한다 */ }
    }
    try {
      // 공유 링크 미리보기 — vercel.json의 /p/:id → /api/post-preview?id=:id 와 같다
      const ref = url.searchParams.get("ref") || "";
      const share = url.pathname.match(/^\/p\/([^/]+)\/?$/);
      if (share) return await runNodeHandler(postPreview, request, env, { id: decodeURIComponent(share[1]), ref });
      const space = url.pathname.match(/^\/s\/([^/]+)\/?$/);
      if (space) return await runNodeHandler(postPreview, request, env, { space: decodeURIComponent(space[1]), ref });
      // 짧은 주소 — vercel.json의 /food → /api/post-preview?id=food 와 같다
      if (url.pathname === "/food") return await runNodeHandler(postPreview, request, env, { id: "food", ref });

      const api = url.pathname.match(/^\/api\/([a-z-]+)\/?$/);
      if (api && ROUTES[api[1]]) return await runNodeHandler(ROUTES[api[1]], request, env, Object.fromEntries(url.searchParams));
      if (url.pathname.startsWith("/api/")) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json", ...SECURITY_HEADERS } });
    } catch (e) {
      console.error("[worker] 함수 실패", url.pathname);
      return new Response(JSON.stringify({ error: "internal error" }), { status: 500, headers: { "content-type": "application/json", ...SECURITY_HEADERS } });
    }
    // 나머지는 정적 파일(없는 주소는 index.html — 화면이 주소를 읽어 알맞게 그린다)
    return env.ASSETS.fetch(request);
  },
};
