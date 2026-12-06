// MaSaLu — single Worker, two LINE official accounts.
// Both accounts use POST /webhook. The verified signature selects the account.
// Restored from 2026-11-27 event-trace-2.0 backup. Isolated backup endpoint retained as a compatibility bridge.
var workers_default = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/calendar-api') return handleCalendarApi(request, env);
    if (request.method === 'GET' && url.pathname === '/health') {
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control':'no-store', 'x-masalu-version':MASALU_TRACE_VERSION, 'x-masalu-oa-mode':masaluOaMode(env), 'x-masalu-trace':env.MASALU_EVENT_TRACE==='false'?'disabled':'enabled', 'x-masalu-trace':'enabled' } });
    }
    if (request.method !== 'POST' || url.pathname !== '/webhook') return new Response('Not found', { status: 404 });
    if (!env.GAS_SHARED_SECRET || !env.GAS_WEB_APP_URL || !env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN) {
      console.error('Required primary/GAS Worker configuration missing');
      return new Response('Service unavailable', { status: 503 });
    }
    const originalBody = await request.text();
    const signature = request.headers.get('x-line-signature');
    const channels = masaluChannels(env);
    const matches = (await Promise.all(channels.map(async channel =>
      channel.secret && await verifyLineSignature(originalBody, signature, channel.secret) ? channel : null
    ))).filter(Boolean);
    if (matches.length !== 1) {
      console.error('Invalid or ambiguous LINE signature');
      return new Response('Invalid LINE signature', { status: 401 });
    }
    const selected = matches[0];
    if (!selected.token) {
      console.error('Missing access token:', selected.name);
      return new Response('Service unavailable', { status: 503 });
    }
    const channelEnv = {
      ...env,
      LINE_CHANNEL_SECRET: selected.secret,
      LINE_CHANNEL_ACCESS_TOKEN: selected.token,
      MASALU_CHANNEL: selected.name
    };
    let envelope;
    try { envelope = JSON.parse(originalBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (!Array.isArray(envelope?.events)) return new Response('Invalid events', { status: 400 });
    console.log('[MaSaLu]', selected.name, 'events:', envelope.events.length);
    const userQueues = new Map();
    const results = await Promise.allSettled(envelope.events.map(event => {
      const uid = event?.source?.userId;
      const previous = userQueues.get(uid);
      const next = previous ? previous.catch(() => {}).then(() => masaluTraceEvent(event, channelEnv, ctx)) : masaluTraceEvent(event, channelEnv, ctx);
      userQueues.set(uid, next);
      return next;
    }));
    if (results.some(result => result.status === 'rejected')) {
      for (const result of results) if (result.status === 'rejected') console.error('[MaSaLu]', selected.name, 'Webhook processing failed; inspect event trace');
      return new Response('Temporary processing error', { status: 502 });
    }
    return new Response('OK', { status: 200 });
  }
};
function masaluChannels(env) {
  // If the two OAs share the main endpoint, use the two original signature pairs.
  // If a legacy isolated backup endpoint is still configured, do not reinterpret its first pair as primary.
  const own=env.MASALU_CHANNEL==='backup'?'backup':'primary';
  const first={name:own,secret:env.LINE_CHANNEL_SECRET,token:env.LINE_CHANNEL_ACCESS_TOKEN};
  if(own==='backup')return [first];
  return [first,{name:'backup',secret:env.LINE_CHANNEL_SECRET_2,token:env.LINE_CHANNEL_ACCESS_TOKEN_2}];
}
function masaluOaMode(env) {
  if(env.MASALU_CHANNEL==='backup')return 'isolated-backup';
  if(env.LINE_CHANNEL_SECRET&&env.LINE_CHANNEL_ACCESS_TOKEN&&env.LINE_CHANNEL_SECRET_2&&env.LINE_CHANNEL_ACCESS_TOKEN_2&&env.LINE_CHANNEL_SECRET!==env.LINE_CHANNEL_SECRET_2)return 'shared-primary-backup';
  return 'isolated-primary';
}
async function handleCalendarApi(request, env) {
  const allowedOrigin = env.CALENDAR_ALLOWED_ORIGIN || 'https://enddenmi128.github.io';
  if (request.headers.get('origin') !== allowedOrigin) return new Response('Forbidden origin', { status: 403 });
  const headers = {
    'access-control-allow-origin': allowedOrigin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization',
    'cache-control': 'no-store',
    'vary': 'Origin',
    'content-type': 'application/json; charset=utf-8'
  };
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
  if (!env.GAS_SHARED_SECRET || !env.GAS_WEB_APP_URL) return json({ ok: false, error: 'Worker 尚未設定 GAS 連線' }, 503);
  const auth = request.headers.get('authorization') || '';
  const tokenMatch = /^Bearer\s+([^\s]+)$/i.exec(auth);
  if (!tokenMatch || tokenMatch[1].length > 4096) return json({ ok: false, code: 'unauthorized', error: '請透過 LINE 登入排班月曆' }, 401);
  let input;
  try {
    const body = await request.text();
    if (body.length > 1e5) return json({ ok: false, error: '排班內容過大' }, 413);
    input = JSON.parse(body);
  } catch { return json({ ok: false, error: 'Invalid JSON' }, 400); }
  const actions = ['nfcBind', 'bootstrap', 'managerSession', 'saveDay', 'clearDay', 'addStaff', 'deleteStaff', 'addShift', 'updateShift', 'deleteShift'];
  if (!input || !actions.includes(input.action) || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) return json({ ok: false, error: '不支援的操作' }, 400);
  try {
    const response = await fetch(env.GAS_WEB_APP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8' },
      redirect: 'follow',
      body: JSON.stringify({ kind: 'calendar_api', action: input.action, payload: input.payload, lineAccessToken: tokenMatch[1], secret: env.GAS_SHARED_SECRET })
    });
    if (!response.ok) throw new Error('GAS upstream failed');
    const result = await response.json();
    if (!result || typeof result.ok !== 'boolean') throw new Error('Invalid upstream response');
    return json(result, result.code === 'unauthorized' ? 401 : 200);
  } catch {
    return json({ ok: false, error: 'GAS 回應失敗，請重新整理確認排班結果後再操作' }, 502);
  }
}
async function verifyLineSignature(rawBody, signature, channelSecret) {
  if (!rawBody || !signature || !channelSecret) return false;
  try {
    const expected = Uint8Array.from(atob(signature), char => char.charCodeAt(0));
    if (expected.length !== 32) return false;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(channelSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('HMAC', key, expected, encoder.encode(rawBody));
  } catch { return false; }
}
function parsePostbackData(data) {
  if (typeof data !== 'string' || data.length > 300) return null;
  const qs = new URLSearchParams(data);
  const id = qs.get('id');
  const version = Number(qs.get('v'));
  const choice = qs.get('choice');
  if (qs.get('action') !== 'shift_reply' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '')) return null;
  if (!Number.isSafeInteger(version) || version < 1 || !['agree', 'disagree'].includes(choice)) return null;
  return { id, version, choice };
}
function parseManagerPostbackData(data) {
  if (typeof data !== 'string' || data.length > 300) return null;
  const qs = new URLSearchParams(data);
  const id = qs.get('id'), version = Number(qs.get('v')), decision = qs.get('decision');
  if (qs.get('action') !== 'manager_shift' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '') || !Number.isSafeInteger(version) || version < 1 || !['skip', 'replace', 'select', 'cancel', 'resend'].includes(decision)) return null;
  if (decision === 'select') {
    const staffId = qs.get('staff');
    if (!staffId) return null;
    return { id, version, decision, staffId };
  }
  if (decision === 'replace' && qs.has('page')) {
    const page = Number(qs.get('page'));
    if (!Number.isSafeInteger(page) || page < 0) return null;
    return { id, version, decision, page };
  }
  return { id, version, decision };
}
function parseShiftFollowupData(data, pickedDate) {
  if (typeof data !== 'string' || data.length > 300) return null;
  const qs = new URLSearchParams(data);
  const id = qs.get('id'), version = Number(qs.get('v')), choice = qs.get('choice');
  const token = qs.get('proof') || '';
  if (qs.get('action') !== 'shift_followup' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '') || !Number.isSafeInteger(version) || version < 1 || !/^(contact(?:_end)?|swap(?:_date|_shift|_target)?|leave(?:_(?:personal|sick|other)(?:_send)?)?)$/.test(choice || '') || token && !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  if (choice === 'swap' && qs.has('page')) {
    const page = Number(qs.get('page'));
    if (!Number.isSafeInteger(page) || page < 0) return null;
    return { id, version, choice, token, page };
  }
  if (['swap_date', 'swap_shift', 'swap_target'].includes(choice)) {
    const date = String(pickedDate || qs.get('date') || '');
    const target = qs.get('target') || '';
    const targetVersion = Number(qs.get('tv'));
    const page = Number(qs.get('page'));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isSafeInteger(page) || page < 0 || choice !== 'swap_date' && !/^[0-9a-f-]{36}$/i.test(target) || choice === 'swap_target' && (!Number.isSafeInteger(targetVersion) || targetVersion < 1)) return null;
    return { id, version, choice, token, date, target, targetVersion, page };
  }
  return { id, version, choice, token };
}
function parseSwapResponse(data) {
  if (typeof data !== 'string' || data.length > 300) return null;
  const qs = new URLSearchParams(data);
  const id = qs.get('id'), decision = qs.get('decision');
  return qs.get('action') === 'swap_response' && /^[0-9a-f-]{36}$/i.test(id || '') && ['agree', 'decline'].includes(decision) ? { id, decision } : null;
}
async function handleEvent(event, env, ctx) {
  if (!event || event.source?.type !== 'user' || !/^U[0-9a-f]{32}$/i.test(event.source.userId || '')) return;
  const lineUid = event.source.userId;
  const eventId = event.webhookEventId || '';
  if (event.type === 'follow') {
    const result = await sendToGas({ kind: 'account_link_follow', lineUid, eventId }, env);
    if (event.replyToken && result.message) await replyLineSafe(event.replyToken, result.message, env);
    return;
  }
  if (event.type === 'message' && event.message?.type === 'text') {
    const text = String(event.message.text || '').trim();
    const linkText = text.normalize('NFKC');
    if (/^帳號綁定\s*:/.test(linkText)) {
      const link = /^帳號綁定\s*:\s*(A\d{2,3})$/i.exec(linkText);
      if (!link) return replyLineSafe(event.replyToken, '請在 A 後面補上工號數字，例如「帳號綁定：A03」。', env);
      return handleFollowupEvent(event, { kind: 'account_link_confirm', lineUid, employeeId: link[1].toUpperCase(), eventId: eventId || event.message.id || '' }, env);
    }
    if (text === '帳號綁定') {
      return handleFollowupEvent(event, { kind: 'account_link_start', lineUid, eventId: eventId || event.message.id || '' }, env);
    }
    if (/^A\d{2,3}$/i.test(text)) {
      return handleFollowupEvent(event, { kind: 'account_link_employee_id', lineUid, employeeId: text.toUpperCase(), eventId: eventId || event.message.id || '' }, env);
    }
    if (text === '啟用月曆自動更新') {
      return handleFollowupEvent(event, { kind: 'enable_weekly_calendar_menu', lineUid, eventId: eventId || event.message.id || '' }, env);
    }
    if (['個人班表', '更新個人班表', '更新個人月曆'].includes(text)) {
      return handleFollowupEvent(event, { kind: 'personal_calendar_menu', lineUid, eventId: eventId || event.message.id || '' }, env);
    }
    const menuChoice = { '聯絡團員': 'contact', '請假審核': 'leave', '回覆確認': 'replies' }[text];
    const contact = /^團員留言\s+(\S{1,60})\s+([\s\S]{1,1500})$/.exec(text);
    const contactReply = /^團員回覆\s+([a-f0-9-]{36})\s+([\s\S]{1,1500})$/i.exec(text);
    if (typeof menuChoice === 'string' || contact || contactReply) {
      return handleFollowupEvent(event, {
        kind: 'calendar_menu_action', lineUid, eventId: eventId || event.message.id || '',
        choice: contactReply ? 'reply_send' : contact ? 'send' : menuChoice,
        value: (contactReply || contact)?.[1], text: (contactReply || contact)?.[2]
      }, env);
    }
    if (/^團員(?:留言|回覆)(?:\s|$)/.test(text)) return replyLineSafe(event.replyToken, '請從對話按鈕重新開啟輸入欄，接著輸入 1 至 1500 字。', env);
    if (text === '缺班查詢') {
      return handleFollowupEvent(event, { kind: 'vacancy', choice: 'list', lineUid, eventId: eventId || event.message.id || '' }, env);
    }
    const leaveReview = /^審核請假\s+(L-\d{6,})$/i.exec(text);
    if (leaveReview) {
      return handleFollowupEvent(event, { kind: 'leave_review', lineUid, eventId: eventId || event.message.id || '', serial: leaveReview[1].toUpperCase() }, env);
    }
    if (/^新增替補(?:\s|$)/.test(text)) {
      const entry = /^新增替補\s+(L-\d{6,})\s+([^\r\n]{1,40}?)\s+(U[0-9a-f]{32})$/i.exec(text);
      if (!entry) return replyLineSafe(event.replyToken, '請輸入「新增替補 L-000001 姓名 LINE UID」。', env);
      return handleFollowupEvent(event, { kind: 'leave_replacement', lineUid, eventId: eventId || event.message.id || '', serial: entry[1].toUpperCase(), decision: 'submit', name: entry[2], targetUid: entry[3] }, env);
    }
    if (text.normalize('NFKC').replace(/\s+/g, '').toLowerCase() === '我的uid') {
      await replyLine(event.replyToken, '您的 LINE UID：\n' + lineUid + '\n\n若要接收臨時排班，請私下提供給團長。請勿公開張貼。', env);
      return;
    }
    if (/^排班留言(?:\s|$)/.test(text)) {
      await handleFollowupEvent(event, { kind: 'shift_followup', lineUid, eventId: eventId || event.message.id || '', text }, env);
      return;
    }
    if (!text.startsWith('綁定') && !/^[^\r\n]+?\s*[A-Za-z0-9]{12}$/u.test(text)) {
      if (!text) return;
      await handleFollowupEvent(event, { kind: 'contact_message', lineUid, text, timestamp: event.timestamp, eventId: eventId || event.message.id || '' }, env);
      return;
    }
    const confirmation = handleBindingMessage(event.replyToken, lineUid, text, eventId, env);
    ctx?.waitUntil(confirmation.catch(() => {}));
    await confirmation;
    return;
  }
  if (event.type === 'postback') {
    const data = event.postback?.data;
    if (data === 'action=account_link_start') {
      return handleFollowupEvent(event, { kind: 'account_link_start', lineUid, eventId }, env);
    }
    if (typeof data === 'string' && data.startsWith('action=calendar_menu&') && data.length <= 300) {
      const params = new URLSearchParams(data);
      const choice = params.get('choice'), value = params.get('value') || '';
      if (choice === 'keyboard') return;
      if (['contact', 'leave', 'replies', 'leave_detail', 'contact_target', 'leave_pick', 'contact_reply', 'reply_pick', 'reply_select'].includes(choice)) {
        return handleFollowupEvent(event, { kind: 'calendar_menu_action', lineUid, eventId, choice, value }, env);
      }
      return;
    }
    const vacancy = typeof data === 'string' && /^action=vacancy&choice=(list|apply|review|approve|reject)&id=([a-f0-9:-]{1,60}|L-\d{6,})$/i.exec(data);
    if (vacancy) return handleFollowupEvent(event, { kind: 'vacancy', lineUid, eventId, choice: vacancy[1], id: vacancy[2] }, env);
    const leaveReview = typeof data === 'string' && /^action=leave_review&serial=(L-\d{6,})&decision=(approve|reject)$/.exec(data);
    if (leaveReview) return handleFollowupEvent(event, { kind: 'leave_review', lineUid, eventId, serial: leaveReview[1], decision: leaveReview[2] }, env);
    if (typeof data === 'string' && data.startsWith('action=leave_replacement&') && data.length <= 300) {
      const params = new URLSearchParams(data);
      const serial = params.get('serial'), decision = params.get('decision'), staffId = params.get('staff');
      const page = Number(params.get('page'));
      if (!/^L-\d{6,}$/.test(serial || '') || !['list', 'skip', 'select', 'add', 'retry'].includes(decision) || !Number.isSafeInteger(page) || page < 0 || decision === 'select' && !staffId) return;
      return handleFollowupEvent(event, { kind: 'leave_replacement', lineUid, eventId, serial, decision, staffId, page }, env);
    }
    const parsed = parsePostbackData(data);
    const followup = parsed ? null : parseShiftFollowupData(data, event.postback?.params?.date);
    const swap = parsed || followup ? null : parseSwapResponse(data);
    const manager = parsed || followup || swap ? null : parseManagerPostbackData(data);
    if (!parsed && !followup && !swap && !manager) return;
    const kind = parsed ? 'shift_reply' : followup ? 'shift_followup' : swap ? 'swap_response' : 'manager_decision';
    const payload = { kind, lineUid, eventId, timestamp: event.timestamp, ...(parsed || followup || swap || manager) };
    if (followup || swap) return handleFollowupEvent(event, payload, env);
    const result = await sendToGas(payload, env);
    const replied = await replyLineSafe(event.replyToken, result.message, env, result.quickReply, result.replyMessage);
    if (!replied && (result.message || result.replyMessage)) {
      if (result.replyMessage && result.message && await replyLineSafe(event.replyToken, result.message, env, result.quickReply)) return;
      throw new Error('LINE decision reply not delivered: ' + result.code);
    }
  }
}
async function handleFollowupEvent(event, payload, env) {
  if (payload.kind === 'personal_calendar_menu' || payload.kind === 'enable_weekly_calendar_menu') await showCalendarLoading(payload.lineUid, env);
  const result = await sendToGas(payload, env);
  if (result.delivered || (!result.message && !result.replyMessage)) return;
  if (!await replyLineSafe(event.replyToken, result.message, env, result.quickReply, result.replyMessage)) throw new Error('LINE follow-up reply not delivered: ' + result.code);
}
async function showCalendarLoading(lineUid, env) {
  try {
    await fetch('https://api.line.me/v2/bot/chat/loading/start', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN },
      body: JSON.stringify({ chatId: lineUid, loadingSeconds: 60 }), signal: AbortSignal.timeout(3000)
    });
  } catch (_) {}
}
async function handleBindingMessage(replyToken, lineUid, text, eventId, env) {
  const result = await sendToGas({ kind: 'bind_or_message', lineUid, text, eventId }, env);
  const replied = await replyLineSafe(replyToken, result.message, env);
  if (result.code === 'bound' && result.message && !replied) await pushBindingConfirmation(lineUid, result.message, env);
}
async function pushBindingConfirmation(lineUid, text, env) {
  const headers = { 'content-type': 'application/json; charset=UTF-8', authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN, 'x-line-retry-key': crypto.randomUUID() };
  const body = JSON.stringify({ to: lineUid, messages: [{ type: 'text', text: String(text).slice(0, 1800) }] });
  for (let attempt = 0; attempt < 2; attempt++) {
    let response;
    const started=Date.now();
    masaluWorkerLog(env,'line_push','started',{sendChannel:env.MASALU_CHANNEL,choice:'binding_confirmation'});
    try {
      response = await fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) });
    } catch (error) {
      masaluWorkerLog(env,'line_push','failed',{sendChannel:env.MASALU_CHANNEL,choice:'binding_confirmation',elapsed:Date.now()-started});
      if (attempt === 0) continue;
      throw error;
    }
    const already=response.status===409 && Boolean(response.headers.get('x-line-accepted-request-id'));
    masaluWorkerLog(env,'line_push',response.ok?'accepted':already?'already_accepted':response.status===409?'conflict':response.status===429?'rate_limited':'failed',{sendChannel:env.MASALU_CHANNEL,choice:'binding_confirmation',http:response.status,elapsed:Date.now()-started});
    if (response.ok || already) return;
    if (response.status < 500 || attempt === 1) throw new Error('LINE binding confirmation push HTTP ' + response.status);
  }
}
async function sendToGasOriginal(payload, env) {
  console.log('[MaSaLu]', env.MASALU_CHANNEL, 'GAS request:', payload.kind);
  const response = await fetch(env.GAS_WEB_APP_URL, {
    method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ ...payload, channel: env.MASALU_CHANNEL === 'backup' ? 'backup' : 'primary', secret: env.GAS_SHARED_SECRET }), redirect: 'follow'
  });
  console.log('[MaSaLu]', env.MASALU_CHANNEL, 'GAS HTTP:', response.status);
  if (!response.ok) throw new Error('GAS HTTP ' + response.status);
  let result;
  try { result = await response.json(); } catch { throw new Error('GAS response is not JSON'); }
  if (!result || result.ok !== true) throw new Error('GAS rejected the request: ' + String(result?.code || 'unknown'));
  return result;
}
async function replyLineSafe(replyToken, text, env, quickReply, replyMessage) {
  if (!replyToken || (!text && !replyMessage)) return false;
  try {
    await replyLine(replyToken, text, env, quickReply, replyMessage);
    return true;
  } catch (error) {
    console.error('LINE confirmation reply failed; inspect event trace');
    return false;
  }
}
async function replyLineOriginal(replyToken, text, env, quickReply, replyMessage) {
  if (!replyToken) return;
  const message = replyMessage || { type: 'text', text: String(text).slice(0, 1800), ...(quickReply ? { quickReply } : {}) };
  const response = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8', authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN },
    body: JSON.stringify({ replyToken, messages: [message] })
  });
  if (!response.ok) throw new Error('LINE reply HTTP ' + response.status);
  return response.status;
}
export { workers_default as default, handleCalendarApi, parseManagerPostbackData, parsePostbackData, verifyLineSignature };

// MASALU_EVENT_TRACE_V2 — additive wrappers, no raw payloads or credentials.
const MASALU_TRACE_VERSION = 'event-trace-2.0';
function masaluTraceEnv(env, trace) {
  return Object.assign(Object.create(env), {__masaluTrace:trace});
}
function masaluTraceLabel(value) {
  const s=String(value||'').trim();
  if (['個人班表','更新個人班表','更新個人月曆','帳號綁定','缺班查詢','聯絡團員','請假審核','回覆確認','我的UID','啟用月曆自動更新'].includes(s)) return s;
  if (s.startsWith('請選擇要請假的日期與班別')) return '請選擇要請假的日期與班別';
  return s ? '[內容省略]' : '';
}
function masaluWorkerLog(env, step, status, extra={}) {
  const t=env.__masaluTrace;
  if (!t) return;
  const row={at:new Date().toISOString(),step,status,...extra};
  console.log(JSON.stringify({system:'MaSaLu',version:MASALU_TRACE_VERSION,trace:t.id,attempt:t.attempt,channel:t.channel,eventTime:t.eventTime,...row}));
  if(t.rows.length<100) t.rows.push(row);
}
async function masaluTraceEvent(event, env, ctx) {
  if(env.MASALU_EVENT_TRACE==='false')return handleEvent(event,env,ctx);
  const t={id:String(event?.webhookEventId||event?.message?.id||crypto.randomUUID()),attempt:crypto.randomUUID(),channel:env.MASALU_CHANNEL==='backup'?'backup':'primary',eventTime:Number(event?.timestamp)||0,rows:[]};
  const scoped=masaluTraceEnv(env,t);
  masaluWorkerLog(scoped,'webhook_received','received');
  masaluWorkerLog(scoped,'signature_verified','success');
  masaluWorkerLog(scoped,'event_received','received',{eventType:String(event?.type||''),label:masaluTraceLabel(event?.message?.text),redelivery:!!event?.deliveryContext?.isRedelivery});
  try {
    const result=await handleEvent(event,scoped,ctx);
    masaluWorkerLog(scoped,'event_finished','finished'); return result;
  } catch(e) {
    masaluWorkerLog(scoped,'event_exception','failed'); throw e;
  } finally {
    const flush=masaluFlushTrace(scoped);
    if(ctx?.waitUntil) ctx.waitUntil(flush); else await flush;
  }
}
async function masaluFlushTrace(env) {
  const t=env.__masaluTrace, start=Date.now();
  try {
    const response=await fetch(env.GAS_WEB_APP_URL,{method:'POST',headers:{'content-type':'application/json'},redirect:'follow',signal:AbortSignal.timeout(10000),body:JSON.stringify({kind:'system_event_log',secret:env.GAS_SHARED_SECRET,traceId:t.id,traceAttempt:t.attempt,channel:t.channel,eventTime:t.eventTime,workerVersion:MASALU_TRACE_VERSION,rows:t.rows})});
    const result=await response.json();
    if(!response.ok||result.ok!==true) {
      console.error(JSON.stringify({system:'MaSaLu',version:MASALU_TRACE_VERSION,trace:t.id,attempt:t.attempt,channel:t.channel,step:'event_log_flush',status:'failed',http:response.status,code:String(result?.code||'invalid_response').slice(0,60),elapsed:Date.now()-start}));
      return;
    }
    console.log(JSON.stringify({system:'MaSaLu',version:MASALU_TRACE_VERSION,trace:t.id,attempt:t.attempt,channel:t.channel,step:'event_log_flush',status:'success',http:response.status,elapsed:Date.now()-start}));
  } catch(e) {console.error(JSON.stringify({system:'MaSaLu',version:MASALU_TRACE_VERSION,trace:t.id,attempt:t.attempt,channel:t.channel,step:'event_log_flush',status:'failed',code:'network_or_invalid_json',elapsed:Date.now()-start}));}
}
async function sendToGas(payload, env) {
  const t=env.__masaluTrace;
  masaluWorkerLog(env,'event_routed','success',{route:payload.kind,choice:payload.choice||payload.decision||''});
  masaluWorkerLog(env,'gas_dispatch','started',{route:payload.kind,choice:payload.choice||''});
  const start=Date.now();
  try {
    const result=await sendToGasOriginal(t?{...payload,traceId:t.id,traceAttempt:t.attempt,workerVersion:MASALU_TRACE_VERSION,traceEventTime:t.eventTime}:payload,env);
    masaluWorkerLog(env,'gas_response',result?.ok===false?'rejected':'success',{route:payload.kind,code:result.code||'',label:masaluTraceLabel(result.message),elapsed:Date.now()-start});
    return result;
  } catch(e) {
    const http=Number(String(e?.message||'').match(/HTTP (\d{3})/)?.[1])||0;
    masaluWorkerLog(env,'gas_response','failed',{route:payload.kind,http,elapsed:Date.now()-start}); throw e;
  }
}
async function replyLine(replyToken,text,env,quickReply,replyMessage) {
  masaluWorkerLog(env,'line_reply','started',{sendChannel:env.MASALU_CHANNEL,label:masaluTraceLabel(text)});
  const start=Date.now();
  try {
    const result=await replyLineOriginal(replyToken,text,env,quickReply,replyMessage);
    masaluWorkerLog(env,'line_reply',replyToken?'accepted':'skipped',{sendChannel:env.MASALU_CHANNEL,http:replyToken?(result||200):0,elapsed:Date.now()-start}); return result;
  } catch(e) {
    masaluWorkerLog(env,'line_reply','failed',{sendChannel:env.MASALU_CHANNEL,http:Number(String(e?.message||'').match(/HTTP (\d{3})/)?.[1])||0,elapsed:Date.now()-start}); throw e;
  }
}