
const app = new SupervisorSDK.App({ name: "Codex Supervisor", version: "1.0.0" }, {});
async function callPanelTool(name, args, signal) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await app.callServerTool({ name, arguments: args }, { signal });
      if (result.isError) {
        const err = new Error(result.content[0].text);
        if (result._meta?.code) err.code = result._meta.code;
        throw err;
      }
      return result.structuredContent;
    } catch (error) {
      // 重载时宿主会短暂移除服务，这次请求还没有交给插件。
      if (!/mcp server "[^"]+" (?:not found|is not ready \(status MCP_SERVER_STATUS_PENDING\))/i.test(error.message)) throw error;
      if (attempt === 2) throw Object.assign(new Error("正在重新连接监管服务…"), { code: "MCP_SERVER_UNAVAILABLE" });
      await new Promise(resolve => setTimeout(resolve, 800));
      signal.throwIfAborted();
    }
  }
}
const fileViewResult = {
  "~standard": { version: 1, vendor: "codex-supervisor", validate: result => ({ value: result?.isError === true }) },
};
async function openPanelFile(uri) {
  try {
    const failed = await app.request({
      method: "com.google.antigravity/toggle-aux-pane",
      params: { tabType: "fileView", uri },
    }, fileViewResult);
    return !failed;
  } catch (error) {
    if (error.code === -32601) return false;
    throw error;
  }
}
const panel = startPanel(callPanelTool, url => app.getHostCapabilities()?.openLinks && app.openLink({ url }), openPanelFile);

let context, ready, ticket, pendingError;
function applyContext(change) {
  const next = { ...context, ...change };
  if (context && (next.conversationId !== context.conversationId || next.toolInfo?.id !== context.toolInfo?.id)) {
    ticket = undefined;
    pendingError = undefined;
    if (ready) panel.reset();
  }
  context = next;
  document.documentElement.dataset.theme = next.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}

app.onhostcontextchanged = applyContext;
function setTicket(value) {
  ticket = typeof value === "string" ? value : undefined;
  pendingError = undefined;
  if (ready) panel.reset(ticket);
}

app.ontoolinput = () => {};
app.ontoolresult = result => {
  if (result.isError) {
    ticket = undefined;
    pendingError = result.content?.[0]?.text || "无法打开监管会话。";
    if (ready) panel.showError(pendingError);
    return;
  }
  const grant = result._meta?.ticket;
  setTicket(typeof grant === "string" ? grant : undefined);
};

app.connect().then(() => {
  applyContext(app.getHostContext());
  ready = true;
  if (pendingError) panel.showError(pendingError);
  else panel.reset(ticket);
}).catch(err => {
  document.getElementById("panel-notice").textContent = err.message;
});
