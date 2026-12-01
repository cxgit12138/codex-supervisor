import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { gunzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectPanel, panelRequest } from "./bridge-client.mjs";
import { matchesPanelOwner } from "../skills/codex-supervisor/scripts/panel-access.mjs";
import { buildPanelState } from "./panel/main.mjs";
import { readUsage } from "../lib/usage.mjs";
import { createUpdateChecker, pluginVersion, repositoryUrl } from "../lib/update.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const resource = { uri: "ui://codex-supervisor/thread.html", name: "Codex Supervisor", mimeType: "text/html;profile=mcp-app" };
const textField = { type: "string" };
const checkUpdate = createUpdateChecker();
const selectionFields = { model: textField, effort: textField };
const patchField = properties => ({ type: "object", properties, additionalProperties: false });
function appTool(name, description, fields = {}, required = []) {
  return {
    name, description,
    inputSchema: { ...patchField({ ticket: textField, ...fields }), required: ["ticket", ...required] },
    _meta: { ui: { visibility: ["app"] } },
  };
}
const tools = [
  {
    name: "open_thread", description: "打开当前 Antigravity 对话的监管面板。可传 codex-ctl panel 返回的 ticket 打开指定线程。",
    inputSchema: { type: "object", properties: { ticket: textField }, additionalProperties: false },
    _meta: { ui: { resourceUri: resource.uri }, "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: resource.name }] } },
  },
  {
    name: "connect_panel", description: "连接侧栏所属的监管会话。",
    inputSchema: patchField({ ticket: textField, passive: { type: "boolean" } }),
    _meta: { ui: { visibility: ["app"] } },
  },
  appTool("read_panel", "读取已授权的监管会话。", {
    threadId: { type: ["string", "null"] },
    etag: textField,
    query: textField,
    limit: { type: "number" },
    offset: { type: "number" },
    pageToken: textField,
  }),
  appTool("read_usage", "统计已授权的监管会话用量。"),
  appTool("read_settings", "读取插件默认设置。"),
  appTool("model_catalog", "读取本机 Codex 模型与支持的思考强度。"),
  appTool("check_updates", "查看 GitHub 上的正式发布。", { force: { type: "boolean" } }),
  appTool("save_settings", "保存插件默认设置。", {
    patch: patchField({ ...selectionFields, openDesktop: { type: "boolean" }, ignoredUpdateVersion: textField }),
  }, ["patch"]),
  appTool("save_session", "为当前监管会话保存下一轮选型。", {
    threadId: { type: ["string", "null"] }, patch: patchField(selectionFields),
  }, ["threadId", "patch"]),
];

function html() {
  const read = file => fs.readFileSync(path.join(directory, file), "utf8");
  const bundle = file => gunzipSync(fs.readFileSync(path.join(directory, "vendor", file))).toString("utf8");
  const scripts = [
    bundle("ext-apps-2.0.4.js.gz"), bundle("markdown-it-15.0.3.js.gz"),
    ...["panel/reply.js", "panel/app.js", "panel/controls.js", "panel/view.js", "transport.js"].map(read),
  ].join("\n");
  return read("panel/index.html")
    .replace("<!-- STYLES -->", () => read("panel/styles.css"))
    .replace("<!-- VERSION -->", () => "v" + pluginVersion)
    .replace("<!-- REPOSITORY -->", () => repositoryUrl)
    .replace("<!-- SCRIPTS -->", () => scripts.replace(/<\/script/gi, "<\\/script"));
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function validArgs(schema, value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    (schema.required || []).every(key => Object.hasOwn(value, key)) &&
    Object.entries(value).every(([key, field]) => {
      if (!Object.hasOwn(schema.properties, key)) return false;
      const property = schema.properties[key];
      const types = Array.isArray(property.type) ? property.type : [property.type];
      return types.includes(field === null ? "null" : typeof field) &&
        (property.type !== "object" || validArgs(property, field));
    });
}

export async function handle(method, params = {}) {
  if (method === "initialize") {
    const versions = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
    return {
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions.at(-1),
      capabilities: { tools: {}, resources: {} }, serverInfo: { name: "codex-supervisor-panel", version: pluginVersion },
    };
  }
  if (method === "ping") return {};
  if (method === "tools/list") return { tools };
  if (method === "resources/list") return { resources: [resource] };
  if (method === "resources/templates/list") return { resourceTemplates: [] };
  if (method === "resources/read" && params.uri === resource.uri) return { contents: [{ ...resource, text: html() }] };
  if (method === "tools/call") {
    const tool = tools.find(item => item.name === params.name);
    if (tool) {
      const args = params.arguments ?? {};
      try {
        if (!validArgs(tool.inputSchema, args)) throw new Error("面板请求参数无效。");
        // 手动打开和恢复旧侧栏时，宿主在这次 tools/call 上标明所属对话。
        const hostId = params._meta?.["antigravity.google/conversation_id"];
        const owner = typeof hostId === "string" ? hostId.trim() : undefined;
        if (tool.name === "connect_panel") {
          return { content: [], structuredContent: await connectPanel(owner, args.ticket, { passive: args.passive === true }) };
        }
        if (owner && args.ticket && !matchesPanelOwner(args.ticket, owner)) throw new Error("面板票据属于其他对话。");
        if (tool.name === "open_thread") {
          if (args.ticket === undefined) return textResult("打开当前对话的监管面板。");
          await panelRequest("scope", args.ticket, {});
          return { ...textResult("监管会话已授权。"), _meta: { ticket: args.ticket } };
        }
        const { ticket, threadId, etag, patch } = args;
        let state;
        if (tool.name === "read_panel" || tool.name === "read_usage") {
          if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
            throw new Error("面板分页参数无效。");
          }
          if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
            throw new Error("面板偏移参数无效。");
          }
          const scopeSig = sc => JSON.stringify([
            sc.catalogRevision,
            sc.currentThreadId ?? null,
            sc.currentModel ?? null,
            sc.currentEffort ?? null,
            sc.selection ?? null,
            sc.defaults ?? null,
          ]);
          let scope = await panelRequest("scope", ticket, {});
          const globalRead = scope.globalReadSupported === true && Number.isInteger(scope.catalogRevision);
          if (!globalRead) {
            const options = { rootIds: scope.threadIds, liveStatusOverride: scope.liveStatus };
            if (tool.name === "read_usage") {
              state = await readUsage(await buildPanelState({}, { ...options, usagePaths: true }));
            } else {
              const reqTid = args.threadId === undefined ? scope.threadId : args.threadId;
              state = await buildPanelState(
                {
                  threadId: reqTid,
                  etag,
                  query: args.query,
                  limit: args.limit,
                  offset: args.offset,
                  pageToken: args.pageToken,
                },
                { ...options, home: scope }
              );
            }
            if (scope.threadIds.length) {
              // Ownership can change while the panel is reading the logs.
              const latest = new Set((await panelRequest("scope", ticket, {})).threadIds);
              if (scope.threadIds.some(id => !latest.has(id))) throw new Error("监管会话归属已变更，请重新连接面板。");
            }
          } else {
            for (let attempt = 0; attempt < 2; attempt++) {
              const options = { liveStatusOverride: scope.liveStatus };
              if (tool.name === "read_usage") {
                state = await readUsage(await buildPanelState({}, { ...options, usagePaths: true }));
              } else {
                const reqTid = args.threadId === undefined ? scope.threadId : args.threadId;
                state = await buildPanelState(
                  {
                    threadId: reqTid,
                    etag: attempt === 0 ? etag : undefined,
                    query: args.query,
                    limit: args.limit,
                    offset: args.offset,
                    pageToken: args.pageToken,
                  },
                  { ...options, home: scope }
                );
              }
              const latest = await panelRequest("scope", ticket, {});
              const changed = tool.name === "read_usage"
                ? latest.catalogRevision !== scope.catalogRevision
                : scopeSig(latest) !== scopeSig(scope);
              if (!changed) break;
              if (attempt === 1) {
                return { ...textResult("面板状态正在更新，请稍候重试。"), isError: true, _meta: { code: "PANEL_RETRYABLE" } };
              }
              scope = latest;
            }
          }
        }
        if (tool.name === "model_catalog") state = await panelRequest("models", ticket, {});
        if (tool.name === "check_updates") {
          const settings = await panelRequest("settings", ticket, {});
          state = await checkUpdate({ force: args.force, ignoredVersion: settings.ignoredUpdateVersion });
        }
        if (tool.name === "read_settings" || tool.name === "save_settings") state = await panelRequest("settings", ticket, { patch });
        if (tool.name === "save_session") state = await panelRequest("session-settings", ticket, { threadId, patch });
        return { content: [], structuredContent: state };
      } catch (error) {
        return {
          ...textResult(error.message),
          isError: true,
          ...(error?.code === "PANEL_RETRYABLE" ? { _meta: { code: "PANEL_RETRYABLE" } } : {}),
        };
      }
    }
  }
  throw Object.assign(new Error("未找到此 MCP 方法或资源。"), { code: -32601 });
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", async line => {
    let request;
    try {
      request = JSON.parse(line);
      if (request.id === undefined) return;
      const result = await handle(request.method, request.params);
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
    } catch (error) {
      const code = request ? error.code ?? -32603 : -32700;
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request?.id ?? null, error: { code: Number.isInteger(code) ? code : -32603, message: error.message } }));
    }
  });
}
