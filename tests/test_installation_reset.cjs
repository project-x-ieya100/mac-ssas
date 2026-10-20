const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../src/mac_ssas/web/index.html'), 'utf8');
const reset = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
const marker = 'macSSAS.installation.v1';
const preset = 'macSSAS.connectionPresets.v1';
function open(installation, values, failRemove=false) {
  const storage = new Map(values);
  const window = {};
  const context = vm.createContext({window, document:{querySelector:()=>({content:installation})},
    localStorage:{get length(){return storage.size;}, key:i=>[...storage.keys()][i],
      getItem:k=>storage.get(k)??null, setItem:(k,v)=>storage.set(k,v),
      removeItem:k=>{if(failRemove)throw Error('storage blocked');storage.delete(k);}}});
  vm.runInContext(reset,context);
  return {storage, ready:window.macSSASStorageReady};
}
test('fresh installation removes old Mac SSAS settings only, before any preference loads',()=>{
  const initial=[[preset,'old server and login'],['macSSAS.appearance.v1','dark'],['other.addin','keep']];
  for(const markerValue of [null,'previous-profile']) {
    const {storage,ready}=open('new-profile',markerValue?[...initial,[marker,markerValue]]:initial);
    assert.equal(ready,true);
    assert.deepEqual([...storage],[['other.addin','keep'],[marker,'new-profile']]);
  }
  assert.ok(html.indexOf('window.macSSASStorageReady')<html.indexOf('let initialAppearance'));
  assert.ok(html.indexOf('window.macSSASStorageReady')<html.indexOf('src="/app.js"'));
});
test('relaunch and upgrades keep presets when the desktop profile has not changed',()=>{
  const values=[[marker,'same-profile'],[preset,'new settings']];
  assert.deepEqual([...open('same-profile',values).storage],values);
});
test('standalone prototype without a desktop profile does not clear existing settings',()=>{
  const values=[[preset,'keep']];
  assert.deepEqual([...open('',values).storage],values);
});
test('failed cleanup does not mark completion and blocks reading stale preferences',()=>{
  const first=open('new-profile',[[marker,'old-profile'],[preset,'old']],true);
  assert.equal(first.ready,false);
  assert.equal(first.storage.get(marker),'old-profile');
  const retry=open('new-profile',[...first.storage]);
  assert.equal(retry.ready,true);
  assert.equal(retry.storage.has(preset),false);
});
