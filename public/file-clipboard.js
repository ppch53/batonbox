// System clipboards can expose several formats for one copied object.
const fileTypes = /^(?:image|video|audio)\/|^application\/(?:pdf|zip|octet-stream)$/;
const extensions = { "image/jpeg": "jpg", "image/svg+xml": "svg", "application/octet-stream": "bin" };

export async function readClipboardFiles() {
  const items = await navigator.clipboard.read();
  const files = [];
  for (const item of items) {
    const type = item.types.find(type => fileTypes.test(type));
    if (!type) continue;
    const blob = await item.getType(type);
    const extension = extensions[type] || type.split("/")[1].split("+")[0];
    const name = '剪贴板-' + Date.now() + '-' + (files.length + 1) + '.' + extension;
    files.push(blob instanceof File && blob.name ? blob : new File([blob], name, { type }));
  }
  return files;
}

// PNG is the interoperable binary clipboard format. Browsers can advertise others.
export function clipboardFormat(type) {
  if (!(fileTypes.test(type) || type === "text/plain") || !globalThis.ClipboardItem || !navigator.clipboard?.write) return null;
  const supports = value => typeof ClipboardItem.supports === "function" ? ClipboardItem.supports(value) : value === "image/png";
  if (supports(type)) return type;
  if (["image/jpeg", "image/webp"].includes(type) && supports("image/png")) return "image/png";
  return null;
}

export async function copyFileContent(file) {
  const format = clipboardFormat(file.mime);
  if (!format) throw new Error("设备不支持复制此格式");
  const controller = new AbortController();
  async function loadBlob() {
    const response = await fetch(file.url, { signal: controller.signal, cache: "no-store" });
    if (!response.ok) throw new Error("读取文件失败，请检查有效期和剩余下载次数");
    const blob = await response.blob();
    const typed = blob.slice(0, blob.size, file.mime);
    if (format === file.mime) return typed;
    const image = new Image();
    const url = URL.createObjectURL(typed);
    try {
      image.src = url;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext("2d").drawImage(image, 0, 0);
      return await new Promise((resolve, reject) => canvas.toBlob(
        result => result ? resolve(result) : reject(new Error("无法转换图片")), "image/png"));
    } finally { URL.revokeObjectURL(url); }
  }
  // Safari requires write() itself to run during the tap, before the first await.
  const content = loadBlob();
  content.catch(() => {}); // The browser can reject the write before consuming its representation.
  try {
    await navigator.clipboard.write([new ClipboardItem({ [format]: content })]);
  } finally {
    controller.abort();
  }
}
