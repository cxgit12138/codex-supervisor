function panelControls(invoke, selectThread, refresh) {
  const $ = id => document.getElementById(id);
  const sessionBox = $("session-config");
  const globalBox = $("global-config");
  const sessionModel = $("session-model");
  const sessionEffort = $("session-effort");
  const modelSelect = $("model-select");
  const effortSelect = $("effort-select");
  const desktop = $("open-desktop");
  const card = $("current-card");
  const recent = $("recent");
  const workspace = thread => thread.projectName || "";
  let home, catalog, loading, saving, generation = 0, recentKey;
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
    const available = Boolean(home && catalog && !saving);
    for (const select of [sessionModel, sessionEffort, modelSelect, effortSelect]) select.disabled = !available;
    desktop.disabled = !home || saving;
    if (!home) return;
    const { current, defaults, selection } = home;
    desktop.checked = defaults.openDesktop;
    const pending = Boolean(selection.model || selection.effort);
    $("sync-badge").textContent = pending ? "已切换同步" : current ? "同步自 Codex" : "跟随默认";
    if (!available) return;
    const models = catalog.models.map(item => [item.id, item.displayName]);
    const fallbackModel = defaults.model || catalog.configuredModel;
    const fallbackEffort = defaults.effort || catalog.configuredEffort;
    const model = selection.model || current?.model || "";
    const effort = selection.effort || ((!selection.model || selection.model === current?.model) && current?.effort) || "";
    const follow = value => value ? "跟随默认（" + value + "）" : "跟随默认";
    const levels = value => efforts(value).map(level => [level, level]);
    options(sessionModel, models, model, follow(current?.model || fallbackModel));
    options(sessionEffort, levels(model || fallbackModel), effort, follow(current?.effort || fallbackEffort));
    options(modelSelect, models, defaults.model, "跟随 Codex");
    options(effortSelect, levels(fallbackModel), defaults.effort, "跟随 Codex");
  }

  async function loadModels() {
    if (loading || catalog) return;
    const since = generation;
    loading = true;
    try {
      const next = await invoke("model_catalog", {});
      if (since === generation) catalog = next;
    } catch (err) {
      if (since === generation) $("settings-feedback").textContent = err.message;
    } finally {
      if (since === generation) {
        loading = false;
        draw();
      }
    }
  }

  function update(next) {
    const { current } = next;
    if (current && home?.current?.threadId === current.threadId && current.model && home.current.model !== current.model) beam(sessionBox);
    home = next;
    card.hidden = !current;
    $("unbound").hidden = Boolean(current);
    $("binding-badge").textContent = current ? "已绑定" : "待派单";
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

  async function save(event) {
    const input = event.target;
    const session = input === sessionModel || input === sessionEffort;
    const changingModel = input === sessionModel || input === modelSelect;
    const status = $(session ? "session-feedback" : "settings-feedback");
    const patch = input === desktop ? { openDesktop: input.checked } :
      changingModel ? { model: input.value } : { effort: input.value };
    if (changingModel) {
      const selection = session ? home.selection : home.defaults;
      const fallback = session ? home.current?.model || home.defaults.model || catalog.configuredModel : catalog.configuredModel;
      if (selection.effort && !efforts(input.value || fallback).includes(selection.effort)) patch.effort = "";
    }
    const threadId = home.current?.threadId ?? null;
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
    loading = saving = false;
    clearTimeout(beamTimer);
    for (const box of [sessionBox, globalBox]) box.classList.remove("beam");
    card.hidden = true;
    recent.replaceChildren();
    for (const id of ["current-name", "current-meta"]) $(id).textContent = "";
    for (const select of [sessionModel, sessionEffort, modelSelect, effortSelect]) select.replaceChildren();
    desktop.checked = false;
    for (const id of ["session-feedback", "settings-feedback"]) $(id).textContent = "";
    draw();
  }
  return { update, loadModels, reset };
}
