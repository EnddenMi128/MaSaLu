/** MaSaLu system trace v2.0. Never stores raw messages, UID, token or request body. */
const MASALU_GAS_TRACE_VERSION = 'event-trace-2.0';
const MASALU_EVENT_HEADERS = ['紀錄時間','原始事件時間','追蹤ID','本次嘗試ID','來源帳號','層級','階段','結果','路由','選項','回應代碼','HTTP','耗時(ms)','安全摘要','版本','重送','事件類型','實際發送帳號'];
let masaluTraceContext_ = null;
function masaluTraceSafe_(v, max) {
  const s=String(v==null?'':v).slice(0,max||120);
  return /^[=+\-@\t\r]/.test(s)?"'"+s:s;
}
function masaluTraceLabel_(v) {
  const s=String(v||'').trim();
  if (['個人班表','更新個人班表','更新個人月曆','帳號綁定','缺班查詢','聯絡團員','請假審核','回覆確認','我的UID','啟用月曆自動更新'].includes(s)) return s;
  if(s.startsWith('請選擇要請假的日期與班別')) return '請選擇要請假的日期與班別';
  return s?'[內容省略]':'';
}
function masaluTraceToken_(v) {const s=String(v||'');return /^[a-zA-Z0-9_.:\-]{1,100}$/.test(s)?s:'';}
function masaluTraceJson_(value) {return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);}
function masaluTraceSheet_() {
  const book=openBook_();
  let sheet=book.getSheetByName('系統事件紀錄');
  if(!sheet) sheet=book.insertSheet('系統事件紀錄');
  if(sheet.getLastRow()===0) {
    sheet.getRange(1,1,1,MASALU_EVENT_HEADERS.length).setValues([MASALU_EVENT_HEADERS]).setBackground('#F07B36').setFontColor('#FFFFFF').setFontWeight('bold');
    sheet.setFrozenRows(1);
    return sheet;
  }
  const h=sheet.getRange(1,1,1,MASALU_EVENT_HEADERS.length).getDisplayValues()[0];
  // Keep the original 14 columns. Add O:R only when their headers and cells are empty.
  for(let i=0;i<14;i++) if(h[i]!==MASALU_EVENT_HEADERS[i]) throw new Error('Event log headers mismatch');
  for(let i=14;i<MASALU_EVENT_HEADERS.length;i++) {
    if(h[i] && h[i]!==MASALU_EVENT_HEADERS[i]) throw new Error('Event log extension header mismatch');
    if(!h[i]) {
      const last=sheet.getLastRow();
      if(last>1 && !sheet.getRange(2,i+1,last-1,1).isBlank()) throw new Error('Event log extension column occupied');
      sheet.getRange(1,i+1).setValue(MASALU_EVENT_HEADERS[i]).setBackground('#F07B36').setFontColor('#FFFFFF').setFontWeight('bold');
    }
  }
  return sheet;
}
function masaluTraceWrite_(t, rows, layer) {
  if(!Array.isArray(rows)||rows.length>100) return false;
  if(!rows.length) return true;
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(5000)){if(typeof console.warn==='function')console.warn('MaSaLu trace: sheet lock busy');return false;}
  try {
    const sheet=masaluTraceSheet_();
    const vals=rows.slice(0,100).map(r=>{
      const at=new Date(r.at||Date.now()), et=Number(t.eventTime)||0;
      return [isNaN(at.getTime())?new Date():at,et?new Date(et):'',masaluTraceSafe_(t.traceId),masaluTraceSafe_(t.traceAttempt),['primary','backup'].includes(t.channel)?t.channel:(t.channel==='system'?'system':'primary'),layer,masaluTraceToken_(r.step),masaluTraceToken_(r.status),masaluTraceToken_(r.route),masaluTraceToken_(r.choice),masaluTraceToken_(r.code),Number(r.http)||'',Number.isFinite(Number(r.elapsed))&&r.elapsed!==undefined?Number(r.elapsed):'',masaluTraceLabel_(r.label),masaluTraceToken_(layer==='Worker'?t.workerVersion:MASALU_GAS_TRACE_VERSION),r.redelivery===true?'是':r.redelivery===false?'否':'',masaluTraceToken_(r.eventType),['primary','backup'].includes(r.sendChannel)?r.sendChannel:''];
    });
    const range=sheet.getRange(sheet.getLastRow()+1,1,vals.length,MASALU_EVENT_HEADERS.length);
    range.setValues(vals);range.offset(0,0,vals.length,2).setNumberFormat('yyyy/MM/dd HH:mm:ss.000');
    return true;
  } catch(e){console.error('MaSaLu trace: sheet write failed');return false;} finally{lock.releaseLock();}
}
function masaluTraceStep_(step,status,extra) {
  const t=masaluTraceContext_; const row={at:new Date().toISOString(),step,status,...(extra||{})};
  console.log(JSON.stringify({system:'MaSaLu',layer:'GAS',version:MASALU_GAS_TRACE_VERSION,trace:t?t.traceId:'',attempt:t?t.traceAttempt:'',...row}));
  if(t&&t.rows.length<100)t.rows.push(row);
}
function masaluTracePush_(channel,http,identity,messages,response) {
  let accepted=false;
  if(http===409 && response) {
    try {const headers=response.getAllHeaders();accepted=Object.keys(headers).some(k=>k.toLowerCase()==='x-line-accepted-request-id' && String(headers[k]||'').trim());}catch(_){}
  }
  let status=http>=200&&http<300?'accepted':http===409?(accepted?'already_accepted':'conflict'):http===429?'rate_limited':'failed';
  let code='';
  if(http===429 && response) {try {if(/monthly limit/i.test(response.getContentText())) {status='quota_exceeded';code='monthly_limit';}}catch(_){}}
  const extra={http,choice:channel,sendChannel:channel,code,label:masaluTraceLabel_(messages?.[0]?.text)};
  if(masaluTraceContext_) {masaluTraceStep_('line_push',status,extra);return;}
  if(typeof Utilities==='undefined'||typeof Utilities.getUuid!=='function'||typeof openBook_!=='function') {if(typeof console.warn==='function')console.warn('MaSaLu trace: standalone sheet services unavailable');return;}
  const t={traceId:Utilities.getUuid(),traceAttempt:Utilities.getUuid(),channel:'system',eventTime:Date.now(),rows:[]};
  const row={at:new Date().toISOString(),step:'line_push',status,...extra};
  console.log(JSON.stringify({system:'MaSaLu',layer:'GAS',version:MASALU_GAS_TRACE_VERSION,trace:t.traceId,...row}));
  try{masaluTraceWrite_(t,[row],'GAS');}catch(_){console.error('MaSaLu trace: standalone flush failed');}
}
function masaluTraceFallback_(from,to) {
  const extra={choice:from+'_to_'+to,sendChannel:to,code:'monthly_limit'};
  if(masaluTraceContext_) {masaluTraceStep_('line_fallback','switching',extra);return;}
  if(typeof Utilities==='undefined'||typeof Utilities.getUuid!=='function'||typeof openBook_!=='function') return;
  const t={traceId:Utilities.getUuid(),traceAttempt:Utilities.getUuid(),channel:'system',eventTime:Date.now()};
  try{masaluTraceWrite_(t,[{at:new Date().toISOString(),step:'line_fallback',status:'switching',...extra}],'GAS');}catch(_){console.error('MaSaLu trace: standalone fallback write failed');}
}
function doPost(e) {
  let input;
  try{input=JSON.parse(e.postData.contents);}catch(_){return masaluOriginalDoPost_(e);}
  const secret=PropertiesService.getScriptProperties().getProperty('GAS_SHARED_SECRET');
  if(!secret||!constantTimeEqual_(String(input?.secret||''),secret))return masaluOriginalDoPost_(e);
  if(input.kind==='system_event_log'){
    if(!Array.isArray(input.rows)||input.rows.length>100||!masaluTraceToken_(input.traceId)||!masaluTraceToken_(input.traceAttempt))return masaluTraceJson_({ok:false,code:'invalid_log'});
    const ok=masaluTraceWrite_(input,input.rows,'Worker');
    return masaluTraceJson_({ok,code:ok?'logged':'log_unavailable'});
  }
  const t={traceId:masaluTraceToken_(input.traceId)||masaluTraceToken_(input.eventId)||Utilities.getUuid(),traceAttempt:masaluTraceToken_(input.traceAttempt)||Utilities.getUuid(),channel:input.channel,workerVersion:masaluTraceToken_(input.workerVersion),eventTime:input.traceEventTime||input.timestamp,rows:[]};
  masaluTraceContext_=t;
  const start=Date.now();
  masaluTraceStep_('gas_received','received',{route:masaluTraceToken_(input.kind),choice:masaluTraceToken_(input.choice),label:masaluTraceLabel_(input.text)});
  try{
    const out=masaluOriginalDoPost_(e);
    try{const r=JSON.parse(out.getContent());masaluTraceStep_('gas_result',r.ok?'finished':'failed',{route:masaluTraceToken_(input.kind),code:masaluTraceToken_(r.code),elapsed:Date.now()-start,label:masaluTraceLabel_(r.message)});}catch(_){masaluTraceStep_('gas_result','unknown',{elapsed:Date.now()-start});}
    return out;
  }catch(e2){masaluTraceStep_('gas_exception','failed',{elapsed:Date.now()-start});throw e2;}
  finally{masaluTraceContext_=null;try{masaluTraceWrite_(t,t.rows,'GAS');}catch(_){console.error('MaSaLu trace: final flush failed');}}
}
/** Run once from GAS editor; also invoked lazily by the first valid event. */
function setupMasaluEventLog(){
  const lock=LockService.getScriptLock();lock.waitLock(10000);
  try{masaluTraceSheet_();}finally{lock.releaseLock();}
}
