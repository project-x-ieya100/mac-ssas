const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = ['pivot.js', 'connection.js', 'app.js'].map(file => fs.readFileSync(path.join(__dirname, '../src/mac_ssas/web', file), 'utf8')).join('\n');
function panel() {
  class Node {
    constructor(tag) { this.tag = tag; this.value = ''; this.children = []; this.attributes = {}; this.classList = {toggle() {}}; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute(name, value) { this.attributes[name] = value; }
    get options() { return this.children; }
    showModal() { this.open = true; }
    close() { this.open = false; }
  }
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  node('connect-form').elements = Object.fromEntries(['server', 'port', 'domain', 'username', 'catalog', 'cube', 'password'].map(n => [n, {value: ''}]));
  const requests = [];
  const context = vm.createContext({document: {getElementById: node, querySelector: () => ({content: 'test'}), querySelectorAll: () => [], createElement: tag => new Node(tag)},
    Option: class {constructor(text, value) {this.text = text; this.value = value;}}, structuredClone, setTimeout, clearTimeout,
    localStorage: {getItem: () => null}, fetch: (endpoint, options) => new Promise(resolve => requests.push({endpoint, options, resolve}))});
  vm.runInContext(source, context);
  const fields = [1, 2, 3, 4, 5].map(i => ({id: 'm' + i, kind: 'measure', caption: 'Мера ' + i, group: 'Показатели'}));
  fields.push({id: 'year', kind: 'hierarchy', dimension: '[Периоды]', caption: 'Год', group: 'Периоды', level: 'year-level'});
  for (let i = 1; i <= 5; i++) fields.push({id: 'r' + i, kind: 'hierarchy', caption: 'Поле ' + i, group: 'Поля', level: 'l' + i});
  context.setMetadata({fields, years: [{id: 'year2026', caption: '2026'}], cube: 'Test', catalog: 'Test', demo: false, dimension_lists:true});
  const run = code => vm.runInContext(code, context);
  const snapshot = () => JSON.parse(run('JSON.stringify(state.spec)'));
  const resolve = (request, data) => request.resolve({ok: true, json: async () => data});
  return {context, node, run, snapshot, requests, resolve};
}

test('legacy saved year becomes an ordinary filter and explicit selection wins', () => {
  const p = panel();
  const migrated = JSON.parse(p.run(`JSON.stringify(migrateSpec({rows:['r1'],columns:[],measures:['m1'],year:'year2026'}))`));
  assert.equal(migrated.year, ''); assert.equal(migrated.filters[0].members[0].caption, '2026');
  assert.deepEqual(p.snapshot().filters, []);
  assert.equal(p.run(`migrateSpec({year:'year2026',filters:[{field:'year',members:[]}]}).filters.length`), 1);
});

test('unlimited roles and a filter on a visible field preserve each other', () => {
  const p = panel();
  for (let i = 1; i <= 5; i++) { p.context.place('r' + i, 'rows'); p.context.place('m' + i, 'measures'); }
  assert.equal(p.snapshot().rows.length, 5); assert.equal(p.snapshot().measures.length, 5);
  p.context.place('r1', 'filters'); p.context.place('r1', 'filters');
  assert.equal(p.snapshot().rows[0], 'r1'); assert.equal(p.snapshot().filters.filter(f => f.field === 'r1').length, 1);
  p.context.place('r1', 'columns'); assert.equal(p.snapshot().columns[0], 'r1'); assert.equal(p.snapshot().filters.at(-1).field, 'r1');
});

test('numeric input accepts comma and spaces, rejects blank and expressions', () => {
  const p = panel(); p.context.place('r1', 'rows'); p.context.place('m2', 'filters');
  p.run(`state.spec.valueFilters[0].value = '100 000,50'`);
  assert.equal(p.context.preparedSpec().valueFilters[0].value, '100000.50');
  for (const value of ['', '1 || true', 'Infinity', '1e500']) {
    p.run(`state.spec.valueFilters[0].value = ${JSON.stringify(value)}`);
    assert.throws(() => p.context.preparedSpec(), /Введи число/);
  }
  p.run(`state.spec.valueFilters[0].value = '0'; state.spec.rows = []`);
  assert.throws(() => p.context.preparedSpec(), /Строки/);
});

test('selection persists across search pages; cancelling does not change the filter', async () => {
  const p = panel(); p.context.place('r1', 'filters'); p.run('openMemberPicker(state.spec.filters.at(-1))');
  let request = p.requests.at(-1);
  p.resolve(request, {members: [{id: 'a', caption: 'A'}, {id: 'b', caption: 'B'}], next_offset: 2, has_more: true});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.node('member-list').children[0].children[0].checked, false);
  const checkbox = p.node('member-list').children[0].children[0]; checkbox.checked = true; checkbox.onchange();
  p.node('member-search').value = 'B'; const load = p.context.loadMembers(); request = p.requests.at(-1);
  p.resolve(request, {members: [{id: 'b', caption: 'B'}], next_offset: 1, has_more: false}); await load;
  const second = p.node('member-list').children[0].children[0]; second.checked = true; second.onchange();
  p.context.applyMemberPicker();
  assert.deepEqual(p.snapshot().filters.at(-1).members.map(m => m.id), ['a', 'b']);
  p.run('openMemberPicker(state.spec.filters.at(-1)); picker.selected.clear(); picker.all = true');
  p.context.closeMemberPicker(); assert.equal(p.snapshot().filters.at(-1).members.length, 2);
});

test('empty selection cannot be applied; All resets only that field', () => {
  const p = panel();
  p.context.place('year', 'filters');
  p.run('state.spec.filters[0].members=[{id:"year2026",caption:"2026"}]');
  p.context.place('r1', 'filters'); p.run('openMemberPicker(state.spec.filters.at(-1))');
  p.node('member-reset').onclick(); assert.equal(p.node('member-apply').disabled, true);
  p.context.applyMemberPicker(); assert.equal(p.node('member-dialog').open, true);
  p.node('member-all').onclick(); assert.equal(p.node('member-apply').disabled, false);
  p.context.applyMemberPicker(); assert.equal(p.node('member-dialog').open, false);
  assert.equal(p.snapshot().filters[0].members[0].caption, '2026');
  assert.equal(p.snapshot().filters.at(-1).members.length, 0);
});

test('out of order results and responses after closing cannot replace current search', async () => {
  const p = panel(); p.context.place('r1', 'filters'); p.run('openMemberPicker(state.spec.filters.at(-1))');
  const old = p.requests.at(-1); p.node('member-search').value = 'new'; const load = p.context.loadMembers(); const fresh = p.requests.at(-1);
  p.resolve(fresh, {members: [{id: 'new', caption: 'New'}], next_offset: 1, has_more: false}); await load;
  p.resolve(old, {members: [{id: 'old', caption: 'Old'}], next_offset: 1, has_more: false});
  await new Promise(resolve => setImmediate(resolve)); assert.equal(p.node('member-list').children[0].children[1].textContent, 'New');
  const later = p.context.loadMembers(); const request = p.requests.at(-1); p.context.closeMemberPicker();
  p.resolve(request, {members: [{id: 'late', caption: 'Late'}], next_offset: 1, has_more: false}); await later;
  assert.equal(p.node('member-dialog').open, false);
});

test('old server with complete results cannot silently ignore new filters', async () => {
  const p = panel(); p.context.place('m1', 'measures');
  const query = p.context.query(); const request = p.requests.at(-1);
  p.resolve(request, {complete: true}); await assert.rejects(query, /перезапусти локальный сервер/);
  assert.equal(p.run('state.result'), null);
});

test('rows or columns enable reports without Values; only a completely empty layout is disabled', async () => {
  const p = panel();
  p.run('state.spec.measures = []; changed()');
  for (const id of ['query', 'insert', 'pivot']) {
    assert.equal(p.node(id).disabled, true);
    assert.match(p.node(id).title, /Добавь поле в Строки или Столбцы/);
  }
  assert.notEqual(p.node('refresh').disabled, true);
  p.context.place('r1', 'filters');
  assert.match(p.node('status').textContent, /Фильтр добавлен/);
  await p.context.action(async () => {});
  assert.equal(p.node('query').disabled, true);
  p.context.place('r1', 'rows');
  for (const id of ['query', 'insert', 'pivot']) assert.equal(p.node(id).disabled, false);
  await p.context.action(async () => {});
  assert.equal(p.node('query').disabled, false);
  assert.equal(p.snapshot().measures.length, 0);
});

test('dimension-only query sends no selected measure and shows only field labels', async () => {
  const p = panel(); p.context.place('r1', 'rows'); p.run('state.spec.measures = []; changed()');
  const pending = p.context.query(), request = p.requests.at(-1);
  const spec = JSON.parse(request.options.body);
  assert.deepEqual(spec.measures, []);
  p.resolve(request, {complete:true, spec_version:2, dimensions_only:true, spec, cube:'Test', demo:false,
    mdx:'SELECT synthetic', matrix:{columns:['Поле 1'],rows:[['A'],['B']]}, table:{columns:['Поле 1'],rows:[['A'],['B']]}});
  await pending;
  assert.equal(p.node('result').children.length, 3);
  assert.equal(p.snapshot().measures.length, 0);
});

test('a server without list support gives an explicit update message before a query is sent', async () => {
  const p = panel(); p.context.place('r1', 'rows'); p.run('state.spec.measures = []; state.metadata.dimension_lists = false');
  const before = p.requests.length;
  await assert.rejects(p.context.query(), /Для списка без мер.*0.1.6/);
  assert.equal(p.requests.length, before);
});
