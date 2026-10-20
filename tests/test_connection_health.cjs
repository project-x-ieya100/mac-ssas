const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID}=require('node:crypto');
const source = ['pivot.js', 'connection.js', 'app.js'].map(file => fs.readFileSync(path.join(__dirname, '../src/mac_ssas/web', file), 'utf8')).join('\n');
const live = {demo:false, catalog:'Catalog', cube:'Cube', connection:{server:'synthetic.invalid',port:2383}, fields:[], years:[]};
const identity = {demo:false, catalog:'Catalog', cube:'Cube', server:'synthetic.invalid', port:2383};
const flush = () => new Promise(resolve => setImmediate(resolve));
function panel(metadata = live) {
  const nodes = new Map(), requests = [], timers = new Map(), events = {}, controls = {now:1000000, reloads:0};
  let serial = 0;
  class Node {
    constructor() { this.value=''; this.children=[]; this.classList={toggle(){}}; }
    replaceChildren(...children) { this.children=children; }
    append(...children) { this.children.push(...children); }
    setAttribute() {}
    focus() { this.focused=true; }
    scrollIntoView() { this.scrolled=true; }
  }
  const node = id => { if (!nodes.has(id)) nodes.set(id,new Node()); return nodes.get(id); };
  node('connect-form').elements=Object.fromEntries(['server','port','domain','username','catalog','cube','password'].map(id=>[id,new Node()]));
  const document = {hidden:false, getElementById:node, querySelector:()=>({content:'test-token'}), querySelectorAll:()=>[],
    createElement:()=>new Node(), addEventListener:(type,fn)=>events[type]=fn};
  const context=vm.createContext({document, window:{addEventListener:(type,fn)=>events[type]=fn},
    Date:class extends Date { static now(){return controls.now;} }, AbortController,
    Option:class{constructor(text,value){Object.assign(this,{text,value});}}, structuredClone,
    FormData:class { constructor(form){this.form=form;} *[Symbol.iterator](){for(const [key,value] of Object.entries(this.form.elements)) yield [key,value.value];} },
    location:{protocol:'https:',reload:()=>controls.reloads++}, localStorage:{getItem:()=>null,setItem(){}},crypto:{randomUUID},
    setTimeout:(fn,delay)=>{timers.set(++serial,{fn,delay});return serial;}, clearTimeout:id=>timers.delete(id),
    fetch:(endpoint,options)=>new Promise((resolve,reject)=>requests.push({endpoint,options,resolve,reject}))});
  vm.runInContext(source,context);
  const run=code=>vm.runInContext(code,context);
  context.setMetadata(structuredClone(metadata)); run('actionDepth=0');
  const respond=(request,data,status=200)=>request.resolve({ok:status===200,status,json:async()=>data});
  return {context,node,run,respond,requests,timers,document,events,controls};
}
function fillConnection(p) {
  const values={server:'synthetic.invalid',port:'2383',domain:'synthetic-domain',username:'synthetic-user',catalog:'Catalog',cube:'Cube',password:'synthetic-secret'};
  for(const [name,value] of Object.entries(values))p.node('connect-form').elements[name].value=value;
}
test('demo stays distinct from a verified cube; health checks do not overwrite report messages',async()=>{
  const p=panel({...live,demo:true});
  assert.match(p.node('connection-title').textContent,/Деморежим/);
  const message=p.node('status').textContent;
  p.context.startConnectionMonitor();
  p.respond(p.requests.at(-1),{state:'demo',identity:{demo:true}}); await flush();
  assert.match(p.node('connection-health').className,/neutral/);
  assert.equal(p.node('pane-shell').className,'theme-neutral');
  assert.equal(p.node('status').textContent,message);
  assert.ok([...p.timers.values()].some(t=>t.delay===20000));
});
test('metadata alone is not proof of a connection; the selected session must answer',async()=>{
  const p=panel();
  assert.match(p.node('connection-title').textContent,/Проверяем/);
  const check=p.context.checkConnection(true);
  assert.deepEqual(JSON.parse(p.requests.at(-1).options.body),{force:true});
  p.respond(p.requests.at(-1),{state:'connected',identity,age_seconds:2}); await check;
  assert.match(p.node('connection-health').className,/online/);
  assert.equal(p.node('pane-shell').className,'theme-online');
  assert.match(p.node('connection-title').textContent,/Подключено к кубу/);
  assert.match(p.node('connection-cube').textContent,/Cube.*synthetic.invalid/);
  assert.match(p.node('connection-detail').textContent,/Последний ответ/);
  p.controls.now+=46000; p.context.renderConnectionHealth();
  assert.match(p.node('connection-title').textContent,/требует проверки/);
  assert.doesNotMatch(p.node('connection-health').className,/online/);
});
test('a long report is busy, does not start overlapping probes, and preserves its result',async()=>{
  const p=panel(); p.run('connectionHealth.state="connected";connectionHealth.checkedAt=Date.now();state.result={saved:true}');
  const report=p.context.api('/api/query',{}), count=p.requests.length;
  assert.match(p.node('connection-title').textContent,/Запрос к кубу/);
  await p.context.checkConnection();
  assert.equal(p.requests.length,count);
  p.respond(p.requests.at(-1),{complete:true}); await report;
  assert.equal(p.run('state.result.saved'),true);
  const check=p.context.checkConnection();
  await p.context.checkConnection(); assert.equal(p.requests.length,count+1);
  p.respond(p.requests.at(-1),{state:'connected',identity,age_seconds:0}); await check;
  assert.match(p.node('connection-health').className,/online/);
});
test('busy service is not a lost connection and is checked again after 3 seconds',async()=>{
  const p=panel(); p.run('connectionHealth.started=true');
  const check=p.context.checkConnection(); p.respond(p.requests.at(-1),{state:'busy'}); await check;
  assert.match(p.node('connection-title').textContent,/Запрос к кубу/);
  assert.ok([...p.timers.values()].some(t=>t.delay===3000));
});
test('lost session is explicit and retains both the loaded data and layout',async()=>{
  const p=panel(); p.run('state.result={saved:true};state.spec.rows=["saved-row"]');
  const check=p.context.checkConnection();
  p.respond(p.requests.at(-1),{state:'disconnected',identity,age_seconds:120}); await check;
  assert.match(p.node('connection-health').className,/offline/);
  assert.equal(p.node('pane-shell').className,'theme-offline');
  assert.match(p.node('connection-title').textContent,/потеряно/);
  assert.equal(p.run('state.result.saved'),true); assert.equal(p.run('state.spec.rows[0]'),'saved-row');
  p.node('connection-open').onclick();
  assert.equal(p.node('connection').open,true); assert.equal(p.node('connect-form').elements.password.focused,true);
});
test('an old heartbeat cannot paint green after a query has reported a broken session',async()=>{
  const p=panel(), check=p.context.checkConnection(), old=p.requests.at(-1);
  const query=p.context.api('/api/query',{});
  p.respond(p.requests.at(-1),{code:'ssas_disconnected',error:'Подключись заново'},400);
  await assert.rejects(query,/Подключись заново/);
  p.respond(old,{state:'connected',identity,age_seconds:0}); await check;
  assert.match(p.node('connection-title').textContent,/потеряно/);
});
test('responses from an earlier session cannot replace a new demo or live session',async()=>{
  const p=panel(), check=p.context.checkConnection(), old=p.requests.at(-1);
  p.context.setMetadata({...live,demo:true});
  p.respond(old,{state:'connected',identity,age_seconds:0}); await check;
  assert.match(p.node('connection-title').textContent,/Деморежим/);
});
test('local server failure and a new server token have different recovery actions',async()=>{
  const p=panel(), check=p.context.checkConnection();
  p.requests.at(-1).reject(new TypeError('Failed to fetch')); await check;
  assert.match(p.node('connection-title').textContent,/Локальный сервер не отвечает/);
  const again=p.context.checkConnection(); p.respond(p.requests.at(-1),{},403); await again;
  assert.match(p.node('connection-title').textContent,/перезагрузить/);
  assert.equal(p.node('connection-check').textContent,'Обновить панель');
  await assert.rejects(p.context.api('/api/query',{}),/Обнови панель/);
  p.node('connection-check').onclick(); assert.equal(p.controls.reloads,1);
});
test('a different cube in another pane is not reported as this cube being connected',async()=>{
  const p=panel(), check=p.context.checkConnection();
  p.respond(p.requests.at(-1),{state:'connected',identity:{...identity,cube:'Other cube'},age_seconds:0}); await check;
  assert.match(p.node('connection-title').textContent,/изменено в другом окне/);
  await assert.rejects(p.context.api('/api/pivot',{}),/Обнови панель/);
});
test('resuming the pane checks an old green status; hidden panes do not probe',async()=>{
  const p=panel(); p.context.startConnectionMonitor();
  p.respond(p.requests.at(-1),{state:'connected',identity,age_seconds:0}); await flush();
  p.document.hidden=true;
  const count=p.requests.length; await p.context.checkConnection(); assert.equal(p.requests.length,count);
  p.controls.now+=60000; p.document.hidden=false; p.events.visibilitychange();
  assert.doesNotMatch(p.node('connection-health').className,/online/);
  assert.equal(p.requests.length,count+1);
  p.respond(p.requests.at(-1),{state:'disconnected',identity,age_seconds:60}); await flush();
  assert.match(p.node('connection-title').textContent,/потеряно/);
});
test('sign-in shows a connecting state and ignores a heartbeat from before sign-in',async()=>{
  const p=panel(), check=p.context.checkConnection(), old=p.requests.at(-1), form=p.node('connect-form');
  fillConnection(p);
  form.elements.password.value='synthetic-secret';
  form.onsubmit({preventDefault(){},currentTarget:form});
  assert.match(p.node('connection-title').textContent,/Подключаемся/);
  assert.equal(form.elements.password.value,'');
  const connect=p.requests.at(-1);
  p.respond(old,{state:'disconnected',identity,age_seconds:50}); await check;
  assert.match(p.node('connection-title').textContent,/Подключаемся/);
  p.respond(connect,live); await flush();
  assert.equal(p.run('connectionHealth.connecting'),false);
  assert.match(p.node('connection-title').textContent,/Проверяем/);
  assert.equal(p.run('JSON.stringify(connectionHealth).includes("synthetic-secret")'),false);
});

test('routine checks keep the verified palette; manual checks show progress',async()=>{
  const p=panel(), first=p.context.checkConnection();
  p.respond(p.requests.at(-1),{state:'connected',identity,age_seconds:0}); await first;
  const automatic=p.context.checkConnection();
  assert.equal(p.node('pane-shell').className,'theme-online');
  assert.match(p.node('connection-title').textContent,/Подключено/);
  p.respond(p.requests.at(-1),{state:'connected',identity,age_seconds:0}); await automatic;
  const manual=p.context.checkConnection(true);
  assert.equal(p.node('pane-shell').className,'theme-pending');
  p.respond(p.requests.at(-1),{state:'connected',identity,age_seconds:0}); await manual;
  assert.equal(p.node('pane-shell').className,'theme-online');
});

test('background probes keep demo blue and lost connections red until confirmed',async()=>{
  const p=panel({...live,demo:true}), demo=p.context.checkConnection();
  assert.equal(p.node('pane-shell').className,'theme-neutral');
  p.respond(p.requests.at(-1),{state:'demo',identity:{demo:true}}); await demo;
  p.context.setMetadata(live); p.context.connectionFailure('disconnected');
  const retry=p.context.checkConnection();
  assert.equal(p.node('pane-shell').className,'theme-offline');
  p.respond(p.requests.at(-1),{state:'disconnected',identity,age_seconds:120}); await retry;
  assert.equal(p.node('pane-shell').className,'theme-offline');
});

test('intentional disconnect preserves the layout, result and metadata and ignores old heartbeats',async()=>{
  const p=panel({...live,disconnect_available:true}),check=p.context.checkConnection(),old=p.requests.at(-1);
  p.run('state.result={saved:true};state.spec.rows=["saved-row"]');
  const disconnect=p.context.disconnectCube();
  assert.match(p.node('connection-title').textContent,/Отключаемся/);
  const request=p.requests.at(-1);assert.equal(request.endpoint,'/api/disconnect');
  p.respond(old,{state:'connected',identity,age_seconds:0});await check;
  p.respond(request,{...live,disconnect_available:true,connection_state:'idle'});await disconnect;
  assert.equal(p.node('pane-shell').className,'theme-idle');
  assert.match(p.node('connection-title').textContent,/Отключено от куба/);
  assert.equal(p.run('state.spec.rows[0]'),'saved-row');assert.equal(p.run('state.result.saved'),true);
  assert.equal(p.run('state.metadata.demo'),false);
  const count=p.requests.length;await assert.rejects(p.context.api('/api/query',{}),/Соединение закрыто/);
  assert.equal(p.requests.length,count);assert.equal(p.node('query').disabled,true);
});

test('manual disconnection in another pane is gray and never treated as demo or network loss',async()=>{
  const p=panel(),check=p.context.checkConnection();
  p.respond(p.requests.at(-1),{state:'idle',identity});await check;
  assert.equal(p.node('pane-shell').className,'theme-idle');
  assert.equal(p.node('connection-disconnect').disabled,true);
  const reloaded=panel({...live,connection_state:'idle',disconnect_available:true});
  assert.equal(reloaded.node('pane-shell').className,'theme-idle');
});

test('an in-flight query cannot be disconnected and an older server gives an explicit restart message',async()=>{
  const p=panel({...live,disconnect_available:true});p.run('connectionHealth.requests=1');
  await assert.rejects(p.context.disconnectCube(),/Дождись завершения/);
  const old=panel();await assert.rejects(old.context.disconnectCube(),/0.1.12/);
});

test('reconnecting to the same cube preserves selected fields while switching cubes resets them',()=>{
  const metadata={...live,fields:[{id:'a',kind:'hierarchy',caption:'A',level:'a'}]};
  const p=panel(metadata);p.run('state.spec.rows=["a"];state.spec.measures=[]');
  p.context.setMetadata(metadata,true);assert.equal(p.run('state.spec.rows[0]'),'a');
  p.context.setMetadata({...metadata,cube:'Other'},true);assert.equal(p.run('state.spec.rows.length'),0);
});

const fieldsWithFormerDefaults = {...live, fields:[
  {id:'amount',kind:'measure',caption:'Amount',group:'Measures'},
  {id:'month',kind:'hierarchy',caption:'Месяц',group:'Периоды',level:'month-level'},
  {id:'year',kind:'hierarchy',caption:'Год',group:'Периоды',dimension:'[Периоды]',level:'year-level'}
], years:[{id:'year-2026',caption:'2026'}]};
const blankLayout={rows:[],columns:[],measures:[],year:'',levels:{},filters:[],valueFilters:[]};
const unconfigured={demo:false,catalog:'',cube:'',fields:[],years:[],connection_state:'unconfigured',disconnect_available:true};
test('unconfigured pane shows sign-in and hides cube fields, layout and report controls',()=>{
  const p=panel(unconfigured);p.run('state.excel=true;updatePivotButtons()');
  assert.equal(p.node('connection').open,true);
  assert.equal(p.node('mode').textContent,'Нет подключения');
  assert.equal(p.node('connection-title').textContent,'Куб не подключён');
  assert.equal(p.node('pane-shell').className,'theme-idle');
  assert.equal(p.node('connection-cube').textContent,'');
  assert.equal(p.node('field-list').children.length,0);
  for(const id of ['fields-panel','report-layout','report-actions','report-hint','preview','mdx-details','pivot-context'])assert.equal(p.node(id).hidden,true);
  assert.equal(p.node('connection-disconnect').disabled,true);
  assert.equal(p.node('refresh').disabled,true);
});
test('initial connection check confirms no cube without reporting demo or network failure',async()=>{
  const p=panel(unconfigured),check=p.context.checkConnection();
  p.respond(p.requests.at(-1),{state:'unconfigured',identity:{unconfigured:true}});await check;
  assert.equal(p.node('connection-title').textContent,'Куб не подключён');
  assert.equal(p.node('pane-shell').className,'theme-idle');
});
test('unconfigured report and filter requests are blocked before any network call',async()=>{
  const p=panel(unconfigured),before=p.requests.length;
  for(const endpoint of ['/api/query','/api/pivot','/api/members'])await assert.rejects(p.context.api(endpoint,{}),/Куб не подключён/);
  assert.equal(p.requests.length,before);
});
test('successful real connection reveals real fields with an empty report layout',()=>{
  const p=panel(unconfigured);
  p.context.setMetadata(fieldsWithFormerDefaults,true);
  for(const id of ['fields-panel','report-layout','report-actions','report-hint','preview','mdx-details'])assert.equal(p.node(id).hidden,false);
  assert.equal(p.node('mode').textContent,'SSAS');
  assert.ok(p.node('field-list').children.length>0);
  assert.deepEqual(JSON.parse(p.run('JSON.stringify(state.spec)')),blankLayout);
});
test('first sign-in failure keeps the connection form and does not load demo fields',async()=>{
  const p=panel(unconfigured);
  fillConnection(p);
  p.context.location={protocol:'https:'};
  p.node('connect-form').onsubmit({preventDefault(){},currentTarget:p.node('connect-form')});
  const request=p.requests.at(-1);assert.equal(request.endpoint,'/api/connect');
  p.respond(request,{error:'Synthetic sign-in failure'},400);await flush();
  assert.equal(p.node('connection').open,true);
  assert.equal(p.node('fields-panel').hidden,true);
  assert.equal(p.node('connection-title').textContent,'Куб не подключён');
  assert.equal(p.node('connect-form').elements.password.value,'');
  assert.match(p.node('status').textContent,/Synthetic sign-in failure/);
});
test('public pane has no demo control and starts with report sections hidden',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../src/mac_ssas/web/index.html'),'utf8');
  assert.doesNotMatch(html,/id="demo"/);
  assert.match(html,/<section id="fields-panel"[^>]*hidden/);
  assert.match(html,/<section id="report-layout"[^>]*hidden/);
  assert.match(html,/<details id="connection" open>/);
});
test('first demo and live connections leave every report area empty, including implicit year filters',()=>{
  for(const demo of [true,false]) {
    const p=panel({...fieldsWithFormerDefaults,demo});
    assert.deepEqual(JSON.parse(p.run('JSON.stringify(state.spec)')),blankLayout);
    for(const id of ['query','insert','pivot'])assert.equal(p.node(id).disabled,true);
    assert.equal(p.run('state.result'),null);
  }
});
test('opening a demo pane does not execute a report before the user chooses fields',async()=>{
  const p=panel({...fieldsWithFormerDefaults,demo:true});
  const startup=p.requests.find(request=>request.endpoint==='/api/metadata');
  p.respond(startup,{...fieldsWithFormerDefaults,demo:true});await flush();
  assert.equal(p.requests.some(request=>['/api/query','/api/pivot','/api/members'].includes(request.endpoint)),false);
  assert.deepEqual(JSON.parse(p.run('JSON.stringify(state.spec)')),blankLayout);
  assert.doesNotMatch(p.node('status').textContent,/Добавь поле/);
});
test('reconnection keeps a chosen layout while a different cube starts from a blank layout',()=>{
  const p=panel(fieldsWithFormerDefaults);
  p.run('state.spec.rows=["month"];state.spec.measures=["amount"];state.spec.filters=[{field:"year",level:"year-level",members:[{id:"year-2026",caption:"2026"}]}]');
  const chosen=JSON.parse(p.run('JSON.stringify(state.spec)'));
  p.context.setMetadata(fieldsWithFormerDefaults,true);
  assert.deepEqual(JSON.parse(p.run('JSON.stringify(state.spec)')),chosen);
  p.context.setMetadata({...fieldsWithFormerDefaults,cube:'Other cube'},true);
  assert.deepEqual(JSON.parse(p.run('JSON.stringify(state.spec)')),blankLayout);
  assert.equal(p.node('query').disabled,true);
});
