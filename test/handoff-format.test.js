import assert from "node:assert/strict";
import test from "node:test";
import { renderAnnotatedText, renderMarkdown } from "../public/handoff-format.js";

test("renderAnnotatedText renders replacement, deletion, pure insertion, and inline comment safely", () => {
  const base = "步骤一：1+1=3。\n步骤二：多余。\n步骤三：核对。";
  const edits = [
    { start: 4, end: 9, find: "1+1=3", replace: "1+1=2", comment: "加法错了" },
    { start: 10, end: 18, find: "\n步骤二：多余。", replace: "", comment: "删掉" },
    { start: 19, end: 25, find: "步骤三：核对", replace: "步骤三：核对并归档", comment: "补充动作" },
  ];
  const html = renderAnnotatedText(base, edits);
  assert.ok(html.includes('<del class="anno-del">1+1=3</del><ins class="anno-add">1+1=2</ins><span class="anno-note">加法错了</span>'));
  assert.ok(html.includes('<del class="anno-del">\n步骤二：多余。</del><span class="anno-note">删掉</span>'));
  // Pure append keeps anchor untouched and highlights only newly inserted text
  assert.ok(html.includes('步骤三：核对<ins class="anno-add">并归档</ins><span class="anno-note">补充动作</span>'));
  assert.ok(!html.includes('<del class="anno-del">步骤三：核对</del>'));
});

test("renderAnnotatedText renders pure inline comment and escapes HTML", () => {
  const base = "检查 <script>alert(1)</script> 输入";
  const edits = [{ start: 3, end: 30, find: "<script>alert(1)</script>", comment: "<b>危险</b>" }];
  const html = renderAnnotatedText(base, edits);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<b>"));
  assert.ok(html.includes('<mark class="anno-anchor">&lt;script&gt;alert(1)&lt;/script&gt;</mark>'));
  assert.ok(html.includes('<span class="anno-note">&lt;b&gt;危险&lt;/b&gt;</span>'));
});

test("zero-length inserts render as pure additions and the clean text matches the composed body", () => {
  const base = "ABC";
  const edits = [
    { kind: "insert", start: 1, end: 1, find: "", replace: "X" },
    { start: 1, end: 2, find: "B", replace: "Y", comment: "换词" },
  ];
  const html = renderAnnotatedText(base, edits);
  assert.ok(html.includes('<ins class="anno-add">X</ins>'));
  assert.ok(html.includes('<del class="anno-del">B</del><ins class="anno-add">Y</ins><span class="anno-note">换词</span>'));

  // Clean text = drop deletions and notes, strip tags, unescape entities
  const clean = html
    .replace(/<del class="anno-del">.*?<\/del>/gs, "")
    .replace(/<span class="anno-note">.*?<\/span>/gs, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  assert.equal(clean, "AXYC");
});

test("kind replaceAll always renders a full del/ins pair even when the new text wraps the old", () => {
  const wrapped = renderAnnotatedText("ABC", [
    { kind: "replaceAll", start: 0, end: 3, find: "ABC", replace: "ABCX" },
  ]);
  assert.ok(wrapped.includes('<del class="anno-del">ABC</del><ins class="anno-add">ABCX</ins>'));
  assert.ok(!wrapped.includes('ABC<ins class="anno-add">X</ins>'));
  const wrappedTail = renderAnnotatedText("ABC", [
    { kind: "replaceAll", start: 0, end: 3, find: "ABC", replace: "XABC" },
  ]);
  assert.ok(wrappedTail.includes('<del class="anno-del">ABC</del><ins class="anno-add">XABC</ins>'));
  // Edge inserts at the same boundary still render around the replacement
  const combined = renderAnnotatedText("ABC", [
    { kind: "insert", start: 3, end: 3, find: "", replace: "T" },
    { kind: "replaceAll", start: 0, end: 3, find: "ABC", replace: "Z" },
    { kind: "insert", start: 0, end: 0, find: "", replace: "H" },
  ]);
  assert.ok(combined.includes('<ins class="anno-add">H</ins><del class="anno-del">ABC</del><ins class="anno-add">Z</ins><ins class="anno-add">T</ins>'));
});

test("emoji anchors keep UTF-16 offsets aligned between composer and renderer", () => {
  const html = renderAnnotatedText("😀BC", [
    { kind: "insert", start: 2, end: 2, find: "", replace: "X" },
  ]);
  assert.ok(html.includes('😀<ins class="anno-add">X</ins>BC'));
});

test("renderMarkdown formats headings, lists, code, blockquotes, and blocks XSS links", () => {
  const md = [
    "# 标题",
    "普通段落含 **加粗**、`<code>` 与 [官网](https://example.com) 及 [坏链接](javascript:alert(1))",
    "> 引用说明 <img src=x onerror=alert(1)>",
    "- 第一项",
    "- 第二项",
    "```js",
    "const x = '<tag>';",
    "```",
  ].join("\n");
  const html = renderMarkdown(md);
  assert.ok(html.includes("<h1>标题</h1>"));
  assert.ok(html.includes("<strong>加粗</strong>"));
  assert.ok(html.includes("<code>&lt;code&gt;</code>"));
  assert.ok(html.includes('<a href="https://example.com/" target="_blank" rel="noopener noreferrer">官网</a>'));
  assert.ok(!html.includes("javascript:"));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("<blockquote>引用说明 &lt;img src=x onerror=alert(1)&gt;</blockquote>"));
  assert.ok(html.includes("<ul><li>第一项</li><li>第二项</li></ul>"));
  assert.ok(html.includes("<pre><code>const x = &#39;&lt;tag&gt;&#39;;</code></pre>"));
});

test("workspace links point grants at the canonical origin when one is configured", async () => {
  const { workspaceHref, workspaceNav } = await import("../public/workspace-nav.js");
  assert.equal(workspaceHref("grants"), "/agent/grants");
  assert.equal(workspaceHref("grants", "", "https://files.example.com"),
    "https://files.example.com/agent/grants");
  assert.equal(workspaceHref("handoffs", "组A"), "/collaboration?folder=" + encodeURIComponent("组A"));
  const nav = workspaceNav("home", "组A&乙", false, "https://files.example.com");
  assert.ok(nav.includes('href="https://files.example.com/agent/grants"'));
  // Folder "&" is URL-encoded, and the "&" → "&amp;" HTML escape stays intact for hrefs.
  assert.ok(nav.includes("%26") && !nav.includes("&amp;amp;"));
  const relative = workspaceNav("home", "组A", false);
  assert.ok(relative.includes('href="/agent/grants"'));
  assert.ok(!workspaceNav("grants", "", false, "https://files.example.com").includes("agent/grants"));
});
