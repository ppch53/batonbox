import { bytes, createCollaborationApi } from "./collaboration-api.js";
import { triggerCopyMorph } from "./motion.js";

export function mountClipboard(client, notify, onUnauthorized) {
  const api = createCollaborationApi(client);
  const el = id => document.getElementById(id);
  const editor = el("clipboard-text");
  const groups = new Map();
  let owner = null;
  let folder = "";
  let active = null;
  let readingSession = true;

  // The version token stays server-side; the status line shows when the text was saved.
  const savedLabel = record => {
    if (!record?.version || !record.updatedAt) return "";
    const date = new Date(record.updatedAt);
    const time = date.toLocaleString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
    const sameDay = date.toDateString() === new Date().toDateString();
    const day = (date.getMonth() + 1) + "月" + date.getDate() + "日";
    return "已保存 · " + (sameDay ? time : day + " " + time);
  };
  const savedText = entry => entry?.record?.text.replace(/\r\n?/g, "\n") ?? "";
  const dirty = entry => !!entry?.record && entry.text !== savedText(entry);
  const conflict = entry => dirty(entry) && entry.base !== entry.record.version;
  const hasDrafts = () => [...groups.values()].some(dirty);
  const guard = event => { event.preventDefault(); event.returnValue = true; };
  function render() {
    if (hasDrafts()) window.addEventListener("beforeunload", guard);
    else window.removeEventListener("beforeunload", guard);
    const entry = active;
    const ready = !!entry?.record;
    const editable = ready && !entry.saving;
    el("clip-body").hidden = !owner && !readingSession;
    el("clip-login").hidden = !!owner || readingSession;
    el("clip-group").textContent = folder || "未分组";
    el("clip-group").title = "切换分组：" + (folder || "未分组");
    const text = entry?.text ?? "";
    // Keeping the same textarea and selection also preserves the native mobile paste menu.
    if (editor.value !== text) editor.value = text;
    editor.disabled = !ready;
    editor.readOnly = !editable;
    el("clip-copy").disabled = !ready || !text;
    el("clip-paste").disabled = !editable;
    el("clip-save").disabled = !editable || !dirty(entry) || conflict(entry);
    el("clip-clear").disabled = !editable || conflict(entry) || (!text && !savedText(entry));
    el("clip-refresh").disabled = !owner || !!entry?.request || !!entry?.saving;
    el("clip-conflict").hidden = !conflict(entry);
    el("clip-conflict").querySelector("pre").textContent = conflict(entry) ? entry.record.text : "";
    el("clip-overwrite").disabled = !editable;
    el("clip-adopt").disabled = !editable;
    let status = entry?.error || "";
    if (!status && entry?.saving) status = "保存中…";
    if (!status && ready) {
      status = dirty(entry) ? "未保存 · " + bytes(text).toLocaleString() + " B" : savedLabel(entry.record);
    }
    el("clip-state").textContent = ready ? status : (status || "读取中…");
    el("clip-state").title = entry?.record?.updatedAt ?
      entry.record.updatedBy + " · " + new Date(entry.record.updatedAt).toLocaleString() : "";
  }
  function receive(entry, record) {
    if (entry.record && record.version < entry.record.version) return;
    const keepDraft = dirty(entry);
    entry.record = record;
    if (!keepDraft) entry.text = savedText(entry);
    if (!dirty(entry)) entry.base = record.version;
    entry.error = "";
  }
  function report(entry, error) {
    if (groups.get(entry.folder) !== entry) return;
    if (error.status === 401) { onUnauthorized(error); return; }
    entry.error = error.message || "读取失败，请重试";
  }
  function refresh(entry = active) {
    if (!entry || entry.saving) return;
    if (entry.request) return entry.request;
    entry.request = api.getClipboard(entry.folder).then(({ data }) => {
      if (groups.get(entry.folder) === entry) receive(entry, data);
    }).catch(error => report(entry, error)).finally(() => {
      entry.request = null;
      if (active === entry) render();
    });
    render();
    return entry.request;
  }
  function setContext(user, group, loading = false) {
    if (owner !== user) groups.clear();
    owner = user;
    folder = group;
    readingSession = loading;
    if (owner && !groups.has(group)) {
      groups.set(group, { folder: group, record: null, text: "", base: 0, saving: false, request: null, error: "" });
    }
    active = owner ? groups.get(group) : null;
    render();
  }
  async function save(overwrite = false) {
    const entry = active;
    if (!dirty(entry) || entry.saving || (conflict(entry) && !overwrite)) return;
    entry.saving = true;
    entry.error = "";
    render();
    try {
      const { data } = await api.saveClipboard(entry.folder, entry.text, overwrite ? entry.record.version : entry.base);
      if (groups.get(entry.folder) !== entry) return;
      receive(entry, data);
    } catch (error) {
      if (groups.get(entry.folder) !== entry) return;
      if (error.status === 409) {
        try {
          const { data } = await api.getClipboard(entry.folder);
          if (groups.get(entry.folder) === entry) receive(entry, data);
        } catch (readError) { report(entry, readError); }
      } else report(entry, error);
    } finally {
      entry.saving = false;
      if (active === entry) render();
    }
  }
  editor.oninput = () => {
    if (!active?.record) return;
    active.text = editor.value;
    if (!dirty(active)) active.base = active.record.version;
    active.error = "";
    render();
  };
  el("clip-refresh").onclick = () => refresh();
  el("clip-save").onclick = () => save();
  el("clip-overwrite").onclick = () => save(true);
  el("clip-adopt").onclick = () => {
    active.text = savedText(active);
    active.base = active.record.version;
    render();
  };
  el("clip-clear").onclick = () => {
    if (!confirm("清空本分组的共享文本？其他设备也会看到空内容。")) return;
    active.text = "";
    if (!dirty(active)) active.base = active.record.version;
    render();
    save();
  };
  el("clip-copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(editor.value);
      triggerCopyMorph(el("clip-copy"), "已复制");
      notify("已复制共享文本", "success");
    }
    catch { editor.focus(); editor.select(); notify("文本已选中，请使用系统复制"); }
  };
  el("clip-paste").onclick = async () => {
    const entry = active, previous = editor.value;
    const start = editor.selectionStart, end = editor.selectionEnd;
    try {
      const text = await navigator.clipboard.readText();
      if (active !== entry || entry.saving || editor.value !== previous) return;
      if (!text) { notify("系统剪贴板里没有文本"); return; }
      editor.focus();
      editor.setRangeText(text, start, end, "end");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    } catch {
      if (active !== entry) return;
      editor.focus();
      notify("请在文本框中长按粘贴，或使用系统粘贴快捷键");
    }
  };
  return { setContext, refresh, hasDrafts };
}
