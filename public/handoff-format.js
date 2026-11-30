export function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

function safeHref(raw) {
  const trimmed = String(raw || "").trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return escapeHtml(url.href);
    }
  } catch {}
  return null;
}

function renderInline(raw) {
  const codes = [];
  const withPlaceholders = escapeHtml(raw).replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codes.length;
    codes.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  let html = withPlaceholders
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label, href) => {
      const safe = safeHref(href.replaceAll("&amp;", "&"));
      if (!safe) return label;
      return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    })
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codes[Number(idx)]);
  return html;
}

export function renderMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^```([^\s`]*)\s*$/.exec(line);
    if (fence) {
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push("<hr>");
      i++;
      continue;
    }

    // Heading
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      blocks.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        `<blockquote>${quoteLines.map((l) => renderInline(l)).join("<br>")}</blockquote>`,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*+]\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])
    ) {
      para.push(renderInline(lines[i]));
      i++;
    }
    blocks.push(`<p>${para.join("<br>")}</p>`);
  }

  return `<div class="md-body">${blocks.join("")}</div>`;
}

function renderEditPiece(edit) {
  const find = String(edit.find ?? "");
  const hasReplace = edit.replace !== undefined;
  const replace = hasReplace ? String(edit.replace) : "";
  const note = edit.comment
    ? `<span class="anno-note">${escapeHtml(edit.comment)}</span>`
    : "";

  if (edit.kind === "replaceAll") {
    return `${find ? `<del class="anno-del">${escapeHtml(find)}</del>` : ""}${replace ? `<ins class="anno-add">${escapeHtml(replace)}</ins>` : ""}${note}`;
  }
  if (!hasReplace || replace === find) {
    return `<mark class="anno-anchor">${escapeHtml(find)}</mark>${note}`;
  }
  if (replace === "") {
    return `<del class="anno-del">${escapeHtml(find)}</del>${note}`;
  }
  if (replace.startsWith(find)) {
    const added = replace.slice(find.length);
    return `${escapeHtml(find)}<ins class="anno-add">${escapeHtml(added)}</ins>${note}`;
  }
  if (replace.endsWith(find)) {
    const added = replace.slice(0, replace.length - find.length);
    return `<ins class="anno-add">${escapeHtml(added)}</ins>${escapeHtml(find)}${note}`;
  }
  return `<del class="anno-del">${escapeHtml(find)}</del><ins class="anno-add">${escapeHtml(replace)}</ins>${note}`;
}

export function renderAnnotatedText(baseInstruction, edits) {
  const source = String(baseInstruction ?? "");
  if (!Array.isArray(edits) || edits.length === 0) {
    return `<div class="annotated-doc">${escapeHtml(source)}</div>`;
  }
  const ordered = [...edits]
    .filter(
      (e) =>
        Number.isInteger(e?.start) &&
        Number.isInteger(e?.end) &&
        e.start >= 0 &&
        e.end >= e.start &&
        e.end <= source.length,
    )
    .sort(
      (a, b) =>
        a.start - b.start ||
        (a.end === a.start ? 0 : 1) - (b.end === b.start ? 0 : 1),
    );

  let html = "";
  let cursor = 0;
  for (const edit of ordered) {
    if (edit.start < cursor) continue;
    html += escapeHtml(source.slice(cursor, edit.start));
    html += renderEditPiece(edit);
    cursor = edit.end;
  }
  html += escapeHtml(source.slice(cursor));
  return `<div class="annotated-doc">${html}</div>`;
}
