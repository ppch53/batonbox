import { api, bytes } from "./collaboration-api.js";
import { workspaceHref, workspaceNav } from "./workspace-nav.js";
import {
  escapeHtml as esc,
  renderAnnotatedText,
  renderMarkdown,
} from "./handoff-format.js";
import {
  animateAnnotationReveal,
  animateAnnotationResolve,
  animateDirectionalList,
  cancelAnnotationMotion,
  initWorkspaceTransitions,
  mountMorphTooltip,
  syncSpringTabs,
  triggerCopyMorph,
} from "./motion.js";
const $ = (s) => document.querySelector(s);
const icons = {
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/><path d="M12 13v5m-2.5-2.5L12 13l2.5 2.5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8v.5"/>',
  folder: '<path d="M3 7V5h6l2 2h10v13H3Z"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
  file: '<path d="M6 3h8l4 4v14H6Z"/><path d="M14 3v5h4M9 13h6m-6 4h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M20 10a8 8 0 1 0-1 8M20 4v6h-6"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  clip: '<rect x="5" y="5" width="14" height="16" rx="2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 12h6m-6 4h4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  link: '<path d="m10 14 4-4m-6 6-2 2a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0m2 2 2-2a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0"/>',
  shield:
    '<path d="M12 2 3 6v6c0 5 9 10 9 10s9-5 9-10V6Z"/><path d="m8 12 3 3 5-6"/>',
};
const icon = (name, cls = "") =>
  `<svg class="icon ${cls}" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.file}</svg>`;
const statusName = {
  pending: "待领取",
  claimed: "处理中",
  completed: "已完成",
};
const badge = (s) => `<span class="badge ${s}"><i></i>${statusName[s]}</span>`;
const annotatedBadge = () => '<span class="badge annotated"><i></i>待定稿</span>';
const revTag = (n) => (n > 1 ? `<span class="rev-tag">v${n}</span>` : "");
const cardPreview = (text) => {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,4}\s+/, "").trimEnd())
    .filter((line, idx, arr) => line.trim() !== "" || (idx > 0 && arr[idx - 1].trim() !== ""))
    .slice(0, 3)
    .join("\n")
    .trim();
  return lines.length > 220 ? lines.slice(0, 220) + "…" : lines;
};
const size = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
const time = (t) =>
  t
    ? new Date(t).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "尚未保存";
let folder = new URLSearchParams(location.search).get("folder") ?? "";
let actorId = null,
  userLabel = "",
  avatar = "·",
  sessionKnown = false,
  limited = false,
  sessionConfig = {},
  cursors = [null],
  fileCursor = null,
  taskBusy = false,
  uploadController = null;
const fileCache = new Map();
const FILTER_ORDER = ["", "pending", "claimed", "completed"];
let authenticated = false,
  filter = "",
  pendingListDir = 0,
  cursor = null,
  page = 1,
  list = [],
  next = null,
  total = 0,
  files = [],
  counts = {},
  loading = false,
  error = "",
  generation = 0,
  detail = null,
  modalEpoch = 0;
let toastTimer;
function notify(message) {
  $("#toast").textContent = message;
  $("#toast").classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("#toast").classList.remove("visible"), 4500);
}

function clearPrivate() {
  generation++;
  authenticated = false;
  actorId = null;
  userLabel = "";
  avatar = "·";
  list = [];
  files = [];
  fileCache.clear();
  counts = {};
  detail = null;
  error = "";
  closeModal();
  render();
}
function handleError(e) {
  if (e.status === 401) clearPrivate();
  notify(e.message || "操作失败，请重试");
}
async function attempt(fn) {
  try {
    return await fn();
  } catch (e) {
    handleError(e);
  }
}
async function copy(text, triggerEl = null) {
  try {
    await navigator.clipboard.writeText(text);
    if (triggerEl) triggerCopyMorph(triggerEl, "已复制");
    notify("已复制");
  } catch {
    openModal(
      `${modalHeader("手动复制")}<p>浏览器未允许自动复制，请选择下方文本使用系统复制。</p><textarea readonly id="manual-copy"></textarea>`,
    );
    $("#manual-copy").value = text;
    $("#manual-copy").select();
  }
}
async function switchFolder(value) {
  if (bytes(value) > 160) {
    notify("分组名最多 160 个 UTF-8 字节");
    return;
  }
  folder = value;
  filter = "";
  cursor = null;
  cursors = [null];
  page = 1;
  detail = null;
  list = [];
  files = [];
  fileCache.clear();
  fileCursor = null;
  counts = {};
  total = 0;
  next = null;
  history.pushState(
    {},
    "",
    workspaceHref("handoffs", folder),
  );
  closeModal();
  render();
  await load();
}

async function initialize() {
  sessionKnown = false;
  error = "";
  render();
  try {
    const r = await api.session();
    sessionConfig = r.data;
    authenticated = !!r.data.authenticated;
    limited = !!r.data.user?.limited;
    actorId = r.data.user ? "user:" + r.data.user.sub : "admin:api";
    userLabel = r.data.user?.name || r.data.user?.email || "管理 API";
    avatar = Array.from(userLabel)[0] || "·";
    sessionKnown = true;
    if (authenticated && !limited) await load();
    else render();
  } catch (e) {
    error = e.message;
    render();
  }
}
async function load() {
  const token = ++generation,
    f = folder,
    s = filter,
    c = cursor;
  if (!authenticated) {
    loading = false;
    render();
    return;
  }
  loading = true;
  error = "";
  render();
  try {
    const [tasks, fs] = await Promise.all([
      api.listHandoffs(f, s, c),
      api.listFiles(f),
    ]);
    if (token !== generation) return;
    list = tasks.data.items;
    next = tasks.data.nextCursor;
    total = list.length;
    counts = Object.fromEntries(
      ["pending", "claimed", "completed"].map((status) => [
        status,
        list.filter((t) => t.status === status).length,
      ]),
    );
    files = fs.data.items;
    fileCursor = fs.data.nextCursor;
    fileCache.clear();
    files.forEach((file) => fileCache.set(file.id, file));
    const ids = [
      ...new Set(list.flatMap((h) => [...h.inputFileIds, ...h.resultFileIds])),
    ].filter((id) => !fileCache.has(id));
    await Promise.all(
      ids.map(async (id) => {
        try {
          const r = await api.getFile(id, f);
          if (token === generation) fileCache.set(id, r.data);
        } catch (e) {
          if (e.status === 401) throw e;
          if (token === generation)
            fileCache.set(id, { id, name: id, status: "unreadable" });
        }
      }),
    );
  } catch (e) {
    if (token !== generation) return;
    if (e.status === 401) {
      clearPrivate();
      return;
    }
    error = e.message;
  } finally {
    if (token === generation) {
      loading = false;
      render();
    }
  }
}
let shellMounted = false;

function ensureShell() {
  if (shellMounted && $("#collab-main")) return;
  shellMounted = true;
  $("#app").innerHTML = `<header class="topbar"><div class="topbar-inner"><a class="brand-group" href="/" aria-label="Batonbox 首页">${icon("cloud", "brand-mark")}<span>Batonbox</span></a><div id="collab-nav"></div><div class="topbar-actions"><button class="account" id="collab-account" type="button" data-action="login"><span class="avatar">访</span><span class="account-name">未登录</span></button><div id="collab-tools" class="topbar-tools"><button type="button" class="icon-btn" id="tool-refresh" data-action="refresh" aria-label="刷新交接单">${icon("refresh")}</button><button type="button" class="icon-btn" id="tool-theme" data-action="theme" aria-label="切换外观">${icon("sun")}</button><button type="button" class="icon-btn" id="tool-help" data-action="help" aria-label="使用说明">${icon("info")}</button></div></div></div></header>
  <main id="collab-main" class="app-shell"></main>`;

  mountMorphTooltip(
    $("#collab-tools"),
    [
      { el: $("#tool-refresh"), label: "刷新" },
      { el: $("#tool-theme"), label: "外观" },
      { el: $("#tool-help"), label: "说明" },
    ],
    { placement: "bottom" },
  );
  $("#collab-account").onclick = () =>
    actions[authenticated ? "logout" : "login"]();
  $("#tool-refresh").onclick = () => actions.refresh();
  $("#tool-theme").onclick = () => actions.theme();
  $("#tool-help").onclick = () => actions.help();
}

function renderTaskListHtml() {
  if (loading) {
    return `<div class="skeleton"></div><div class="skeleton"></div>`;
  }
  if (error) {
    return `<div class="empty"><h3>读取失败</h3><p>${esc(error)}</p><button data-action="refresh">重试</button></div>`;
  }
  if (list.length) return list.map(taskCard).join("");
  // The first unfiltered empty page doubles as the MCP onboarding hint.
  if (filter === "" && page === 1) {
    const origin = canonicalSite();
    return `<div class="empty"><div class="empty-icon">${icon("clip")}</div><h3>还没有交接单</h3>
      <p class="onboarding">在支持远程 MCP 的客户端添加 <code>${esc(origin)}/mcp</code> <button type="button" class="quiet" data-action="copy-mcp">复制</button>，再到 <a href="${esc(origin)}/agent/grants">管理 Agent 授权</a> 允许访问后，Agent 创建的交接单会出现在这里；也可以先在网页新建。</p>
      <button class="primary" data-action="new">${icon("plus")}新建</button></div>`;
  }
  return `<div class="empty"><div class="empty-icon">${icon("clip")}</div><h3>${filter ? "暂无交接单" : "还没有交接单"}</h3><button class="primary" data-action="new">${icon("plus")}新建</button></div>`;
}

function render() {
  const group = folder || "未分组";
  document.title = "交接单 · Batonbox";
  ensureShell();

  $("#collab-nav").innerHTML = workspaceNav("handoffs", folder, limited, sessionConfig.canonicalOrigin || "");
  const acc = $("#collab-account");
  acc.disabled = !sessionKnown;
  acc.dataset.action = authenticated ? "logout" : "login";
  acc.setAttribute("aria-label", authenticated ? "退出登录" : "登录");
  acc.querySelector(".avatar").textContent = authenticated ? avatar : "访";
  acc.querySelector(".account-name").textContent = authenticated
    ? userLabel
    : "未登录";
  const refBtn = $("#tool-refresh");
  refBtn.disabled = loading;
  refBtn.querySelector("svg")?.classList.toggle("spinning", loading);

  const main = $("#collab-main");
  if (!sessionKnown) {
    main.innerHTML = sessionPanel();
    bind();
    return;
  }
  if (!authenticated || limited) {
    main.innerHTML = gate();
    bind();
    return;
  }

  // Keep .tabs mounted across filter/refresh updates so the stretchy spring pill glides unbroken.
  const hasWorkspace = !!main.querySelector(".handoffs");
  if (!hasWorkspace) {
    main.innerHTML = `<section class="heading"><div class="heading-left"><h1>交接单</h1><button class="group-switch" data-action="folder">${icon("folder")}<span id="group-label">${esc(group)}</span><span class="chev">▾</span></button></div><button class="primary" data-action="new">${icon("plus")}新建</button></section>
    <section class="handoffs"><div class="list-toolbar"><div class="tabs" role="tablist" aria-label="交接单状态">${[
      ["", "全部"],
      ["pending", "待领取"],
      ["claimed", "处理中"],
      ["completed", "已完成"],
    ]
      .map(
        ([s, n]) =>
          `<button type="button" role="tab" data-filter="${s}" class="${filter === s ? "active" : ""}" aria-selected="${filter === s}">${n}<span class="tab-count"></span></button>`,
      )
      .join("")}</div></div><div class="task-list" aria-live="polite" aria-busy="${loading}"></div><div class="pagination" hidden><span id="page-summary"></span><div class="pager-btns"><button class="icon-btn" id="btn-prev" data-action="prev" aria-label="上一页">‹</button><button class="icon-btn" id="btn-next" data-action="next" aria-label="下一页">›</button></div></div></section>`;
  }

  const groupLabel = $("#group-label");
  if (groupLabel) groupLabel.textContent = group;

  const totalCount = Object.values(counts).reduce((a, b) => a + b, 0);
  main.querySelectorAll(".tabs [data-filter]").forEach((btn) => {
    const s = btn.dataset.filter;
    const active = filter === s;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
    const countEl = btn.querySelector(".tab-count");
    if (countEl) {
      const c = s === "" ? totalCount : counts[s] ?? 0;
      countEl.textContent = filter === "" && !loading ? (c > 0 ? String(c) : "") : active && total > 0 ? String(total) : "";
    }
  });
  syncSpringTabs($(".tabs"), ".active");

  const listEl = main.querySelector(".task-list");
  listEl.setAttribute("aria-busy", String(loading));
  listEl.innerHTML = renderTaskListHtml();
  if (!loading && pendingListDir) {
    const dir = pendingListDir;
    pendingListDir = 0;
    animateDirectionalList(listEl, dir, ".task-card");
  }

  const pager = main.querySelector(".pagination");
  if (pager) pager.hidden = !cursor && next === null;
  $("#page-summary").textContent = `第 ${page} 页`;
  $("#btn-prev").disabled = !cursor || loading;
  $("#btn-next").disabled = next === null || loading;

  bind();
}
function sessionPanel() {
  return `<section class="gate panel"><h2>${error ? "读取会话失败" : "读取会话…"}</h2>${error ? `<p>${esc(error)}</p><button class="primary" data-action="initialize">重试</button>` : ""}</section>`;
}
function gate() {
  if (limited) {
    return `<section class="gate panel"><div class="empty-icon">${icon("shield")}</div><h2>当前账号不能使用交接单</h2><p>青春版账号只能使用文件和粘贴板</p><button class="primary" data-action="login">切换管理员账号 ${icon("arrow")}</button></section>`;
  }
  return `<section class="gate panel"><div class="empty-icon">${icon("shield")}</div><h2>登录后查看交接单</h2><p>${esc(folder || "未分组")}</p><button class="primary" data-action="login">登录 ${icon("arrow")}</button></section>`;
}
function taskCard(h) {
  const rev = h.revision || 1;
  const actor = h.claimedBy || h.updatedBy || h.createdBy;
  const isAgent = actor?.id?.startsWith("agent");
  const hasFiles = h.inputFileIds.length > 0 || (h.status === "completed" && h.resultFileIds.length > 0);
  const filesHtml = hasFiles
    ? `<div class="task-attachments">${h.inputFileIds.length ? `${icon("file")}<span>${esc(fileName(h.inputFileIds[0]))}</span>${h.inputFileIds.length > 1 ? `<small>+${h.inputFileIds.length - 1}</small>` : ""}` : ""}${h.status === "completed" && h.resultFileIds.length ? `<b class="results-count">${icon("check")}${h.resultFileIds.length} 份结果</b>` : ""}</div>`
    : "";
  const personHtml = actor
    ? `<span class="mini-avatar ${isAgent ? "agent" : ""}">${isAgent ? "A" : esc(Array.from(actor.label || "·")[0])}</span><span>${esc(actor.label || "")}${h.claimedBy?.id === actorId ? " <small>你</small>" : ""}</span>`
    : "";
  return `<article class="task-card ${h.status}" data-id="${esc(h.id)}"><div class="task-top"><div class="task-badges">${badge(h.status)}${h.status === "pending" && h.hasAnnotations ? annotatedBadge() : ""}</div><span class="task-number">${revTag(rev)}#${esc(h.id.slice(-6))}</span></div><button class="task-title" data-detail="${esc(h.id)}">${esc(cardPreview(h.instruction))}</button>${filesHtml}<div class="task-bottom"><div class="person">${personHtml}</div><button class="text-action" data-detail="${esc(h.id)}">查看 ${icon("arrow")}</button></div></article>`;
}
function fileName(id) {
  return fileCache.get(id)?.name || "附件已删除或不可用";
}
function available(f) {
  return (
    f?.status === "active" &&
    (f.maxDownloads === null || f.downloads < f.maxDownloads)
  );
}
function fileState(f) {
  if (!f) return "已删除或不可用";
  if (f.status === "unreadable") return "元数据读取失败，请刷新重试";
  if (f.status === "deleting") return "正在删除";
  return f.status === "expired"
    ? "已过期"
    : f.status === "exhausted"
      ? "次数已用尽"
      : (f.expiresAt ? "到期 " + time(f.expiresAt) : "长期有效") +
        " · " +
        (f.maxDownloads === null
          ? "不限次"
          : `剩余 ${f.remainingDownloads} 次下载`);
}
function attachment(f, id = "") {
  return `<div class="attachment ${available(f) ? "" : "unavailable"}"><div class="file-icon">${icon("file")}</div><div class="attachment-info"><strong>${esc(f?.name || "附件已删除或不可用")}</strong><small>${Number.isFinite(f?.size) ? `${size(f.size)} · ` : ""}${fileState(f)}</small></div>${f ? `<button class="icon-btn" data-copy="${esc(f.id)}" aria-label="复制 ${esc(f.name)} 的链接">${icon("link")}</button><button class="icon-btn" data-download="${esc(f.id)}" aria-label="下载 ${esc(f.name)}" ${available(f) ? "" : "disabled"}>${icon("download")}</button>` : ""}</div>`;
}
function openModal(html, wide = false) {
  modalEpoch++;
  $("#modal").classList.toggle("detail-modal", wide);
  $("#modal").innerHTML = html;
  if (!$("#modal").open) $("#modal").showModal();
  bindModal();
}
function closeModal() {
  cancelAnnotationMotion($("#modal .instruction"));
  modalEpoch++;
  uploadController?.abort();
  uploadController = null;
  $("#modal").classList.remove("detail-modal");
  $("#modal").close();
  detail = null;
}
function modalHeader(title, sub = "") {
  return `<div class="modal-head"><div><h2 id="modal-title">${title}</h2>${sub ? `<p>${sub}</p>` : ""}</div><button class="icon-btn" data-close aria-label="关闭弹窗">×</button></div>`;
}
function bindModal() {
  $("#modal")
    .querySelectorAll("[data-close]")
    .forEach((b) => (b.onclick = closeModal));
  bindFileActions($("#modal"));
}
async function showDetail(id) {
  const f = folder,
    epoch = ++modalEpoch;
  const result = await attempt(() => api.getHandoff(id, f));
  if (!result || f !== folder || epoch !== modalEpoch) return;
  const h = result.data;
  await Promise.all(
    [...new Set([...h.inputFileIds, ...h.resultFileIds])].map(async (fid) => {
      try {
        const r = await api.getFile(fid, f);
        if (f === folder && epoch === modalEpoch) fileCache.set(fid, r.data);
      } catch (e) {
        if (e.status === 401) handleError(e);
        else if (f === folder && epoch === modalEpoch)
          fileCache.set(fid, { id: fid, name: fid, status: "unreadable" });
      }
    }),
  );
  if (f !== folder || epoch !== modalEpoch || !authenticated) return;
  detail = h;

  let viewMode = "annotated";
  let historyOpen = false;
  let historyLoading = false;
  let revisions = null;
  let inspectingRev = null;

  const currentRev = h.revision || 1;
  const detailEpoch = ++modalEpoch;

  const renderDetailModal = () => {
    const viewingOld = inspectingRev !== null && inspectingRev.revision !== currentRev;
    const activeTarget = inspectingRev || h;
    const activeAnno = activeTarget.annotation || null;
    const hasInlineEdits =
      activeAnno?.mode === "edits" &&
      typeof activeAnno.baseInstruction === "string" &&
      Array.isArray(activeAnno.edits) &&
      activeAnno.edits.length > 0;
    const showAnnotatedView = hasInlineEdits && viewMode === "annotated";
    const bodyHtml = showAnnotatedView
      ? renderAnnotatedText(activeAnno.baseInstruction, activeAnno.edits)
      : renderMarkdown(activeTarget.instruction);

    const summaryHtml = activeAnno?.summary
      ? `<div class="anno-summary"><div class="anno-summary-head"><strong>${esc(activeAnno.author?.label || "改动说明")}</strong><span>${time(activeAnno.createdAt)}</span></div>${renderMarkdown(activeAnno.summary)}</div>`
      : "";

    const deadline = revisions?.find((item) => item.deadline)?.deadline ?? null;
    const historyHtml = historyOpen
      ? `<div class="history-drawer">${
          historyLoading
            ? '<p class="muted">读取中…</p>'
            : !revisions || revisions.length === 0
              ? '<p class="muted">暂无历史版本</p>'
              : `<div class="history-list">${revisions
                  .map((rev) => {
                    const isSelected =
                      (inspectingRev ? inspectingRev.revision : currentRev) ===
                      rev.revision;
                    const hasAnno = Boolean(rev.annotation);
                    return `<button type="button" class="history-item ${isSelected ? "active" : ""}" data-rev="${rev.revision}"><strong>v${rev.revision}${rev.revision === currentRev ? " · 当前" : ""}</strong><span>${esc(rev.author?.label || "")} · ${time(rev.createdAt)}${hasAnno ? " · 含评审记录" : ""}</span></button>`;
                  })
                  .join("")}</div>${deadline ? `<p class="history-footnote">${time(deadline)} 自动清理</p>` : ""}`
        }</div>`
      : "";

    const oldBanner = viewingOld
      ? `<div class="history-banner"><span><strong>v${inspectingRev.revision}</strong> · ${esc(inspectingRev.author?.label || "")} · ${time(inspectingRev.createdAt)}</span><div class="history-banner-actions"><button type="button" id="back-current">返回 v${currentRev}</button>${h.status === "pending" ? `<button type="button" class="primary" id="restore-rev">恢复</button>` : ""}</div></div>`
      : "";

    const inputs = activeTarget.inputFileIds || [];
    const showHistoryBtn = currentRev > 1 || h.status === "completed";
    const updatedActor = (h.updatedBy || h.createdBy)?.label || "";

    const claimantHtml = h.claimedBy
      ? `<div class="claimant"><span class="mini-avatar ${h.claimedBy.id.startsWith("agent") ? "agent" : ""}">${h.claimedBy.id.startsWith("agent") ? "A" : esc(Array.from(h.claimedBy.label || "·")[0])}</span><strong>${esc(h.claimedBy.label)}${h.claimedBy.id === actorId ? "（你）" : ""}</strong></div>`
      : "";

    const inputsHtml = inputs.length
      ? `<h3 class="section-label">附件 <span>${inputs.length}</span></h3>${inputs.map((fid) => attachment(fileCache.get(fid), fid)).join("")}`
      : "";

    const resultsHtml =
      h.status === "completed" && h.resultFileIds.length
        ? `<h3 class="section-label result-label">${icon("check")}结果 <span>${h.resultFileIds.length}</span></h3>${h.resultFileIds.map((fid) => attachment(fileCache.get(fid), fid)).join("")}`
        : "";

    const viewSwitchHtml = hasInlineEdits
      ? `<div class="section-row view-only"><div class="view-switch" role="group" aria-label="视图切换"><button type="button" data-view="annotated" class="${viewMode === "annotated" ? "active" : ""}">批改</button><button type="button" data-view="clean" class="${viewMode === "clean" ? "active" : ""}">正文</button></div></div>`
      : "";

    const footerHtml = viewingOld
      ? `<button type="button" id="back-current-foot">返回 v${currentRev}</button>${h.status === "pending" ? '<button type="button" class="primary" id="restore-rev-foot">恢复</button>' : '<button class="primary" data-close>关闭</button>'}`
      : h.status === "pending"
        ? `<button type="button" id="edit-task">编辑</button>${h.hasAnnotations ? '<button type="button" id="finalize-task">定稿</button>' : ""}<button class="primary" id="claim-task">领取</button>`
        : h.status === "claimed"
          ? `<button id="return-task">退回</button>${h.claimedBy.id === actorId ? '<button class="primary" id="complete-task">提交结果</button>' : ""}`
          : '<button class="primary" data-close>关闭</button>';

    $("#modal").classList.add("detail-modal");
    $("#modal").innerHTML =
      `${modalHeader("交接单", esc(folder || "未分组"))}<div class="detail-body"><div class="detail-status"><div class="detail-badges">${badge(h.status)}${h.status === "pending" && h.hasAnnotations ? annotatedBadge() : ""}<span class="rev-tag">v${currentRev}</span></div><div class="detail-meta"><span>${esc(updatedActor)} · ${time(h.updatedAt)}</span>${showHistoryBtn ? `<button type="button" class="quiet history-toggle" id="toggle-history">${historyOpen ? "收起" : `历史 (${currentRev})`}</button>` : ""}</div></div>${historyHtml}${oldBanner}${summaryHtml}${viewSwitchHtml}<div class="instruction">${bodyHtml}</div>${claimantHtml}${inputsHtml}${resultsHtml}<div class="form-error" role="alert"></div></div><div class="modal-actions">${footerHtml}</div>`;
    if (!$("#modal").open) $("#modal").showModal();
    bindModal();
    bindDetailEvents();
  };

  const loadHistory = async () => {
    if (revisions !== null || historyLoading) return;
    historyLoading = true;
    renderDetailModal();
    const res = await attempt(() => api.listHandoffRevisions(h.id, f));
    if (f !== folder || detailEpoch !== modalEpoch) return;
    historyLoading = false;
    revisions = res ? res.data.items : [];
    renderDetailModal();
  };

  const restoreSelected = () => {
    if (!inspectingRev) return;
    const rev = inspectingRev;
    confirmModal(
      `恢复 v${rev.revision}？`,
      `将保存为 v${currentRev + 1}，历史记录保留。`,
      async () =>
        taskAction(
          () =>
            api.updateHandoff(h.id, f, {
              expectedRevision: currentRev,
              instruction: rev.instruction,
              inputFileIds: rev.inputFileIds,
            }),
          h.id,
          `已恢复 v${rev.revision}`,
        ),
    );
  };

  const bindDetailEvents = () => {
    $("#toggle-history")?.addEventListener("click", () => {
      historyOpen = !historyOpen;
      if (!historyOpen && inspectingRev?.revision === currentRev) {
        inspectingRev = null;
        viewMode = "annotated";
      }
      if (historyOpen && revisions === null) loadHistory();
      else renderDetailModal();
    });
    const viewSwitch = $("#modal .view-switch");
    if (viewSwitch) {
      syncSpringTabs(viewSwitch, "button.active");
      viewSwitch.querySelectorAll("[data-view]").forEach((b) => {
        b.onclick = () => {
          const nextView = b.dataset.view;
          if (nextView === viewMode) return;
          viewMode = nextView;
          viewSwitch
            .querySelectorAll("[data-view]")
            .forEach((x) => x.classList.toggle("active", x === b));
          syncSpringTabs(viewSwitch, "button.active");
          const activeTarget = inspectingRev || h;
          const activeAnno = activeTarget.annotation || null;
          const bodyEl = $("#modal .instruction");
          if (!bodyEl) return;
          if (
            viewMode === "annotated" &&
            activeAnno?.mode === "edits" &&
            typeof activeAnno.baseInstruction === "string"
          ) {
            void animateAnnotationReveal(
              bodyEl,
              renderAnnotatedText(activeAnno.baseInstruction, activeAnno.edits),
            );
          } else {
            void animateAnnotationResolve(
              bodyEl,
              renderMarkdown(activeTarget.instruction),
              { mode: "toggle" },
            );
          }
        };
      });
    }
    $("#modal")
      .querySelectorAll("[data-rev]")
      .forEach((b) => {
        b.onclick = () => {
          cancelAnnotationMotion($("#modal .instruction"));
          const revNum = Number(b.dataset.rev);
          inspectingRev = revisions?.find((r) => r.revision === revNum) || null;
          viewMode = "annotated";
          renderDetailModal();
        };
      });
    const backToCurrent = () => {
      cancelAnnotationMotion($("#modal .instruction"));
      inspectingRev = null;
      viewMode = "annotated";
      renderDetailModal();
    };
    $("#back-current")?.addEventListener("click", backToCurrent);
    $("#back-current-foot")?.addEventListener("click", backToCurrent);
    $("#restore-rev")?.addEventListener("click", restoreSelected);
    $("#restore-rev-foot")?.addEventListener("click", restoreSelected);
    $("#edit-task")?.addEventListener("click", () => composer("edit", h));
    $("#finalize-task")?.addEventListener("click", () =>
      taskAction(
        () => api.finalizeHandoff(h.id, f, currentRev),
        h.id,
        "已定稿",
        { dissolve: Boolean(h.hasAnnotations), onFailure: renderDetailModal },
      ),
    );
    $("#claim-task")?.addEventListener("click", () =>
      taskAction(
        () => api.claim(h.id, f),
        h.id,
        "已领取",
        { dissolve: Boolean(h.hasAnnotations), onFailure: renderDetailModal },
      ),
    );
    $("#return-task")?.addEventListener("click", () =>
      confirmModal(
        "退回交接单？",
        "退回后将恢复为待领取。",
        async () =>
          taskAction(() => api.returnHandoff(h.id, f, h.claimedBy.id), h.id),
      ),
    );
    $("#complete-task")?.addEventListener("click", () => composer("complete", h));
  };

  renderDetailModal();
}
async function taskAction(
  fn,
  id,
  successMessage = "",
  { dissolve = false, onFailure = null } = {},
) {
  if (taskBusy) return;
  taskBusy = true;
  const f = folder;
  $("#modal").inert = true;
  try {
    const animPromise = dissolve
      ? animateAnnotationResolve($("#modal .instruction"), null, {
          mode: "finalize",
          collapseEls: [
            $("#modal .badge.annotated"),
            $("#modal .anno-summary"),
            $("#modal .section-row.view-only"),
          ].filter(Boolean),
        })
      : Promise.resolve(true);
    const [res] = await Promise.all([attempt(fn), animPromise]);
    if (!res) {
      if (f === folder && authenticated) onFailure?.();
      return;
    }
    if (f !== folder || !authenticated) return;
    if (successMessage) notify(successMessage);
    await load();
    await showDetail(id);
  } finally {
    taskBusy = false;
    $("#modal").inert = false;
  }
}
function confirmModal(title, description, onConfirm, logout = false) {
  openModal(
    `${modalHeader(title)}<p class="confirm-text">${esc(description)}</p><div class="modal-actions"><button data-close>取消</button><button class="${logout ? "logout-confirm" : "primary"}" id="confirm-action">${logout ? "退出登录" : "确认"}</button></div>`,
  );
  $("#confirm-action").onclick = async () => {
    const btn = $("#confirm-action");
    btn.disabled = true;
    await onConfirm();
  };
}
function composer(mode = "new", h = null) {
  if (loading || !authenticated) return;
  const isEdit = mode === "edit";
  const isTextMode = mode === "new" || isEdit;
  let selected = new Set(isEdit && h ? h.inputFileIds : []),
    instruction = isEdit && h ? h.instruction : "",
    summary = "";
  const f = folder;
  const title = isEdit
    ? `编辑 v${h.revision || 1}`
    : mode === "new"
      ? "新建交接"
      : "提交结果";
  const submitLabel = isEdit
    ? `保存 v${(h.revision || 1) + 1}`
    : mode === "new"
      ? "创建"
      : "提交";
  openModal(
    `${modalHeader(title, esc(f || "未分组"))}<form id="composer"><div class="compose-body">${isTextMode ? `<label for="instruction">交接单 <span class="required">*</span></label><textarea id="instruction" rows="8" placeholder="输入交接单正文（支持 Markdown）" required></textarea><div class="field-hint counter-only"><span id="instruction-bytes">${bytes(instruction).toLocaleString()} / 65,536 B</span></div>${isEdit ? '<label for="summary" class="summary-label">改动说明（可选）</label><textarea id="summary" rows="2" placeholder="一两句话简述本轮干了什么；留空直接保存为正式版"></textarea><div class="field-hint counter-only"><span id="summary-bytes">0 / 600 B</span></div>' : ""}` : ""}<div class="picker-heading"><label>${isTextMode ? "附件" : "结果文件"}</label><button type="button" id="picker-upload">${icon("plus")}上传</button></div><div class="file-picker"></div><button type="button" id="picker-more">加载更多</button><div id="upload-status" role="status"></div><div class="form-error" role="alert"></div></div><div class="modal-actions"><button type="button" data-close>取消</button><button class="primary" id="composer-submit" type="submit">${submitLabel}</button></div></form>`,
    isTextMode,
  );
  if (isEdit && $("#instruction")) {
    $("#instruction").value = instruction;
  }
  const drawPicker = () => {
    $(".file-picker").innerHTML = files.length
      ? files
          .map(
            (file) =>
              `<label class="file-option ${available(file) ? "" : "unavailable"}"><input type="checkbox" value="${esc(file.id)}" ${selected.has(file.id) ? "checked" : ""} ${available(file) ? "" : "disabled"}>${icon("file")}<span><strong>${esc(file.name)}</strong><small>${size(file.size)} · ${fileState(file)}</small></span></label>`,
          )
          .join("")
      : '<div class="empty compact">暂无文件</div>';
    $(".file-picker").onchange = (e) => {
      if (e.target.checked) {
        if (selected.size >= 20) {
          e.target.checked = false;
          notify("最多选择 20 个文件");
          return;
        }
        selected.add(e.target.value);
      } else selected.delete(e.target.value);
      updateSubmit();
    };
    $("#picker-more").hidden = !fileCursor;
    updateSubmit();
  };
  const updateSubmit = () => {
    $("#composer-submit").disabled =
      !!uploadController || (mode === "complete" && !selected.size);
  };
  drawPicker();
  const epoch = modalEpoch;
  $("#picker-more").onclick = async () => {
    const b = $("#picker-more");
    b.disabled = true;
    const r = await attempt(() => api.listFiles(f, fileCursor));
    if (f !== folder || epoch !== modalEpoch) return;
    if (r) {
      fileCursor = r.data.nextCursor;
      for (const file of r.data.items) {
        if (!files.some((x) => x.id === file.id)) files.push(file);
        fileCache.set(file.id, file);
      }
      drawPicker();
    }
    b.disabled = false;
  };
  $("#instruction")?.addEventListener("input", (e) => {
    instruction = e.target.value;
    $("#instruction-bytes").textContent =
      `${bytes(instruction).toLocaleString()} / 65,536 B`;
  });
  $("#summary")?.addEventListener("input", (e) => {
    summary = e.target.value;
    $("#summary-bytes").textContent =
      `${bytes(summary).toLocaleString()} / 600 B`;
  });
  $("#picker-upload").onclick = () =>
    chooseUpload(async (uploaded) => {
      uploaded.forEach((file) => {
        if (selected.size < 20) selected.add(file.id);
      });
      drawPicker();
    });

  $("#composer").onsubmit = async (e) => {
    e.preventDefault();
    if (taskBusy || uploadController) return;
    const form = $("#composer"),
      btn = $("#composer-submit");
    taskBusy = true;
    form.inert = true;
    btn.disabled = true;
    $(".form-error").textContent = "";
    try {
      if (mode === "new")
        await api.createHandoff(f, instruction, [...selected]);
      else if (isEdit) {
        const payload = {
          expectedRevision: h.revision || 1,
          instruction,
          inputFileIds: [...selected],
        };
        if (summary.trim()) payload.summary = summary.trim();
        await api.updateHandoff(h.id, f, payload);
      } else await api.complete(h.id, f, [...selected]);
      if (f !== folder || epoch !== modalEpoch) return;
      if (isEdit) {
        await load();
        await showDetail(h.id);
        notify(`已保存为 v${(h.revision || 1) + 1}`);
      } else {
        closeModal();
        cursor = null;
        cursors = [null];
        page = 1;
        filter = "";
        await load();
        notify(mode === "new" ? "已创建" : "已完成");
      }
    } catch (err) {
      if (err.status === 401) {
        handleError(err);
        return;
      }
      if (f === folder && epoch === modalEpoch) {
        $(".form-error").textContent = err.message;
        if ([403, 409].includes(err.status) && mode !== "new")
          notify("交接单已变化，请刷新查看");
      }
    } finally {
      taskBusy = false;
      form.inert = false;
      if (btn.isConnected) updateSubmit();
    }
  };
}

function chooseUpload(onSuccess) {
  if (uploadController) return;
  const input = document.createElement("input"),
    f = folder,
    epoch = modalEpoch;
  input.type = "file";
  input.multiple = true;
  input.hidden = true;
  document.body.append(input);
  input.addEventListener("cancel", () => input.remove(), { once: true });
  input.addEventListener(
    "change",
    async () => {
      const chosen = Array.from(input.files || []);
      input.remove();
      if (!chosen.length || f !== folder || epoch !== modalEpoch) return;
      const controller = new AbortController();
      uploadController = controller;
      const submit = $("#composer-submit"),
        pick = $("#picker-upload"),
        status = $("#upload-status");
      if (submit) submit.disabled = true;
      if (pick) pick.disabled = true;
      const uploaded = [],
        failed = [];
      try {
        for (const file of chosen) {
          if (controller.signal.aborted) break;
          try {
            if (file.size > sessionConfig.maxFileBytes)
              throw new Error(file.name + " 超过单文件上限");
            const r = await api.upload(f, file, {
              signal: controller.signal,
              ttlSeconds: sessionConfig.defaultTtlSeconds,
              onProgress: (progress) => {
                if (status?.isConnected)
                  status.textContent = `上传 ${file.name} · ${progress.percent}%（${uploaded.length + 1}/${chosen.length}）`;
              },
            });
            uploaded.push(r.data);
          } catch (e) {
            if (e.name === "AbortError") break;
            if (e.status === 401) {
              handleError(e);
              break;
            }
            failed.push(file.name + "：" + e.message);
          }
        }
        if (f !== folder || epoch !== modalEpoch) return;
        for (const file of uploaded) {
          files = files.filter((x) => x.id !== file.id);
          files.unshift(file);
          fileCache.set(file.id, file);
        }
        if (status?.isConnected)
          status.textContent =
            `已上传 ${uploaded.length} 份` +
            (failed.length ? "；" + failed.join("；") : "");
        if (failed.length) notify(failed.join("；"));
        else if (uploaded.length) notify(`已上传 ${uploaded.length} 份`);
      } finally {
        if (uploadController === controller) uploadController = null;
        if (f === folder && epoch === modalEpoch) {
          if (pick) pick.disabled = false;
          if (onSuccess) onSuccess(uploaded);
        }
      }
    },
    { once: true },
  );
  input.click();
}

function fileUrl(file) {
  if (!file?.url) return null;
  try {
    const url = new URL(file.url, location.href);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}
function bindFileActions(root) {
  root.querySelectorAll("[data-copy]").forEach(
    (b) =>
      (b.onclick = () => {
        const url = fileUrl(fileCache.get(b.dataset.copy));
        if (url) copy(url, b);
        else notify("文件链接不可用，请刷新");
      }),
  );
  root.querySelectorAll("[data-download]").forEach(
    (b) =>
      (b.onclick = () => {
        const file = fileCache.get(b.dataset.download),
          url = fileUrl(file);
        if (!url || !available(file)) {
          notify("文件已失效，请刷新");
          return;
        }
        // Hand the response to the browser rather than buffering up to 1 GiB in JS.
        // No GET, HEAD, prefetch, preview or blob request is made while rendering.
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        a.target = "_blank";
        a.rel = "noopener";
        document.body.append(a);
        a.click();
        a.remove();
        notify("已开始下载");
      }),
  );
}
function bind() {
  const main = $("#collab-main");
  if (!main) return;
  main.querySelectorAll("[data-filter]").forEach(
    (b) =>
      (b.onclick = () => {
        const nextFilter = b.dataset.filter;
        if (nextFilter === filter) return;
        const prevIdx = FILTER_ORDER.indexOf(filter);
        const nextIdx = FILTER_ORDER.indexOf(nextFilter);
        pendingListDir = nextIdx >= prevIdx ? 1 : -1;
        filter = nextFilter;
        cursor = null;
        cursors = [null];
        page = 1;
        main.querySelectorAll(".tabs [data-filter]").forEach((x) => {
          const on = x.dataset.filter === filter;
          x.classList.toggle("active", on);
          x.setAttribute("aria-selected", String(on));
        });
        syncSpringTabs($(".tabs"), ".active");
        load();
      }),
  );
  main
    .querySelectorAll("[data-detail]")
    .forEach((b) => (b.onclick = () => showDetail(b.dataset.detail)));
  main
    .querySelectorAll("[data-action]")
    .forEach((b) => (b.onclick = () => actions[b.dataset.action]?.()));
  bindFileActions(main);
}
const actions = {
  folder: () => {
    openModal(
      `${modalHeader("切换分组")}<form id="folder-form" class="folder-form"><input id="folder-input" aria-label="分组名" value="${esc(folder)}" placeholder="留空为未分组"><div class="quick-groups"><button type="button" data-group="">未分组</button></div><div class="form-error" role="alert"></div><div class="modal-actions"><button type="button" data-close>取消</button><button class="primary" type="submit">切换</button></div></form>`,
    );
    $("#folder-form").onsubmit = (e) => {
      e.preventDefault();
      switchFolder($("#folder-input").value);
    };
    const bindGroups = () =>
      document
        .querySelectorAll("[data-group]")
        .forEach((b) => (b.onclick = () => switchFolder(b.dataset.group)));
    bindGroups();
    // Late-arriving folder candidates are dropped when the modal closed or the session moved on.
    const epoch = modalEpoch;
    api
      .listFolders()
      .then((r) => {
        const box = document.querySelector(".quick-groups");
        if (epoch !== modalEpoch || !box) return;
        for (const name of r.data?.items || []) {
          if (!name) continue;
          const button = document.createElement("button");
          button.type = "button";
          button.dataset.group = name;
          button.textContent = name;
          box.append(button);
        }
        bindGroups();
      })
      .catch(() => {});
  },
  new: () => composer(),
  refresh: () => (authenticated ? load() : initialize()),
  next: () => {
    if (next !== null && !loading) {
      cursors.push(next);
      cursor = next;
      page++;
      load();
    }
  },
  prev: () => {
    if (page > 1 && !loading) {
      cursors.pop();
      cursor = cursors.at(-1);
      page--;
      load();
    }
  },
  theme: () => {
    const theme =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("r2_drop_theme_v2", theme);
    } catch {}
  },
  login: () => {
    // Straight to a provider only when it is the sole sign-in method; every other deployment
    // bounces through the home page, which offers passkey/setup and returns via `next`.
    const soleProvider = !sessionConfig.passkeyLogin && !sessionConfig.setupRequired &&
      !!sessionConfig.googleLogin !== !!sessionConfig.linuxdoLogin;
    if (soleProvider && sessionConfig.googleLogin) {
      location.assign(api.login(folder));
    } else if (soleProvider && sessionConfig.linuxdoLogin) {
      location.assign(api.linuxdoLogin(folder, sessionConfig.canonicalOrigin || location.origin));
    } else {
      location.assign("/?next=" + encodeURIComponent(location.pathname + location.search));
    }
  },
  "copy-mcp": () => {
    copy(canonicalSite() + "/mcp");
  },
  logout: () => {
    if (taskBusy) return;
    const logout = async () => {
      const r = await attempt(() => api.logout());
      if (r) {
        clearPrivate();
        notify("已退出登录");
      } else closeModal();
    };
    confirmModal("退出登录？", "退出后需重新登录。", logout, true);
    $("#modal .modal-actions [data-close]").focus();
  },
  help: () => openHelp(),
  initialize,
};
const canonicalSite = () => sessionConfig.canonicalOrigin || location.origin;
function openHelp() {
  openModal(
    `${modalHeader("协作空间使用说明")}<ol class="guide"><li><b>写下要求</b><p>进入指定分组，新建交接单，可选择已有附件或上传文件。</p></li><li><b>领取与交付</b><p>网页和 Agent 共用交接单。只有当前领取者可以提交结果；管理员可以退回交接。</p></li><li><b>共享处理口径</b><p>在首页上传区下方编辑和保存共享文本。发生冲突时草稿保留，可采用最新或确认重存。</p></li><li><b>接入 Agent</b><p>MCP 地址：<code>${esc(canonicalSite())}/mcp</code>。<a href="${esc(canonicalSite())}/agent/grants">管理 Agent 授权</a>；已有 Agent 可能需要重新授权协作读写能力。</p></li><li><b>文件与策略</b><p>上传使用站点默认有效期与不限下载次数。到<a href="/?folder=${encodeURIComponent(folder)}">文件管理</a>调整有效期、下载上限或批量操作。查看元数据与复制链接不扣次数，点击下载才取用文件。</p></li></ol><div class="modal-actions"><button class="primary" data-close>知道了</button></div>`,
  );
}
$("#modal").addEventListener("cancel", (event) => {
  if (taskBusy) {
    event.preventDefault();
    return;
  }
  closeModal();
});
window.addEventListener("popstate", () => {
  folder = new URLSearchParams(location.search).get("folder") ?? "";
  cursor = null;
  cursors = [null];
  page = 1;
  filter = "";
  list = [];
  files = [];
  fileCache.clear();
  fileCursor = null;
  counts = {};
  total = 0;
  next = null;
  closeModal();
  load();
});
try {
  document.documentElement.dataset.theme =
    localStorage.getItem("r2_drop_theme_v2") ||
    (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
} catch {}
if (new URLSearchParams(location.search).get("view") === "clipboard") {
  location.replace(workspaceHref("clipboard", folder));
} else {
  initWorkspaceTransitions("handoffs");
  initialize();
}
