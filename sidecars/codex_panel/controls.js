function panelControls(invoke, selectThread, refresh) {
  const $ = id => document.getElementById(id);
  const sessionBox = $("session-config");
  const globalBox = $("global-config");
  const sessionModel = $("session-model");
  const sessionEffort = $("session-effort");
  const modelSelect = $("model-select");
  const effortSelect = $("effort-select");
  const modelControls = [sessionModel, sessionEffort, modelSelect, effortSelect];
  const desktop = $("open-desktop");
  const card = $("current-card");
  const recent = $("recent");
  const unbound = $("unbound");
  const unboundText = unbound.textContent;
  const workspace = thread => thread.projectName || "";
  let home, catalog, loading, saving, generation = 0, recentKey, pendingForce = false;
  let beamTimer;

  function beam(box) {
    clearTimeout(beamTimer);
    sessionBox.classList.remove("beam");
    globalBox.classList.remove("beam");
    void box.offsetWidth;
    box.classList.add("beam");
    beamTimer = setTimeout(() => box.classList.remove("beam"), 550);
  }

  function options(select, choices, value, follow) {
    const key = JSON.stringify([choices, value, follow]);
    if (select.dataset.options === key && select.value === value) return;
    select.dataset.options = key;
    select.replaceChildren(new Option(follow, ""), ...choices.map(([id, label]) => new Option(label, id)));
    if (value && !choices.some(([id]) => id === value)) select.add(new Option(value, value));
    select.value = value;
  }

  function efforts(model) {
    const definition = model ? catalog.models.find(item => item.id === model) : catalog.models.find(item => item.isDefault);
    return definition?.supportedReasoningEfforts || [];
  }

  function draw() {
    const hasModels = Array.isArray(catalog?.models) && catalog.models.length > 0;
    for (const select of modelControls) select.disabled = !home || !hasModels || saving;
    desktop.disabled = !home || saving;
    if (!home) return;
    const { current, currentThreadId, currentModel, currentEffort, defaults, selection } = home;
    const hasAuthoritativeBound = currentModel !== undefined;
    const boundModel = hasAuthoritativeBound ? (currentModel || "") : (current?.model || "");
    const boundEffort = hasAuthoritativeBound ? (currentEffort || "") : (current?.effort || "");
    desktop.checked = defaults.openDesktop;
    const pending = Boolean(selection.model || selection.effort);
    $("sync-badge").textContent = pending ? "已切换同步" : currentThreadId ? "同步自 Codex" : "跟随默认";
    if (!hasModels) {
      const message = (catalog ? catalog.loading : loading) ? "正在加载模型列表…" : "模型列表暂不可用";
      for (const select of modelControls) options(select, [], "", message);
      return;
    }
    if (saving) return;
    const models = catalog.models.map(item => [item.id, item.displayName]);
    const fallbackModel = defaults.model || catalog.configuredModel;
    const fallbackEffort = defaults.effort || catalog.configuredEffort;
    const model = selection.model || boundModel || "";
    const effort = selection.effort || ((!selection.model || selection.model === boundModel) && boundEffort) || "";
    const follow = value => value ? "跟随默认（" + value + "）" : "跟随默认";
    const levels = value => efforts(value).map(level => [level, level]);
    const missingBoundModel = Boolean(currentThreadId && !boundModel && !selection.model);
    options(sessionModel, models, model, follow(boundModel || fallbackModel));
    options(sessionEffort, levels(model || fallbackModel), effort, follow(boundEffort || fallbackEffort));
    sessionEffort.disabled = missingBoundModel;
    options(modelSelect, models, defaults.model, "跟随 Codex");
    options(effortSelect, levels(fallbackModel), defaults.effort, "跟随 Codex");
  }

  async function loadModels(force = false) {
    if (loading) {
      if (force) pendingForce = true;
      return;
    }
    if (catalog && !(force && (catalog.fromCache || catalog.offline))) return;
    const since = generation;
    loading = true;
    draw();
    try {
      const next = await invoke("model_catalog", {});
      if (since === generation) catalog = next;
    } catch (err) {
      if (since === generation) $("settings-feedback").textContent = err.message;
    } finally {
      if (since === generation) {
        loading = false;
        draw();
        if (pendingForce) {
          pendingForce = false;
          if (!catalog || catalog.fromCache || catalog.offline) loadModels(true);
        }
      }
    }
  }
  function needsOnlineRefresh() {
    return !catalog || Boolean(catalog.fromCache || catalog.offline);
  }
  function needsOfflineRefresh() {
    return !catalog || Boolean(catalog.offline && !catalog.models?.length);
  }

  function update(next) {
    const { current, currentThreadId } = next;
    const boundId = currentThreadId ?? current?.threadId ?? null;
    if (current && home?.current?.threadId === current.threadId && current.model && home.current.model !== current.model) beam(sessionBox);
    home = next;
    card.hidden = !current;
    unbound.hidden = Boolean(current);
    unbound.textContent = boundId && !current ? "当前会话记录暂不可用" : unboundText;
    $("session-hint").hidden = false;
    $("binding-badge").textContent = boundId ? "已绑定" : "待派单";
    $("current-dot").className = "dot dot-" + (current?.status || "idle");
    $("current-name").textContent = current?.name || "";
    $("current-meta").textContent = current ? [workspace(current), current.model, current.effort].filter(Boolean).join(" · ") : "";

    const key = JSON.stringify(next.recent.map(({ threadId, status, name, cwd }) => [threadId, status, name, cwd]));
    if (key !== recentKey) {
      recentKey = key;
      recent.replaceChildren(...next.recent.map(item => {
        const button = document.createElement("button");
        const dot = document.createElement("i");
        const label = document.createElement("span");
        const title = document.createElement("span");
        const project = document.createElement("small");
        button.type = "button";
        dot.className = "dot dot-" + item.status;
        label.className = "session-label";
        title.textContent = item.name;
        project.textContent = workspace(item);
        label.append(title, project);
        button.append(dot, label);
        button.onclick = () => selectThread(item.threadId);
        return button;
      }));
      if (next.recent.length === 0) recent.textContent = "暂无监管会话";
    }
    draw();
  }

  function draft() {
    $("binding-badge").textContent = "草稿";
    $("sync-badge").textContent = "待开始";
    unbound.hidden = false;
    unbound.textContent = "发送第一条消息后，面板会自动连接到这个对话。";
    $("session-hint").hidden = true;
    for (const select of [sessionModel, sessionEffort]) options(select, [], "", "对话开始后可选");
    recent.textContent = "暂无监管会话";
  }

  async function save(event) {
    const input = event.target;
    const session = input === sessionModel || input === sessionEffort;
    const changingModel = input === sessionModel || input === modelSelect;
    const status = $(session ? "session-feedback" : "settings-feedback");
    const patch = input === desktop ? { openDesktop: input.checked } :
      changingModel ? { model: input.value } : { effort: input.value };
    if (changingModel) {
      const selection = session ? home.selection : home.defaults;
      const boundModel = home.currentModel !== undefined ? (home.currentModel || "") : (home.current?.model || "");
      const fallback = session ? boundModel || home.defaults.model || catalog.configuredModel : catalog.configuredModel;
      if (selection.effort && !efforts(input.value || fallback).includes(selection.effort)) patch.effort = "";
    }
    const threadId = home.currentThreadId ?? home.current?.threadId ?? null;
    const since = generation;
    saving = true;
    draw();
    try {
      const result = await invoke(session ? "save_session" : "save_settings", session ? { threadId, patch } : { patch });
      if (since !== generation) return;
      if (session && (home.current?.threadId ?? null) === threadId) home.selection = result.selection;
      else if (!session) home.defaults = result;
      status.textContent = session ? "已保存，下一轮生效" : "已保存";
      if (changingModel) beam(session ? sessionBox : globalBox);
      refresh();
    } catch (err) {
      if (since === generation) status.textContent = err.message;
    } finally {
      if (since === generation) {
        saving = false;
        draw();
      }
    }
  }

  card.onclick = () => selectThread(home.current.threadId);
  for (const input of [sessionModel, sessionEffort, modelSelect, effortSelect, desktop]) input.onchange = save;
  function reset() {
    generation++;
    home = catalog = recentKey = undefined;
    loading = saving = pendingForce = false;
    clearTimeout(beamTimer);
    for (const box of [sessionBox, globalBox]) box.classList.remove("beam");
    card.hidden = true;
    recent.replaceChildren();
    for (const id of ["current-name", "current-meta"]) $(id).textContent = "";
    for (const select of modelControls) {
      select.replaceChildren();
      delete select.dataset.options;
    }
    desktop.checked = false;
    for (const id of ["session-feedback", "settings-feedback"]) $(id).textContent = "";
    draw();
  }
  return { update, loadModels, needsOnlineRefresh, needsOfflineRefresh, reset, draft };
}

function renderUsage(data) {
  const $ = id => document.getElementById(id);
  const millions = n => n === 0 ? "0M" : n < 10000 ? "<0.01M" : (n / 1000000).toFixed(2) + "M";
  const titles = ["今天", "本周", "本月", "近一年"];
  $("usage-coverage").textContent = data.periods[3].partial ? "部分会话接管时没有累计用量，只统计已知的增量。" : "";
  $("usage-periods").replaceChildren(...data.periods.map((period, index) => {
    const card = document.createElement("article");
    const title = document.createElement("span");
    const value = document.createElement("strong");
    const cache = document.createElement("small");
    title.textContent = titles[index];
    value.textContent = millions(period.totalTokens);
    cache.textContent = "缓存命中 " + (period.hitRate === null ? "—" : (100 * period.hitRate).toFixed(1) + "%");
    card.append(title, value, cache);
    return card;
  }));
  const days = document.createDocumentFragment();
  const peak = Math.max(1, ...Object.values(data.days).map(day => day.totalTokens));
  const date = new Date(data.start + "T12:00:00");
  for (let i = 0; i < (date.getDay() + 6) % 7; i++) days.append(document.createElement("span"));
  for (let i = 0; i < 365; i++, date.setDate(date.getDate() + 1)) {
    const key = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    const day = data.days[key];
    const cell = document.createElement("button");
    cell.type = "button";
    cell.dataset.level = day?.totalTokens ? Math.min(4, Math.ceil(4 * Math.sqrt(day.totalTokens / peak))) : 0;
    const detail = key + (day ? " · 共 " + millions(day.totalTokens) + " · 输入 " + millions(day.inputTokens) +
      " · 缓存读取 " + (day.cacheSamples ? millions(day.cachedInputTokens) : "—") + " · 输出 " + millions(day.outputTokens) +
      " · 推理 " + (day.reasoningSamples ? millions(day.reasoningOutputTokens) : "—") : " · 无用量记录");
    cell.title = detail;
    cell.setAttribute("aria-label", detail);
    for (const event of ["mouseenter", "focus", "click"]) cell.addEventListener(event, () => { $("day-detail").textContent = detail; });
    days.append(cell);
  }
  $("heatmap").replaceChildren(days);
  $("day-detail").textContent = "";
}
