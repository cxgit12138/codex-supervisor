
function startPanel(call) {
  const $ = id => document.getElementById(id);
  const notice = $("panel-notice");
  const pages = ["home", "thread", "prefs", "usage"];
  const nav = $("panel-nav");
  const empty = { sessions: [], active: null, activeThreadId: null };
  let ticket, threadId, etag, timer, request, scope, page, opening, lastBinding;
  let usageRequest;
  const invoke = (name, args = {}) => call(name, { ...args, ticket }, scope.signal);
  const render = chatRenderer(selectThread, refresh);
  const controls = panelControls(invoke, selectThread, refresh);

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
    if (!ticket || document.hidden) return;
    const pending = new AbortController();
    request = pending;
    try {
      const state = await call("read_panel", { ticket, threadId, etag }, pending.signal);
      if (request !== pending) return;
      if (!state.unchanged) {
        etag = state.etag;
        threadId = state.activeThreadId ?? undefined;
        notice.hidden = true;
        nav.hidden = false;
        controls.update(state.home);
        const bound = state.home.current?.threadId;
        if (opening) {
          show(threadId ? "thread" : "home");
          opening = false;
          controls.loadModels();
        } else if (!lastBinding && bound && page === "home" && !threadId) {
          selectThread(bound);
          return;
        }
        lastBinding = bound;
        render(state);
      }
    } catch (err) {
      if (request !== pending) return;
      reset();
      notice.textContent = err.message;
    } finally {
      if (request === pending) timer = setTimeout(refresh, 1400);
    }
  }

  function reset(nextTicket) {
    cancelRequest();
    scope?.abort();
    scope = new AbortController();
    usageRequest = undefined;
    $("usage-data").hidden = true;
    for (const id of ["usage-status", "usage-periods", "usage-coverage", "heatmap", "day-detail"]) $(id).textContent = "";
    ticket = nextTicket;
    threadId = etag = lastBinding = undefined;
    opening = true;
    render(empty, true);
    controls.reset();
    show();
    nav.hidden = true;
    notice.hidden = false;
    notice.textContent = ticket ? "正在读取授权会话…" : "请在所属对话执行 codex-ctl panel，再用返回的授权打开面板。";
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
