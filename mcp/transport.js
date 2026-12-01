
const app = new SupervisorSDK.App({ name: "Codex Supervisor", version: "1.0.0" }, {});
const panel = startPanel(async (name, args, signal) => {
  const result = await app.callServerTool({ name, arguments: args }, { signal });
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent;
}, url => app.getHostCapabilities()?.openLinks && app.openLink({ url }));

let context, ready, ticket;
function applyContext(change) {
  const next = { ...context, ...change };
  if (context && (next.conversationId !== context.conversationId || next.toolInfo?.id !== context.toolInfo?.id)) {
    ticket = undefined;
    panel.reset();
  }
  context = next;
  document.documentElement.dataset.theme = next.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}

app.onhostcontextchanged = applyContext;
app.ontoolinput = ({ arguments: args }) => {
  const input = args?.Arguments || args;
  ticket = typeof input?.ticket === "string" ? input.ticket : undefined;
  if (ready) panel.reset(ticket);
};

app.connect().then(() => {
  applyContext(app.getHostContext());
  ready = true;
  panel.reset(ticket);
}).catch(err => {
  document.getElementById("panel-notice").textContent = err.message;
});
