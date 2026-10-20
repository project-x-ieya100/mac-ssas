/* Connection checks use the existing authenticated session; no credentials are retained here. */
const CONNECTION_POLL_MS = 20000;
const connectionHealth = {state: "checking", checkedAt: null, revision: 0, requests: 0,
  connecting: false, disconnecting: false, started: false, timer: null, pending: null};
function renderConnectionHealth() {
  const health = connectionHealth;
  let phase = health.disconnecting ? "closing" : health.connecting ? "connecting" : health.state;
  if (phase === "connected" && health.requests) phase = "busy";
  if (phase === "connected" && (!health.checkedAt || Date.now() - health.checkedAt > 45000)) phase = "stale";
  const labels = {
    demo: ["neutral", "Деморежим — куб не подключён", "Используются демонстрационные данные."],
    unconfigured: ["idle", "Куб не подключён", "Укажи параметры подключения и нажми «Подключиться»."],
    checking: ["pending", "Проверяем связь с кубом…", "Проверка текущей сессии SSAS."],
    connecting: ["pending", "Подключаемся к кубу…", "Ожидаем ответ SSAS."],
    connected: ["online", "Подключено к кубу", "Автопроверка каждые 20 с."],
    idle: ["idle", "Отключено от куба", "Подключение закрыто вручную. Макет и данные в книге сохранены."],
    closing: ["pending", "Отключаемся от куба…", "Закрываем текущую сессию SSAS."],
    busy: ["pending", "Запрос к кубу…", "Сессия занята. Проверим связь после завершения запроса."],
    stale: ["pending", "Связь требует проверки", "Ожидаем новый ответ куба."],
    disconnected: ["offline", "Соединение с кубом потеряно", "Загруженные данные сохранены. Для обновления подключись заново."],
    offline: ["offline", "Локальный сервер не отвечает", "Проверь, запущено ли приложение Mac SSAS. Данные в книге сохранены."],
    reload: ["offline", "Панель нужно перезагрузить", "Локальный сервер перезапущен. Обнови панель для продолжения."],
    changed: ["pending", "Подключение изменено в другом окне", "Обнови панель, чтобы загрузить поля текущего куба."]
  };
  const [kind, title, hint] = labels[phase] || labels.stale;
  $("pane-shell").className = `theme-${kind}`;
  $("connection-health").className = `connection-health ${kind}`;
  $("connection-title").textContent = title;
  $("connection-symbol").textContent = kind === "online" ? "●" : kind === "offline" ? "!" : ["neutral","idle"].includes(kind) ? "○" : "…";
  $("connection-cube").textContent = cubeReady() && !state.metadata.demo
    ? `${state.metadata.cube} · ${state.metadata.connection?.server || "SSAS"}` : "";
  const checked = health.checkedAt ? `Последний ответ: ${new Date(health.checkedAt).toLocaleTimeString("ru-RU")}. ` : "";
  $("connection-detail").textContent = checked + hint;
  updateConnectionButtons();
  updateReportButtons();
}
function updateConnectionButtons() {
  const reload = ["reload", "changed"].includes(connectionHealth.state);
  $("connection-check").textContent = reload ? "Обновить панель" : "Проверить связь";
  $("connection-check").disabled = actionDepth > 0 || connectionHealth.connecting || !!connectionHealth.pending;
  $("connection-open").disabled = actionDepth > 0;
  $("connection-disconnect").disabled = actionDepth > 0 || pivotEditor.busy || connectionHealth.requests > 0 || connectionHealth.connecting || connectionHealth.disconnecting
    || !state.metadata?.disconnect_available || state.metadata.demo || ["unconfigured","idle","reload","changed","offline"].includes(connectionHealth.state);
  $("connection-disconnect").title = state.metadata?.disconnect_available ? "Закрыть сессию SSAS; локальный сервис продолжит работать." : "Для отключения нужен сервер Mac SSAS 0.1.12. Перезапусти Start Excel.command.";
}
function resetConnectionHealth(metadata) {
  connectionHealth.revision++;
  connectionHealth.pending?.abort(); connectionHealth.pending = null;
  connectionHealth.state = metadata.connection_state === "unconfigured" ? "unconfigured" : metadata.demo ? "demo" : metadata.connection_state === "idle" ? "idle" : "checking";
  connectionHealth.checkedAt = null;
  renderConnectionHealth();
}
function connectionFailure(phase) {
  connectionHealth.revision++;
  connectionHealth.pending?.abort(); connectionHealth.pending = null;
  connectionHealth.state = phase;
  renderConnectionHealth();
  scheduleConnectionCheck();
}
function sameConnectionIdentity(identity) {
  if (!state.metadata || !identity) return false;
  if (state.metadata.connection_state === "unconfigured") return identity.unconfigured === true;
  if (state.metadata.demo) return identity.demo === true;
  const expected = connectionIdentity();
  return identity.demo === false && ["server", "port", "catalog", "cube"].every(key => String(identity[key]) === String(expected[key]));
}
function scheduleConnectionCheck(delay = CONNECTION_POLL_MS) {
  if (!connectionHealth.started) return;
  clearTimeout(connectionHealth.timer);
  connectionHealth.timer = setTimeout(() => checkConnection(), delay);
}
async function checkConnection(force = false) {
  if (connectionHealth.pending || connectionHealth.connecting || connectionHealth.disconnecting) return;
  if (document.hidden) { scheduleConnectionCheck(); return; }
  if (connectionHealth.requests) { renderConnectionHealth(); scheduleConnectionCheck(); return; }
  const revision = connectionHealth.revision, controller = new AbortController();
  connectionHealth.pending = controller;
  // Routine probes keep the last verified palette, avoiding a full-pane flash
  // every 20 seconds. Explicit checks and unknown/stale sessions show progress.
  if (force || ["checking", "stale", "busy"].includes(connectionHealth.state)) {
    if (!["reload", "changed"].includes(connectionHealth.state)) connectionHealth.state = "checking";
  }
  renderConnectionHealth();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch("/api/connection", {method: "POST", headers: {"Content-Type": "application/json", "X-OLAP-Token": token},
      body: JSON.stringify({force}), signal: controller.signal});
    if (revision !== connectionHealth.revision) return;
    if (response.status === 403) { connectionFailure("reload"); return; }
    if (!response.ok) throw new Error("Connection check failed");
    const data = await response.json();
    if (revision !== connectionHealth.revision) return;
    if (data.state === "busy") connectionHealth.state = "busy";
    else if (!state.metadata) connectionHealth.state = "reload";
    else if (!sameConnectionIdentity(data.identity)) connectionHealth.state = "changed";
    else {
      connectionHealth.state = ["connected", "disconnected", "demo", "idle", "unconfigured"].includes(data.state) ? data.state : "stale";
      if (["idle", "unconfigured"].includes(data.state)) connectionHealth.checkedAt = null;
      if (Number.isFinite(data.age_seconds) && data.age_seconds >= 0) connectionHealth.checkedAt = Date.now() - data.age_seconds * 1000;
    }
    renderConnectionHealth();
  } catch {
    if (revision === connectionHealth.revision) connectionFailure("offline");
  } finally {
    clearTimeout(timeout);
    if (connectionHealth.pending === controller) {
      connectionHealth.pending = null;
      updateConnectionButtons();
      scheduleConnectionCheck(connectionHealth.state === "busy" ? 3000 : CONNECTION_POLL_MS);
    }
  }
}
async function disconnectCube() {
  if (pivotEditor.busy || connectionHealth.requests || connectionHealth.disconnecting) throw new Error("Дождись завершения текущей операции перед отключением.");
  if (!state.metadata?.disconnect_available) throw new Error("Для отключения нужен сервер Mac SSAS 0.1.12. Перезапусти Start Excel.command.");
  connectionHealth.revision++;
  connectionHealth.pending?.abort(); connectionHealth.pending=null;
  connectionHealth.disconnecting=true; renderConnectionHealth();
  try {
    const metadata=await api("/api/disconnect");
    if (!sameConnection(connectionIdentity(metadata))) { connectionFailure("changed"); throw new Error("Подключение изменилось в другой панели. Обнови панель."); }
    state.metadata=metadata;
    connectionHealth.state=metadata.connection_state === "unconfigured" ? "unconfigured" : metadata.demo ? "demo" : "idle"; connectionHealth.checkedAt=null;
    $("connect-form").elements.password.value="";
    status("Соединение с кубом закрыто. Макет и данные в книге сохранены.");
  } finally {
    connectionHealth.disconnecting=false; renderConnectionHealth(); scheduleConnectionCheck();
  }
}
function startConnectionMonitor() {
  if (connectionHealth.started) return;
  connectionHealth.started = true;
  const resume = () => {
    if (document.hidden) return;
    renderConnectionHealth();
    checkConnection();
  };
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("focus", resume);
  checkConnection();
}
function openConnectionForm() {
  $("connection").open = true;
  $("connection").scrollIntoView({behavior: "smooth", block: "start"});
  $("connect-form").elements.password.focus({preventScroll: true});
}
