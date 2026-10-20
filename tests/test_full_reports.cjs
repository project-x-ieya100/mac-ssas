const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');

const source = ['pivot.js', 'connection.js', 'app.js'].map(file => fs.readFileSync(path.join(__dirname, '../src/mac_ssas/web', file), 'utf8')).join('\n');
function report(complete = true) {
  const rows = Array.from({length: 250}, (_, i) => [`Synthetic ${i}`, i]);
  return {complete, spec_version: 2, demo: false, cube: 'Synthetic', filters: {year: '2026'}, filter_summary: 'Год: 2026', mdx: 'SELECT synthetic',
    spec: {rows: ['r'], columns: [], measures: ['m'], year: 'y'},
    matrix: {columns: ['Месяц', 'Сумма'], rows}, table: {columns: ['Месяц', 'Сумма'], rows}};
}
function panel(result, pivotSource = null) {
  class Node {
    constructor() { this.value = ''; this.children = []; this.classList = {toggle() {}}; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute() {}
  }
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  node('connect-form').elements = Object.fromEntries(['server', 'port', 'domain', 'username', 'catalog', 'cube', 'password'].map(name => [name, {value: ''}]));
  const sheets = [];
  function sheet() {
    const value = {id: `sheet-${sheets.length}`, ranges: [], load() {}, activate() {},
      getRange() { return {format: {fill: {}}, load() {}}; },
      getRangeByIndexes(row, col, rows, columns) {
        const range = {row, col, rows, columns, address: 'Synthetic!A6:B256', load() {}, format: {fill: {}, autofitColumns() {}}};
        this.ranges.push(range); return range;
      },
      tables: {add() { return {}; }}, pivotTables: {add(name, source, destination) {
        const pivot = {destination, rows: [], columns: [], filters: [], measures: [],
          hierarchies: {getItem(caption) { return caption; }}};
        for (const [property, target] of [['rowHierarchies','rows'], ['columnHierarchies','columns'], ['filterHierarchies','filters'], ['dataHierarchies','measures']]) pivot[property] = {add(value) { pivot[target].push(value); }};
        value.pivot = pivot; return pivot;
      }},
    };
    sheets.push(value); return value;
  }
  const context = vm.createContext({
    document: {getElementById: node, querySelector: () => ({content: 'synthetic-token'}), querySelectorAll: () => [], createElement: () => new Node()},
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    crypto: {randomUUID}, structuredClone,
    localStorage: {getItem: () => null, setItem() {}},
    fetch: endpoint => ['/api/query', '/api/pivot'].includes(endpoint) ? Promise.resolve({ok: true, json: async () => endpoint === '/api/query' ? result : pivotSource || {...result, pivot_version: 1, pivot_fields: [{id:'r',role:'rows'}, {id:'m',role:'measures'}]}}) : new Promise(() => {}),
    Excel: {run: async callback => callback({sync: async () => {}, workbook: {
      worksheets: {add: sheet}, settings: {add() {}},
    }})},
  });
  vm.runInContext(source, context);
  context.setMetadata({demo: false, cube: 'Synthetic', catalog: 'Synthetic', connection:{server:'synthetic.invalid',port:2383}, dimension_lists:true, years: [{id: 'y', caption: '2026'}], fields: [
    {id: 'm', kind: 'measure', caption: 'Сумма', group: 'Показатели'},
    {id: 'r', kind: 'hierarchy', caption: 'Месяц', group: 'Периоды', dimension: 'Synthetic', level: 'Synthetic'},
  ]});
  // These export scenarios start after the user has explicitly selected fields.
  context.place('r', 'rows'); context.place('m', 'measures');
  vm.runInContext('state.excel = true', context);
  // Persistence and updates have their own stateful workbook tests.
  context.savePivotRecord = async () => {};
  context.Office = {context: {requirements: {isSetSupported: () => true}}};
  return {context, node, sheets};
}

test('preview shows 100 of 250 rows while query retains the full result', async () => {
  const result = report(), view = panel(result);
  const queried = await view.context.query();
  assert.equal(queried.matrix.rows.length, 250);
  assert.equal(view.node('result').children.length, 101);
  assert.equal(view.node('count').textContent, 'Показано 100 из 250 строк');
  assert.equal(queried.matrix.rows.at(-1)[1], 249);
});

test('report and pivot source write all 250 rows, independently of preview length', async () => {
  const normal = panel(report()); await normal.context.writeReport(false);
  const reportRange = normal.sheets[0].ranges.find(range => range.row === 5 && range.values);
  assert.equal(reportRange.values.length, 251);
  assert.equal(reportRange.values.at(-1)[1], 249);
  const pivot = panel(report()); await pivot.context.createPivot();
  const sourceRange = pivot.sheets[0].ranges.find(range => range.row === 0 && range.values);
  assert.equal(sourceRange.values.length, 251);
  assert.equal(sourceRange.values.at(-1)[1], 249);
});

test('an older server cannot produce a silently incomplete report or new worksheet', async () => {
  const result = report(); delete result.complete;
  const view = panel(result);
  await assert.rejects(view.context.writeReport(false), /перезапусти локальный сервер/);
  assert.equal(view.sheets.length, 0);
  assert.equal(view.node('result').children.length, 0);
});

test('worksheet capacity errors are explicit and do not truncate results', () => {
  const view = panel(report());
  const result = report(); result.matrix.rows = {length: 1048570};
  view.context.validateReportSize(result);
  result.matrix.rows.length++;
  assert.throws(() => view.context.validateReportSize(result), /превышает размер листа Excel/);
  result.matrix.rows = [];
  result.matrix.columns = {length: 16385};
  assert.throws(() => view.context.validateReportSize(result), /превышает размер листа Excel/);
  assert.equal(result.matrix.columns.length, 16385);
});

test('pivot includes filter columns from its detailed source and adds native report filters', async () => {
  const preview = report();
  const pivotSource = {...preview, pivot_version: 1,
    pivot_fields: [{id:'r',role:'rows'}, {id:'code',role:'filters'}, {id:'year',role:'filters'}, {id:'c',role:'columns'}, {id:'m',role:'measures'}],
    table: {columns: ['Месяц','Код услуги','Год','Агентство','Сумма'], rows: [['Январь','101','2026','A',20], ['Январь','102-1','2026','A',30]]}};
  const view = panel(preview, pivotSource); await view.context.createPivot();
  const pivot = view.sheets[1].pivot;
  assert.deepEqual(pivot.rows, ['Месяц']); assert.deepEqual(pivot.filters, ['Код услуги','Год']);
  assert.deepEqual(pivot.columns, ['Агентство']); assert.deepEqual(pivot.measures, ['Сумма']);
  assert.equal(pivot.destination, 'A9');
  const source = view.sheets[0].ranges.find(r => r.values);
  assert.deepEqual(source.values[0], pivotSource.table.columns);
  assert.deepEqual(JSON.parse(JSON.stringify(source.values.slice(1))), pivotSource.table.rows);
  assert.equal(view.node('result').children.length, 101); // Preview still uses the original report grain.
});

test('older pivot source cannot silently omit filter fields or create partial worksheets', async () => {
  const view = panel(report(), {...report(), pivot_fields: []});
  await assert.rejects(view.context.createPivot(), /обнови локальный сервер/);
  assert.equal(view.sheets.length, 0);
});

test('duplicate source captions map to distinct native fields without Excel renaming them', async () => {
  const data = {...report(), pivot_version:1, pivot_fields:[{role:'rows'}, {role:'filters'}, {role:'filters'}, {role:'measures'}],
    table:{columns:['Поле','Поле (2)','Поле','Сумма'], rows:[['A','B','C',1]]}};
  const view = panel(report(), data); await view.context.createPivot();
  assert.deepEqual(view.sheets[1].pivot.filters, ['Поле (2)','Поле (3)']);
});

test('reports and native pivots can contain dimension fields and filters with no Values', async () => {
  const dimensionReport = {...report(), dimensions_only:true, spec:{rows:['r'],columns:[],measures:[],filters:[],levels:{},year:''},
    matrix:{columns:['Месяц'],rows:[['Январь'],['Февраль']]}, table:{columns:['Месяц'],rows:[['Январь'],['Февраль']]}};
  const normal = panel(dimensionReport); vm.runInContext('state.spec.measures = []', normal.context);
  await normal.context.writeReport(false);
  assert.equal(normal.sheets[0].ranges.find(r => r.values).values[0].length, 1);
  const source = {...dimensionReport, pivot_version:1, pivot_fields:[{id:'r',role:'rows'},{id:'code',role:'filters'}],
    table:{columns:['Месяц','Код услуги'],rows:[['Январь','101'],['Февраль','102-1']]}};
  const view = panel(dimensionReport, source); vm.runInContext('state.spec.measures = []', view.context);
  await view.context.createPivot();
  assert.deepEqual(view.sheets[1].pivot.rows, ['Месяц']);
  assert.deepEqual(view.sheets[1].pivot.filters, ['Код услуги']);
  assert.deepEqual(view.sheets[1].pivot.measures, []);
  assert.equal(view.sheets[0].ranges.find(r => r.values).values[0].length, 2);
});
