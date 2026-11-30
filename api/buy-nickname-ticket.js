// 닉네임 변경권 받기 — profiles.nickname_change_tickets를 1 늘린다(값 없음, 2026-11-30 화폐 제거). 닉네임 관련 컬럼(nickname, nickname_change_tickets)은 RLS가
// UPDATE를 원천 차단해뒀다(닉네임을 회원가입 때 한 번만 고정하기 위해서) —
// 그래서 일반 클라이언트가 아니라 이 서버 함수(service_role 키, RLS 우회)를
// 통해서만 늘릴 수 있다.


module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method not allowed" });
    return;
  }

  const auth = req.headers.authorization;
  if (!auth) {
    res.status(401).json({ error: "missing authorization" });
    return;
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    res.status(500).json({ error: "server not configured" });
    return;
  }

  let userId;
  try {
    const callerRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: auth, apikey: SERVICE_ROLE_KEY },
    });
    if (!callerRes.ok) {
      res.status(401).json({ error: "invalid session" });
      return;
    }
    const callerData = await callerRes.json();
    userId = callerData.id;
    if (!userId) throw new Error("no user id");
  } catch (e) {
    res.status(401).json({ error: "invalid session" });
    return;
  }

  try {
    // 화폐를 없앴다(2026-11-30) — 변경권은 값 없이 준다. 예전의 에메랄드 확인·차감 단계는 지웠다.
    // 3) 변경권 개수를 늘린다. 지금 보유 개수를 먼저 읽어서 +1로 덮어쓴다
    const profileRes = await fetch(
      `${SUPABASE_URL}/rest/v1/profiles?user_id=eq.${userId}&select=nickname_change_tickets`,
      { headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` } }
    );
    const profileRows = profileRes.ok ? await profileRes.json() : [];
    const currentTickets = profileRows[0]?.nickname_change_tickets ?? 0;
    const { error: ticketError } = await (async () => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/profiles?user_id=eq.${userId}`, {
        method: "PATCH",
        headers: {
          apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ nickname_change_tickets: currentTickets + 1 }),
      });
      return { error: r.ok ? null : await r.text() };
    })();
    if (ticketError) {
      console.warn("[buy-nickname-ticket] 변경권 지급 실패:", ticketError);
      res.status(502).json({ error: "변경권 지급 중 문제가 생겼어요. 잠시 뒤 다시 해주세요." });
      return;
    }

    res.status(200).json({ ok: true, tickets: currentTickets + 1 });
  } catch (e) {
    console.warn("[buy-nickname-ticket] 실패:", e);
    res.status(500).json({ error: "처리 중 문제가 생겼어요." });
  }
};
