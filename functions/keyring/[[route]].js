// functions/keyring/[[route]].js
// 키링 PC방 — 요청함 + 결과 기록 (Cloudflare Pages Functions + KV)
//
// 라우트:
//   GET  /keyring/           방 페이지 (서버 렌더링 — JS 없이도 요청 목록이 보임)
//   GET  /keyring/list       요청 목록 JSON
//   GET  /keyring/health     상태 확인 JSON
//   GET  /keyring/flag        목록 변경 플래그 {seq} (공개)
//   POST /keyring/request    새 요청 등록 {text, token}
//   POST /keyring/result     결과 남기기 {id, result, token} → 완료 처리
//   POST /keyring/working    진행 중 표시 {id, token}
//
// 쓰기는 토큰 필수. 토큰은 Pages 환경 변수 KEYRING_TOKEN(시크릿)으로 설정하거나
// KV의 config:token 값으로 둔다. 토큰을 이 파일·페이지·깃허브 저장소에 적지 말 것.
// KV 바인딩 이름: KEYRING_KV (Pages 프로젝트 설정에서 연결)
// 키링 확인 주기·휴식 시간은 키링 앱 루틴에서 정한다. 이 방은 주기를 정하지 않는다.

const STATUS_LABEL = { new: '새 요청', working: '진행 중', done: '완료' };
const MAX_TEXT = 8000;
const MAX_RESULT = 8000;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleString('ko-KR', {
      timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    });
  } catch {
    return '';
  }
}

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function timingSafeEqual(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function getToken(env) {
  if (env.KEYRING_TOKEN) return env.KEYRING_TOKEN;
  if (env.KEYRING_KV) {
    const t = await env.KEYRING_KV.get('config:token');
    if (t) return t;
  }
  return '';
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function readBody(request) {
  const ct = request.headers.get('content-type') || '';
  try {
    if (ct.includes('application/json')) {
      const j = await request.json();
      return j && typeof j === 'object' ? j : {};
    }
    if (ct.includes('form')) {
      const fd = await request.formData();
      const o = {};
      for (const [k, v] of fd.entries()) o[k] = typeof v === 'string' ? v : '';
      return o;
    }
    return {};
  } catch {
    return {};
  }
}

function wantsJson(request) {
  const ct = request.headers.get('content-type') || '';
  const acc = request.headers.get('accept') || '';
  return ct.includes('application/json') || acc.includes('application/json');
}

// 브라우저 폼 제출 응답: 빈 303 리다이렉트는 일부 브라우저에서 빈 페이지로 보여서
// 확인 문구가 있는 HTML 페이지(200)로 답하고 1초 뒤 방으로 자동 이동한다.
function browserReply(message, ok, backUrl) {
  const color = ok ? '#2e7d32' : '#b3261e';
  const bg = ok ? '#e8f5e9' : '#fdecea';
  const title = ok ? '등록 완료' : '오류';
  return new Response(`<!DOCTYPE html>
<html lang="ko"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="refresh" content="1;url=${esc(backUrl)}">
<title>${title}</title>
<style>body{margin:0;font-family:-apple-system,"Noto Sans KR",sans-serif;background:#e8f6f3;color:#1f2a28}.wrap{max-width:640px;margin:0 auto;padding:28px 20px}.box{background:#fff;border:1px solid #cfe8e2;border-radius:16px;padding:18px 20px}.msg{background:${bg};color:${color};border-radius:8px;padding:12px 14px;font-size:15px;margin:0 0 14px}a{color:#0d7a6b}</style>
</head><body><div class="wrap"><div class="box"><p class="msg">${esc(message)}</p><p><a href="${esc(backUrl)}">방으로 돌아가기</a></p></div></div></body></html>`, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function noticeFromQuery(url) {
  const ok = url.searchParams.get('ok');
  const err = url.searchParams.get('err');
  if (ok === 'request') return { ok: true, msg: '요청을 등록했어요. 키링이 확인할 거예요.' };
  if (ok === 'result') return { ok: true, msg: '결과를 남겼어요.' };
  if (ok === 'working') return { ok: true, msg: '진행 중으로 표시했어요.' };
  if (err === 'token') return { ok: false, msg: '토큰이 맞지 않습니다. 토큰을 확인해 주세요.' };
  if (err === 'empty') return { ok: false, msg: '내용을 입력해 주세요.' };
  if (err === 'notfound') return { ok: false, msg: '해당 요청 ID를 찾을 수 없습니다.' };
  if (err === 'backend') return { ok: false, msg: '아직 연결 준비 중입니다. 잠시 후 다시 시도해 주세요.' };
  return null;
}

function fail(request, err) {
  if (wantsJson(request)) {
    const status = err === 'token' ? 403 : err === 'notfound' ? 404 : err === 'backend' ? 503 : 400;
    return jsonRes({ ok: false, error: err }, status);
  }
  const msg = { token: '토큰이 맞지 않습니다. 토큰을 확인해 주세요.', empty: '내용을 입력해 주세요.', notfound: '해당 요청 ID를 찾을 수 없습니다.', backend: '아직 연결 준비 중입니다. 잠시 후 다시 시도해 주세요.' }[err] || '오류가 발생했습니다.';
  return browserReply(msg, false, '/keyring/');
}

function okReply(request, kind, extra) {
  if (wantsJson(request)) return jsonRes({ ok: true, ...(extra || {}) });
  const msg = { request: '요청을 등록했어요. 키링이 확인할 거예요.', result: '결과를 남겼어요.', working: '진행 중으로 표시했어요.' }[kind] || '완료했어요.';
  return browserReply(msg, true, '/keyring/?ok=' + kind);
}

async function listRequests(env) {
  const kv = env.KEYRING_KV;
  if (!kv) return [];
  const out = [];
  let cursor;
  let guard = 0;
  do {
    const page = await kv.list({ prefix: 'req:', cursor });
    for (const k of page.keys) {
      const v = await kv.get(k.name, 'json');
      if (v) out.push(v);
    }
    cursor = page.cursor;
    guard++;
    if (page.list_complete || page.complete) break;
  } while (cursor && guard < 10);
  out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return out;
}

// 목록 변경 플래그: 변경 POST가 성공할 때마다 갱신. 실패해도 본래 요청은 실패 처리하지 않음.
async function bumpSeq(kv) {
  try { await kv.put('meta:seq', String(Date.now())); } catch {}
}

function renderPage(reqs, ready, notice) {
  const banner = notice
    ? `<p class="banner ${notice.ok ? 'ok' : 'err'}">${esc(notice.msg)}</p>`
    : '';
  const readyNote = ready
    ? ''
    : `<p class="banner err">아직 연결 준비 중입니다. 저장소 연결이 끝나면 요청을 등록할 수 있어요.</p>`;
  const items = reqs.length
    ? reqs.map((r) => {
        const badge = `<span class="badge ${esc(r.status)}">${esc(STATUS_LABEL[r.status] || r.status)}</span>`;
        const result = r.status === 'done' && r.result
          ? `<div class="result"><div class="result-label">결과 · ${esc(fmtTime(r.resultAt))}</div><div class="result-text">${esc(r.result).replace(/\n/g, '<br>')}</div></div>`
          : '';
        return `<div class="card">
          <div class="card-head">${badge}<span class="id">ID ${esc(r.id)}</span><span class="time">${esc(fmtTime(r.ts))}</span></div>
          <div class="task">${esc(r.text).replace(/\n/g, '<br>')}</div>
          ${result}
        </div>`;
      }).join('')
    : `<p class="empty">아직 요청이 없습니다. 아래 폼에서 새 요청을 등록해 주세요.</p>`;
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>키링 PC방</title>
<style>
  body { margin: 0; font-family: -apple-system, "Noto Sans KR", sans-serif; background: #e8f6f3; background-image: radial-gradient(rgba(13, 122, 107, 0.16) 1.2px, transparent 1.2px); background-size: 18px 18px; color: #1f2a28; }
  .wrap { max-width: 640px; margin: 0 auto; padding: 28px 20px 48px; }
  .pill { display: inline-block; margin: 0 0 12px; padding: 6px 14px; border-radius: 999px; background: #fff8dc; border: 1px solid #e8d98a; color: #6b5d00; font-size: 13px; }
  h1 { font-size: 24px; margin: 0 0 6px; }
  .sub { color: #4a5a57; font-size: 14px; line-height: 1.6; margin: 0 0 20px; }
  .card { background: #fff; border: 1px solid #cfe8e2; border-radius: 16px; padding: 18px 20px; margin-bottom: 14px; position: relative; }
  .card::after { content: ''; position: absolute; top: 16px; right: 18px; width: 16px; height: 16px; border: 2px solid #cfe8e2; border-radius: 50%; pointer-events: none; }
  .card h2 { font-size: 15px; margin: 0 0 12px; color: #0d7a6b; }
  .list-title { font-size: 16px; margin: 24px 0 12px; }
  textarea, input[type="text"], input[type="password"] { box-sizing: border-box; width: 100%; border: 1px solid #c9ddd8; border-radius: 8px; padding: 10px 12px; font-size: 15px; font-family: inherit; margin-bottom: 10px; }
  textarea { resize: vertical; }
  button { background: #0d7a6b; color: #fff; border: none; border-radius: 8px; padding: 10px 18px; font-size: 15px; cursor: pointer; }
  button:hover { background: #0a6357; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; }
  .row input { flex: 1; min-width: 140px; }
  .row button { flex-shrink: 0; }
  .hint { color: #888; font-size: 13px; margin: 4px 0 0; line-height: 1.6; }
  .banner { border-radius: 8px; padding: 12px 14px; font-size: 14px; margin: 0 0 14px; }
  .banner.ok { background: #e8f5e9; color: #2e7d32; }
  .banner.err { background: #fdecea; color: #b3261e; }
  .badge { display: inline-block; border-radius: 999px; padding: 3px 10px; font-size: 13px; margin-right: 8px; }
  .badge.new { background: #fdf0d5; color: #8a6d00; }
  .badge.working { background: #e3f2fd; color: #1565c0; }
  .badge.done { background: #e8f5e9; color: #2e7d32; }
  .card-head { margin-bottom: 8px; }
  .id { color: #888; font-size: 13px; margin-right: 8px; }
  .time { color: #888; font-size: 13px; }
  .task { font-size: 16px; line-height: 1.6; }
  .result { margin-top: 12px; background: #f2f7f2; border: 1px solid #d5e5d5; border-radius: 8px; padding: 12px 14px; }
  .result-label { font-size: 13px; color: #555; margin-bottom: 6px; }
  .result-text { font-size: 15px; line-height: 1.7; }
  .empty { color: #888; font-size: 14px; }
  .inline-form { margin-top: 12px; }
</style>
</head>
<body>
<div class="wrap">
  <p class="pill">🔑 주기적으로 확인해요</p>
  <h1>🗝️ 키링 PC방 🔑✨</h1>
  <p class="sub">PC에서 적어두면 키링이 주기적으로 확인해 실행합니다. 결제·비밀번호 입력·최종 예약 확정은 키링이 하지 않고 '확인 필요'로 알려줍니다.</p>
  ${banner}${readyNote}
  <div class="card">
    <h2>새 요청 등록</h2>
    <form method="post" action="/keyring/request">
      <textarea name="text" rows="3" maxlength="8000" placeholder="키링에게 맡길 일을 적어주세요" required></textarea>
      <div class="row">
        <input type="password" name="token" placeholder="토큰" autocomplete="off" required>
        <button type="submit">요청 등록</button>
      </div>
      <p class="hint">토큰은 이 브라우저에만 저장됩니다. 키링이 쓰는 토큰과 같은 값입니다.</p>
    </form>
  </div>
  <div class="card">
    <h2>결과 남기기 (키링용)</h2>
    <form method="post" action="/keyring/result">
      <div class="row">
        <input type="text" name="id" placeholder="요청 ID" autocomplete="off" required>
        <input type="password" name="token" placeholder="토큰" autocomplete="off" required>
      </div>
      <textarea name="result" rows="3" maxlength="8000" placeholder="실행 결과를 적어주세요" required></textarea>
      <button type="submit">결과 남기기</button>
    </form>
    <form method="post" action="/keyring/working" class="inline-form">
      <div class="row">
        <input type="text" name="id" placeholder="요청 ID" autocomplete="off" required>
        <input type="password" name="token" placeholder="토큰" autocomplete="off" required>
        <button type="submit">진행 중으로 표시</button>
      </div>
    </form>
  </div>
  <h2 class="list-title">요청 목록</h2>
  ${items}
</div>
<script>
  try {
    var saved = localStorage.getItem('keyring_token') || '';
    document.querySelectorAll('input[name="token"]').forEach(function (el) { if (saved) el.value = saved; });
    var pre = '';
    try { pre = new URLSearchParams(location.search).get('text') || ''; } catch (e) {}
    if (pre) {
      var ta = document.querySelector('form[action="/keyring/request"] textarea[name="text"]');
      if (ta && !ta.value) ta.value = pre;
    }
    document.querySelectorAll('form').forEach(function (f) {
      f.addEventListener('submit', function () {
        var t = f.querySelector('input[name="token"]');
        if (t && t.value) { try { localStorage.setItem('keyring_token', t.value); } catch (e) {} }
      });
    });
    setInterval(function () {
      var a = document.activeElement;
      if (!a || (a.tagName !== 'TEXTAREA' && a.tagName !== 'INPUT')) location.reload();
    }, 60000);
  } catch (e) {}
</script>
</body>
</html>`;
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const kv = env.KEYRING_KV;
  const ready = !!kv;

  if (request.method === 'GET' && path === '/keyring') {
    const reqs = await listRequests(env).catch(() => []);
    const notice = noticeFromQuery(url);
    return new Response(renderPage(reqs, ready, notice), {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  if (request.method === 'GET' && path === '/keyring/list') {
    if (!ready) return jsonRes({ ok: false, error: 'not_ready' }, 503);
    const reqs = await listRequests(env);
    return jsonRes({ ok: true, requests: reqs });
  }

  if (request.method === 'GET' && path === '/keyring/health') {
    return jsonRes({ ok: true, ready });
  }

  if (request.method === 'GET' && path === '/keyring/flag') {
    if (!ready) return jsonRes({ ok: false, error: 'not_ready' }, 503);
    const seq = (await kv.get('meta:seq').catch(() => null)) || '0';
    return jsonRes({ seq });
  }

  if (request.method === 'POST' && path === '/keyring/request') {
    if (!ready) return fail(request, 'backend');
    const body = await readBody(request);
    const token = await getToken(env);
    if (!token || !timingSafeEqual(body.token, token)) return fail(request, 'token');
    const text = String(body.text || '').trim();
    if (!text) return fail(request, 'empty');
    const rec = {
      id: newId(), text: text.slice(0, MAX_TEXT), ts: Date.now(),
      createdAt: new Date().toISOString(), status: 'new', result: '', resultAt: 0,
    };
    await kv.put('req:' + rec.id, JSON.stringify(rec));
    await bumpSeq(kv);
    return okReply(request, 'request', { id: rec.id });
  }

  if (request.method === 'POST' && path === '/keyring/result') {
    if (!ready) return fail(request, 'backend');
    const body = await readBody(request);
    const token = await getToken(env);
    if (!token || !timingSafeEqual(body.token, token)) return fail(request, 'token');
    const id = String(body.id || '').trim();
    const result = String(body.result || '').trim();
    if (!id || !result) return fail(request, 'empty');
    const rec = await kv.get('req:' + id, 'json');
    if (!rec) return fail(request, 'notfound');
    rec.status = 'done';
    rec.result = result.slice(0, MAX_RESULT);
    rec.resultAt = Date.now();
    await kv.put('req:' + id, JSON.stringify(rec));
    await bumpSeq(kv);
    return okReply(request, 'result', { id });
  }

  if (request.method === 'POST' && path === '/keyring/working') {
    if (!ready) return fail(request, 'backend');
    const body = await readBody(request);
    const token = await getToken(env);
    if (!token || !timingSafeEqual(body.token, token)) return fail(request, 'token');
    const id = String(body.id || '').trim();
    if (!id) return fail(request, 'empty');
    const rec = await kv.get('req:' + id, 'json');
    if (!rec) return fail(request, 'notfound');
    if (rec.status === 'new') rec.status = 'working';
    await kv.put('req:' + id, JSON.stringify(rec));
    await bumpSeq(kv);
    return okReply(request, 'working', { id });
  }

  return jsonRes({ ok: false, error: 'not_found' }, 404);
}
