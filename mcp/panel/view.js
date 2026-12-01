
function startPanel(call, openLink, openFile) {
  const $ = id => document.getElementById(id);
  const notice = $("panel-notice");
  const pages = ["home", "thread", "prefs", "usage"];
  const nav = $("panel-nav");
  const empty = { sessions: [], active: null, activeThreadId: null };
  let launchTicket, ticket, threadId, etag, timer, request, scope, page, opening, lastBinding, passiveReconnect;
  let usageRequest;
  const invoke = (name, args = {}) => call(name, { ...args, ticket }, scope.signal);
  const render = chatRenderer(selectThread, refresh, { openLink, openFile });
  const controls = panelControls(invoke, selectThread, refresh);
  const updateButton = $("update-button");
  const updateStatus = $("update-status");
  const dialog = $("update-dialog");
  const checkButton = $("check-update");
  const ignoreButton = $("ignore-update");
  let availableUpdate, ignoredVersion, dialogVersion;

  async function checkUpdates(force = false) {
    const parent = scope;
    if (checkButton.disabled) return;
    checkButton.disabled = true;
    if (force) updateStatus.textContent = "正在检查…";
    try {
      const result = await invoke("check_updates", { force });
      if (scope !== parent || parent.signal.aborted) return;
      const ignored = result.ignored || (result.next && result.next.version === ignoredVersion);
      availableUpdate = ignored ? null : result.next;
      updateButton.hidden = !availableUpdate;
      updateStatus.textContent = availableUpdate ? "发现 v" + availableUpdate.version :
        ignored ? "已忽略当前可用版本" : "当前已是最新版本";
    } catch (error) {
      if (scope === parent && !parent.signal.aborted) updateStatus.textContent = "检查更新失败。 " + error.message;
    } finally {
      if (scope === parent) checkButton.disabled = false;
    }
  }

  updateButton.onclick = () => {
    dialogVersion = availableUpdate.version;
    $("current-version").textContent = $("version").textContent;
    $("latest-version").textContent = "v" + dialogVersion;
    $("release-notes").href = availableUpdate.notesUrl;
    const download = $("download-zip");
    download.hidden = !availableUpdate.zipUrl;
    if (availableUpdate.zipUrl) download.href = availableUpdate.zipUrl;
    $("ignore-status").textContent = "";
    dialog.showModal();
  };

  ignoreButton.onclick = async () => {
    const parent = scope;
    const version = dialogVersion;
    ignoreButton.disabled = true;
    try {
      await invoke("save_settings", { patch: { ignoredUpdateVersion: version } });
      if (scope !== parent || parent.signal.aborted) return;
      ignoredVersion = version;
      if (availableUpdate?.version === version) {
        availableUpdate = null;
        updateButton.hidden = true;
        updateStatus.textContent = "已忽略 v" + version;
      }
      dialog.close();
    } catch (error) {
      if (scope === parent && !parent.signal.aborted) $("ignore-status").textContent = error.message;
    } finally {
      if (scope === parent) ignoreButton.disabled = false;
    }
  };
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  checkButton.onclick = () => checkUpdates(true);
  for (const id of ["release-notes", "download-zip"]) $(id).onclick = event => {
    const parent = scope;
    const opened = openLink(event.currentTarget.href);
    if (!opened) return;
    event.preventDefault();
    opened.catch(error => {
      if (scope === parent) $("ignore-status").textContent = error.message;
    });
  };

  function show(next) {
    page = next;
    for (const id of pages) $(id).hidden = id !== next;
    $("back").hidden = next === undefined || next === "home";
  }

  function selectThread(id) {
    threadId = id;
    etag = undefined;
    show("thread");
    refresh();
  }

  function cancelRequest() {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  }

  async function refresh() {
    cancelRequest();
    if (!scope || document.hidden) return;
    const pending = new AbortController();
    request = pending;
    try {
      if (!ticket) {
        const connectArgs = launchTicket ? { ticket: launchTicket } : {};
        if (passiveReconnect) connectArgs.passive = true;
        const grant = await call("connect_panel", connectArgs, pending.signal);
        if (request !== pending) return;
        if (!grant.ticket) {
          controls.draft();
          notice.hidden = true;
          show("home");
          return;
        }
        ticket = grant.ticket;
        threadId = grant.threadId ?? undefined;
        passiveReconnect = false;
      }
      const state = await call("read_panel", { ticket, threadId, etag }, pending.signal);
      if (request !== pending) return;
      if (!state.unchanged) {
        etag = state.etag;
        threadId = state.activeThreadId ?? undefined;
        notice.hidden = true;
        nav.hidden = false;
        controls.update(state.home);
        ignoredVersion = state.home.defaults?.ignoredUpdateVersion;
        if (availableUpdate && availableUpdate.version === ignoredVersion) {
          availableUpdate = null;
          updateButton.hidden = true;
          updateStatus.textContent = "已忽略 v" + ignoredVersion;
          if (dialog.open) dialog.close();
        }
        const bound = state.home.current?.threadId;
        if (opening) {
          show(threadId ? "thread" : "home");
          opening = false;
          controls.loadModels();
          checkUpdates();
        } else if (!lastBinding && bound && page === "home" && !threadId) {
          selectThread(bound);
          return;
        }
        lastBinding = bound;
        render(state);
      }
    } catch (err) {
      if (request !== pending) return;
      if (err.code === "MCP_SERVER_UNAVAILABLE") {
        notice.textContent = err.message;
        return;
      }
      passiveReconnect = true;
      clear();
      notice.textContent = err.message;
      timer = setTimeout(refresh, 5000);
    } finally {
      if (request === pending) timer = setTimeout(refresh, ticket ? 1400 : 3000);
    }
  }

  function clear() {
    cancelRequest();
    scope?.abort();
    scope = new AbortController();
    usageRequest = undefined;
    $("usage-data").hidden = true;
    for (const id of ["usage-status", "usage-periods", "usage-coverage", "heatmap", "day-detail"]) $(id).textContent = "";
    availableUpdate = null;
    ignoredVersion = undefined;
    updateButton.hidden = true;
    updateStatus.textContent = "";
    checkButton.disabled = ignoreButton.disabled = false;
    if (dialog.open) dialog.close();
    ticket = undefined;
    threadId = etag = lastBinding = undefined;
    opening = true;
    render(empty, true);
    controls.reset();
    show();
    nav.hidden = true;
    notice.hidden = false;
    notice.textContent = "正在连接当前对话…";
  }

  function reset(nextTicket) {
    passiveReconnect = false;
    clear();
    launchTicket = nextTicket;
    refresh();
  }

  $("back").onclick = () => show("home");
  $("prefs-nav").onclick = () => {
    show("prefs");
    controls.loadModels();
  };
  $("usage-nav").onclick = async () => {
    show("usage");
    const parent = scope;
    const request = usageRequest = Symbol();
    const status = $("usage-status");
    $("usage-data").hidden = true;
    status.textContent = "正在读取用量…";
    try {
      const data = await invoke("read_usage");
      if (scope !== parent || parent.signal.aborted || page !== "usage" || usageRequest !== request) return;
      renderUsage(data);
      $("usage-data").hidden = false;
      status.textContent = "";
    } catch (err) {
      if (scope === parent && page === "usage" && usageRequest === request) status.textContent = err.message;
    }
  };
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("pagehide", () => {
    cancelRequest();
    scope?.abort();
  });
  return { reset };
}
