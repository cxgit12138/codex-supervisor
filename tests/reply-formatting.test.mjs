import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { gunzipSync } from "node:zlib";
import { handle } from "../mcp/server.mjs";

const read = relative => fs.readFileSync(new URL(relative, import.meta.url), "utf8");
const gzip = fs.readFileSync(new URL("../mcp/vendor/markdown-it-15.0.3.js.gz", import.meta.url));
const context = vm.createContext({ URL });
vm.runInContext(gunzipSync(gzip).toString("utf8"), context);
vm.runInContext(read("../mcp/panel/reply.js"), context);
const { replyFormat, replyLinkTarget } = context;
const tokensOf = text => replyFormat(text).tokens;
const linksOf = text => Array.from(tokensOf(text).flatMap(block => block.children || [])
  .filter(token => token.type === "link_open"), token => token.attrGet("href"));

const patch = [
  "diff --git a/a.txt b/a.txt",
  "index e69de29..69b7259 100644",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1,2 +1,2 @@",
  " same",
  "-old",
  "\\ No newline at end of file",
  "+new",
  "\\ No newline at end of file",
].join("\n");

test("completed replies choose a whole JSON object or array, a complete diff, Markdown, then plain text", () => {
  for (const text of ['{\n  "big": 9007199254740993\n}', '["safe", false]']) {
    assert.equal(replyFormat(text).kind, "json");
    assert.equal(replyFormat(text, true).kind, "markdown");
    assert.notEqual(replyFormat(text + "\nDone.").kind, "json");
  }
  assert.equal(replyFormat(patch + "\n").kind, "diff");
  assert.equal(replyFormat(patch + "\n" + patch.replaceAll("a.txt", "b.txt")).kind, "diff");
  assert.equal(replyFormat(patch, true).kind, "markdown");
  for (const text of ["before\n" + patch, patch + "\n+unaccounted", patch.replace("+1,2", "+1,3"), patch.replace(" same", "same")]) {
    assert.notEqual(replyFormat(text).kind, "diff");
  }
  assert.equal(replyFormat("普通文本\n\n保留空行").kind, "plain");
  assert.equal(replyFormat('"not an object"').kind, "plain");
  assert.equal(replyFormat("12").kind, "plain");
  assert.equal(replyFormat("**有改动**").kind, "markdown");
  assert.equal(replyFormat('~~~json\n{"count": 1}\n~~~').kind, "markdown");
});

test("the full redacted branch report has six table rows and retains its real link and list structure", () => {
  const text = read("fixtures/reply-branch-report.md");
  const tokens = tokensOf(text);
  const count = type => tokens.filter(token => token.type === type).length;
  assert.equal(count("table_open"), 1);
  assert.equal(count("tr_open"), 7);
  assert.equal(count("list_item_open"), 4);
  assert.equal(count("heading_open"), 3);
  assert.equal(tokens.filter(token => token.type === "th_open").at(-1).attrGet("style"), "text-align:right");
  assert.ok(tokens.some(token => token.children?.some(child => child.type === "strong_open")));
  const links = linksOf(text);
  assert.equal(links.filter(link => link.startsWith("https://github.com/")).length, 3);
  assert.equal(links.length, 5);
  assert.equal(replyLinkTarget(links.find(link => link.startsWith("C:/"))).path,
    "C:/Users/Example/AppData/Local/Temp/supervisor-stack-20261201-example");
});

test("file links keep the full local path and put the first line in the encoded fileView URI", () => {
  const hrefs = linksOf([
    "[Unix](/tmp/日志%20文件.txt:12)",
    "[Windows](/D:/code/app.mjs:45:11)",
    "[Windows path](<C:/a directory/a (b).md#L8>)",
    "[Backslash](C:\\Users\\Example\\notes.txt)",
    "[Encoded](file://localhost/C:/src/%23L4%2520.txt#L16)",
    "[Colon in a name](/tmp/a%3A9)",
  ].join(" "));
  const expected = [
    ["/tmp/日志 文件.txt", "12", "file:///tmp/%E6%97%A5%E5%BF%97%20%E6%96%87%E4%BB%B6.txt#L12"],
    ["D:/code/app.mjs", "45", "file:///D:/code/app.mjs#L45"],
    ["C:/a directory/a (b).md", "8", "file:///C:/a%20directory/a%20(b).md#L8"],
    ["C:/Users/Example/notes.txt", undefined, "file:///C:/Users/Example/notes.txt"],
    ["C:/src/#L4%20.txt", "16", "file:///C:/src/%23L4%2520.txt#L16"],
    ["/tmp/a:9", undefined, "file:///tmp/a%3A9"],
  ];
  assert.deepEqual(hrefs.map(href => {
    const { path, line, uri } = replyLinkTarget(href);
    return [path, line, uri];
  }), expected);
});

test("only HTTP(S) and local paths can become actionable Markdown links", () => {
  const blocked = ["javascript:alert%281%29", "JaVaScRiPt&#58;alert%281%29", "data:text/html,%3Cb%3E",
    "vbscript:test", "mailto:hello@example.test", "ftp://example.test/a", "file://server/share/a.txt",
    "file://user@localhost/C:/a", "file:////server/share/a", "//server/share/a",
    "%5C%5Cserver/share/a", "file://localhost/%2Fserver/share/a", "file:///C:/a%00", "codex://session",
    "file:///tmp/..//network/share", "file://localhost/tmp/%2e%2e/%5Cnetwork/share"];
  const mixed = blocked.map(href => "[unsafe](" + href + ")").join("\n") +
    '\n\n<span onmouseover="window.unsafe = true">HTML</span>\n\n[web](http://example.test/a) https://example.test/b';
  assert.deepEqual(linksOf(mixed), ["http://example.test/a", "https://example.test/b"]);
  assert.ok(tokensOf(mixed).every(token => !token.type.startsWith("html") &&
    !token.children?.some(child => child.type.startsWith("html"))));
});

test("a nested autolink remains text inside the outer link action", () => {
  const elements = [];
  const make = tag => {
    const node = { tag, children: [], append(...children) { this.children.push(...children); },
      addEventListener() {}, setAttribute() {} };
    elements.push(node);
    return node;
  };
  context.document = { createElement: make, createDocumentFragment: () => make("#fragment") };
  try {
    context.renderReply("[before <https://example.test/inside> and <file:///tmp/safe.txt> after](https://example.test/outer)", {});
    const actions = elements.filter(node => node.tag === "a" || node.tag === "button");
    assert.deepEqual(actions.map(node => node.href), ["https://example.test/outer"]);
  } finally {
    delete context.document;
  }
});

test("only first paragraphs become tasks, including continued lines and markers matching a link reference", () => {
  const text = "- [x] **done**\n  - [ ] pending\n- [X]\n  continued\n\n[x]: https://example.test/other\n";
  const tasks = tokensOf(text).filter(token => token.meta?.taskChecked !== undefined);
  assert.deepEqual(Array.from(tasks, token => [token.meta.taskChecked, token.content]),
    [[true, "**done**"], [false, "pending"], [true, "continued"]]);
  assert.deepEqual(linksOf(text), []);
  const heading = tokensOf("- # [x] heading").find(token => token.type === "inline");
  assert.equal(heading.meta, null);
  assert.equal(heading.content, "[x] heading");
});

test("single-file MCP resource inlines the vendor and the reply renderer ahead of the panel", async () => {
  const response = await handle("resources/read", { uri: "ui://codex-supervisor/thread.html" });
  const { text } = response.contents[0];
  const script = text.indexOf("e.markdownit=t()");
  const reply = text.indexOf("const replyMarkdown = markdownit");
  const panel = text.indexOf("function chatRenderer");
  assert.ok(script > 0 && script < reply && reply < panel);
  assert.doesNotMatch(text, /<script\b[^>]*\bsrc\s*=/i);
  assert.ok(Buffer.byteLength(text) < 10 * 1024 * 1024);
});

test("long replies with thousands of internal newlines do not stall diff detection", () => {
  const text = "start" + "\n".repeat(60000) + "end";
  const startedAt = performance.now();
  const formatted = context.replyFormat(text, false);
  const elapsedMs = performance.now() - startedAt;
  assert.equal(formatted.kind, "plain");
  assert.ok(elapsedMs < 200, `expected linear diff check under 200ms, got ${elapsedMs.toFixed(1)}ms`);
});
