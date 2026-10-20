const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/mac_ssas/web/app.js'), 'utf8');
const appearanceSource = source.slice(source.indexOf('const APPEARANCE_STORAGE_KEY'), source.indexOf('const PRESET_STORAGE_KEY'));

function load(initial, saved, blocked=false) {
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); };
  const context = vm.createContext({$:node, document:{querySelector:()=>({content:initial})},
    localStorage:{getItem:()=>{if(blocked)throw Error('blocked');return saved;}}, status:()=>{}});
  vm.runInContext(appearanceSource+';loadAppearance();', context);
  return node('appearance-root').className;
}
test('installer theme is used when Excel has no saved theme or storage is blocked',()=>{
  assert.equal(load('dark',null),'appearance-dark');
  assert.equal(load('light',null),'appearance-light');
  assert.equal(load('dark',null,true),'appearance-dark');
  assert.equal(load('unexpected',null),'appearance-system');
});
test('an explicit Excel preference overrides the installer theme, including Auto',()=>{
  assert.equal(load('dark','light'),'appearance-light');
  assert.equal(load('dark','system'),'appearance-system');
  assert.equal(load('light','dark'),'appearance-dark');
});
