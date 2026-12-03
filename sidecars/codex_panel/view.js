
function startPanel(call, openLink, openFile) {
  const $ = id => document.getElementById(id);
  const notice = $("panel-notice");
  const pages = ["home", "thread", "prefs", "usage"];
  const nav = $("panel-nav");
  const empty = { sessions: [], active: null, activeThreadId: null };
  let launchTicket, ticket, selectedThreadId = null, initialTarget = null, etag, timer, request, scope, page, opening, lastBinding, passiveReconnect, wasDaemonOnline = false;
  let treeQuery = "", treeOffset = 0, treePageToken, offsetHistory = [], lastNextOffset = 0;
  let usageRequest, usageTimer;
  const invoke = (name, args = {}) => call(name, { ...args, ticket }, scope.signal);
  const render = chatRenderer(selectThread, refresh, { openLink, openFile }, {
    onQueryChange(nextQuery) {
      const normalized = String(nextQuery || "").trim();
      if (normalized === treeQuery) return;
      treeQuery = normalized;
      treeOffset = 0;
      treePageToken = undefined;
      offsetHistory = [];
      etag = undefined;
      refresh();
    },
    onPrevPage() {
      if (offsetHistory.length === 0 && treeOffset === 0) return;
      treeOffset = offsetHistory.length > 0 ? offsetHistory.pop() : 0;
      if (treeOffset === 0 && offsetHistory.length === 0) treePageToken = undefined;
      etag = undefined;
      refresh();
    },
    onNextPage() {
      offsetHistory.push(treeOffset);
      treeOffset = lastNextOffset;
      etag = undefined;
      refresh();
    },
  });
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
    if (next !== "usage") clearTimeout(usageTimer);
    const enteringThread = next === "thread" && page !== next;
    page = next;
    const panel = $("panel");
    if (panel?.dataset) panel.dataset.page = next || "";
    if (next !== "thread") render.closeTransientDrawer?.();
    for (const id of pages) $(id).hidden = id !== next;
    $("back").hidden = next === undefined || next === "home";
    if (enteringThread) render.refreshLayout?.(true);
  }

  function selectThread(id) {
    selectedThreadId = id;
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
    let retryDelay;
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
        initialTarget = grant.threadId ?? null;
        if (opening && initialTarget) selectedThreadId = initialTarget;
        passiveReconnect = false;
      }
      const wantThread = page === "thread" || (opening && selectedThreadId !== null);
      const readArgs = { ticket, threadId: wantThread ? selectedThreadId : null, etag };
      if (treeQuery) readArgs.query = treeQuery;
      if (treeOffset > 0) readArgs.offset = treeOffset;
      if (treeOffset > 0 && treePageToken) readArgs.pageToken = treePageToken;
      const state = await call("read_panel", readArgs, pending.signal);
      if (request !== pending) return;
      if (state.pageToken) treePageToken = state.pageToken;
      const nowDaemonOnline = state.unchanged ? wasDaemonOnline : Boolean(state.daemonOnline);
      if (state.daemonInstanceId && controls.needsOnlineRefresh?.(state.daemonInstanceId)) {
        controls.loadModels(true, state.daemonInstanceId);
      } else if (!opening && (nowDaemonOnline
        ? !state.daemonInstanceId && (!wasDaemonOnline || controls.needsOnlineRefresh?.())
        : wasDaemonOnline || controls.needsOfflineRefresh?.())) {
        controls.loadModels(true, state.daemonInstanceId);
      }
      wasDaemonOnline = nowDaemonOnline;
      if (!state.unchanged) {
        etag = state.etag;
        if (state.pageReset || (!state.hasPrevRoots && treeOffset > 0)) {
          treeOffset = 0;
          offsetHistory = [];
        }
        lastNextOffset = state.nextOffset ?? 0;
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
        const bound = state.home.currentThreadId ?? state.home.current?.threadId ?? null;
        if (opening) {
          const resolvedId = state.activeThreadId ?? null;
          selectedThreadId = resolvedId;
          initialTarget = null;
          show(resolvedId ? "thread" : "home");
          opening = false;
          controls.loadModels();
          checkUpdates();
        } else if (
          bound &&
          bound !== lastBinding &&
          ((page === "home" && !selectedThreadId) || (page === "thread" && selectedThreadId === lastBinding))
        ) {
          lastBinding = bound;
          selectThread(bound);
          return;
        } else if (page === "thread" && !state.activeThreadId) {
          selectedThreadId = null;
          etag = undefined;
          lastBinding = bound;
          show("home");
          render(state, false, { closeDrawerOnHome: true });
          return;
        }
        lastBinding = bound;
        render(state);
      }
      if (page === "thread") render.refreshLayout?.();
    } catch (err) {
      if (request !== pending) return;
      if (err.code === "PANEL_RETRYABLE") {
        retryDelay = 1000;
        return;
      }
      passiveReconnect = true;
      launchTicket = undefined;
      clear();
      notice.textContent = err.message;
      // clear() resets `request`, so schedule the single reconnect timer explicitly here
      timer = setTimeout(refresh, 5000);
    } finally {
      if (request === pending) timer = setTimeout(refresh, retryDelay ?? (ticket ? 1400 : 3000));
    }
  }

  function clear() {
    cancelRequest();
    scope?.abort();
    scope = new AbortController();
    usageRequest = undefined;
    clearTimeout(usageTimer);
    $("usage-data").hidden = true;
    for (const id of ["usage-status", "usage-periods", "usage-coverage", "heatmap", "day-detail"]) $(id).textContent = "";
    availableUpdate = null;
    ignoredVersion = undefined;
    updateButton.hidden = true;
    updateStatus.textContent = "";
    checkButton.disabled = ignoreButton.disabled = false;
    if (dialog.open) dialog.close();
    ticket = undefined;
    selectedThreadId = initialTarget = null;
    etag = lastBinding = undefined;
    wasDaemonOnline = false;
    treeQuery = "";
    treeOffset = 0;
    treePageToken = undefined;
    offsetHistory = [];
    lastNextOffset = 0;
    opening = true;
    notice.hidden = false;
    notice.textContent = "正在连接当前对话…";
    if ($("session-drawer")?.contains?.(document.activeElement)) {
      notice.focus?.({ preventScroll: true });
    }
    render(empty, true);
    controls.reset();
    show();
    nav.hidden = true;
  }

  function reset(nextTicket) {
    passiveReconnect = false;
    clear();
    launchTicket = nextTicket;
    refresh();
  }

  function showError(message) {
    passiveReconnect = true;
    launchTicket = undefined;
    clear();
    notice.textContent = message;
  }

  $("back").onclick = () => {
    selectedThreadId = null;
    etag = undefined;
    show("home");
    refresh();
  };
  $("prefs-nav").onclick = () => {
    show("prefs");
    controls.loadModels();
  };
  async function loadUsage(parent, reqToken) {
    clearTimeout(usageTimer);
    const status = $("usage-status");
    try {
      const data = await invoke("read_usage");
      if (scope !== parent || parent.signal.aborted || page !== "usage" || usageRequest !== reqToken) return;
      renderUsage(data);
      $("usage-data").hidden = false;
      status.textContent = "";
    } catch (err) {
      if (scope !== parent || parent.signal.aborted || page !== "usage" || usageRequest !== reqToken) return;
      if (err.code === "PANEL_RETRYABLE") {
        usageTimer = setTimeout(() => loadUsage(parent, reqToken), 1000);
        return;
      }
      status.textContent = err.message;
    }
  }
  $("usage-nav").onclick = () => {
    show("usage");
    const parent = scope;
    const reqToken = usageRequest = Symbol();
    $("usage-data").hidden = true;
    $("usage-status").textContent = "正在读取用量…";
    loadUsage(parent, reqToken);
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && page === "thread") render.refreshLayout?.(true);
    return refresh();
  });
  window.addEventListener("pagehide", () => {
    cancelRequest();
    clearTimeout(usageTimer);
    scope?.abort();
  });
  return { reset, showError };
}
