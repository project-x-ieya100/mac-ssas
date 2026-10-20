/* Persistent links and in-place editing for PivotTables created by Mac SSAS. */
const PIVOT_KEY = "macSSAS.pivot.";
const PIVOT_ROLES = {rows: "rowHierarchies", columns: "columnHierarchies", filters: "filterHierarchies", measures: "dataHierarchies"};
const pivotEditor = {target: null, busy: false, sequence: 0, timer: null, drafts: new Map(), optionDrafts: new Map(), options: {fields:{},layout:{}}, initialized: false};
const PIVOT_LAYOUT_PROPERTIES = ["layoutType","subtotalLocation","showRowGrandTotals","showColumnGrandTotals"];
function pendingPivotOptions() { return Object.keys(pivotEditor.options.fields).length>0 || Object.keys(pivotEditor.options.layout).length>0; }
function pivotDisplayName(id) { return pivotEditor.options.fields[id]?.name || pivotEditor.target?.names?.[id] || state.metadata.fields.find(f=>f.id===id)?.caption || id; }
function nativePivotNames(pivot,fields) {
  return Object.fromEntries(Object.entries(PIVOT_ROLES).flatMap(([role,key])=>pivot[key].items.flatMap(item=>{
    const field=sourceFieldForItem(fields,item,role); return field ? [[field.id,item.name]] : [];
  })));
}
function connectionIdentity(metadata = state.metadata) {
  return {demo: !!metadata.demo, catalog: metadata.catalog, cube: metadata.cube,
    server: metadata.connection?.server || "", port: metadata.connection?.port || null};
}
function sameConnection(saved) { return JSON.stringify(saved) === JSON.stringify(connectionIdentity()); }
function pivotFieldRoles(spec) {
  const visible = new Set([...spec.rows, ...spec.columns]);
  return [...spec.rows.map(id => ({id, role: "rows"})),
    ...spec.filters.filter(f => !visible.has(f.field)).map(f => ({id: f.field, role: "filters"})),
    ...spec.columns.map(id => ({id, role: "columns"})), ...spec.measures.map(id => ({id, role: "measures"}))];
}
function sliceSignature(spec) {
  // Only orientation/order and hiding a measure can reuse the same loaded grain.
  const dimensions = [...new Set([...spec.rows, ...spec.columns, ...spec.filters.map(f => f.field)])].sort();
  const filters = spec.filters.filter(f => f.members.length).map(f => ({field: f.field,
    level: f.level, members: f.members.map(m => m.id).sort()})).sort((a,b) => a.field.localeCompare(b.field));
  return JSON.stringify({dimensions, levels: dimensions.map(id => [id, spec.levels[id] ||
    spec.filters.find(f => f.field === id)?.level || state.metadata.fields.find(f => f.id === id)?.level]),
    filters, conditions: spec.valueFilters, conditionRows: spec.valueFilters.length ? spec.rows : []});
}
function canReusePivotSource(saved, spec) {
  return !saved.legacy && saved.loadedSpec && !!spec.measures.length === !!saved.loadedSpec.measures.length && sliceSignature(saved.loadedSpec) === sliceSignature(spec)
    && spec.measures.every(id => saved.loadedSpec.measures.includes(id));
}
function mergePivotSource(savedFields, result) {
  const ids = new Set(), names = new Set(savedFields.map(f => f.column));
  const fields = savedFields.map(f => ({...f}));
  const incoming = result.pivot_fields.map((field, index) => {
    if (!field.id || ids.has(field.id)) throw new Error("Источник содержит повторяющиеся или неизвестные поля.");
    ids.add(field.id);
    let found = fields.find(f => f.id === field.id);
    if (!found) {
      const caption = result.table.columns[index]; let column = caption, suffix = 2;
      while (names.has(column)) column = `${caption} (${suffix++})`;
      names.add(column); found = {id: field.id, column, kind: field.role === "measures" ? "measure" : "hierarchy"}; fields.push(found);
    }
    return found;
  });
  const positions = new Map(incoming.map((f,i) => [f.id, i]));
  return {fields, values: [fields.map(f => f.column), ...result.table.rows.map(row =>
    fields.map(f => positions.has(f.id) ? row[positions.get(f.id)] : null))]};
}
function validPivotRecord(value) {
  return value?.version === 1 && typeof value.pivotId === "string" && typeof value.sheetId === "string"
    && typeof value.sourceSheetId === "string" && typeof value.sourceTableId === "string"
    && Array.isArray(value.fields) && value.fields.length && value.fields.every(f => typeof f.id === "string" && typeof f.column === "string")
    && value.spec && value.loadedSpec && value.connection && Number.isInteger(value.sourceRows) && value.sourceRows > 0;
}
function pivotNote(message, error = false) {
  $("pivot-note").textContent = message; $("pivot-note").classList.toggle("error", error);
}
function updatePivotButtons() {
  const target = pivotEditor.target, empty = !state.spec.rows.length && !state.spec.columns.length && !state.spec.measures.length;
  $("pivot-context").hidden = !state.excel || !cubeReady();
  for (const id of ["pivot-apply", "pivot-reload"]) $(id).disabled = !target?.record || !sameConnection(target.record.connection) || empty || pivotEditor.busy || actionDepth > 0;
  if (connectionHealth.state === "idle") {
    $("pivot-reload").disabled=true;
    if (target?.record && !canReusePivotSource(target.record,state.spec)) $("pivot-apply").disabled=true;
  }
  $("pivot-read").disabled = !state.excel || pivotEditor.busy || actionDepth > 0;
  $("pivot-options").disabled = !target?.record || !sameConnection(target.record.connection) || pivotEditor.busy || actionDepth > 0;
  $("pivot-apply").textContent = target?.record?.legacy ? "Применить макет и привязать сводную" : "Применить макет";
}
function rememberPivotDraft() {
  if (pivotEditor.target?.record && sameConnection(pivotEditor.target.record.connection)) {
    pivotEditor.drafts.set(pivotEditor.target.id, structuredClone(state.spec));
    pivotEditor.optionDrafts.set(pivotEditor.target.id, structuredClone(pivotEditor.options));
    pivotNote("Макет изменён. Нажми «Применить макет».");
  }
}
function validatePivotSpec(spec) {
  for (const role of ["rows", "columns", "measures"]) if (!Array.isArray(spec[role])) throw new Error("Макет сводной повреждён.");
  const ids = [...spec.rows, ...spec.columns, ...spec.measures, ...spec.filters.map(f => f.field), ...spec.valueFilters.map(f => f.measure)];
  if (ids.some(id => !state.metadata.fields.some(f => f.id === id))) throw new Error("Поля этой сводной отсутствуют в подключённом кубе.");
  return migrateSpec(spec);
}
function loadPivotCollections(pivot) {
  for (const [role,property] of Object.entries(PIVOT_ROLES)) {
    pivot[property].load("items/id,items/name,items/position," + (role === "measures" ? "items/field/id" : "items/fields/items/id"));
  }
}
function sourceFieldForItem(fields,item,role) {
  const id=role === "measures" ? item.field.id : item.fields.items[0]?.id;
  return fields.find(f=>f.fieldId===id);
}
async function readNativePivot(context, pivot, fields, baseSpec) {
  loadPivotCollections(pivot); await context.sync();
  const spec = structuredClone(baseSpec), used = new Set();
  for (const [role, property] of Object.entries(PIVOT_ROLES)) {
    const mapped = [...pivot[property].items].filter(item=>role === "measures" || item.fields.items.length).sort((a,b) => a.position-b.position).map(item => {
      const field = sourceFieldForItem(fields,item,role);
      if (!field || used.has(field.id)) throw new Error("Поля сводной изменены вне панели и не совпадают с её источником.");
      used.add(field.id); return field.id;
    });
    if (role === "filters") {
      const byId = new Map(spec.filters.map(f => [f.field, f]));
      spec.filters = [...mapped.map(id => byId.get(id) || {field: id, level: state.metadata.fields.find(f => f.id === id)?.level, members: []}),
        ...spec.filters.filter(f => !mapped.includes(f.field) && (spec.rows.includes(f.field) || spec.columns.includes(f.field)))];
    } else spec[role] = mapped;
  }
  return validatePivotSpec(spec);
}
async function bindPivotFields(context, pivot, fields) {
  pivot.hierarchies.load("items/id,items/name"); await context.sync();
  for (const field of fields) {
    const hierarchy = pivot.hierarchies.items.find(h => h.id === field.nativeId || h.name === field.column);
    if (!hierarchy) throw new Error(`Excel не обнаружил поле источника «${field.column}» после обновления.`);
    field.nativeId = hierarchy.id; hierarchy.fields.load("items/id");
  }
  await context.sync();
  for (const field of fields) field.fieldId = pivot.hierarchies.items.find(h => h.id === field.nativeId).fields.items[0].id;
}
async function savePivotRecord(context, pivot, dataSheet, table, result, fields) {
  pivot.load("id,name"); dataSheet.load("id"); table.load("id"); pivot.worksheet.load("id,name");
  await context.sync(); await bindPivotFields(context, pivot, fields);
  const spec = migrateSpec(result.spec);
  const annotationRange = pivot.worksheet.getRange("A1:A3"); annotationRange.load("values"); await context.sync();
  const record = {version: 1, pivotId: pivot.id, sheetId: pivot.worksheet.id, sourceSheetId: dataSheet.id,
    sourceTableId: table.id, connection: connectionIdentity(), spec, loadedSpec: spec, fields,
    sourceRows: result.table.rows.length, filterSummary:result.filter_summary, annotations: annotationRange.values, updated: new Date().toISOString()};
  context.workbook.settings.add(PIVOT_KEY + pivot.id, record); await context.sync();
  loadPivotCollections(pivot); await context.sync();
  pivotEditor.target = {id: pivot.id, name: pivot.name, sheetName: pivot.worksheet.name, record, names:nativePivotNames(pivot,fields)};
  pivotEditor.drafts.delete(pivot.id); $("pivot-current").textContent = `${pivot.worksheet.name} · ${pivot.name}`;
  pivotNote("Связь с макетом сохранена в книге. Эту сводную можно изменять на месте."); updatePivotButtons();
}
async function inspectLegacyPivot(context, pivot, sheet) {
  if (!pivot.name.startsWith("OLAPPivot_") || !Office.context.requirements.isSetSupported("ExcelApi","1.15")) return null;
  const ref = pivot.getDataSourceString(); await context.sync();
  if (!/^OLAPData_[a-z0-9]+$/i.test(ref.value)) return null;
  const table = context.workbook.tables.getItemOrNullObject(ref.value); table.load("id"); await context.sync();
  if (table.isNullObject) return null;
  table.worksheet.load("id,name"); const range=table.getRange(), notes=sheet.getRange("A1:A3");
  range.load("values,rowCount,rowIndex,columnIndex"); notes.load("values"); await context.sync();
  if (!table.worksheet.name.startsWith("OLAP_Data_") || range.rowIndex!==0 || range.columnIndex!==0 || range.rowCount<2) return null;
  const title=notes.values[0][0];
  if (title!==`Срез: ${state.metadata.cube}` && !(state.metadata.demo && title==="Демонстрационные данные")) return null;
  const mapped=[];
  for (const column of range.values[0]) {
    const matches=state.metadata.fields.filter(f=>f.caption===column);
    if (matches.length!==1 || mapped.some(f=>f.id===matches[0].id)) return null;
    mapped.push({id:matches[0].id,column,kind:matches[0].kind});
  }
  await bindPivotFields(context,pivot,mapped);
  const spec=await readNativePivot(context,pivot,mapped,emptySpec());
  return {version:1,legacy:true,pivotId:pivot.id,sheetId:sheet.id,sourceSheetId:table.worksheet.id,
    sourceTableId:table.id,connection:connectionIdentity(),spec,loadedSpec:spec,fields:mapped,
    sourceRows:range.rowCount-1,annotations:notes.values};
}
async function syncPivotSelection(force = false) {
  if (!state.excel || !cubeReady() || pivotEditor.busy || actionDepth) return;
  const sequence = ++pivotEditor.sequence;
  try {
    const found = await Excel.run(async context => {
      const sheet = context.workbook.worksheets.getActiveWorksheet(); sheet.load("id,name"); sheet.pivotTables.load("items/id,items/name");
      const selection = context.workbook.getSelectedRange(); selection.load("rowIndex,columnIndex"); await context.sync();
      let candidates = sheet.pivotTables.items;
      if (candidates.length > 1) {
        const ranges = candidates.map(p => p.layout.getRange()); for (const range of ranges) range.load("rowIndex,columnIndex,rowCount,columnCount");
        await context.sync(); candidates = candidates.filter((p,i) => selection.rowIndex >= ranges[i].rowIndex && selection.rowIndex < ranges[i].rowIndex+ranges[i].rowCount
          && selection.columnIndex >= ranges[i].columnIndex && selection.columnIndex < ranges[i].columnIndex+ranges[i].columnCount);
      }
      if (candidates.length !== 1) return null;
      const pivot = candidates[0], setting = context.workbook.settings.getItemOrNullObject(PIVOT_KEY + pivot.id); setting.load("value"); await context.sync();
      let record = !setting.isNullObject && validPivotRecord(setting.value) ? structuredClone(setting.value) : null;
      if (!record) record = await inspectLegacyPivot(context,pivot,sheet);
      const target = {id: pivot.id, name: pivot.name, sheetName: sheet.name, record};
      if (record && record.sheetId !== sheet.id) throw new Error("Сводная скопирована на другой лист. Её источник не будет изменён автоматически.");
      if (record && sameConnection(record.connection) && (force || pivotEditor.target?.id !== pivot.id)) {
        target.spec = await readNativePivot(context, pivot, record.fields, record.spec);
        target.names = nativePivotNames(pivot,record.fields);
      } else target.names=pivotEditor.target?.names;
      return target;
    });
    if (sequence !== pivotEditor.sequence || pivotEditor.busy || actionDepth) return;
    const different = found?.id !== pivotEditor.target?.id;
    pivotEditor.target = found; $("pivot-current").textContent = found ? `${found.sheetName} · ${found.name}` : "Выбери сводную на листе Excel";
    if (!found) pivotNote("Выбери созданную Mac SSAS сводную. Кнопка «Создать новую сводную» создаёт отдельный отчёт.");
    else if (!found.record) pivotNote("У этой сводной нет сохранённого макета Mac SSAS. Сводные 0.1.6 пока не привязываются автоматически: их исходные фильтры неизвестны.", true);
    else if (!sameConnection(found.record.connection)) pivotNote(`Подключись к кубу «${found.record.connection.cube}» на том же сервере, чтобы восстановить её макет.`, true);
    else if (different || force) {
      if (picker) closeMemberPicker();
      state.spec = validatePivotSpec(!force && pivotEditor.drafts.get(found.id) || found.spec || found.record.spec);
      pivotEditor.options=structuredClone(!force && pivotEditor.optionDrafts.get(found.id) || {fields:{},layout:{}});
      invalidateResult(); renderLayout();
      status("Макет текущей сводной загружен из книги. Можно применять изменения.");
      if (force) { pivotEditor.drafts.delete(found.id); pivotEditor.optionDrafts.delete(found.id); }
      pivotNote(found.record.legacy ? "Сводная 0.1.6: проверь фильтры и уровни в панели. Первое применение заново загрузит срез из текущего подключения и привяжет этот же лист. Исходные ограничения SSAS в старой версии не сохранялись." : pivotEditor.drafts.has(found.id) && !force ? "Восстановлен неприменённый макет. Нажми «Применить к текущей сводной»." : "Макет выбранной сводной загружен. Фильтры Excel на листе сохраняются отдельно от среза SSAS.");
    }
    updatePivotButtons();
  } catch (error) {
    if (sequence === pivotEditor.sequence) { pivotEditor.target = null; pivotNote(error.message, true); updatePivotButtons(); }
  }
}
function schedulePivotSelection() {
  clearTimeout(pivotEditor.timer);
  pivotEditor.timer = setTimeout(() => syncPivotSelection(), 180);
}
async function initializePivotEditing() {
  if (pivotEditor.initialized || !state.excel) return;
  pivotEditor.initialized = true;
  if (Office.context.document?.addHandlerAsync) Office.context.document.addHandlerAsync(Office.EventType.DocumentSelectionChanged, schedulePivotSelection);
  try { await Excel.run(async context => { context.workbook.worksheets.onActivated.add(schedulePivotSelection); await context.sync(); }); }
  catch { pivotNote("Автовыбор листа недоступен. Нажми «Загрузить макет» после выбора сводной.", true); }
  await syncPivotSelection();
}
function assertSourceSpace(values, oldRows, oldColumns) {
  for (let r=0; r<values.length; r++) for (let c=0; c<values[r].length; c++) {
    if ((r >= oldRows || c >= oldColumns) && values[r][c] !== "" && values[r][c] !== null) throw new Error("Источник расширяется на заполненные ячейки. Освободи место на его служебном листе.");
  }
}
function pivotFootprint(spec, values, fields) {
  const indices = new Map(fields.map((f,i) => [f.id,i]));
  const prefixCount = ids => ids.reduce((sum, id, i) => sum + new Set(values.slice(1).map(row => JSON.stringify(ids.slice(0,i+1).map(key => row[indices.get(key)])))).size, 0);
  return {rows: Math.max(1, prefixCount(spec.rows)) + 3, columns: Math.max(1, spec.rows.length) + (prefixCount(spec.columns)+1)*Math.max(1,spec.measures.length)};
}
function withinCell(r,c,range) { return r>=range.rowIndex && r<range.rowIndex+range.rowCount && c>=range.columnIndex && c<range.columnIndex+range.columnCount; }
async function guardPivotSpace(context, pivot, sheet, spec, values, fields) {
  const body = pivot.layout.getRange(), filters = pivot.filterHierarchies.items.length ? pivot.layout.getFilterAxisRange() : null;
  body.load("rowIndex,columnIndex,rowCount,columnCount"); if (filters) filters.load("rowIndex,columnIndex,rowCount,columnCount"); await context.sync();
  const size = pivotFootprint(spec, values, fields), filterRows = pivotFieldRoles(spec).filter(f => f.role === "filters").length + 2;
  const top = Math.max(0, body.rowIndex-filterRows), bottom = Math.max(body.rowIndex,filterRows+1)+size.rows;
  if (bottom>1048576 || body.columnIndex+size.columns>16384 || (bottom-top)*size.columns>5000000) throw new Error("Для новой сводной недостаточно свободного места. Уменьши срез или количество полей.");
  const area = sheet.getRangeByIndexes(top,body.columnIndex,bottom-top,size.columns); area.load("values"); await context.sync();
  for (let r=0; r<area.values.length; r++) for (let c=0; c<area.values[r].length; c++) {
    const rr=top+r, cc=body.columnIndex+c;
    if (!withinCell(rr,cc,body) && !(filters && withinCell(rr,cc,filters)) && !(rr<3 && cc===0)
      && area.values[r][c]!=="" && area.values[r][c]!==null) throw new Error("Новый макет затрагивает заполненные ячейки рядом со сводной. Освободи место перед обновлением.");
  }
}
async function capturePivotOptions(context, pivot, fields) {
  const options=[];
  for (const field of fields) {
    const native=pivot.hierarchies.getItem(field.nativeId).fields.getItem(field.fieldId);
    native.load("name,showAllItems");
    options.push({id:field.id,native,filters:native.getFilters()});
  }
  pivot.dataHierarchies.load("items/field/id,items/name,items/numberFormat,items/summarizeBy");
  pivot.layout.load(["preserveFormatting",...PIVOT_LAYOUT_PROPERTIES].join(","));
  await context.sync();
  return {preserveFormatting:pivot.layout.preserveFormatting,layout:Object.fromEntries(PIVOT_LAYOUT_PROPERTIES.map(key=>[key,pivot.layout[key]])),
    fields:options.map(o=>({id:o.id,name:o.native.name,showAllItems:o.native.showAllItems,filters:o.filters.value})),
    measures:pivot.dataHierarchies.items.map(item=>({id:fields.find(f=>f.fieldId===item.field.id)?.id,
      name:item.name,numberFormat:item.numberFormat,summarizeBy:item.summarizeBy}))};
}
function samePivotOption(left,right) {
  const ordered = value => Array.isArray(value) ? value.map(ordered) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])) : value;
  return JSON.stringify(ordered(left))===JSON.stringify(ordered(right));
}
async function restorePivotOptions(context,pivot,fields,spec,options) {
  // A native setter can rebuild a large PivotTable even when its value is unchanged.
  const current=await capturePivotOptions(context,pivot,fields);
  const visible=new Set(pivotFieldRoles(spec).map(f=>f.id));
  for (const option of options.fields) {
    if (!visible.has(option.id)) continue;
    const field=fields.find(f=>f.id===option.id), native=pivot.hierarchies.getItem(field.nativeId).fields.getItem(field.fieldId);
    const present=current.fields.find(f=>f.id===option.id);
    if (option.name!==undefined && option.name!==present?.name) native.name=option.name;
    if (option.showAllItems!==undefined && option.showAllItems!==present?.showAllItems) native.showAllItems=option.showAllItems;
    if (option.filters && Object.keys(option.filters).length && !samePivotOption(option.filters,present?.filters)) native.applyFilter(option.filters);
  }
  for (const option of options.measures) {
    const field=fields.find(f=>f.id===option.id), item=pivot.dataHierarchies.items.find(i=>i.field.id===field?.fieldId);
    if (!item) continue;
    if (option.numberFormat!==undefined && option.numberFormat!==item.numberFormat) item.numberFormat=option.numberFormat;
    if (option.summarizeBy!==undefined && option.summarizeBy!==item.summarizeBy) item.summarizeBy=option.summarizeBy;
    // Keep formatting and aggregation updates ahead of a caption change.
    if (option.name!==undefined && option.name!==item.name) item.name=option.name;
  }
  if (options.preserveFormatting!==undefined && options.preserveFormatting!==current.preserveFormatting) pivot.layout.preserveFormatting=options.preserveFormatting;
  for (const key of PIVOT_LAYOUT_PROPERTIES) if (options.layout?.[key]!==undefined && options.layout[key]!==null && options.layout[key]!==current.layout[key]) pivot.layout[key]=options.layout[key];
  await context.sync();
}
function withPivotOptions(options,patch,fields) {
  const next=structuredClone(options); next.layout={...next.layout,...patch.layout};
  for (const [id,changes] of Object.entries(patch.fields)) {
    const role=fields.find(f=>f.id===id)?.kind==="measure" ? "measures" : "fields";
    let option=next[role].find(f=>f.id===id);
    if (!option) { option={id}; next[role].push(option); }
    Object.assign(option,changes);
  }
  return next;
}
let fieldOptionsSession=null, layoutOptionsSession=null;
const PIVOT_AGGREGATIONS={Sum:"Сумма",Count:"Количество",Average:"Среднее",Min:"Минимум",Max:"Максимум"};
function optionChoices(containerId,choices,selected,onSelect) {
  const box=$(containerId); box.replaceChildren();
  for (const [value,label] of Object.entries(choices)) {
    const button=element("button",label,"secondary"); button.type="button";
    button.setAttribute("aria-pressed",String(value===selected));
    button.onclick=()=>{onSelect(value);optionChoices(containerId,choices,value,onSelect);}; box.append(button);
  }
}
function movePivotField(id,role,destination) {
  const list=state.spec[role], index=list.findIndex(item=>(role==="filters" ? item.field : item)===id);
  if (index<0) return;
  const to=destination==="first" ? 0 : destination==="last" ? list.length-1 : index+(destination==="up" ? -1 : 1);
  if (to<0 || to>=list.length || to===index) return;
  list.splice(to,0,...list.splice(index,1)); changed();
}
function movePivotFieldRole(id,role,destination) {
  if (role===destination) return;
  const field=state.metadata.fields.find(f=>f.id===id);
  if (!field || field.kind==="measure") return;
  if (destination==="filters") {
    for (const axis of ["rows","columns"]) state.spec[axis]=state.spec[axis].filter(value=>value!==id);
  }
  place(id,destination);
}
async function readSelectedPivotOptions() {
  const target=pivotEditor.target;
  if (!state.excel || target?.record && !sameConnection(target.record.connection)) return null;
  return Excel.run(async context=>{
    context.application?.load("decimalSeparator,thousandsSeparator");
    let options={fields:[],measures:[],layout:{}};
    if (target?.record) {
      const pivot=context.workbook.worksheets.getItem(target.record.sheetId).pivotTables.getItem(target.id);
      options=await capturePivotOptions(context,pivot,target.record.fields);
    } else await context.sync();
    options.separators={decimal:context.application?.decimalSeparator || ".",group:context.application?.thousandsSeparator ?? ","};
    return options;
  });
}
function choosePivotNumberFormat(kind) {
  if (!fieldOptionsSession) return;
  const {decimal,group}=fieldOptionsSession.separators;
  const formats={number:`#${group}##0`,decimal:`#${group}##0${decimal}00`,percent:`0${decimal}00%`,original:fieldOptionsSession.baseline.numberFormat};
  $("field-option-format").value=formats[kind];
}
async function openFieldOptions(id,role) {
  if (pivotEditor.busy) return;
  const field=state.metadata.fields.find(f=>f.id===id), target=pivotEditor.target?.id, version=generation;
  if (!field) return;
  const native=await readSelectedPivotOptions();
  if (target!==pivotEditor.target?.id || version!==generation) return;
  const baseline=(field.kind==="measure" ? native?.measures : native?.fields)?.find(f=>f.id===id) || {};
  const options={name:baseline.name || field.caption,numberFormat:baseline.numberFormat || "General",summarizeBy:baseline.summarizeBy || "Sum",...pivotEditor.options.fields[id]};
  fieldOptionsSession={id,role,target,version,baseline:{name:baseline.name || field.caption,numberFormat:baseline.numberFormat || "General",summarizeBy:baseline.summarizeBy || "Sum"},summarizeBy:options.summarizeBy,separators:native?.separators || {decimal:".",group:","}};
  $("field-options-title").textContent=field.caption;
  $("field-option-name").value=options.name;
  $("field-option-measure").hidden=field.kind!=="measure";
  $("field-option-format").value=options.numberFormat;
  optionChoices("field-option-aggregation",PIVOT_AGGREGATIONS,options.summarizeBy,value=>{fieldOptionsSession.summarizeBy=value;});
  $("field-option-actions").replaceChildren();
  const list=state.spec[role],index=list.findIndex(value=>(role==="filters" ? value.field : value)===id);
  const add=(label,fn,disabled=false)=>{
    const button=element("button",label,"secondary");button.type="button";button.disabled=disabled;button.settingsDisabled=disabled;
    button.onclick=()=>{closeFieldOptions();fn();};$("field-option-actions").append(button);
  };
  add("Выше",()=>movePivotField(id,role,"up"),index<=0);add("Ниже",()=>movePivotField(id,role,"down"),index>=list.length-1);
  add("В начало",()=>movePivotField(id,role,"first"),index<=0);add("В конец",()=>movePivotField(id,role,"last"),index>=list.length-1);
  if (field.kind!=="measure") for (const [axis,label] of Object.entries({rows:"В строки",columns:"В столбцы",filters:"В фильтры"})) if (axis!==role) add(label,()=>movePivotFieldRole(id,role,axis));
  add("Удалить поле",()=>{state.spec[role]=list.filter(value=>(role==="filters" ? value.field : value)!==id);changed();});
  $("field-options-status").textContent="Изменения применятся после нажатия «Применить макет» или создания новой сводной.";
  $("field-options-dialog").showModal();
}
function closeFieldOptions() { $("field-options-dialog").close();fieldOptionsSession=null; }
function saveFieldOptions() {
  const session=fieldOptionsSession;
  if (!session || session.target!==pivotEditor.target?.id || session.version!==generation) return status("Макет изменился. Открой настройки поля заново.",true);
  const name=$("field-option-name").value.trim(), format=$("field-option-format").value.trim();
  if (!name || name.length>80 || format.length>200) { $("field-options-status").textContent="Введи название до 80 символов и формат до 200 символов.";return; }
  const field=state.metadata.fields.find(f=>f.id===session.id);
  const desired={name};
  if (field.kind==="measure") {
    if (!format || !PIVOT_AGGREGATIONS[session.summarizeBy] && session.summarizeBy!==session.baseline.summarizeBy) { $("field-options-status").textContent="Выбери способ расчёта и заполни числовой формат.";return; }
    Object.assign(desired,{numberFormat:format,summarizeBy:session.summarizeBy});
  }
  const patch=Object.fromEntries(Object.entries(desired).filter(([key,value])=>value!==session.baseline[key]));
  if (Object.keys(patch).length) pivotEditor.options.fields[session.id]=patch;
  else delete pivotEditor.options.fields[session.id];
  closeFieldOptions();changed();status("Настройки поля сохранены в макете. Нажми «Применить макет».");
}
async function openPivotOptions() {
  if (!pivotEditor.target?.record) return;
  const target=pivotEditor.target?.id,version=generation,native=await readSelectedPivotOptions();
  if (!native || target!==pivotEditor.target?.id || version!==generation) return;
  const options={...native.layout,...pivotEditor.options.layout};
  layoutOptionsSession={target,version,baseline:native.layout,options:{...options}};
  optionChoices("pivot-layout-choices",{Compact:"Компактный",Tabular:"Табличный",Outline:"Структура"},options.layoutType,value=>{layoutOptionsSession.options.layoutType=value;});
  optionChoices("pivot-subtotal-choices",{AtTop:"Сверху",AtBottom:"Снизу",Off:"Не показывать"},options.subtotalLocation,value=>{layoutOptionsSession.options.subtotalLocation=value;});
  $("pivot-row-totals").checked=!!options.showRowGrandTotals;$("pivot-column-totals").checked=!!options.showColumnGrandTotals;
  $("pivot-options-status").textContent="Настройки относятся к выбранной сводной. Нажми «Применить макет» после сохранения настроек.";
  $("pivot-options-dialog").showModal();
}
function closePivotOptions() { $("pivot-options-dialog").close();layoutOptionsSession=null; }
function savePivotOptions() {
  const session=layoutOptionsSession;
  if (!session || session.target!==pivotEditor.target?.id || session.version!==generation) return status("Выбрана другая сводная. Открой настройки заново.",true);
  session.options.showRowGrandTotals=$("pivot-row-totals").checked;session.options.showColumnGrandTotals=$("pivot-column-totals").checked;
  const patch=Object.fromEntries(PIVOT_LAYOUT_PROPERTIES.filter(key=>session.options[key]!==null && session.options[key]!==undefined && session.options[key]!==session.baseline[key]).map(key=>[key,session.options[key]]));
  if (Object.keys(patch).some(key=>session.baseline[key]===null)) { $("pivot-options-status").textContent="У полей разные настройки Excel. Сначала задай единый макет или расположение итогов на ленте Excel.";return; }
  pivotEditor.options.layout=patch;closePivotOptions();changed();status("Настройки сводной сохранены в макете. Нажми «Применить макет».");
}
async function reconcilePivot(context, pivot, fields, spec) {
  loadPivotCollections(pivot); await context.sync();
  const wanted = pivotFieldRoles(spec); let removed=false;
  for (const [role,property] of Object.entries(PIVOT_ROLES)) {
    for (const item of [...pivot[property].items]) {
      // Excel adds a synthetic Values axis with no source fields.
      if (role!=="measures" && !item.fields.items.length) continue;
      const f = sourceFieldForItem(fields,item,role);
      if (!f || !wanted.some(w => w.id===f.id && w.role===role)) { pivot[property].remove(item); removed=true; }
    }
  }
  if (removed) { await context.sync(); loadPivotCollections(pivot); await context.sync(); }
  let added=false;
  for (const [role,property] of Object.entries(PIVOT_ROLES)) {
    for (const request of wanted.filter(f=>f.role===role)) {
      if (pivot[property].items.some(item=>sourceFieldForItem(fields,item,role)?.id===request.id)) continue;
      pivot[property].add(pivot.hierarchies.getItem(fields.find(f=>f.id===request.id).nativeId)); added=true;
    }
  }
  if (added) { await context.sync(); loadPivotCollections(pivot); await context.sync(); }
  for (const [role,property] of Object.entries(PIVOT_ROLES)) {
    const requested = wanted.filter(f => f.role===role);
    const order=[...pivot[property].items].sort((a,b)=>a.position-b.position);
    const synthetic=new Set(role==="measures" ? [] : order.filter(item=>!item.fields.items.length));
    const existing=new Map(order.filter(item=>!synthetic.has(item)).map(item=>[sourceFieldForItem(fields,item,role)?.id,item]));
    const desired=requested.map(request=>existing.get(request.id));
    // Keep Excel's synthetic Values axis in its existing slot. Simulate each move
    // locally: positions loaded before the batch become stale after the first move.
    let next=0;
    const target=order.map(item=>synthetic.has(item) ? item : desired[next++]);
    for (let position=0; position<target.length; position++) {
      const item=target[position];
      if (synthetic.has(item)) continue;
      const previous=order.indexOf(item);
      if (previous!==position) {
        item.position=position; order.splice(previous,1); order.splice(position,0,item);
      }
    }
  }
  await context.sync();
}
async function writePivotAnnotations(context,pivot,sheet,values) {
  const body=pivot.layout.getRange(), filters=pivot.filterHierarchies.items.length ? pivot.layout.getFilterAxisRange() : null;
  body.load("rowIndex,columnIndex,rowCount,columnCount"); if (filters) filters.load("rowIndex,columnIndex,rowCount,columnCount"); await context.sync();
  return values.map((value,r)=>{
    if (withinCell(r,0,body) || filters && withinCell(r,0,filters)) return null;
    sheet.getRangeByIndexes(r,0,1,1).values=[value || [""]];return value || [""];
  });
}
async function applyCurrentPivot(forceRefresh = false) {
  if (pivotEditor.busy) throw new Error("Сводная уже обновляется. Дождись завершения текущей операции.");
  requireExcel();
  if (!Office.context.requirements.isSetSupported("ExcelApi","1.15")) throw new Error("Для изменения сводной требуется Excel с API 1.15 или новее.");
  const target = pivotEditor.target;
  if (!target?.record) throw new Error("Выбери сводную с сохранённым макетом Mac SSAS.");
  if (!sameConnection(target.record.connection)) throw new Error("Подключись к исходному кубу этой сводной на том же сервере.");
  const saved = structuredClone(target.record), spec = preparedSpec(), version = generation;
  const reuse = !forceRefresh && canReusePivotSource(saved,spec);
  let incoming = null, unchanged=false;
  pivotEditor.busy=true; updatePivotButtons();
  try {
    if (!reuse) {
      status("Загружается обновлённый срез для текущей сводной…"); incoming = await api("/api/pivot",spec);
      if (!incoming.complete || incoming.pivot_version!==1 || !incoming.table.rows.length) throw new Error("Срез пуст или получен неполный источник. Текущая сводная сохранена.");
      if (!spec.measures.length && incoming.dimensions_only!==true) throw new Error("Сервер не поддерживает список без мер.");
      validateReportSize(incoming,true);
    }
    if (version!==generation || pivotEditor.target?.id!==target.id) throw new Error("Макет или выбранная сводная изменились во время запроса. Примени изменения ещё раз.");
    status("Excel применяет изменения к текущей сводной…");
    await Excel.run(async context => {
      const sheet = context.workbook.worksheets.getItem(saved.sheetId), pivot = sheet.pivotTables.getItem(saved.pivotId);
      const dataSheet = context.workbook.worksheets.getItem(saved.sourceSheetId), table = dataSheet.tables.getItem(saved.sourceTableId);
      const setting = context.workbook.settings.getItemOrNullObject(PIVOT_KEY+saved.pivotId); setting.load("value");
      pivot.load("id"); table.load("id,name");
      const sourceRange = table.getRange(); sourceRange.load("values,rowIndex,columnIndex,rowCount,columnCount");
      const active = context.workbook.worksheets.getActiveWorksheet(); active.load("id");
      await context.sync();
      if (active.id!==saved.sheetId || version!==generation) throw new Error("Выбран другой лист. Вернись к сводной и примени изменения ещё раз.");
      if (saved.legacy ? !setting.isNullObject : setting.isNullObject || JSON.stringify(setting.value)!==JSON.stringify(saved)) throw new Error("Макет изменён другой панелью. Заново загрузи его из книги.");
      if (sourceRange.rowIndex!==0 || sourceRange.columnIndex!==0 || sourceRange.rowCount!==saved.sourceRows+1 || JSON.stringify(sourceRange.values[0])!==JSON.stringify(saved.fields.map(f=>f.column))) throw new Error("Структура служебного источника изменена вручную. Обновление остановлено.");
      const allPivots = context.workbook.pivotTables; allPivots.load("items/id"); await context.sync();
      const sources = allPivots.items.filter(p=>p.id!==pivot.id).map(p=>p.getDataSourceString()); await context.sync();
      if (sources.some(source=>source.value===table.name || source.value===saved.sourceTableId)) throw new Error("Этот источник используется другой сводной. Обновление общего источника остановлено.");
      const before = await readNativePivot(context,pivot,saved.fields,saved.spec);
      const headers = sheet.getRange("A1:A3"); headers.load("values"); await context.sync();
      const previousHeaders = structuredClone(headers.values);
      if (saved.annotations && saved.annotations.some((value,r)=>value && JSON.stringify(previousHeaders[r])!==JSON.stringify(value))) throw new Error("Подписи над сводной изменены вручную. Перенеси их перед обновлением.");
      if (reuse && samePivotOption(before,spec) && !pendingPivotOptions()) {
        // Save an externally edited layout without touching the native report or source.
        const next={...saved,spec,updated:new Date().toISOString()};
        context.workbook.settings.add(PIVOT_KEY+pivot.id,next); await context.sync();
        target.record=next; state.spec=migrateSpec(spec); pivotEditor.drafts.delete(target.id);
        unchanged=true; return;
      }
      const previousOptions=await capturePivotOptions(context,pivot,saved.fields);
      const merged = incoming ? mergePivotSource(saved.fields,incoming) : {fields:structuredClone(saved.fields),values:sourceRange.values};
      const values = safeMatrix(merged.values);
      if (values[0].length>16384) throw new Error("Источник превысит количество столбцов Excel.");
      const expanded = dataSheet.getRangeByIndexes(0,0,Math.max(values.length,sourceRange.rowCount),values[0].length); expanded.load("values");
      await context.sync(); assertSourceSpace(expanded.values,sourceRange.rowCount,sourceRange.columnCount);
      await guardPivotSpace(context,pivot,sheet,spec,values,merged.fields);
      let mutated=false, sourceMutated=false;
      try {
        // Clear only our three annotation cells; native report filters may move here.
        for (let r=0;r<3;r++) if (!saved.annotations || saved.annotations[r]) sheet.getRangeByIndexes(r,0,1,1).clear("Contents"); mutated=true;
        if (incoming) {
          sourceMutated=true;
          if (sourceRange.rowCount!==values.length || sourceRange.columnCount!==values[0].length) table.resize(dataSheet.getRangeByIndexes(0,0,values.length,values[0].length));
          dataSheet.getRangeByIndexes(0,0,values.length,values[0].length).values=values;
          if (sourceRange.rowCount>values.length) dataSheet.getRangeByIndexes(values.length,0,sourceRange.rowCount-values.length,sourceRange.columnCount).clear("Contents");
          await context.sync(); pivot.refresh(); await context.sync(); await bindPivotFields(context,pivot,merged.fields);
        }
        await reconcilePivot(context,pivot,merged.fields,spec);
        await restorePivotOptions(context,pivot,merged.fields,spec,withPivotOptions(previousOptions,pivotEditor.options,merged.fields));
        const summary=incoming?.filter_summary ?? saved.filterSummary ?? "Все значения";
        const annotations=await writePivotAnnotations(context,pivot,sheet,[[saved.connection.demo ? "Демонстрационные данные" : `Срез: ${saved.connection.cube}`],
          [`Загруженный срез: ${summary}`],["Меняй макет и обновляй данные через панель Mac SSAS."]]);
        const next = {...saved,legacy:false,spec,fields:merged.fields,loadedSpec:incoming ? incoming.spec : saved.loadedSpec,
          sourceRows:values.length-1,filterSummary:summary,annotations,updated:new Date().toISOString()};
        context.workbook.settings.add(PIVOT_KEY+pivot.id,next); await context.sync();
        target.record=next; state.spec=migrateSpec(spec); pivotEditor.drafts.delete(target.id);
        loadPivotCollections(pivot); await context.sync(); target.names=nativePivotNames(pivot,merged.fields);
        pivotEditor.options={fields:{},layout:{}}; pivotEditor.optionDrafts.delete(target.id);
      } catch (error) {
        if (mutated) {
          try {
            if (sourceMutated) {
              if (sourceRange.rowCount!==values.length || sourceRange.columnCount!==values[0].length) table.resize(dataSheet.getRangeByIndexes(0,0,sourceRange.values.length,saved.fields.length));
              dataSheet.getRangeByIndexes(0,0,sourceRange.values.length,saved.fields.length).values=safeMatrix(sourceRange.values);
              if (values.length>sourceRange.values.length) dataSheet.getRangeByIndexes(sourceRange.values.length,0,values.length-sourceRange.values.length,values[0].length).clear("Contents");
              if (values[0].length>saved.fields.length) dataSheet.getRangeByIndexes(0,saved.fields.length,values.length,values[0].length-saved.fields.length).clear("Contents");
              await context.sync(); pivot.refresh(); await context.sync();
            }
            await reconcilePivot(context,pivot,saved.fields,before);
            await restorePivotOptions(context,pivot,saved.fields,before,previousOptions);
            await writePivotAnnotations(context,pivot,sheet,safeMatrix(previousHeaders));
            if (saved.legacy) {
              const rollbackSetting=context.workbook.settings.getItemOrNullObject(PIVOT_KEY+pivot.id); await context.sync();
              if (!rollbackSetting.isNullObject) rollbackSetting.delete();
            } else context.workbook.settings.add(PIVOT_KEY+pivot.id,saved);
            await context.sync();
          } catch { throw new Error(`Обновление не завершено: ${error.message}. Автоматическое восстановление не удалось; исходные данные остаются в служебной таблице. Не сохраняй книгу до проверки.`); }
        }
        throw new Error(`Обновление отменено, прежние данные и макет восстановлены: ${error.message}`);
      }
    });
    invalidateResult(); renderLayout();
    status(unchanged ? "Макет уже применён. Повторный пересчёт не требуется." : reuse ? "Макет текущей сводной изменён без запроса к SSAS. Новые листы не созданы." : "Текущая сводная и её источник обновлены. Новые листы не созданы.");
    pivotNote("Изменения применены. Сохрани книгу, чтобы сохранить макет для следующего открытия.");
  } finally { pivotEditor.busy=false; updatePivotButtons(); }
}
