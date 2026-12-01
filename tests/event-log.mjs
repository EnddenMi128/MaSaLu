import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const gas = await readFile(new URL('../GAS/程式碼.js', import.meta.url), 'utf8');
const helper = await readFile(new URL('../GAS/SystemEventLog.js', import.meta.url), 'utf8');

function eventLogHarness(initialHeader=[]) {
  const state={header:Array.from({length:18},(_,i)=>initialHeader[i]||''),rows:[],frozen:0};
  const sheet={
    getLastRow:()=>state.rows.length+(state.header.some(Boolean)?1:0),
    setFrozenRows:n=>{state.frozen=n;},
    getRange(r,c,n,m){
      const range={};
      if(r===1){
        range.getDisplayValues=()=>[state.header.slice(c-1,c-1+(m||1))];
        range.setValues=values=>{state.header.splice(c-1,values[0].length,...values[0]);return range;};
        range.setValue=value=>{state.header[c-1]=value;return range;};
        range.setBackground=()=>range;range.setFontColor=()=>range;range.setFontWeight=()=>range;
        return range;
      }
      range.isBlank=()=>true;
      range.setValues=values=>{state.rows.push(...values.map(row=>row.slice()));return range;};
      range.offset=()=>({setNumberFormat(){}});
      return range;
    }
  };
  const ctx={
    console:{log(){},warn(){},error(){}},
    ContentService:{MimeType:{JSON:'json'},createTextOutput(value){return {value,getContent(){return this.value;},setMimeType(){return this;}};}},
    PropertiesService:{getScriptProperties:()=>({getProperty:()=> 'test-secret'})},
    LockService:{getScriptLock:()=>({tryLock:()=>true,waitLock(){},releaseLock(){}})},
    Utilities:{getUuid:()=> 'generated-uuid'},
    constantTimeEqual_:(a,b)=>a===b,
    openBook_:()=>({getSheetByName:()=>sheet,insertSheet:()=>sheet}),
    masaluOriginalDoPost_:()=>({getContent:()=>JSON.stringify({ok:true,code:'linked'})})
  };
  vm.createContext(ctx);vm.runInContext(helper,ctx);
  return {ctx,state};
}
const headers=['紀錄時間','原始事件時間','追蹤ID','本次嘗試ID','來源帳號','層級','階段','結果','路由','選項','回應代碼','HTTP','耗時(ms)','安全摘要'];
test('Worker system_event_log writes rows and safely upgrades a legacy 14-column sheet',()=>{
  const {ctx,state}=eventLogHarness(headers);
  const input={kind:'system_event_log',secret:'test-secret',traceId:'trace-1',traceAttempt:'attempt-1',channel:'backup',eventTime:1795737600000,workerVersion:'event-trace-2.0',rows:[{at:'2026-12-01T08:00:00.000Z',step:'webhook_received',status:'received',eventType:'message'}]};
  const output=JSON.parse(ctx.doPost({postData:{contents:JSON.stringify(input)}}).getContent());
  assert.deepEqual(output,{ok:true,code:'logged'});
  assert.deepEqual(state.header.slice(0,18),[...headers,'版本','重送','事件類型','實際發送帳號']);
  assert.equal(state.rows.length,1);
  assert.equal(state.rows[0][2],'trace-1');
  assert.equal(state.rows[0][3],'attempt-1');
  assert.equal(state.rows[0][4],'backup');
  assert.equal(state.rows[0][5],'Worker');
  assert.equal(state.rows[0][6],'webhook_received');
  assert.equal(state.rows[0][14],'event-trace-2.0');
});
test('normal GAS requests are wrapped and preserve the Worker trace IDs',()=>{
  const {ctx,state}=eventLogHarness([...headers,'版本','重送','事件類型','實際發送帳號']);
  const input={kind:'personal_calendar_menu',secret:'test-secret',traceId:'trace-2',traceAttempt:'attempt-2',channel:'primary',traceEventTime:1795737600000};
  const output=JSON.parse(ctx.doPost({postData:{contents:JSON.stringify(input)}}).getContent());
  assert.deepEqual(output,{ok:true,code:'linked'});
  assert.equal(state.rows.length,2);
  assert.equal(state.rows[0][2],'trace-2');
  assert.equal(state.rows[0][3],'attempt-2');
  assert.equal(state.rows[0][5],'GAS');
  assert.equal(state.rows[0][6],'gas_received');
  assert.equal(state.rows[1][6],'gas_result');
});
test('GAS business dispatcher and push fallback are wired to the trace layer',()=>{
  assert.match(gas,/function masaluOriginalDoPost_\(e\)/);
  assert.match(gas,/masaluTracePush_\(channel,response\.getResponseCode\(\),retryIdentity,messages,response\)/);
  assert.match(gas,/masaluTraceFallback_\('primary','backup'\)/);
});
