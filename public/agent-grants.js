// /agent/grants copy helper. Served as a same-origin module (CSP script-src 'self');
// on clipboard denial it opens a manual-copy fallback dialog like the collaboration page.
const button = document.getElementById('mcp-copy');

function fallbackDialog() {
  let dialog = document.getElementById('copy-fallback');
  if (dialog) return dialog;
  dialog = document.createElement('dialog');
  dialog.id = 'copy-fallback';
  dialog.className = 'copy-fallback';
  const heading = document.createElement('h2');
  heading.textContent = '手动复制';
  const note = document.createElement('p');
  note.textContent = '浏览器未允许自动复制，请选择下方文本使用系统复制。';
  const area = document.createElement('textarea');
  area.readOnly = true;
  const actions = document.createElement('div');
  actions.className = 'copy-fallback-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn btn-secondary';
  close.textContent = '关闭';
  close.addEventListener('click', () => dialog.close());
  actions.append(close);
  dialog.append(heading, note, area, actions);
  document.body.append(dialog);
  return dialog;
}

button?.addEventListener('click', async () => {
  const text = button.dataset.address || document.getElementById('mcp-address')?.textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = '已复制';
    setTimeout(() => { button.textContent = '复制'; }, 2000);
  } catch {
    const dialog = fallbackDialog();
    const area = dialog.querySelector('textarea');
    area.value = text;
    dialog.showModal();
    area.select();
  }
});
