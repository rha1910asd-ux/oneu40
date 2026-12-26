// 알림을 실제 푸시(앱이 꺼져있어도 오는 알림)로 보내는 서버 함수.
// createNotification()이 앱 안 알림(종 아이콘)을 만들 때 이 함수도 같이 호출한다.
//
// 보안: 예전엔 로그인만 하면 아무에게나 "원하는 제목·내용·링크"로 푸시를 보낼 수 있었고,
// 받는 사람 id를 주소에 그대로 넣어 구독자 전체에게 보내는 것도 가능했다(가짜 링크 피싱 위험).
// 이제는
//  - 앱은 "무슨 일이 있었는지"(kind)와 글 id, 받는 사람 id만 보낸다.
//  - 서버가 그 일이 실제로 있었는지 DB에서 확인한다(댓글을 정말 달았는지, 받는 사람이 그 글/댓글의
//    주인인지, 관리자인지 등).
//  - 푸시 문구와 이동 주소는 서버가 정해진 틀로만 만든다(앱이 보낸 글자는 쓰지 않는다).
//  - 오류 내용은 밖으로 내보내지 않는다.
//
// 필요한 환경변수: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

const webpush = require("web-push");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NODE_PATH_RE = /^[A-Za-z0-9_\-/.]{1,200}$/;
const KINDS = new Set(["comment", "reply", "like", "mymap-save", "freeze", "freeze-result"]);
const RECENT_MS = 10 * 60 * 1000; // "방금 한 일"로 인정하는 시간 — 10분

function cut(s, n) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

module.exports = async (req, res) => {
  // 앱이 구독할 때 쓰는 공개 열쇠(비밀 아님). 서버에 열쇠가 없으면 null — 앱은 "준비 중"으로 보여준다.
  // 예전엔 공개 열쇠를 앱에 박아 둬서, 서버 열쇠를 바꾸면 앱도 고쳐야 했고 서버에 열쇠가 없어도 "켜짐"으로 보였다.
  if (req.method === "GET") {
    const ready = !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ publicKey: ready ? process.env.VAPID_PUBLIC_KEY.trim() : null });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "method not allowed" });
    return;
  }
  const auth = req.headers.authorization;
  if (!auth) {
    res.status(401).json({ error: "missing authorization" });
    return;
  }

  // 휴대폰에서 붙여넣다 보면 앞뒤에 빈칸이 따라오기 쉽다
  const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || "").trim();
  const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || "").trim();
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !SUPABASE_URL || !KEY) {
    res.status(500).json({ error: "server not configured" });
    return;
  }
  const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
  const db = async (path) => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: H });
    if (!r.ok) throw new Error("db");
    return r.json();
  };

  /** 한 사람의 모든 기기로 보낸다. 보낸 기기 수와 실패 수를 돌려준다(끝난 구독은 지운다) */
  const pushTo = async (uid, message) => {
    const subs = await db(`push_subscriptions?user_id=eq.${uid}&select=endpoint,p256dh,auth`);
    if (!Array.isArray(subs) || !subs.length) return { ok: 0, failed: 0 };
    webpush.setVapidDetails("mailto:hello@oneu.app", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    const payload = JSON.stringify(message);
    let ok = 0, failed = 0;
    await Promise.allSettled(subs.map(async (sub) => {
      try {
        const d = webpush.generateRequestDetails({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        const headers = {};
        for (const [k, v] of Object.entries(d.headers)) if (k.toLowerCase() !== "content-length") headers[k] = String(v);
        const r2 = await fetch(d.endpoint, { method: d.method, headers, body: d.body });
        if (r2.ok) { ok++; return; }
        failed++;
        // 끝난 구독(404·410)과, 예전 열쇠로 만든 구독(401·403) — 다시 켜야만 살아나니 지운다
        if ([401, 403, 404, 410].includes(r2.status)) {
          await fetch(`${SUPABASE_URL}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, { method: "DELETE", headers: H });
        }
      } catch (_) { failed++; }
    }));
    return { ok, failed };
  };

  // 1) 부른 사람 확인
  let callerId;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: auth, apikey: KEY } });
    if (!r.ok) throw new Error("auth");
    callerId = (await r.json()).id;
    if (!UUID_RE.test(String(callerId || ""))) throw new Error("auth");
  } catch (_) {
    res.status(401).json({ error: "invalid session" });
    return;
  }

  // 2) 받은 값 검사 — 형식이 다르면 아예 조회하지 않는다(주소에 끼워 넣기 방지)
  const { kind, targetUserId, postId, mapId } = req.body || {};

  // 시험 알림 — 관리자가 자기 기기로만 보내 본다(하루 20번까지)
  if (kind === "push-test") {
    try {
      const admin = (await db(`admin_users?user_id=eq.${callerId}&select=user_id`)).length > 0;
      const q = admin && await fetch(`${SUPABASE_URL}/rest/v1/rpc/claim_daily_quota`, {
        method: "POST",
        headers: { ...H, "Content-Type": "application/json" },
        body: JSON.stringify({ p_user: callerId, p_kind: "push-test", p_limit: 20 }),
      });
      if (!q || !q.ok || (await q.json()) !== true) {
        res.status(403).json({ error: "not allowed" });
        return;
      }
      const r = await pushTo(callerId, { title: "오느", body: "시험 알림이에요. 새 글이 올라오면 이렇게 알려드릴게요.", url: "/" });
      res.status(200).json({ sent: r.ok, failed: r.failed });
    } catch (e) {
      console.error("[send-push] 시험 알림 실패");
      res.status(500).json({ error: "internal error" });
    }
    return;
  }

  // 사내 메신저 — 방금 메시지를 보낸 사람이 부르면: 1:1은 상대에게, 전체방은 @로 불린 사람에게만.
  // 받는 사람마다 방 하나에 하루 20번까지
  if (kind === "team-chat") {
    const { room } = req.body || {};
    const ROOM_RE = /^(all|dm:[0-9a-f-]{36}:[0-9a-f-]{36})$/i;
    if (!UUID_RE.test(String(mapId || "")) || !ROOM_RE.test(String(room || ""))) {
      res.status(400).json({ error: "bad request" });
      return;
    }
    try {
      const since = new Date(Date.now() - 2 * 60 * 1000).toISOString();
      const msgs = await db(`team_chat_messages?map_id=eq.${mapId}&room=eq.${encodeURIComponent(room)}&sender=eq.${callerId}&created_at=gte.${encodeURIComponent(since)}&deleted=eq.false&select=body&order=created_at.desc&limit=1`);
      if (!msgs.length) {
        res.status(403).json({ error: "not allowed" });
        return;
      }
      const members = await db(`team_map_members?map_id=eq.${mapId}&select=user_id,display_name`);
      if (!members.some((m) => m.user_id === callerId)) {
        res.status(403).json({ error: "not allowed" });
        return;
      }
      const ids = members.map((m) => m.user_id);
      const profs = ids.length ? await db(`profiles?user_id=in.(${ids.join(",")})&select=user_id,nickname`) : [];
      const nameOf = (uid) => {
        const m = members.find((x) => x.user_id === uid);
        const p = profs.find((x) => x.user_id === uid);
        return (m && m.display_name) || (p && p.nickname) || null;
      };
      const body = String(msgs[0].body || "");
      let targets = [];
      if (room === "all") {
        targets = ids.filter((uid) => uid !== callerId && nameOf(uid) && body.includes("@" + nameOf(uid)));
      } else {
        const [, x, y] = room.split(":");
        const other = x === callerId ? y : y === callerId ? x : null;
        if (other && ids.includes(other)) targets = [other];
      }
      const map = (await db(`team_maps?id=eq.${mapId}&select=name`))[0];
      const who = cut(nameOf(callerId) || "멤버", 20);
      const text = room === "all" ? `${who}님이 '${cut(map ? map.name : "대화방", 20)}' 대화방에서 회원님을 불렀어요` : `${who}님의 메시지: ${cut(body, 40)}`;
      const payload = JSON.stringify({ title: "오느", body: text, url: `/my-space/team/${mapId}?chat=${encodeURIComponent(room)}` });
      webpush.setVapidDetails("mailto:hello@oneu.app", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
      let sent = 0;
      for (const uid of targets.slice(0, 60)) {
        const subs = await db(`push_subscriptions?user_id=eq.${uid}&select=endpoint,p256dh,auth`);
        if (!Array.isArray(subs) || !subs.length) continue;
        const q = await fetch(`${SUPABASE_URL}/rest/v1/rpc/claim_daily_quota`, {
          method: "POST",
          headers: { ...H, "Content-Type": "application/json" },
          body: JSON.stringify({ p_user: uid, p_kind: `push-chat:${mapId}:${room}`.slice(0, 120), p_limit: 20 }),
        });
        if (!q.ok || (await q.json()) !== true) continue;
        await Promise.allSettled(subs.map(async (sub) => {
          const d = webpush.generateRequestDetails({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
          const headers = {};
          for (const [k, v] of Object.entries(d.headers)) if (k.toLowerCase() !== "content-length") headers[k] = String(v);
          const r2 = await fetch(d.endpoint, { method: d.method, headers, body: d.body });
          if (r2.status === 404 || r2.status === 410) {
            await fetch(`${SUPABASE_URL}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, { method: "DELETE", headers: H });
          }
        }));
        sent++;
      }
      res.status(200).json({ ok: true, sent });
    } catch (e) {
      console.error("[send-push] 메신저 알림 실패");
      res.status(500).json({ error: "internal error" });
    }
    return;
  }

  // 함께 쓰는 지도 — 방금 새 기록을 쓴 사람이 보내면, 같은 지도의 다른 멤버에게 푸시.
  // 멤버마다 지도 하나에 하루 6번까지(10명이 쓰면 푸시가 쏟아지지 않게)
  if (kind === "team-record") {
    if (!UUID_RE.test(String(mapId || ""))) {
      res.status(400).json({ error: "bad request" });
      return;
    }
    try {
      const since = new Date(Date.now() - RECENT_MS).toISOString();
      const me = await db(`team_map_members?map_id=eq.${mapId}&user_id=eq.${callerId}&select=role,display_name`);
      const wrote = me.length && (me[0].role === "owner" || me[0].role === "editor") &&
        (await db(`team_map_records?map_id=eq.${mapId}&created_by=eq.${callerId}&created_at=gte.${encodeURIComponent(since)}&select=id&limit=1`)).length > 0;
      if (!wrote) {
        res.status(403).json({ error: "not allowed" });
        return;
      }
      const map = (await db(`team_maps?id=eq.${mapId}&select=name`))[0];
      let name = me[0].display_name;
      if (!name) {
        const p = await db(`profiles?user_id=eq.${callerId}&select=nickname`);
        name = (p[0] && p[0].nickname) || "멤버";
      }
      const members = await db(`team_map_members?map_id=eq.${mapId}&user_id=neq.${callerId}&select=user_id`);
      webpush.setVapidDetails("mailto:hello@oneu.app", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
      const payload = JSON.stringify({ title: "오느", body: `${cut(name, 20)}님이 '${cut(map ? map.name : "함께 쓰는 지도", 20)}'에 새 기록을 남겼어요`, url: `/my-space/team/${mapId}` });
      let sent = 0;
      for (const m of members.slice(0, 60)) {
        const subs = await db(`push_subscriptions?user_id=eq.${m.user_id}&select=endpoint,p256dh,auth`);
        if (!Array.isArray(subs) || !subs.length) continue;
        const q = await fetch(`${SUPABASE_URL}/rest/v1/rpc/claim_daily_quota`, {
          method: "POST",
          headers: { ...H, "Content-Type": "application/json" },
          body: JSON.stringify({ p_user: m.user_id, p_kind: `push-team:${mapId}`, p_limit: 6 }),
        });
        if (!q.ok || (await q.json()) !== true) continue;
        await Promise.allSettled(subs.map(async (sub) => {
          const d = webpush.generateRequestDetails({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
          const headers = {};
          for (const [k, v] of Object.entries(d.headers)) if (k.toLowerCase() !== "content-length") headers[k] = String(v);
          const r2 = await fetch(d.endpoint, { method: d.method, headers, body: d.body });
          if (r2.status === 404 || r2.status === 410) {
            await fetch(`${SUPABASE_URL}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, { method: "DELETE", headers: H });
          }
        }));
        sent++;
      }
      res.status(200).json({ ok: true, sent });
    } catch (e) {
      console.error("[send-push] 팀 알림 실패");
      res.status(500).json({ error: "internal error" });
    }
    return;
  }
  // 즐겨찾기한 공간의 새 글 — 방금 글을 쓴 사람이 부르면, DB가 이미 정해 둔 사람(oneu_notify_space_fans가
  // 이 글로 알림을 만든 사람, 한 사람에 하루 한 번)에게만 푸시한다. 밤(22시~8시)엔 앱 안 알림만 남긴다.
  if (kind === "space-post") {
    if (!UUID_RE.test(String(postId || ""))) {
      res.status(400).json({ error: "bad request" });
      return;
    }
    try {
      const since = new Date(Date.now() - RECENT_MS).toISOString();
      const p = (await db(`posts?id=eq.${postId}&user_id=eq.${callerId}&created_at=gte.${encodeURIComponent(since)}&is_frozen=eq.false&select=id,node_path`))[0];
      if (!p) {
        res.status(403).json({ error: "not allowed" });
        return;
      }
      // 관리자에게는 새 글마다, 밤에도 — 누구에게 갈지는 DB가 이 글로 만든 알림(oneu_notify_admins_new_post)을 따른다.
      // 같은 글로 여러 번 불러도 한 번만
      const url0 = NODE_PATH_RE.test(String(p.node_path || "")) ? `/space/${p.node_path}?post=${p.id}` : "/";
      const adminRows = await db(`notifications?post_id=eq.${p.id}&type=eq.new-post&select=user_id,message&limit=20`);
      await Promise.allSettled(adminRows.map(async (n) => {
        const q = await fetch(`${SUPABASE_URL}/rest/v1/rpc/claim_daily_quota`, {
          method: "POST",
          headers: { ...H, "Content-Type": "application/json" },
          body: JSON.stringify({ p_user: n.user_id, p_kind: `push-newpost:${p.id}`, p_limit: 1 }),
        });
        if (q.ok && (await q.json()) === true) await pushTo(n.user_id, { title: "오느 · 새 글", body: cut(n.message, 90), url: url0 });
      }));
      const hour = (new Date().getUTCHours() + 9) % 24;
      if (hour >= 22 || hour < 8) {
        res.status(200).json({ ok: true, sent: 0 });
        return;
      }
      const rows = await db(`notifications?post_id=eq.${p.id}&type=eq.space&select=user_id,message&limit=500`);
      const url = NODE_PATH_RE.test(String(p.node_path || "")) ? `/space/${p.node_path}?post=${p.id}` : "/";
      webpush.setVapidDetails("mailto:hello@oneu.app", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
      let sent = 0;
      const pushOne = async (n) => {
        const subs = await db(`push_subscriptions?user_id=eq.${n.user_id}&select=endpoint,p256dh,auth`);
        if (!Array.isArray(subs) || !subs.length) return;
        // 같은 글로 여러 번 불러도 하루 한 번만
        const q = await fetch(`${SUPABASE_URL}/rest/v1/rpc/claim_daily_quota`, {
          method: "POST",
          headers: { ...H, "Content-Type": "application/json" },
          body: JSON.stringify({ p_user: n.user_id, p_kind: "push-space", p_limit: 1 }),
        });
        if (!q.ok || (await q.json()) !== true) return;
        const payload = JSON.stringify({ title: "오느", body: cut(n.message, 90), url });
        await Promise.allSettled(subs.map(async (sub) => {
          const d = webpush.generateRequestDetails({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
          const headers = {};
          for (const [k, v] of Object.entries(d.headers)) if (k.toLowerCase() !== "content-length") headers[k] = String(v);
          const r2 = await fetch(d.endpoint, { method: d.method, headers, body: d.body });
          if (r2.status === 404 || r2.status === 410) {
            await fetch(`${SUPABASE_URL}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, { method: "DELETE", headers: H });
          }
        }));
        sent++;
      };
      for (let i = 0; i < rows.length; i += 20) await Promise.allSettled(rows.slice(i, i + 20).map(pushOne));
      res.status(200).json({ ok: true, sent });
    } catch (e) {
      console.error("[send-push] 새 글 알림 실패");
      res.status(500).json({ error: "internal error" });
    }
    return;
  }
  if (!KINDS.has(kind) || !UUID_RE.test(String(targetUserId || "")) || (postId != null && !UUID_RE.test(String(postId)))) {
    res.status(400).json({ error: "bad request" });
    return;
  }
  if (targetUserId === callerId) {
    res.status(200).json({ ok: true, sent: 0 });
    return;
  }

  try {
    const since = new Date(Date.now() - RECENT_MS).toISOString();
    const isAdmin = (await db(`admin_users?user_id=eq.${callerId}&select=user_id`)).length > 0;

    let post = null;
    if (postId) {
      const rows = await db(`posts?id=eq.${postId}&select=id,user_id,title,node_path`);
      post = rows[0] || null;
    }
    const owner = post && post.user_id;
    const commentAuthorOnPost = async (uid) =>
      post ? (await db(`comments?post_id=eq.${post.id}&user_id=eq.${uid}&select=id&limit=1`)).length > 0 : false;

    // 3) 실제로 있었던 일인지 확인
    let allowed = false;
    if (kind === "comment") {
      // 방금 이 글에 댓글을 달았고, 받는 사람이 글쓴이
      allowed = !!post && owner === targetUserId &&
        (await db(`comments?post_id=eq.${post.id}&user_id=eq.${callerId}&created_at=gte.${encodeURIComponent(since)}&select=id&limit=1`)).length > 0;
    } else if (kind === "reply") {
      // 방금 이 글에 댓글을 달았고, 받는 사람이 이 글에 댓글을 단 사람
      allowed = !!post &&
        (await db(`comments?post_id=eq.${post.id}&user_id=eq.${callerId}&created_at=gte.${encodeURIComponent(since)}&select=id&limit=1`)).length > 0 &&
        (await commentAuthorOnPost(targetUserId));
    } else if (kind === "like") {
      // 이 글에 공감이 실제로 있고, 받는 사람이 글쓴이
      allowed = !!post && owner === targetUserId &&
        (await db(`post_likes?post_id=eq.${post.id}&user_id=eq.${callerId}&select=post_id&limit=1`)).length > 0;
    } else if (kind === "mymap-save") {
      // 마이맵 저장은 서버에 흔적이 없어서 글쓴이에게만, 정해진 문구로만 보낸다.
      // 같은 사람이 같은 글로 하루 한 번만 — 저장을 반복해 푸시를 퍼붓는 걸 막는다.
      allowed = !!post && owner === targetUserId;
      if (allowed) {
        const q = await fetch(`${SUPABASE_URL}/rest/v1/rpc/claim_daily_quota`, {
          method: "POST",
          headers: { ...H, "Content-Type": "application/json" },
          body: JSON.stringify({ p_user: callerId, p_kind: `push-save:${post.id}`, p_limit: 1 }),
        });
        allowed = q.ok && (await q.json()) === true;
      }
    } else if (kind === "freeze") {
      // 방금 이 글(또는 댓글)을 프리즈했고, 받는 사람이 그 글쓴이 또는 댓글 쓴 사람
      allowed = !!post &&
        (await db(`post_freezes?post_id=eq.${post.id}&frozen_by=eq.${callerId}&created_at=gte.${encodeURIComponent(since)}&select=id&limit=1`)).length > 0 &&
        (owner === targetUserId || (await commentAuthorOnPost(targetUserId)));
    } else if (kind === "freeze-result") {
      allowed = isAdmin; // 검토 결과는 관리자만
    }
    if (!allowed) {
      res.status(403).json({ error: "not allowed" });
      return;
    }

    // 4) 문구와 이동 주소는 서버가 정한다
    let nick = "누군가";
    try {
      const p = await db(`profiles?user_id=eq.${callerId}&select=nickname`);
      if (p[0] && p[0].nickname) nick = cut(p[0].nickname, 20);
    } catch (_) {}
    const title = post ? cut(post.title, 30) : "";
    const bodyByKind = {
      comment: `${nick}님이 "${title}"에 댓글을 남겼어요`,
      reply: `${nick}님이 내 댓글에 답글을 남겼어요`,
      like: `${nick}님이 "${title}"에 공감했어요`,
      "mymap-save": `내 글 "${title}"이(가) 마이맵에 저장됐어요`,
      freeze: `내 글 또는 댓글이 프리즈됐어요. 관리자가 살펴보고 있어요`,
      "freeze-result": `프리즈 검토 결과가 나왔어요. 알림에서 확인해 보세요`,
    };
    const url = post && NODE_PATH_RE.test(String(post.node_path || ""))
      ? `/space/${post.node_path}?post=${post.id}`
      : "/";

    // 5) 보내기
    webpush.setVapidDetails("mailto:hello@oneu.app", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    const subs = await db(`push_subscriptions?user_id=eq.${targetUserId}&select=endpoint,p256dh,auth`);
    if (!Array.isArray(subs) || subs.length === 0) {
      res.status(200).json({ ok: true, sent: 0 });
      return;
    }
    const payload = JSON.stringify({ title: "오느", body: bodyByKind[kind], url });
    // 암호화·서명은 web-push가 하고, 실제 전송은 fetch로 한다 — Node 전용 통신(https.request)을 쓰지 않아
    // Vercel(Node)과 Cloudflare Workers 양쪽에서 똑같이 돈다(2026-11-30).
    await Promise.allSettled(
      subs.map(async (sub) => {
        const d = webpush.generateRequestDetails({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        const headers = {};
        for (const [k, v] of Object.entries(d.headers)) if (k.toLowerCase() !== "content-length") headers[k] = String(v);
        const r = await fetch(d.endpoint, { method: d.method, headers, body: d.body });
        // 구독이 만료/취소됐으면(410 Gone, 404) 정리해둔다.
        if (r.status === 404 || r.status === 410) {
          await fetch(`${SUPABASE_URL}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, {
            method: "DELETE",
            headers: H,
          });
        }
      })
    );
    res.status(200).json({ ok: true, sent: subs.length });
  } catch (e) {
    console.error("[send-push] 실패");
    res.status(500).json({ error: "internal error" });
  }
};
