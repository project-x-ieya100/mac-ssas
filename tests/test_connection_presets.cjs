const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');

const source = ['pivot.js', 'connection.js', 'app.js'].map(file => fs.readFileSync(path.join(__dirname, '../src/mac_ssas/web', file), 'utf8')).join('\n');
const key = 'macSSAS.connectionPresets.v1';
const fields = ['server', 'port', 'domain', 'username', 'catalog', 'cube'];

function panel(storage = new Map(), blocked = false) {
  const nodes = new Map(), requests = [];
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {value: '', textContent: '', disabled: false,
      classList: {toggle() {}}, replaceChildren(...children) { this.children = children; },
      append(...children) { (this.children ||= []).push(...children); }, setAttribute() {}, focus() {this.focused=true;}});
    return nodes.get(id);
  };
  node('connect-form').elements = Object.fromEntries([...fields, 'password'].map(name => [name, {value: name === 'port' ? '2383' : ''}]));
  const context = vm.createContext({
    document: {getElementById: node, querySelector: () => ({content: 'synthetic-token'}), querySelectorAll: () => [], createElement:()=>node(`element-${nodes.size}`)},
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    crypto: {randomUUID},
    structuredClone, AbortController,
    setTimeout:()=>0, clearTimeout(){}, window:{addEventListener(){}}, location:{protocol:'https:'},
    FormData:class {constructor(form){this.form=form;} *[Symbol.iterator](){for(const [name,field] of Object.entries(this.form.elements)) yield [name,field.value];}},
    localStorage: {getItem: name => storage.get(name) ?? null, setItem: (name, value) => {
      if (blocked) throw new Error('Storage unavailable');
      storage.set(name, value);
    }},
    // Startup metadata stays pending; these tests never make a network request.
    fetch: (endpoint, options) => new Promise(resolve => requests.push({endpoint, options, resolve})),
  });
  vm.runInContext(source, context);
  vm.runInContext('actionDepth=0;updatePresetButtons()',context);
  const respond=(request,data,status=200)=>request.resolve({ok:status===200,status,json:async()=>data});
  const submit=()=>node('connect-form').onsubmit({preventDefault(){},currentTarget:node('connect-form')});
  const run=code=>vm.runInContext(code,context);
  return {context, node, form: node('connect-form').elements, storage, requests, respond, submit, run};
}

function fill(view, name = 'Synthetic connection', server = 'synthetic.invalid') {
  view.node('preset-name').value = name;
  Object.assign(view.form.server, {value: server});
  for (const field of ['domain', 'username', 'catalog', 'cube']) view.form[field].value = `synthetic-${field}`;
  view.form.port.value = '2383';
}

test('save and reload restore connection fields, never the password', () => {
  const view = panel(); fill(view); view.form.password.value = 'synthetic-password';
  view.context.savePreset();
  const raw = view.storage.get(key), saved = JSON.parse(raw);
  assert.equal(saved.profiles.length, 1);
  assert.deepEqual(Object.keys(saved.profiles[0].settings).sort(), [...fields].sort());
  assert.ok(!raw.includes('synthetic-password'));
  assert.ok(!raw.includes('"password"'));
  const reopened = panel(view.storage);
  for (const field of fields) assert.equal(reopened.form[field].value, view.form[field].value);
  assert.equal(reopened.form.password.value, '');
  assert.equal(reopened.node('connection-preset').value, saved.selected);
});

test('switching connections clears password and remembers the last selection', () => {
  const view = panel(); fill(view, 'First', 'first.invalid'); view.context.savePreset();
  const first = JSON.parse(view.storage.get(key)).selected;
  view.node('connection-preset').value = ''; view.context.selectPreset();
  fill(view, 'Second', 'second.invalid'); view.context.savePreset();
  view.form.password.value = 'synthetic-password';
  view.node('connection-preset').value = first; view.context.selectPreset();
  assert.equal(view.form.server.value, 'first.invalid');
  assert.equal(view.form.password.value, '');
  assert.equal(panel(view.storage).form.server.value, 'first.invalid');
  assert.equal(JSON.parse(view.storage.get(key)).profiles.length, 2);
});

test('saving an edited preset updates it; deleting the last preset resets the form', () => {
  const view = panel(); fill(view); view.context.savePreset();
  const originalId = JSON.parse(view.storage.get(key)).selected;
  view.context.editPreset();
  fill(view, 'Renamed', 'updated.invalid'); view.context.savePreset();
  const saved = JSON.parse(view.storage.get(key));
  assert.equal(saved.profiles.length, 1);
  assert.equal(saved.selected, originalId);
  assert.equal(panel(view.storage).form.server.value, 'updated.invalid');
  view.context.deletePreset();
  assert.equal(JSON.parse(view.storage.get(key)).profiles.length, 0);
  assert.equal(view.form.server.value, '');
  assert.equal(view.form.port.value, '2383');
  assert.equal(view.node('preset-delete').disabled, true);
});

const connected={demo:false,catalog:'synthetic-catalog',cube:'synthetic-cube',connection:{server:'synthetic.invalid',port:2383},fields:[],years:[]};
async function successfulConnect(view) {
  view.form.password.value='synthetic-secret';
  const task=view.submit(), request=view.requests.at(-1);
  assert.equal(request.endpoint,'/api/connect');
  view.respond(request,structuredClone(connected)); await task;
}

test('successful sign-in creates an unnamed preset automatically without its password',async()=>{
  const view=panel();fill(view,'');
  view.form.password.value='synthetic-secret';
  const task=view.submit();
  assert.equal(view.storage.has(key),false);
  assert.equal(view.form.server.disabled,true);
  assert.equal(view.node('connection-preset').disabled,true);
  view.respond(view.requests.at(-1),structuredClone(connected));await task;
  const raw=view.storage.get(key),saved=JSON.parse(raw);
  assert.equal(saved.profiles.length,1);
  assert.equal(saved.profiles[0].name,'synthetic-cube · synthetic.invalid');
  assert.deepEqual(Object.keys(saved.profiles[0].settings).sort(),[...fields].sort());
  assert.ok(!raw.includes('synthetic-secret')&&!raw.includes('"password"'));
  assert.equal(view.form.password.value,'');
  assert.equal(view.form.server.readOnly,true);
  assert.equal(view.node('preset-edit').disabled,false);
  assert.equal(view.node('connection').open,false);
  assert.equal(panel(view.storage).node('preset-name').value,saved.profiles[0].name);
});

test('reconnecting and using a blank new draft for the same settings reuse one preset',async()=>{
  const view=panel();fill(view,'My connection');await successfulConnect(view);
  const id=JSON.parse(view.storage.get(key)).selected;
  await successfulConnect(view);
  view.context.newPreset();fill(view,'');await successfulConnect(view);
  const saved=JSON.parse(view.storage.get(key));
  assert.equal(saved.profiles.length,1);assert.equal(saved.selected,id);
  assert.equal(saved.profiles[0].name,'My connection');
});

test('different logins get distinct automatic names and explicit names remain unchanged',async()=>{
  const view=panel();fill(view,'');await successfulConnect(view);
  for(const username of ['second-user','third-user']) {
    view.context.newPreset();fill(view,'');view.form.username.value=username;
    await successfulConnect(view);
  }
  assert.deepEqual(JSON.parse(view.storage.get(key)).profiles.map(p=>p.name),[
    'synthetic-cube · synthetic.invalid','synthetic-cube · synthetic.invalid (2)','synthetic-cube · synthetic.invalid (3)']);
  view.context.newPreset();fill(view,'My own name','other.invalid');await successfulConnect(view);
  assert.equal(JSON.parse(view.storage.get(key)).profiles.at(-1).name,'My own name');
});

test('automatic names stay within the persisted limit when a long name needs a suffix',async()=>{
  const view=panel();
  for(const username of ['one','two']) {
    view.context.newPreset();fill(view,'');view.form.username.value=username;
    view.form.cube.value='Очень длинное название куба '.repeat(8);
    await successfulConnect(view);
  }
  const saved=JSON.parse(view.storage.get(key));
  assert.ok(saved.profiles.every(p=>p.name.length<=80));
  assert.match(saved.profiles[1].name,/ \(2\)$/);
  assert.equal(JSON.parse(panel(view.storage).storage.get(key)).profiles.length,2);
  assert.equal(panel(view.storage).node('connection-preset').children.length,3);
});

test('edit and cancel restore the saved fields without changing the stored profile',()=>{
  const view=panel();fill(view,'Original');view.context.savePreset();
  const previous=view.storage.get(key);
  assert.equal(view.form.server.readOnly,true);
  view.context.editPreset();
  assert.equal(view.form.server.readOnly,false);assert.equal(view.node('preset-cancel').hidden,false);
  assert.equal(view.node('preset-save').textContent,'Сохранить изменения');
  fill(view,'Wrong edit','wrong.invalid');view.form.password.value='synthetic-secret';view.context.cancelPresetEdit();
  assert.equal(view.storage.get(key),previous);assert.equal(view.form.server.value,'synthetic.invalid');
  assert.equal(view.node('preset-name').value,'Original');assert.equal(view.form.password.value,'');
  assert.equal(view.form.server.readOnly,true);
});

test('successful sign-in saves the edited preset under the same ID using the submitted snapshot',async()=>{
  const view=panel();fill(view,'Original');view.context.savePreset();
  const id=JSON.parse(view.storage.get(key)).selected;
  view.context.editPreset();fill(view,'Fixed','fixed.invalid');view.form.password.value='synthetic-secret';
  const task=view.submit(),request=view.requests.at(-1);
  assert.equal(JSON.parse(request.options.body).server,'fixed.invalid');
  view.form.server.value='changed-after-submit.invalid';view.node('preset-name').value='Later edit';
  assert.equal(view.submit(),undefined);assert.equal(view.requests.at(-1),request);
  view.respond(request,structuredClone(connected));await task;
  const saved=JSON.parse(view.storage.get(key));
  assert.equal(saved.profiles.length,1);assert.equal(saved.selected,id);
  assert.equal(saved.profiles[0].name,'Fixed');assert.equal(saved.profiles[0].settings.server,'fixed.invalid');
  assert.equal(view.form.server.value,'fixed.invalid');
});

test('failed sign-in does not create a preset or overwrite an edited one',async()=>{
  const view=panel();fill(view,'');view.form.password.value='synthetic-secret';
  const first=view.submit();view.respond(view.requests.at(-1),{error:'Synthetic sign-in failure'},400);await first;
  assert.equal(view.storage.has(key),false);
  fill(view,'Saved');view.context.savePreset();const previous=view.storage.get(key);
  view.context.editPreset();fill(view,'Changed','wrong.invalid');view.form.password.value='synthetic-secret';
  const second=view.submit();view.respond(view.requests.at(-1),{error:'Synthetic sign-in failure'},400);await second;
  assert.equal(view.storage.get(key),previous);assert.equal(view.form.server.value,'wrong.invalid');
  assert.equal(view.form.server.readOnly,false);assert.equal(view.form.password.value,'');
  assert.match(view.node('status').textContent,/Synthetic sign-in failure/);
});

test('a storage failure after sign-in reports unsaved parameters while keeping the connected metadata',async()=>{
  const view=panel(new Map(),true);fill(view,'');await successfulConnect(view);
  assert.equal(view.run('state.metadata.cube'),'synthetic-cube');
  assert.match(view.node('status').textContent,/Подключено.*пресет не удалось сохранить/);
  assert.equal(view.storage.has(key),false);assert.equal(view.node('connection').open,true);
  assert.equal(view.form.server.value,'synthetic.invalid');assert.equal(view.form.password.value,'');
});

test('a conflicting explicit name is explained before sign-in and never overwrites another preset',()=>{
  const view=panel();fill(view,'Same name');view.context.savePreset();
  view.context.newPreset();fill(view,'same NAME','other.invalid');view.form.password.value='synthetic-secret';
  const count=view.requests.length,previous=view.storage.get(key);
  view.submit();assert.equal(view.requests.length,count);assert.equal(view.storage.get(key),previous);
  assert.match(view.node('preset-status').textContent,/уже есть/);
});

test('invalid settings and duplicate names cannot overwrite saved presets', () => {
  const view = panel(); fill(view); view.form.port.value = '70000'; view.context.savePreset();
  assert.equal(view.storage.has(key), false);
  assert.match(view.node('preset-status').textContent, /65535/);
  view.form.port.value = '2383'; view.context.savePreset();
  const original = view.storage.get(key);
  view.node('connection-preset').value = ''; view.context.selectPreset();
  const beforeDuplicate = view.storage.get(key);
  fill(view); view.context.savePreset();
  assert.equal(view.storage.get(key), beforeDuplicate);
  assert.match(view.node('preset-status').textContent, /уже есть/);
  assert.equal(JSON.parse(original).profiles.length, 1);
});

test('corrupt or blocked storage leaves the panel usable and reports the problem', () => {
  const broken = panel(new Map([[key, '{invalid json']]));
  assert.match(broken.node('preset-status').textContent, /Не удалось прочитать/);
  fill(broken); broken.context.savePreset();
  assert.equal(JSON.parse(broken.storage.get(key)).profiles.length, 1);
  const blocked = panel(new Map(), true); fill(blocked); blocked.context.savePreset();
  assert.match(blocked.node('preset-status').textContent, /Не удалось сохранить/);
  assert.equal(blocked.storage.has(key), false);
});

test('unrecognized stored fields are discarded on the next save', () => {
  const storage = new Map([[key, JSON.stringify({version: 1, selected: 'synthetic-id', profiles: [{
    id: 'synthetic-id', name: 'Synthetic', settings: {
      server: 'synthetic.invalid', port: '2383', domain: 'synthetic-domain', username: 'synthetic-user',
      catalog: 'synthetic-catalog', cube: 'synthetic-cube', password: 'synthetic-password', token: 'synthetic-token',
    }, password: 'synthetic-password'}]})]]);
  const view = panel(storage); view.context.savePreset();
  assert.ok(!storage.get(key).includes('synthetic-password'));
  assert.ok(!storage.get(key).includes('synthetic-token'));
});
