// 게시물 공유 링크(/p/글id)의 미리보기 — 카카오톡·메시지·슬랙 등은 링크를 받으면 그 주소의
// HTML만 읽고 자바스크립트는 실행하지 않는다. 이 앱은 화면을 자바스크립트로 그려서, 어떤 글
// 링크를 보내도 똑같은 기본 HTML만 읽혔다(제목·사진 없는 밋밋한 미리보기).
//
// 그래서 공유 링크는 이 서버 함수가 직접 응답한다:
//  - 미리보기를 만드는 쪽(카카오톡 등)에게는 그 글의 제목·내용 일부·첫 사진을 og 태그로 준다.
//  - 사람이 누르면 같은 HTML이 곧바로 원래 글 화면(/space/공간?post=글id)으로 넘겨준다.
//
// public/vercel.json의 rewrite가 /p/:id → /api/post-preview?id=:id 로 연결한다.
// 필요한 환경변수: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY(다른 서버 함수와 같은 값).

// 관심사 공간도 같은 길로 공유한다: /s/짧은글자 (주소 속 "/"는 "~"로, 예전 주소는 /p/s-공간주소) → 공간 이름이 담긴 미리보기 → /space/공간주소
const SPACES = require("./_spaces.js");

// 짧은 주소 — 인스타 스토리·명함처럼 길면 곤란한 곳에 쓴다. /food → 맛집 공간
// 새로 만들 때는 public/vercel.json, deploy/wrangler.jsonc·worker/index.js, src/app/routes.tsx에도 같은 이름을 넣는다.
const SHORT = { food: "s-custom-1784978327762" };

const SITE_NAME = "오느";
const DEFAULT_TITLE = "오느, 좋아하는 것으로 이어지는 공간";
const DEFAULT_DESC = "관심사로 이어지는 커뮤니티. 맛집, 음악, 게임처럼 좋아하는 걸 지도에서 눌러 들어가요. 로그인하지 않아도 둘러볼 수 있어요.";

/** 공간 주소를 줄인 글자를 되돌린다: _mrz… → custom-1784978327762 (줄이는 쪽은 src/app/utils/shareLink.ts) */
function unpackSegment(seg) {
  const m = seg.match(/^_([0-9a-z]{8,9})(-[a-z0-9]+)?$/);
  return m ? `custom-${parseInt(m[1], 36)}${m[2] || ""}` : seg;
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** <script> 안에 넣는 문자열 — "</script>" 같은 글자로 스크립트 밖으로 빠져나가지 못하게 < > & 와 줄바꿈 문자를 바꿔 넣는다. */
function jsStr(s) {
  return JSON.stringify(String(s ?? ""))
    .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** 본문에서 미리보기 한 줄을 뽑는다 — 주소·줄바꿈을 걷어내고 앞부분만. */
function summarize(content) {
  const text = String(content ?? "")
    .replace(/\[\[[a-z]+:\d+\]\]/g, "") // 본문 속 사진 자리 표시([[img:0]]) — 앱 내부 표기라 뺀다
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[@!](\S+)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 90 ? text.slice(0, 88) + "…" : text;
}

/** 사진이 없고 유튜브 링크가 있으면 그 영상의 썸네일을 쓴다. */
function youtubeThumb(content) {
  const m = String(content ?? "").match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? `https://img.youtube.com/vi/${m[1]}/hqdefault.jpg` : null;
}

async function supa(path, url, key) {
  const r = await fetch(`${url}/rest/v1/${path}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!r.ok) return null;
  return r.json();
}

module.exports = async (req, res) => {
  // /s/짧은글자 는 space로, /p/… 와 /food 는 id로 온다
  const code = String((req.query && req.query.space) || "");
  const asked = code ? `s-${code}` : String((req.query && req.query.id) || "");
  const short = Object.prototype.hasOwnProperty.call(SHORT, asked);
  const id = short ? SHORT[asked] : asked;
  // 홍보 링크 이름(?ref=insta) — 앱이 "들어온 경로"로 세므로 넘어갈 때 잃어버리지 않게 붙여 보낸다
  const refRaw = String((req.query && req.query.ref) || "").trim().toLowerCase();
  const ref = /^[a-z0-9_-]{1,20}$/.test(refRaw) ? refRaw : "";
  const hostRaw = String(req.headers["x-forwarded-host"] || req.headers.host || "");
  const origin = `https://${/^[A-Za-z0-9.\-]+(:\d+)?$/.test(hostRaw) ? hostRaw : "oneu-six.vercel.app"}`;
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

  let title = DEFAULT_TITLE, desc = DEFAULT_DESC, image = `${origin}/og-default.png`;
  let target = `${origin}/`;

  // 관심사 공간 공유 — 이름은 우리 목록과 DB에서만 가져온다(주소에 적힌 글자를 미리보기에 그대로 쓰지 않는다)
  const space = id.startsWith("s-") ? id.slice(2).split("~").map(unpackSegment).join("/") : "";
  if (/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+){0,8}$/.test(space) && space.length <= 200) {
    target = `${origin}/space/${space}`;
    let label = Object.prototype.hasOwnProperty.call(SPACES, space) ? SPACES[space] : "";
    if (!label && SUPABASE_URL && KEY) {
      try {
        const nodes = await supa(`custom_nodes?id=eq.${encodeURIComponent(space.split("/").pop())}&select=label&limit=1`, SUPABASE_URL, KEY);
        if (nodes && nodes[0] && nodes[0].label) label = nodes[0].label;
      } catch (e) { console.warn("[post-preview] 공간 이름 불러오기 실패"); }
    }
    if (label) { title = `${label} · 오느`; desc = `${label} 이야기를 나누는 오느의 공간이에요. 로그인하지 않아도 둘러볼 수 있어요.`; }
  }

  // 글 id는 uuid 전체나 그 앞 10자리(짧은 주소)만 받는다 — 그 외 값은 조회하지 않고 앱 첫 화면으로 보낸다.
  const tiny = id.toLowerCase().match(/^([0-9a-f]{8})([0-9a-f]{2})$/);
  const where = /^[0-9a-f-]{36}$/i.test(id) ? `id=eq.${id}`
    : tiny ? `id=gte.${tiny[1]}-${tiny[2]}00-0000-0000-000000000000&id=lte.${tiny[1]}-${tiny[2]}ff-ffff-ffff-ffffffffffff&order=created_at.asc&limit=1` : "";
  // 서버에서 못 찾으면(설정이 없는 주소, 잠깐의 오류) 앱이 직접 찾아가게 한다 — 지워진 글이면 앱이 첫 화면으로 보낸다
  if (where) target = `${origin}/go/${id}`;
  if (where && SUPABASE_URL && KEY) {
    try {
      const rows = await supa(`posts?${where}&select=id,title,content,image_url,image_urls,node_path,is_frozen`, SUPABASE_URL, KEY);
      const post = rows && rows[0];
      if (post) {
        // 공간 주소는 정해진 글자(영문·숫자·_-/.)만 쓴다 — 예전엔 DB에 든 글자를 그대로 넣어서,
        // 이상한 공간 이름을 가진 글의 공유 링크를 열면 남의 코드가 돌 수 있었다(저장형 XSS)
        if (/^[A-Za-z0-9_\-/.]{1,200}$/.test(String(post.node_path || ""))) {
          target = `${origin}/space/${post.node_path}?post=${post.id}`;
        }
        // 프리즈(검토 중) 된 글은 내용을 미리보기에 싣지 않는다 — 링크만 이어준다.
        if (!post.is_frozen) {
          let spaceLabel = "";
          const nodes = await supa(`custom_nodes?id=eq.${encodeURIComponent(post.node_path)}&select=label`, SUPABASE_URL, KEY);
          if (nodes && nodes[0] && nodes[0].label) spaceLabel = nodes[0].label;
          title = post.title || DEFAULT_TITLE;
          const summary = summarize(post.content);
          desc = [spaceLabel ? `${spaceLabel} 게시판` : "", summary].filter(Boolean).join(" · ") || DEFAULT_DESC;
          const firstImage = (Array.isArray(post.image_urls) && post.image_urls[0]) || post.image_url || youtubeThumb(post.content);
          if (firstImage) image = firstImage;
        }
      }
    } catch (e) {
      console.warn("[post-preview] 불러오기 실패:", e);
    }
  }

  if (ref) target += `${target.includes("?") ? "&" : "?"}ref=${ref}`;

  const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}" />
<meta property="og:type" content="article" />
<meta property="og:site_name" content="${SITE_NAME}" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(desc)}" />
<meta property="og:image" content="${esc(image)}" />
<meta property="og:url" content="${esc(origin + (short ? "/" + asked : code ? "/s/" + encodeURIComponent(code) : "/p/" + encodeURIComponent(id)))}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${esc(title)}" />
<meta name="twitter:description" content="${esc(desc)}" />
<meta name="twitter:image" content="${esc(image)}" />
<meta http-equiv="refresh" content="0; url=${esc(target)}" />
<script>location.replace(${jsStr(target)});</script>
</head>
<body style="font-family:sans-serif;background:#FAF8F5;color:#2C2420">
<p style="padding:24px">이동하는 중이에요. 넘어가지 않으면 <a href="${esc(target)}">여기를 눌러주세요</a>.</p>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // 글이 수정되면 미리보기도 바뀌어야 해서 오래 캐시하지 않는다.
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=300");
  res.status(200).send(html);
};
