/* Excel is optional: the same pane can preview demo results in a browser. */
const $ = (id) => document.getElementById(id);
const emptySpec = () => ({rows: [], columns: [], measures: [], year: "", levels: {}, filters: [], valueFilters: []});
const state = {metadata: null, spec: emptySpec(), result: null, excel: false};
const PREVIEW_ROWS = 100;
let generation = 0;
let actionDepth = 0;
const token = document.querySelector('meta[name="olap-token"]').content;
function status(message, error = false) { $("status").textContent = message; $("status").classList.toggle("error", error); }
const APPEARANCE_STORAGE_KEY = "macSSAS.appearance.v1";
const APPEARANCES = ["system", "light", "dark"];
const APPEARANCE_LABELS = {system: ["◐", "Авто", "Системная"], light: ["☀︎", "Светлая", "Светлая"], dark: ["☾", "Тёмная", "Тёмная"]};
let appearance = "system";
function applyAppearance(value) {
  appearance = APPEARANCES.includes(value) ? value : "system";
  // Keep appearance on the document root, independent of connection palettes on body.
  $("appearance-root").className = `appearance-${appearance}`;
  const [icon, label, name] = APPEARANCE_LABELS[appearance];
  $("appearance-icon").textContent = icon;
  $("appearance-label").textContent = label;
  const next = APPEARANCES[(APPEARANCES.indexOf(appearance) + 1) % APPEARANCES.length];
  $("appearance-toggle").title = `Тема: ${name}. Переключить на: ${APPEARANCE_LABELS[next][2]}.`;
}
function loadAppearance() {
  let saved = document.querySelector('meta[name="olap-appearance"]')?.content;
  try {
    const local = globalThis.macSSASStorageReady === false ? null : localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (APPEARANCES.includes(local)) saved = local;
  } catch { /* The installer preference remains available without storage. */ }
  applyAppearance(saved);
}
function cycleAppearance() {
  applyAppearance(APPEARANCES[(APPEARANCES.indexOf(appearance) + 1) % APPEARANCES.length]);
  try { localStorage.setItem(APPEARANCE_STORAGE_KEY, appearance); }
  catch { status("Тема изменена. Не удалось сохранить выбор на этом компьютере.", true); }
}
const PRESET_STORAGE_KEY = "macSSAS.connectionPresets.v1";
const CONNECTION_FIELDS = ["server", "port", "domain", "username", "catalog", "cube"];
let connectionPresets = [], activePresetId = "", presetEditing = false, presetBusy = false;
function presetStatus(message, error = false) {
  $("preset-status").textContent = message;
  $("preset-status").classList.toggle("error", error);
}
function connectionSettings(source) {
  // Explicit allowlist: never copy password, form data, or authentication tokens.
  return Object.fromEntries(CONNECTION_FIELDS.map(name => [name,
    typeof source[name] === "string" ? source[name].trim() : name === "port" && Number.isInteger(source[name]) ? String(source[name]) : ""]));
}
function validateConnection(settings) {
  if (CONNECTION_FIELDS.some(name => !settings[name])) throw new Error("Заполни сервер, порт, домен, пользователя, каталог и куб.");
  if (!/^\d+$/.test(settings.port) || Number(settings.port) < 1 || Number(settings.port) > 65535) throw new Error("Порт должен быть числом от 1 до 65535.");
}
function storePresets(profiles, selected) {
  try {
    localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify({version: 1, selected,
      profiles: profiles.map(profile => ({id: profile.id, name: profile.name, settings: connectionSettings(profile.settings)}))}));
  } catch {
    throw new Error("Не удалось сохранить настройки на этом компьютере. Проверь, разрешено ли панели Excel локальное хранилище.");
  }
}
function updatePresetButtons() {
  const busy = presetBusy || actionDepth > 0;
  const locked = !!activePresetId && !presetEditing;
  $("preset-new").disabled = busy;
  $("preset-edit").disabled = busy || !activePresetId || presetEditing;
  $("preset-delete").disabled = busy || !activePresetId;
  $("preset-save").disabled = busy || locked;
  $("preset-save").textContent = presetEditing ? "Сохранить изменения" : "Сохранить пресет";
  $("preset-cancel").hidden = !presetEditing;
  $("preset-cancel").disabled = busy;
  $("connection-preset").disabled = presetBusy;
  $("preset-name").readOnly = locked;
  $("preset-name").disabled = presetBusy;
  const form = $("connect-form");
  for (const field of CONNECTION_FIELDS) {
    form.elements[field].readOnly = locked;
    form.elements[field].disabled = presetBusy;
  }
  form.elements.password.disabled = presetBusy;
}
function renderPresets() {
  $("connection-preset").replaceChildren(new Option("Новое подключение", ""),
    ...connectionPresets.map(profile => new Option(profile.name, profile.id)));
  $("connection-preset").value = activePresetId;
  updatePresetButtons();
}
function applyPreset() {
  const profile = connectionPresets.find(item => item.id === activePresetId);
  const form = $("connect-form");
  for (const name of CONNECTION_FIELDS) form.elements[name].value = profile?.settings[name] || (name === "port" ? "2383" : "");
  form.elements.password.value = "";
  $("preset-name").value = profile?.name || "";
  updatePresetButtons();
}
function loadPresets() {
  if (globalThis.macSSASStorageReady === false) {
    renderPresets();
    return presetStatus("Локальное хранилище недоступно. Старые настройки не загружены; разреши хранение данных и переоткрой панель.", true);
  }
  try {
    const raw = localStorage.getItem(PRESET_STORAGE_KEY);
    if (!raw) return renderPresets();
    const saved = JSON.parse(raw);
    if (!saved || saved.version !== 1 || !Array.isArray(saved.profiles)) throw new Error("Invalid presets");
    connectionPresets = [];
    for (const profile of saved.profiles) {
      if (!profile || typeof profile.id !== "string" || !profile.id || typeof profile.name !== "string" || !profile.name.trim() || profile.name.length > 80 || !profile.settings) continue;
      const settings = connectionSettings(profile.settings);
      try { validateConnection(settings); } catch { continue; }
      if (!connectionPresets.some(item => item.id === profile.id)) connectionPresets.push({id: profile.id, name: profile.name.trim(), settings});
    }
    activePresetId = connectionPresets.some(profile => profile.id === saved.selected) ? saved.selected : "";
    renderPresets();
    if (activePresetId) {
      applyPreset(); $("connection").open = true;
      presetStatus("Настройки восстановлены. Введи пароль и нажми «Подключиться».");
    }
  } catch {
    renderPresets(); presetStatus("Не удалось прочитать сохранённые пресеты. Настройки можно заполнить и сохранить заново.", true);
  }
}
function samePresetSettings(left, right) {
  return CONNECTION_FIELDS.every(field => left[field] === right[field]);
}
function uniquePresetName(settings, excluding = "") {
  const base = `${settings.cube} · ${settings.server}`;
  const used = new Set(connectionPresets.filter(p => p.id !== excluding).map(p => p.name.toLocaleLowerCase("ru")));
  const shorten = (text, limit) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  let name = shorten(base, 80), suffix = 2;
  while (used.has(name.toLocaleLowerCase("ru"))) {
    const ending = ` (${suffix++})`;
    name = shorten(base, 80 - ending.length) + ending;
  }
  return name;
}
function preparePresetDraft(source, automatic = false) {
  const settings = connectionSettings(source);
  validateConnection(settings);
  const customName = $("preset-name").value.trim();
  if (customName.length > 80) throw new Error("Название пресета — до 80 символов.");
  const active = connectionPresets.find(p => p.id === activePresetId);
  const matching = active || (automatic && connectionPresets.find(p => samePresetSettings(p.settings, settings)
    && (!customName || p.name.toLocaleLowerCase("ru") === customName.toLocaleLowerCase("ru"))));
  const name = customName || (matching && !active ? matching.name : uniquePresetName(settings, matching?.id));
  if (connectionPresets.some(p => p.id !== matching?.id && p.name.toLocaleLowerCase("ru") === name.toLocaleLowerCase("ru"))) {
    throw new Error("Пресет с таким названием уже есть. Выбери его в списке или используй другое название.");
  }
  return {id: matching?.id || crypto.randomUUID(), name, settings};
}
function commitPreset(profile) {
  const next = connectionPresets.some(item => item.id === profile.id)
    ? connectionPresets.map(item => item.id === profile.id ? profile : item) : [...connectionPresets, profile];
  storePresets(next, profile.id);
  connectionPresets = next; activePresetId = profile.id; presetEditing = false;
  renderPresets(); applyPreset();
  presetStatus(`Пресет «${profile.name}» сохранён. Пароль не сохраняется.`);
}
function savePreset() {
  if (presetBusy) return;
  try {
    const form = $("connect-form");
    commitPreset(preparePresetDraft(Object.fromEntries(CONNECTION_FIELDS.map(field => [field, form.elements[field].value]))));
  } catch (error) { presetStatus(error.message, true); }
}
function editPreset() {
  if (!activePresetId || presetBusy) return;
  presetEditing = true; updatePresetButtons();
  presetStatus("Измени название или параметры. Сохрани изменения либо подключись — после успешного входа они сохранятся автоматически.");
  $("preset-name").focus();
}
function cancelPresetEdit() {
  if (presetBusy) return;
  presetEditing = false; applyPreset(); presetStatus("Изменения отменены.");
}
function newPreset() {
  if (presetBusy) return;
  $("connection-preset").value = ""; selectPreset(); $("preset-name").focus();
}
function selectPreset() {
  if (presetBusy) return;
  activePresetId = $("connection-preset").value; presetEditing = false; applyPreset();
  try {
    storePresets(connectionPresets, activePresetId);
    presetStatus(activePresetId ? "Введи пароль и подключись. Для исправлений нажми «Редактировать»." : "Пресет сохранится после успешного подключения. Название можно оставить пустым; пароль не сохраняется.");
  } catch (error) { presetStatus(error.message, true); }
}
function deletePreset() {
  if (!activePresetId || presetBusy) return;
  try {
    const next = connectionPresets.filter(profile => profile.id !== activePresetId), selected = next[0]?.id || "";
    storePresets(next, selected);
    connectionPresets = next; activePresetId = selected; presetEditing = false; renderPresets(); applyPreset();
    presetStatus("Пресет удалён. Текущее соединение с кубом не менялось.");
  } catch (error) { presetStatus(error.message, true); }
}
async function api(path, body = {}) {
  const cubeRequest = ["/api/query", "/api/pivot", "/api/members"].includes(path) && state.metadata && !state.metadata.demo;
  if (cubeRequest && connectionHealth.state === "unconfigured") throw new Error("Куб не подключён. Нажми «Подключиться», чтобы получить данные.");
  if (cubeRequest && connectionHealth.state === "idle") throw new Error("Соединение закрыто. Нажми «Подключиться», чтобы получить данные из куба.");
  if (cubeRequest && ["changed", "reload"].includes(connectionHealth.state)) throw new Error("Обнови панель перед запросом к кубу: подключение изменилось.");
  if (cubeRequest) { connectionHealth.requests++; renderConnectionHealth(); }
  try {
    let response, data;
    try {
      response = await fetch(path, {method: "POST", headers: {"Content-Type": "application/json", "X-OLAP-Token": token}, body: JSON.stringify(body)});
      data = await response.json();
    } catch (error) { connectionFailure("offline"); throw new Error("Локальный сервер не отвечает. Проверь Start Excel.command."); }
    if (!response.ok) {
      if (response.status === 403) connectionFailure("reload");
      if (data.code === "ssas_disconnected") {
        $("connection").open = true;
        connectionFailure("disconnected");
      }
      if (data.code === "ssas_closed") connectionFailure("idle");
      throw new Error(data.error || "Ошибка соединения");
    }
    return data;
  } finally {
    if (cubeRequest) {
      connectionHealth.requests--;
      renderConnectionHealth();
      scheduleConnectionCheck(0);
    }
  }
}
function element(tag, text, className) { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (className) el.className = className; return el; }
function invalidateResult() { generation++; state.result = null; $("result").replaceChildren(); $("count").textContent = ""; $("mdx").textContent = ""; }
function changed() { invalidateResult(); renderLayout(); rememberPivotDraft(); }
function updateReportButtons() {
  const emptyLayout = !state.spec.measures.length && !state.spec.rows.length && !state.spec.columns.length;
  for (const id of ["query", "insert", "pivot"]) {
    $(id).disabled = emptyLayout || ["idle", "unconfigured"].includes(connectionHealth.state);
    $(id).title = emptyLayout ? "Добавь поле в Строки или Столбцы либо меру в Значения." : "";
  }
  $("refresh").disabled = ["idle", "unconfigured"].includes(connectionHealth.state);
  updatePivotButtons();
}
function migrateSpec(saved) {
  const spec = {...emptySpec(), ...structuredClone(saved)};
  const yearField = state.metadata.fields.find(f => f.kind === "hierarchy" && f.dimension === "[Периоды]" && f.caption === "Год");
  const year = state.metadata.years?.find(y => y.id === spec.year);
  if (yearField && year) {
    if (!spec.filters.some(f => f.field === yearField.id)) spec.filters.push({field: yearField.id, level: yearField.level, members: [year]});
    spec.year = "";
  }
  return spec;
}
function preparedSpec() {
  const spec = migrateSpec(state.spec);
  for (const condition of spec.valueFilters) {
    const value = String(condition.value).replace(/[\s\u00a0]/g, "").replace(",", ".");
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value))) throw new Error("Введи число для каждого условия по значению.");
    condition.value = value;
  }
  if (spec.valueFilters.length && !spec.rows.length) throw new Error("Добавь поле в Строки: условия по значениям проверяются по итогам каждой строки.");
  return spec;
}
function place(id, role) {
  const field = state.metadata.fields.find(f => f.id === id);
  if (field && role === "filters") {
    if (field.kind === "measure") state.spec.valueFilters.push({measure: id, operator: "gt", value: ""});
    else if (!state.spec.filters.some(f => f.field === id)) state.spec.filters.push({field: id, level: field.level, members: []});
    changed(); return status("Фильтр добавлен. Выбери значения или задай условие.");
  }
  if (!["rows", "columns", "measures"].includes(role)) return;
  if (!field || ((field.kind === "measure") !== (role === "measures"))) return status("Меры добавляются в Значения, иерархии — в Строки или Столбцы.", true);
  for (const key of ["rows", "columns", "measures"]) state.spec[key] = state.spec[key].filter(value => value !== id);
  state.spec[role].push(id); changed(); status("Макет изменён. Нажми «Показать результат».");
}
function renderLayout() {
  for (const zone of document.querySelectorAll(".zone[data-role]")) {
    if (zone.dataset.role === "filters") continue;
    const list = zone.querySelector(".chips"); list.replaceChildren();
    for (const id of state.spec[zone.dataset.role]) {
      const field = state.metadata.fields.find(f => f.id === id);
      const chip = element("div", undefined, "chip");
      const body = element("div", undefined, "chip-body"); body.append(element("span", pivotDisplayName(id))); chip.append(body);
      const menu=element("button","⋯");menu.setAttribute("aria-label",`Настройки поля ${field.caption}`);
      menu.onclick=()=>action(()=>openFieldOptions(id,zone.dataset.role));chip.append(menu);
      if (field.levels?.length > 1) {
        const level = element("select"); level.setAttribute("aria-label", `Уровень ${field.caption}`);
        for (const item of field.levels) level.append(new Option(item.caption, item.id));
        level.value = state.spec.levels[id] || field.level;
        level.onchange = () => { state.spec.levels[id] = level.value; changed(); }; body.append(level);
      }
      const position = state.spec[zone.dataset.role].indexOf(id);
      if (position > 0) {
        const up = element("button", "↑"); up.setAttribute("aria-label", `Переместить выше ${field.caption}`);
        up.onclick = () => { const list = state.spec[zone.dataset.role]; [list[position - 1], list[position]] = [list[position], list[position - 1]]; changed(); };
        chip.append(up);
      }
      const remove = element("button", "×"); remove.setAttribute("aria-label", `Удалить ${field.caption}`);
      remove.onclick = () => { state.spec[zone.dataset.role] = state.spec[zone.dataset.role].filter(v => v !== id); changed(); };
      chip.append(remove); list.append(chip);
    }
    if (zone.dataset.role === "measures" && !state.spec.measures.length) list.append(element("p", "Без мер выводится список выбранных полей.", "hint"));
  }
  renderFilters();
  updateReportButtons();
}
const CONDITION_OPTIONS = [["gt", "больше"], ["gte", "не меньше"], ["lt", "меньше"], ["lte", "не больше"], ["eq", "равно"], ["ne", "не равно"]];
function renderFilters() {
  const list = $("filter-list"); list.replaceChildren();
  for (const criterion of state.spec.filters) {
    const field = state.metadata.fields.find(f => f.id === criterion.field);
    const card = element("div", undefined, "filter-card");
    const top = element("div", undefined, "filter-top"); top.append(element("strong", pivotDisplayName(field.id)));
    const menu=element("button","⋯","icon-button");menu.setAttribute("aria-label",`Настройки поля ${field.caption}`);
    menu.onclick=()=>action(()=>openFieldOptions(field.id,"filters"));top.append(menu);
    const remove = element("button", "×", "icon-button"); remove.setAttribute("aria-label", `Удалить фильтр ${field.caption}`);
    remove.onclick = () => { state.spec.filters = state.spec.filters.filter(f => f !== criterion); changed(); }; top.append(remove); card.append(top);
    const summary = criterion.members.length ? criterion.members.map(m => m.caption).join(", ") : "Все значения";
    const choose = element("button", undefined, "secondary choose-values"); choose.title = summary;
    choose.append(element("span", summary), element("span", "Выбрать…", "choose-action"));
    choose.setAttribute("aria-label", `Выбрать значения: ${field.caption}`); choose.onclick = () => openMemberPicker(criterion); card.append(choose); list.append(card);
  }
  for (const condition of state.spec.valueFilters) {
    const field = state.metadata.fields.find(f => f.id === condition.measure);
    const card = element("div", undefined, "filter-card"); const top = element("div", undefined, "filter-top");
    top.append(element("strong", `Σ ${field.caption}`));
    const remove = element("button", "×", "icon-button"); remove.setAttribute("aria-label", `Удалить условие ${field.caption}`);
    remove.onclick = () => { state.spec.valueFilters = state.spec.valueFilters.filter(f => f !== condition); changed(); }; top.append(remove); card.append(top);
    const controls = element("div", undefined, "pair"); const operator = element("select"); operator.setAttribute("aria-label", `Условие: ${field.caption}`);
    for (const [value, caption] of CONDITION_OPTIONS) operator.append(new Option(caption, value)); operator.value = condition.operator;
    operator.onchange = () => { condition.operator = operator.value; invalidateResult(); };
    const value = element("input"); value.type = "text"; value.inputMode = "decimal"; value.placeholder = "Например: 100000"; value.value = condition.value;
    value.setAttribute("aria-label", `Порог: ${field.caption}`); value.oninput = () => { condition.value = value.value; invalidateResult(); };
    controls.append(operator, value); card.append(controls, element("p", "По итогам каждой строки выбранного среза", "hint")); list.append(card);
  }
  if (!list.children.length) list.append(element("p", "Добавь поле или меру.", "hint"));
}
let picker = null, pickerSequence = 0, pickerTimer;
function pickerMessage(message, error = false) { $("member-status").textContent = message; $("member-status").classList.toggle("error", error); }
function updatePickerControls() {
  if (!picker) return;
  $("member-selected").textContent = picker.all ? "Все значения" : `Выбрано: ${picker.selected.size}`;
  $("member-all").setAttribute("aria-pressed", String(picker.all));
  $("member-apply").disabled = !picker.all && !picker.selected.size;
  $("member-more").hidden = !picker.hasMore;
  $("member-more").disabled = picker.loading;
}
function renderMemberList() {
  const list = $("member-list"); list.replaceChildren();
  if (!picker) return;
  for (const member of picker.members) {
    const label = element("label", undefined, "member-option"); const checkbox = element("input"); checkbox.type = "checkbox";
    checkbox.checked = !picker.all && picker.selected.has(member.id);
    checkbox.onchange = () => {
      if (!picker) return;
      if (picker.all) {
        // All is an unbounded set. Clicking a value starts an explicit selection.
        picker.all = false; picker.selected.clear(); picker.selected.set(member.id, member);
      } else if (checkbox.checked) picker.selected.set(member.id, member); else picker.selected.delete(member.id);
      renderMemberList(); updatePickerControls();
    };
    label.append(checkbox, element("span", member.caption || "(пусто)")); list.append(label);
  }
  if (!picker.members.length && !picker.loading) list.append(element("p", "Значения не найдены", "hint"));
  updatePickerControls();
}
async function loadMembers(append = false) {
  if (!picker) return;
  const current = picker, sequence = ++pickerSequence;
  current.loading = true; updatePickerControls(); pickerMessage("Поиск значений…");
  try {
    const result = await api("/api/members", {field: current.criterion.field, level: current.level,
      search: $("member-search").value, offset: append ? current.offset : 0, limit: 50});
    if (picker !== current || sequence !== pickerSequence) return;
    current.members = append ? [...current.members, ...result.members] : result.members;
    current.offset = result.next_offset; current.hasMore = result.has_more;
    pickerMessage(result.has_more ? "Показана часть справочника. Уточни поиск или загрузи ещё." : `Найдено значений: ${current.members.length}`);
  } catch (error) { if (picker === current && sequence === pickerSequence) pickerMessage(error.message, true); }
  finally { if (picker === current && sequence === pickerSequence) { current.loading = false; renderMemberList(); } }
}
function openMemberPicker(criterion) {
  clearTimeout(pickerTimer); pickerSequence++;
  const field = state.metadata.fields.find(f => f.id === criterion.field);
  picker = {criterion, level: criterion.level || field.level, selected: new Map(criterion.members.map(m => [m.id, m])),
    all: !criterion.members.length, members: [], offset: 0, hasMore: false, loading: false};
  $("member-title").textContent = field.caption; $("member-search").value = "";
  $("member-level").replaceChildren(...(field.levels?.length ? field.levels : [{id: field.level, caption: field.caption}]).map(l => new Option(l.caption, l.id)));
  $("member-level").value = picker.level; $("member-level-label").hidden = $("member-level").options.length <= 1;
  renderMemberList(); $("member-dialog").showModal(); loadMembers();
}
function closeMemberPicker() { clearTimeout(pickerTimer); pickerSequence++; picker = null; $("member-dialog").close(); }
function applyMemberPicker() {
  if (!picker || (!picker.all && !picker.selected.size)) return;
  picker.criterion.members = picker.all ? [] : [...picker.selected.values()]; picker.criterion.level = picker.level;
  closeMemberPicker(); changed(); status("Фильтр изменён. Нажми «Показать результат».");
}
function renderFields() {
  const list = $("field-list"); list.replaceChildren(); const query = $("search").value.toLocaleLowerCase("ru");
  let group;
  for (const field of state.metadata.fields.filter(f => `${f.group} ${f.caption}`.toLocaleLowerCase("ru").includes(query))) {
    if (group !== field.group) { group = field.group; list.append(element("div", group, "group")); }
    const card = element("div", undefined, "field"); card.draggable = true;
    card.ondragstart = event => event.dataTransfer.setData("text/plain", field.id);
    card.append(element("span", `${field.kind === "measure" ? "Σ" : "▦"} ${field.caption}`));
    const select = element("select"); select.setAttribute("aria-label", `Добавить ${field.caption}`);
    select.append(new Option("Добавить…", ""));
    for (const [role, caption] of field.kind === "measure" ? [["measures", "Значения"], ["filters", "Условие по значению"]] : [["rows", "Строки"], ["columns", "Столбцы"], ["filters", "Фильтры"]]) select.append(new Option(caption, role));
    select.onchange = () => { if (select.value) place(field.id, select.value); select.value = ""; };
    card.append(select); list.append(card);
  }
}
function cubeReady() { return !!state.metadata && state.metadata.connection_state !== "unconfigured"; }
function setMetadata(metadata, preserveLayout = false) {
  if (picker) closeMemberPicker();
  const previous=preserveLayout && state.metadata && !metadata.demo && sameConnection(connectionIdentity(metadata)) ? structuredClone(state.spec) : null;
  state.metadata = metadata; state.spec = previous || emptySpec();
  if (!previous) { pivotEditor.target = null;pivotEditor.options={fields:{},layout:{}}; }
  pivotEditor.sequence++;
  state.spec = migrateSpec(state.spec);
  const ready = cubeReady();
  for (const id of ["fields-panel", "report-layout", "report-actions", "report-hint", "preview", "mdx-details"]) $(id).hidden = !ready;
  if (!ready) $("connection").open = true;
  $("mode").textContent = !ready ? "Нет подключения" : metadata.demo ? "Демо" : "SSAS"; $("cube").textContent = metadata.cube;
  resetConnectionHealth(metadata);
  changed(); renderFields(); status(!ready ? "Подключись к кубу, чтобы загрузить поля и создать отчёт." : metadata.demo ? "Демонстрационные данные. Можно проверить выбор полей и фильтры." : "Поля куба загружены. Выбери макет отчёта.");
}
async function query() {
  if (!state.spec.measures.length && !state.spec.rows.length && !state.spec.columns.length) throw new Error("Добавь поле в Строки или Столбцы либо меру в Значения.");
  if (!state.spec.measures.length && !state.metadata.dimension_lists) throw new Error("Для списка без мер перезапусти сервер версии 0.1.6 через Start Excel.command и подключись заново.");
  const requested = preparedSpec(), version = generation; status("Выполняется запрос…");
  const result = await api("/api/query", requested);
  if (result.complete !== true || result.spec_version !== 2) throw new Error("Для новых фильтров перезапусти локальный сервер через Start Excel.command и подключись заново.");
  if (!requested.measures.length && result.dimensions_only !== true) throw new Error("Локальный сервер не поддерживает список без мер. Обнови его до версии 0.1.6.");
  if (version !== generation) throw new Error("Макет изменился во время запроса. Выполни запрос ещё раз.");
  state.result = result; state.spec = migrateSpec(result.spec); renderLayout(); const table = $("result"); table.replaceChildren();
  const head = element("tr"); for (const caption of result.matrix.columns) head.append(element("th", caption)); table.append(head);
  for (const row of result.matrix.rows.slice(0, PREVIEW_ROWS)) { const tr = element("tr"); for (const value of row) tr.append(element("td", value === null ? "—" : typeof value === "number" ? value.toLocaleString("ru-RU") : String(value), typeof value === "number" ? "number" : "")); table.append(tr); }
  const total = result.matrix.rows.length;
  $("count").textContent = total > PREVIEW_ROWS ? `Показано ${PREVIEW_ROWS} из ${total} строк` : `Все строки: ${total}`;
  $("mdx").textContent = result.mdx;
  status(`${result.demo ? "Готово · демонстрационные данные" : "Готово · данные SSAS"} · Получено строк: ${total}`); return result;
}
function requireExcel() { if (!state.excel) throw new Error("Эта команда доступна в надстройке Excel. В браузере работает предпросмотр."); }
function validateReportSize(result, pivot = false) {
  if (result.complete !== true) throw new Error("Получен неполный результат. Выполни запрос ещё раз.");
  const data = pivot ? result.table : result.matrix;
  const headerRow = pivot ? 1 : 6;
  if (data.columns.length > 16384 || data.rows.length + headerRow > 1048576) throw new Error("Полный результат превышает размер листа Excel. Уменьши срез отчёта или перенеси часть полей из столбцов в строки.");
}
function safeMatrix(rows) {
  // Range.values treats null as "leave unchanged". An empty SSAS cell must
  // clear the previous slice's contents, including when the table is resized.
  return rows.map(row => row.map(value => value == null ? "" :
    typeof value === "string" && /^[=+\-@]/.test(value) ? "'" + value : value));
}
function uniqueName(prefix) { return `${prefix}_${Date.now().toString(36)}`.slice(0, 31); }
async function writeReport(refresh) {
  requireExcel();
  let refreshSheetId = null;
  if (refresh) {
    await Excel.run(async context => {
      const sheet = context.workbook.worksheets.getActiveWorksheet(); sheet.load("id"); await context.sync();
      const setting = context.workbook.settings.getItemOrNullObject(`macSSAS.report.${sheet.id}`); setting.load("value"); await context.sync();
      if (setting.isNullObject) throw new Error("Выбери лист отчёта, созданный Mac SSAS.");
      const saved = setting.value;
      if (saved.cube !== state.metadata.cube || saved.catalog !== state.metadata.catalog || saved.demo !== state.metadata.demo) throw new Error("Этот отчёт создан для другого подключения. Подключись к его кубу.");
      for (const role of ["rows", "columns", "measures"]) if (saved.spec[role].some(id => !state.metadata.fields.some(field => field.id === id))) throw new Error("Поля сохранённого отчёта изменились. Создай новый макет.");
      refreshSheetId = sheet.id;
      state.spec = migrateSpec(saved.spec);
      for (const id of [...state.spec.filters.map(f => f.field), ...state.spec.valueFilters.map(f => f.measure)]) if (!state.metadata.fields.some(field => field.id === id)) throw new Error("Поля фильтров сохранённого отчёта изменились. Создай новый макет.");
      changed();
    });
  }
  const result = await query();
  validateReportSize(result);
  await Excel.run(async context => {
    const sheet = refresh ? context.workbook.worksheets.getItem(refreshSheetId) : context.workbook.worksheets.add(uniqueName("OLAP"));
    sheet.load("id"); await context.sync();
    const key = `macSSAS.report.${sheet.id}`;
    if (refresh) {
      const saved = context.workbook.settings.getItem(key); saved.load("value"); await context.sync();
      if (saved.value.address) {
        const previous = sheet.getRange(saved.value.address); previous.load("rowCount,columnCount");
        const destination = sheet.getRangeByIndexes(5, 0, result.matrix.rows.length + 1, result.matrix.columns.length); destination.load("values");
        await context.sync();
        for (let r = 0; r < destination.values.length; r++) for (let c = 0; c < destination.values[r].length; c++) {
          if ((r >= previous.rowCount || c >= previous.columnCount) && destination.values[r][c] !== "" && destination.values[r][c] !== null) throw new Error("Новый отчёт затрагивает заполненные ячейки. Создай новый лист.");
        }
        previous.clear();
      }
    }
    const block = [[result.demo ? "Демонстрационный отчёт" : "Отчёт SSAS", result.cube], ["Фильтры", result.filter_summary], ["Обновлён", new Date().toLocaleString("ru-RU")]];
    sheet.getRange("A1:B3").values = safeMatrix(block);
    const values = safeMatrix([result.matrix.columns, ...result.matrix.rows]);
    const range = sheet.getRangeByIndexes(5, 0, values.length, values[0].length); range.values = values;
    sheet.getRangeByIndexes(5, 0, 1, values[0].length).format.fill.color = "#E3EEE7";
    range.format.autofitColumns(); range.load("address"); await context.sync();
    context.workbook.settings.add(key, {cube: state.metadata.cube, catalog: state.metadata.catalog, demo: result.demo, spec: result.spec,
      address: range.address.split("!").pop()});
    sheet.activate(); await context.sync();
  }); status("Отчёт записан в Excel. Его макет сохранён в книге.");
}
async function createPivot() {
  requireExcel();
  if (!state.metadata.demo && !state.metadata.connection?.server) throw new Error("Для сохранения связи сводной с кубом перезапусти сервер версии 0.1.7 и подключись заново.");
  if (!Office.context.requirements.isSetSupported("ExcelApi", "1.8")) throw new Error("Этой версии Excel не хватает API сводных таблиц.");
  const preview = await query(), version = generation;
  status("Загружается источник сводной с полями фильтров…");
  let result;
  try { result = await api("/api/pivot", preview.spec); }
  catch (error) {
    if (error.message === "Unknown endpoint") throw new Error("Для фильтров внутри сводной перезапусти сервер через Start Excel.command и подключись заново.");
    throw error;
  }
  if (version !== generation) throw new Error("Макет изменился во время загрузки. Создай сводную ещё раз.");
  if (result.complete !== true || result.pivot_version !== 1) throw new Error("Для фильтров внутри сводной обнови локальный сервер и подключись заново.");
  if (!result.table.rows.length) throw new Error("В срезе нет строк для сводной.");
  validateReportSize(result, true);
  const filterCount = result.pivot_fields.filter(field => field.role === "filters").length;
  const usedCaptions = new Set();
  const captions = result.table.columns.map(caption => {
    let unique = caption, suffix = 2;
    while (usedCaptions.has(unique)) unique = `${caption} (${suffix++})`;
    usedCaptions.add(unique); return unique;
  });
  await Excel.run(async context => {
    const dataSheet = context.workbook.worksheets.add(uniqueName("OLAP_Data"));
    const pivotSheet = context.workbook.worksheets.add(uniqueName("OLAP_Pivot"));
    const values = safeMatrix([captions, ...result.table.rows]);
    const range = dataSheet.getRangeByIndexes(0, 0, values.length, captions.length); range.values = values;
    const table = dataSheet.tables.add(range, true); table.name = uniqueName("OLAPData");
    // Leave space above the body for Excel's report-filter rows and our header.
    const pivot = pivotSheet.pivotTables.add(uniqueName("OLAPPivot"), table, filterCount ? `A${7 + filterCount}` : "A5");
    for (let i = 0; i < result.pivot_fields.length; i++) {
      const hierarchy = pivot.hierarchies.getItem(captions[i]);
      const role = result.pivot_fields[i].role;
      if (role === "rows") pivot.rowHierarchies.add(hierarchy);
      else if (role === "columns") pivot.columnHierarchies.add(hierarchy);
      else if (role === "filters") pivot.filterHierarchies.add(hierarchy);
      else if (role === "measures") pivot.dataHierarchies.add(hierarchy);
    }
    pivotSheet.getRange("A1").values = [[result.demo ? "Демонстрационные данные" : `Срез: ${result.cube}`]];
    pivotSheet.getRange("A2").values = safeMatrix([[`Загруженный срез: ${result.filter_summary}`]]);
    pivotSheet.getRange("A3").values = [["Выбирай значения в фильтрах сводной. Для расширения среза создай её заново в панели."]];
    pivotSheet.activate(); await context.sync();
    const fields = result.pivot_fields.map((field,i) => ({id:field.id, column:captions[i], kind:field.role === "measures" ? "measure" : "hierarchy"}));
    if (pendingPivotOptions()) {
      await bindPivotFields(context,pivot,fields);
      const original=await capturePivotOptions(context,pivot,fields);
      await restorePivotOptions(context,pivot,fields,result.spec,withPivotOptions(original,pivotEditor.options,fields));
    }
    await savePivotRecord(context,pivot,dataSheet,table,result,fields);
    pivotEditor.options={fields:{},layout:{}};
  }); status(filterCount ? "Создана сводная Excel с фильтрами на листе и её источник." : "Создана сводная Excel и лист с её исходными данными.");
}
async function action(fn) {
  if (actionDepth > 0) return;
  actionDepth++;
  for (const button of document.querySelectorAll("button")) button.disabled = true;
  try { await fn(); } catch (error) { status(error.message, true); }
  finally { actionDepth--; for (const button of document.querySelectorAll("button")) button.disabled = !!button.settingsDisabled; updatePresetButtons(); updatePickerControls(); updateReportButtons(); updateConnectionButtons(); if (state.excel && !pivotEditor.target) schedulePivotSelection(); }
}
for (const zone of document.querySelectorAll(".zone[data-role]")) {
  zone.ondragover = event => { event.preventDefault(); zone.classList.add("dragover"); };
  zone.ondragleave = () => zone.classList.remove("dragover");
  zone.ondrop = event => { event.preventDefault(); zone.classList.remove("dragover"); place(event.dataTransfer.getData("text/plain"), zone.dataset.role); };
}
$("search").oninput = renderFields;
$("member-search").oninput = () => {
  clearTimeout(pickerTimer); pickerSequence++;
  if (picker) { picker.loading = true; picker.hasMore = false; picker.offset = 0; picker.members = []; renderMemberList(); pickerMessage("Поиск значений…"); }
  pickerTimer = setTimeout(() => loadMembers(), 300);
};
$("member-level").onchange = () => {
  if (!picker) return;
  clearTimeout(pickerTimer); picker.level = $("member-level").value; picker.selected.clear(); picker.all = true;
  picker.members = []; picker.hasMore = false; picker.offset = 0; renderMemberList(); loadMembers();
};
$("member-more").onclick = () => loadMembers(true);
$("member-all").onclick = () => { if (picker) { picker.all = true; picker.selected.clear(); renderMemberList(); } };
$("member-reset").onclick = () => { if (picker) { picker.all = false; picker.selected.clear(); renderMemberList(); } };
$("member-apply").onclick = applyMemberPicker;
$("member-cancel").onclick = closeMemberPicker;
$("member-dialog").oncancel = event => { event.preventDefault(); closeMemberPicker(); };
$("query").onclick = () => action(query);
$("insert").onclick = () => action(() => writeReport(false));
$("refresh").onclick = () => action(() => writeReport(true));
$("pivot").onclick = () => action(createPivot);
$("pivot-apply").onclick = () => action(() => applyCurrentPivot(false));
$("pivot-reload").onclick = () => action(() => applyCurrentPivot(true));
$("pivot-read").onclick = () => syncPivotSelection(true);
$("pivot-options").onclick = () => action(openPivotOptions);
$("field-options-cancel").onclick = closeFieldOptions;
$("field-options-save").onclick = saveFieldOptions;
$("field-options-dialog").oncancel = event=>{event.preventDefault();closeFieldOptions();};
$("pivot-options-cancel").onclick = closePivotOptions;
$("pivot-options-save").onclick = savePivotOptions;
$("pivot-options-dialog").oncancel = event=>{event.preventDefault();closePivotOptions();};
for (const [id,kind] of Object.entries({"format-number":"number","format-decimal":"decimal","format-percent":"percent","format-general":"original"})) $(id).onclick=()=>choosePivotNumberFormat(kind);
$("connection-check").onclick = () => ["reload", "changed"].includes(connectionHealth.state) ? location.reload() : checkConnection(true);
$("connection-open").onclick = openConnectionForm;
$("connection-disconnect").onclick = () => action(disconnectCube);
$("appearance-toggle").onclick = cycleAppearance;
$("preset-save").onclick = savePreset;
$("preset-new").onclick = newPreset;
$("preset-edit").onclick = editPreset;
$("preset-cancel").onclick = cancelPresetEdit;
$("preset-delete").onclick = deletePreset;
$("connection-preset").onchange = selectPreset;
$("connect-form").onsubmit = event => {
  event.preventDefault();
  if (presetBusy || actionDepth > 0) return;
  if (location.protocol !== "https:") return status("Для подключения к рабочему кубу запусти Start Excel.command. Этот режим предназначен для демонстрации.", true);
  const form = event.currentTarget; const body = Object.fromEntries(new FormData(form));
  let draft;
  try { draft = preparePresetDraft(body, true); }
  catch (error) { presetStatus(error.message, true); $("preset-name").focus(); return; }
  form.elements.password.value = "";
  return action(async () => {
    connectionHealth.revision++;
    connectionHealth.pending?.abort(); connectionHealth.pending = null;
    connectionHealth.connecting = true; presetBusy = true; updatePresetButtons();
    renderConnectionHealth(); status("Подключение к SSAS…");
    try {
      setMetadata(await api("/api/connect", body), true);
      try { commitPreset(draft); $("connection").open = false; }
      catch (error) {
        presetStatus(error.message, true); $("connection").open = true;
        status("Подключено к SSAS, но пресет не удалось сохранить. Параметры остаются в форме.", true);
      }
    }
    finally { body.password = ""; presetBusy = false; connectionHealth.connecting = false; updatePresetButtons(); renderConnectionHealth(); scheduleConnectionCheck(0); }
  });
};
loadAppearance();
loadPresets();
if (typeof Office !== "undefined") Office.onReady(info => { state.excel = info.host === Office.HostType.Excel; updatePivotButtons(); if (state.excel) initializePivotEditing(); });
action(async () => {
  try { const metadata = await api("/api/metadata"); setMetadata(metadata); }
  finally { startConnectionMonitor(); }
});
