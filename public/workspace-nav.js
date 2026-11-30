export function workspaceHref(view, folder = "", canonicalOrigin = "") {
  if (view === "grants") return canonicalOrigin + "/agent/grants";
  const path = view === "handoffs" ? "/collaboration" : "/";
  const query = folder ? "?" + new URLSearchParams({ folder }) : "";
  const section = ["upload", "downloads", "clipboard"].includes(view) ? "#" + view : "";
  return path + query + section;
}

// The password account only has the home page.
export function workspaceNav(current, folder = "", limited = false, canonicalOrigin = "") {
  const pages = [["home", "首页"], ...(limited ? [] : [["handoffs", "交接单"], ["grants", "Agent 授权"]])];
  const links = pages.filter(([page]) => page !== current).map(([page, label]) => {
    const href = workspaceHref(page, folder, canonicalOrigin).replaceAll("&", "&amp;");
    return '<a data-view="' + page + '" href="' + href + '">' + label + '</a>';
  });
  if (!links.length) return "";
  return '<nav class="workspace-nav" aria-label="工作空间">' + links.join("") + '</nav>';
}
