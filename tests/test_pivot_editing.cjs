const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const source = ['pivot.js','connection.js','app.js'].map(file=>fs.readFileSync(path.join(__dirname,'../src/mac_ssas/web',file),'utf8')).join('\n');
const clone = value=>JSON.parse(JSON.stringify(value));
const fields = [{id:'month',kind:'hierarchy',caption:'Месяц',group:'Периоды',level:'months'},
  {id:'agency',kind:'hierarchy',caption:'Агентство',group:'Агентства',level:'agencies'},
  {id:'year',kind:'hierarchy',caption:'Год',group:'Периоды',level:'years',dimension:'[Периоды]'},
  {id:'amount',kind:'measure',caption:'Сумма',group:'Показатели'}];
const base = {rows:['month'],columns:[],measures:['amount'],filters:[],levels:{},valueFilters:[],year:''};
function fixture() {
  const nodes=new Map(), settings=new Map(), sheets=[], pivots=[], calls=[], controls={failRefresh:false, failSettings:false,changes:[]};
  function tracked(object,property,value,label=property) {
    Object.defineProperty(object,property,{configurable:true,get:()=>value,set(next){controls.changes.push(label);value=next;}});
  }
  let active=null, serial=0;
  class Node { constructor(){this.children=[];this.value='';this.classList={toggle(){}};} append(...v){this.children.push(...v);} replaceChildren(...v){this.children=v;} setAttribute(){} showModal(){this.open=true;} close(){this.open=false;} }
  const node=id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);};
  node('connect-form').elements=Object.fromEntries(['server','port','domain','username','catalog','cube','password'].map(id=>[id,{value:''}]));
  class Range {
    constructor(sheet,row,col,rows,columns){Object.assign(this,{sheet,rowIndex:row,columnIndex:col,rowCount:rows,columnCount:columns});this.format={fill:{},autofitColumns(){}};this.address=`${sheet.name}!R${row+1}C${col+1}`;}
    load(props){if(props.includes('values'))this.snapshot=Array.from({length:this.rowCount},(_,r)=>Array.from({length:this.columnCount},(_,c)=>this.sheet.cells.get(`${this.rowIndex+r},${this.columnIndex+c}`)??''));}
    get values(){if(!this.snapshot)this.load('values');return this.snapshot;}
    // Office.js skips null entries rather than clearing their existing contents.
    set values(rows){if(this.sheet.tables.items.length)controls.changes.push('source');rows.forEach((row,r)=>row.forEach((v,c)=>{if(v!==null)this.sheet.cells.set(`${this.rowIndex+r},${this.columnIndex+c}`,v);}));}
    clear(){this.values=Array.from({length:this.rowCount},()=>Array(this.columnCount).fill(''));}
  }
  const collection=()=>({items:[],load(){},getItem(id){const value=this.items.find(v=>v.id===id||v.name===id);if(!value)throw Error(`Missing ${id}`);return value;}});
  function makeSheet(name){
    const sheet={id:`sheet-${serial++}`,name,cells:new Map(),load(){},activate(){active=sheet;},tables:collection(),pivotTables:collection(),
      getRangeByIndexes(r,c,n,m){return new Range(sheet,r,c,n,m);},
      getRange(address){const ranges={'A1':[0,0,1,1],'A2':[1,0,1,1],'A3':[2,0,1,1],'A1:A3':[0,0,3,1],'A1:B3':[0,0,3,2]};return new Range(sheet,...ranges[address]);}};
    sheet.tables.add=(range)=>{const table={id:`table-${serial++}`,name:`Table${serial}`,rows:range.rowCount,columns:range.columnCount,worksheet:sheet,load(){},
      getRange(){return new Range(sheet,0,0,this.rows,this.columns);},resize(range){controls.changes.push('resize');this.rows=range.rowCount;this.columns=range.columnCount;}};sheet.tables.items.push(table);return table;};
    sheet.pivotTables.add=(name,table,destination)=>{
      const pivot={id:`pivot-${serial++}`,name,worksheet:sheet,table,destination,load(){},hierarchies:collection(),refresh(){controls.changes.push('refresh');if(controls.failRefresh){controls.failRefresh=false;throw Error('Injected refresh failure');}this.refreshFields();},getDataSourceString(){return {value:table.name};}};
      pivot.refreshFields=()=>{const old=pivot.hierarchies.items;const range=table.getRange();range.load('values');pivot.hierarchies.items=range.values[0].map((name,i)=>{
        const existing=old.find(h=>h.name===name);if(existing)return existing;
        const field={id:`field-${i}`,load(){},getFilters(){return {value:this.filters||{}};},applyFilter(filters){controls.changes.push('filter');this.filters=clone(filters);}};
        tracked(field,'name',name);tracked(field,'showAllItems',false);
        return {id:`native-${i}`,name,fields:{items:[field],load(){},getItem(id){return this.items.find(f=>f.id===id);}}};
      });};
      pivot.refreshFields();
      for(const property of ['rowHierarchies','columnHierarchies','filterHierarchies','dataHierarchies']){
        const values=collection();values.remove=item=>{controls.changes.push('remove');values.items=values.items.filter(v=>v!==item);values.items.forEach((v,i)=>v._position=i);};
        values.add=h=>{
          controls.changes.push('add');
          const item={id:`${property}:${h.id}`,field:h.fields.items[0],fields:h.fields,_position:values.items.length};
          for(const [key,value]of Object.entries({name:h.name,numberFormat:'General',summarizeBy:'Sum'}))tracked(item,key,value);
          Object.defineProperty(item,'position',{get(){return this._position;},set(next){
            controls.changes.push('position');const order=[...values.items].sort((a,b)=>a.position-b.position);order.splice(order.indexOf(this),1);order.splice(next,0,this);order.forEach((v,i)=>v._position=i);
          }});
          values.items.push(item);return item;
        };pivot[property]=values;
      }
      pivot.layout={load(){},getRange(){const r=Number(destination.match(/\d+/)[0])-1;return new Range(sheet,r,0,4,2);},getFilterAxisRange(){return new Range(sheet,Math.max(0,Number(destination.match(/\d+/)[0])-4),0,pivot.filterHierarchies.items.length,2);}};
      tracked(pivot.layout,'preserveFormatting',true);
      for(const [key,value]of Object.entries({layoutType:'Compact',subtotalLocation:'AtTop',showRowGrandTotals:true,showColumnGrandTotals:true}))tracked(pivot.layout,key,value);
      sheet.pivotTables.items.push(pivot);pivots.push(pivot);return pivot;
    };
    sheets.push(sheet);return sheet;
  }
  const workbook={worksheets:{add:makeSheet,getActiveWorksheet:()=>active,getItem(id){const s=sheets.find(s=>s.id===id||s.name===id);if(!s)throw Error('Missing worksheet');return s;}},
    tables:{getItemOrNullObject(id){const table=sheets.flatMap(s=>s.tables.items).find(t=>t.id===id||t.name===id);return table||{isNullObject:true,load(){}};}},
    pivotTables:{items:pivots,load(){}},getSelectedRange:()=>new Range(active,0,0,1,1),settings:{
      add(key,value){if(controls.failSettings){controls.failSettings=false;throw Error('Injected settings failure');}settings.set(key,clone(value));},
      getItem(key){return {load(){},get value(){if(!settings.has(key))throw Error('Missing setting');return clone(settings.get(key));}};},
      getItemOrNullObject(key){return {load(){},isNullObject:!settings.has(key),value:clone(settings.get(key)||null)};}}};
  const context=vm.createContext({document:{getElementById:node,querySelector:()=>({content:'test-token'}),querySelectorAll:()=>[],createElement:()=>new Node()},
    Option:class{constructor(text,value){Object.assign(this,{text,value});}},structuredClone,setTimeout,clearTimeout,crypto:{randomUUID},localStorage:{getItem:()=>null},
    Excel:{run:async fn=>fn({workbook,application:controls.application,sync:async()=>{await controls.onSync?.();}})},fetch:()=>new Promise(()=>{})});
  vm.runInContext(source,context);
  context.Office={context:{requirements:{isSetSupported:()=>true}}};
  context.setMetadata({demo:false,catalog:'Test',cube:'Test',connection:{server:'test.invalid',port:2383},fields,years:[],dimension_lists:true});
  const run=code=>vm.runInContext(code,context);
  run('state.excel=true; actionDepth=0');
  function result(spec,detail){
    const roles=context.pivotFieldRoles(spec), used=detail?roles:roles.filter(f=>f.role!=='filters');
    const fact=[{month:'Январь',agency:'A',year:'2026',amount:10},{month:'Январь',agency:'B',year:'2026',amount:20},{month:'Февраль',agency:'A',year:'2026',amount:30}];
    const filtered=fact.filter(row=>spec.filters.every(f=>!f.members.length||f.members.some(m=>m.caption===row[f.field])));
    const rows=new Map();
    for(const fact of filtered){const key=JSON.stringify(used.filter(f=>f.role!=='measures').map(f=>fact[f.id]));if(!rows.has(key))rows.set(key,used.map(f=>f.role==='measures'?0:fact[f.id]));used.forEach((f,i)=>{if(f.role==='measures')rows.get(key)[i]+=fact[f.id];});}
    const table={columns:used.map(f=>fields.find(field=>field.id===f.id).caption),rows:[...rows.values()]};
    return {complete:true,spec_version:2,dimensions_only:!spec.measures.length,pivot_version:1,pivot_fields:roles,spec:clone(spec),cube:'Test',demo:false,filter_summary:'Все значения',matrix:table,table};
  }
  context.api=async(endpoint,spec)=>{calls.push(endpoint);return result(spec,endpoint==='/api/pivot');};
  const setSpec=spec=>{context.incomingSpec=clone(spec);run('state.spec=incomingSpec; changed()');};
  const create=async(spec=base)=>{setSpec(spec);await context.createPivot();return pivots.at(-1);};
  return {context,run,node,settings,sheets,pivots,workbook,calls,controls,setSpec,create,active:sheet=>{active=sheet;},record:()=>clone(run('pivotEditor.target.record'))};
}

test('creation persists a source link and query spec in workbook settings without credentials',async()=>{
  const f=fixture(),pivot=await f.create();const saved=f.record();
  assert.equal(saved.pivotId,pivot.id);assert.equal(saved.sourceTableId,pivot.table.id);assert.deepEqual(saved.spec,base);
  assert.equal(saved.sourceRows,2);assert.equal(saved.fields[0].id,'month');assert.equal(saved.fields[0].nativeId,'native-0');
  assert.equal(f.settings.size,1);assert.doesNotMatch(JSON.stringify(saved),/password|token|Январь/);
});
test('selecting a linked pivot restores its spec after pane state is lost',async()=>{
  const f=fixture();await f.create({...base,filters:[{field:'year',members:[],level:'years'}]});
  f.run('pivotEditor.target=null; state.spec=emptySpec()');await f.context.syncPivotSelection();
  assert.deepEqual(clone(f.run('state.spec')).rows,['month'],f.node('pivot-note').textContent);assert.equal(f.run('state.spec.filters[0].field'),'year');
  assert.match(f.node('pivot-note').textContent,/загружен/);
});
test('reordering dimensions updates the same pivot and source with no SSAS request',async()=>{
  const f=fixture(),pivot=await f.create({...base,rows:['month','agency']});const count=f.calls.length,id=pivot.id,table=pivot.table;
  f.setSpec({...base,rows:['agency'],columns:['month']});await f.context.applyCurrentPivot();
  assert.equal(f.calls.length,count);assert.equal(f.sheets.length,2);assert.equal(pivot.id,id);assert.equal(pivot.table,table);
  assert.equal(pivot.rowHierarchies.items[0].fields.items[0].id,'field-1');assert.equal(pivot.columnHierarchies.items[0].fields.items[0].id,'field-0');
  assert.deepEqual(f.record().spec.rows,['agency']);
});
test('adding a field appends a stable source column and refreshes the same table',async()=>{
  const f=fixture(),pivot=await f.create();const id=pivot.id,table=pivot.table;
  f.setSpec({...base,rows:['month','agency']});await f.context.applyCurrentPivot();
  assert.equal(f.calls.at(-1),'/api/pivot');assert.equal(f.sheets.length,2);assert.equal(pivot.id,id);assert.equal(pivot.table,table);
  assert.deepEqual(f.record().fields.map(f=>f.id),['month','amount','agency']);assert.equal(pivot.table.rows,4);
});
test('removing all measures fetches default-measure existence and keeps Values empty',async()=>{
  const f=fixture(),pivot=await f.create();const count=f.calls.length;
  f.setSpec({...base,measures:[]});await f.context.applyCurrentPivot();
  assert.equal(f.calls.length,count+1);assert.equal(pivot.dataHierarchies.items.length,0);assert.deepEqual(f.record().spec.measures,[]);
  assert.equal(f.sheets.length,2);
});
test('explicit refresh fetches SSAS even when the layout is unchanged',async()=>{
  const f=fixture();await f.create();const count=f.calls.length;await f.context.applyCurrentPivot(true);
  assert.equal(f.calls.length,count+1);assert.equal(f.sheets.length,2);
});
test('source refresh clears old numbers and captions when SSAS returns null',async()=>{
  const f=fixture(),pivot=await f.create({...base,rows:['month','agency']});
  const original=f.context.api;
  f.context.api=async(...args)=>{
    const result=await original(...args), amount=result.table.columns.indexOf('Сумма');
    result.table.rows[0][0]=null; result.table.rows[0][amount]=null;
    result.table.rows[1][amount]=0; result.table.rows[2][amount]=-5.5;
    return result;
  };
  await f.context.applyCurrentPivot(true);
  const expected=[['Месяц','Агентство','Сумма'],['','A',''],['Январь','B',0],['Февраль','A',-5.5]];
  assert.deepEqual(pivot.table.getRange().values,expected);
  await f.context.applyCurrentPivot(true);
  assert.deepEqual(pivot.table.getRange().values,expected);
  assert.equal(f.sheets.length,2); assert.equal(f.pivots.length,1);
});
test('removing a measure clears its retained source column instead of keeping old amounts',async()=>{
  const f=fixture(),pivot=await f.create();
  f.setSpec({...base,measures:[]}); await f.context.applyCurrentPivot();
  assert.deepEqual(pivot.table.getRange().values,[['Месяц','Сумма'],['Январь',''],['Февраль','']]);
});
test('a failed refresh restores source rows, native axes and saved metadata',async()=>{
  const f=fixture(),pivot=await f.create(),saved=f.record(),old=clone(pivot.table.getRange().values);
  f.setSpec({...base,rows:['month','agency']});f.controls.failRefresh=true;
  await assert.rejects(f.context.applyCurrentPivot(),/прежние данные и макет восстановлены/);
  assert.deepEqual(pivot.table.getRange().values,old);assert.deepEqual(f.settings.get('macSSAS.pivot.'+pivot.id),saved);
  assert.equal(pivot.table.columns,2);assert.equal(pivot.rowHierarchies.items.length,1);assert.equal(f.sheets.length,2);
});
test('a source expansion refuses to overwrite adjacent user cells',async()=>{
  const f=fixture(),pivot=await f.create(),saved=f.record();pivot.table.worksheet.cells.set('0,2','User note');
  f.setSpec({...base,rows:['month','agency']});await assert.rejects(f.context.applyCurrentPivot(),/заполненные ячейки/);
  assert.equal(pivot.table.worksheet.cells.get('0,2'),'User note');assert.deepEqual(f.settings.get('macSSAS.pivot.'+pivot.id),saved);
});
test('wrong connection and a shared source cannot be updated',async()=>{
  const f=fixture(),pivot=await f.create();f.run('state.metadata.connection.server="another.invalid"');
  await assert.rejects(f.context.applyCurrentPivot(),/исходному кубу/);
  f.run('state.metadata.connection.server="test.invalid"');f.pivots.push({id:'unmanaged',getDataSourceString:()=>({value:pivot.table.name})});
  await assert.rejects(f.context.applyCurrentPivot(),/другой сводной/);
});
test('switching sheets during an SSAS request cancels before any workbook changes',async()=>{
  const f=fixture(),pivot=await f.create(),saved=f.record();
  f.setSpec({...base,rows:['month','agency']});const original=f.context.api;
  f.context.api=async(...args)=>{const result=await original(...args);f.active(pivot.table.worksheet);return result;};
  await assert.rejects(f.context.applyCurrentPivot(),/Выбран другой лист/);
  assert.deepEqual(f.settings.get('macSSAS.pivot.'+pivot.id),saved);assert.equal(pivot.table.columns,2);
});
test('a new pane restores the native axis order changed outside the add-in',async()=>{
  const f=fixture(),pivot=await f.create({...base,rows:['month','agency']});
  pivot.rowHierarchies.items[0].position=1;pivot.rowHierarchies.items[1].position=0;
  f.run('pivotEditor.target=null');await f.context.syncPivotSelection();
  assert.deepEqual(clone(f.run('state.spec.rows')),['agency','month'],f.node('pivot-note').textContent);
});
test('failed settings persistence rolls back data and does not report success',async()=>{
  const f=fixture(),pivot=await f.create(),saved=f.record();
  f.setSpec({...base,rows:['month','agency']});f.controls.failSettings=true;
  await assert.rejects(f.context.applyCurrentPivot(),/восстановлены/);
  assert.deepEqual(f.settings.get('macSSAS.pivot.'+pivot.id),saved);assert.equal(pivot.table.columns,2);
});

test('a 0.1.6 pivot is inspected without writes and adopts the reviewed slice on the same sheets',async()=>{
  const f=fixture(),pivot=await f.create();f.settings.clear();f.run('pivotEditor.target=null');
  await f.context.syncPivotSelection();assert.equal(f.record().legacy,true);assert.equal(f.settings.size,0);
  assert.match(f.node('pivot-note').textContent,/проверь фильтры/);
  const count=f.calls.length;await f.context.applyCurrentPivot();
  assert.equal(f.calls.length,count+1);assert.equal(f.record().legacy,false);assert.equal(f.sheets.length,2);
});
test('empty SSAS slices do not clear the previous pivot or source',async()=>{
  const f=fixture(),pivot=await f.create(),saved=f.record();
  f.context.api=async()=>({complete:true,pivot_version:1,table:{columns:[],rows:[]}});
  await assert.rejects(f.context.applyCurrentPivot(true),/Срез пуст/);
  assert.deepEqual(f.record(),saved);assert.equal(pivot.table.rows,3);
});
test('manual edits to owned annotation cells are not silently erased',async()=>{
  const f=fixture(),pivot=await f.create();pivot.worksheet.cells.set('0,0','My report title');
  await assert.rejects(f.context.applyCurrentPivot(),/изменены вручную/);
  assert.equal(pivot.worksheet.cells.get('0,0'),'My report title');
});
test('unapplied edits survive switching away and forced reload discards the draft',async()=>{
  const f=fixture(),pivot=await f.create({...base,rows:['month','agency']});
  f.setSpec({...base,rows:['agency'],columns:['month']});
  f.active(pivot.table.worksheet);await f.context.syncPivotSelection();
  f.active(pivot.worksheet);await f.context.syncPivotSelection();
  assert.deepEqual(clone(f.run('state.spec.rows')),['agency']);
  await f.context.syncPivotSelection(true);assert.deepEqual(clone(f.run('state.spec.rows')),['month','agency']);
  assert.equal(f.run('pivotEditor.drafts.size'),0);
});

test('compatible native filters and custom measure names survive source refresh',async()=>{
  const f=fixture(),pivot=await f.create();
  pivot.hierarchies.items[0].fields.items[0].filters={manualFilter:{selectedItems:['Январь']}};
  pivot.dataHierarchies.items[0].name='My amount';pivot.dataHierarchies.items[0].numberFormat='#,##0.00';
  f.setSpec({...base,rows:['month','agency']});await f.context.applyCurrentPivot();
  assert.deepEqual(pivot.hierarchies.items[0].fields.items[0].filters,{manualFilter:{selectedItems:['Январь']}});
  assert.equal(pivot.dataHierarchies.items[0].name,'My amount');assert.equal(pivot.layout.preserveFormatting,true);
});

test('Excel synthetic Values axis is ignored without removing it from the native layout',async()=>{
  const f=fixture(),pivot=await f.create();const values={id:'Values',name:'Values',position:0,fields:{items:[]}};
  pivot.columnHierarchies.items.push(values);f.run('pivotEditor.target=null');await f.context.syncPivotSelection();
  assert.deepEqual(clone(f.run('state.spec.columns')),[]);await f.context.applyCurrentPivot();
  assert.ok(pivot.columnHierarchies.items.includes(values));
});

test('updating data does not reassign native subtotal configuration (Excel Mac save/reopen regression)',async()=>{
  const f=fixture(),pivot=await f.create();
  for(const hierarchy of pivot.hierarchies.items) Object.defineProperty(hierarchy.fields.items[0],'subtotals',{get(){return {automatic:true};},set(){throw Error('Native subtotal configuration must remain untouched');}});
  f.setSpec({...base,rows:['month','agency']});await f.context.applyCurrentPivot();
  assert.equal(pivot.hierarchies.items[0].fields.items[0].subtotals.automatic,true);
});

test('applying an unchanged layout never rebuilds the native pivot or rewrites its source',async()=>{
  const f=fixture();await f.create();const count=f.calls.length;f.controls.changes.length=0;
  await f.context.applyCurrentPivot();await f.context.applyCurrentPivot();
  assert.equal(f.calls.length,count);assert.deepEqual(f.controls.changes,[]);
  assert.match(f.node('status').textContent,/Повторный пересчёт не требуется/);
});

test('reordering existing fields makes only the required native move',async()=>{
  const f=fixture(),pivot=await f.create({...base,rows:['month','agency','year']});
  pivot.hierarchies.items[0].fields.items[0].filters={manualFilter:{selectedItems:['Январь']}};
  const count=f.calls.length;f.controls.changes.length=0;
  f.setSpec({...base,rows:['agency','month','year']});await f.context.applyCurrentPivot();
  assert.deepEqual(f.controls.changes,['position']);assert.equal(f.calls.length,count);
  assert.deepEqual(pivot.rowHierarchies.items.toSorted((a,b)=>a.position-b.position).map(i=>i.field.id),['field-1','field-0','field-2']);
});

test('refreshing data keeps native filters and formatting without resetting identical properties',async()=>{
  const f=fixture(),pivot=await f.create();
  pivot.hierarchies.items[0].fields.items[0].filters={manualFilter:{selectedItems:['Январь']}};
  pivot.dataHierarchies.items[0].name='Custom';pivot.dataHierarchies.items[0].numberFormat='0.00';
  pivot.layout.preserveFormatting=false;f.controls.changes.length=0;
  await f.context.applyCurrentPivot(true);
  assert.deepEqual(f.controls.changes,['source','refresh']);assert.equal(pivot.layout.preserveFormatting,false);
});

test('restoring options repairs changed native properties and leaves equal properties alone',async()=>{
  const f=fixture(),pivot=await f.create();f.context.testPivot=pivot;f.context.testFields=f.record().fields;f.context.testSpec=base;
  const options=await f.run('Excel.run(context=>capturePivotOptions(context,testPivot,testFields))');
  const field=pivot.hierarchies.items[0].fields.items[0];field.name='Changed';field.showAllItems=true;
  pivot.dataHierarchies.items[0].numberFormat='0.00';pivot.layout.preserveFormatting=false;
  options.fields[0].filters={manualFilter:{selectedItems:['Январь']}};
  f.context.testOptions=options;f.controls.changes.length=0;
  await f.run('Excel.run(context=>restorePivotOptions(context,testPivot,testFields,testSpec,testOptions))');
  assert.deepEqual(f.controls.changes,['name','showAllItems','filter','numberFormat','preserveFormatting']);
  f.controls.changes.length=0;
  await f.run('Excel.run(context=>restorePivotOptions(context,testPivot,testFields,testSpec,testOptions))');
  assert.deepEqual(f.controls.changes,[]);
});

test('failed layout-only updates roll back axes without refreshing or rewriting source data',async()=>{
  const f=fixture(),pivot=await f.create({...base,rows:['month','agency']});const saved=f.record();
  f.setSpec({...base,rows:['agency','month']});f.controls.changes.length=0;f.controls.failSettings=true;
  await assert.rejects(f.context.applyCurrentPivot(),/восстановлены/);
  assert.deepEqual(f.controls.changes,['position','position']);assert.deepEqual(f.record(),saved);
  assert.deepEqual(pivot.rowHierarchies.items.toSorted((a,b)=>a.position-b.position).map(i=>i.field.id),['field-0','field-1']);
});

test('a second apply cannot overlap an in-flight source update',async()=>{
  const f=fixture();await f.create();const original=f.context.api,count=f.calls.length;let release;
  const gate=new Promise(resolve=>{release=resolve;});
  f.context.api=async(...args)=>{const result=await original(...args);await gate;return result;};
  const first=f.context.applyCurrentPivot(true);
  await assert.rejects(f.context.applyCurrentPivot(),/уже обновляется/);
  assert.equal(f.calls.length,count+1);release();await first;assert.equal(f.run('pivotEditor.busy'),false);
});

test('reordering dimensions preserves the native synthetic Values axis slot',async()=>{
  const f=fixture(),pivot=await f.create({...base,rows:['year'],columns:['month','agency']});
  const values={id:'Values',name:'Values',_position:1,fields:{items:[]},get position(){return this._position;},set position(value){throw Error('Do not move the synthetic Values hierarchy');}};
  pivot.columnHierarchies.items[1]._position=2;pivot.columnHierarchies.items.push(values);f.controls.changes.length=0;
  f.setSpec({...base,rows:['year'],columns:['agency','month']});await f.context.applyCurrentPivot();
  assert.deepEqual(pivot.columnHierarchies.items.toSorted((a,b)=>a.position-b.position).map(i=>i.name),['Агентство','Values','Месяц']);
  assert.deepEqual(f.controls.changes,['position','position']);
});

test('field settings remain a draft until apply, change only requested properties, and do not fetch SSAS',async()=>{
  const f=fixture(),pivot=await f.create(),count=f.calls.length;
  await f.context.openFieldOptions('amount','measures');f.node('field-option-name').value='Revenue';f.node('field-option-format').value='0.00';
  f.controls.changes.length=0;f.context.saveFieldOptions();assert.deepEqual(f.controls.changes,[]);
  await f.context.applyCurrentPivot();assert.deepEqual(f.controls.changes,['numberFormat','name']);
  assert.equal(pivot.dataHierarchies.items[0].name,'Revenue');assert.equal(f.calls.length,count);
  f.controls.changes.length=0;await f.context.applyCurrentPivot();assert.deepEqual(f.controls.changes,[]);
});

test('pending options for a newly added source field apply once despite selection events',async()=>{
  const f=fixture(),pivot=await f.create();f.setSpec({...base,rows:['month','agency']});
  await f.context.openFieldOptions('agency','rows');f.node('field-option-name').value='Agency';f.context.saveFieldOptions();
  let events=0;f.controls.onSync=async()=>{events++;await f.context.syncPivotSelection();};
  f.controls.changes.length=0;await f.context.applyCurrentPivot();
  assert.ok(events>1);assert.equal(f.controls.changes.filter(c=>c==='add').length,1);
  assert.equal(f.controls.changes.filter(c=>c==='remove').length,0);
  assert.equal(pivot.hierarchies.items[2].fields.items[0].name,'Agency');assert.deepEqual(f.record().spec.rows,['month','agency']);
});

test('layout settings and totals apply once and native field subtotal definitions remain untouched',async()=>{
  const f=fixture(),pivot=await f.create();await f.context.openPivotOptions();
  f.node('pivot-layout-choices').children.find(b=>b.textContent==='Табличный').onclick();
  f.node('pivot-subtotal-choices').children.find(b=>b.textContent==='Не показывать').onclick();
  f.node('pivot-row-totals').checked=false;f.context.savePivotOptions();f.controls.changes.length=0;
  await f.context.applyCurrentPivot();assert.deepEqual(f.controls.changes,['layoutType','subtotalLocation','showRowGrandTotals']);
  assert.equal(pivot.layout.layoutType,'Tabular');assert.equal(pivot.layout.subtotalLocation,'Off');
});

test('field menu reorders and moves the same selected fields without duplicating them',async()=>{
  const f=fixture();await f.create({...base,rows:['month','agency','year']});
  f.context.movePivotField('year','rows','first');assert.deepEqual(JSON.parse(f.run('JSON.stringify(state.spec.rows)')),['year','month','agency']);
  f.context.movePivotField('month','rows','last');f.context.movePivotFieldRole('agency','rows','columns');
  assert.deepEqual(JSON.parse(f.run('JSON.stringify(state.spec.rows)')),['year','month']);
  assert.deepEqual(JSON.parse(f.run('JSON.stringify(state.spec.columns)')),['agency']);
});

test('options drafts follow their pivot and reloading the saved layout discards unapplied options',async()=>{
  const f=fixture(),pivot=await f.create();await f.context.openFieldOptions('amount','measures');
  f.node('field-option-name').value='Draft';f.context.saveFieldOptions();
  f.active(pivot.table.worksheet);await f.context.syncPivotSelection();f.active(pivot.worksheet);await f.context.syncPivotSelection();
  assert.equal(f.run('pivotEditor.options.fields.amount.name'),'Draft');
  await f.context.syncPivotSelection(true);assert.equal(f.run('pendingPivotOptions()'),false);
});

test('failed settings persistence restores original native options and retains the pending draft',async()=>{
  const f=fixture(),pivot=await f.create();await f.context.openFieldOptions('amount','measures');
  f.node('field-option-name').value='Draft';f.context.saveFieldOptions();f.controls.failSettings=true;
  await assert.rejects(f.context.applyCurrentPivot(),/восстановлены/);
  assert.equal(pivot.dataHierarchies.items[0].name,'Сумма');assert.equal(f.run('pivotEditor.options.fields.amount.name'),'Draft');
});

test('stale field settings cannot be saved after the report layout changes',async()=>{
  const f=fixture();await f.create();await f.context.openFieldOptions('amount','measures');
  f.setSpec({...base,rows:['month','agency']});f.node('field-option-name').value='Stale';f.context.saveFieldOptions();
  assert.equal(f.run('pendingPivotOptions()'),false);assert.match(f.node('status').textContent,/Макет изменился/);
});

test('number format presets use Excel separators, including before a pivot has been created',async()=>{
  const f=fixture();f.controls.application={decimalSeparator:',',thousandsSeparator:' ',load(){}};
  f.setSpec(base);await f.context.openFieldOptions('amount','measures');
  f.node('format-decimal').onclick();assert.equal(f.node('field-option-format').value,'# ##0,00');
  f.node('format-percent').onclick();assert.equal(f.node('field-option-format').value,'0,00%');
  f.context.closeFieldOptions();await f.create();await f.context.openFieldOptions('amount','measures');
  f.node('format-decimal').onclick();f.context.saveFieldOptions();await f.context.applyCurrentPivot();
  assert.equal(f.pivots[0].dataHierarchies.items[0].numberFormat,'# ##0,00');
});
