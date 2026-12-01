import { createClient } from './client.js';
import { passkeySupported, createPasskey, getPasskey } from './passkey.js';
import { mountClipboard } from './home-clipboard.js';
import { workspaceHref, workspaceNav } from './workspace-nav.js';
import { safeNext } from './login-next.js';
import { readClipboardFiles, clipboardFormat, copyFileContent } from './file-clipboard.js';
import {
  animateDirectionalList,
  initWorkspaceTransitions,
  mountFileDrop,
  mountMorphTooltip,
  syncSpringTabs,
  triggerCopyMorph,
} from './motion.js';

(function () {
  'use strict';
  const api = createClient();
  const STORAGE_KEY_THEME = 'r2_drop_theme_v2';
  const FILTER_ORDER = ['all', 'active', 'soon', 'permanent', 'expired'];
  const dropMotion = mountFileDrop(document.getElementById('upload-dropzone'));
  
  let auth = { isLoggedIn: false, name: '', email: '', provider: '', username: '', loading: true };
  let serviceReady = false;
  let passwordLogin = false, navHtml = '';
  let googleLogin = true, linuxdoLogin = false, passkeyLogin = false, setupRequired = false, setupAvailable = false;
  let canonicalOrigin = '';
  let maxFileBytes = 1073741824;
  let files = [];
  let uploadsRunning = 0;
  let synchronizing = null;
  let sessionEpoch = 0;
  let homeFolder = '';
  const clipboard = mountClipboard(api, showToast, showError);
  let pageIndex = 0, pageRequest = 0, hasMore = false, totals = null;
  let searchTimer;
  const visibleBadges = new Set();
  const viewport = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting && entry.target.isConnected) visibleBadges.add(entry.target);
      else visibleBadges.delete(entry.target);
    }
  });
  let uploadTtlMode = '168';
  let uploadMaxDownloadsMode = '0';
  let activeFilter = 'all';
  let pendingFilterDir = 0;
  let searchQuery = '';
  let sortMode = 'created_desc';
  const selectedFiles = new Map();
  let editingTargetIds = [];
  let modalTempExpiresAt = null;
  let originalMaxDownloads;
  let originalExpiresAt;
  let modalResetUsedDownloads = false;
  let sharingFileId = null;
  let fileMenuAnchor = null;

  function adaptFile(record) {
    return { ...record, mime: record.contentType,
      key: (record.folder ? record.folder + '/' : '') + record.name,
      createdAt: Date.parse(record.createdAt), expiresAt: record.expiresAt === null ? null : Date.parse(record.expiresAt),
      maxDownloads: record.maxDownloads ?? 0, serverStatus: record.status };
  }
  function applyFile(record) {
    const file = adaptFile(record);
    const index = files.findIndex(item => item.id === file.id);
    if (selectedFiles.has(file.id)) selectedFiles.set(file.id, file);
    if (index >= 0) files[index] = file;
    renderFileList();
    if (sharingFileId === file.id) populateShareModal(file);
    return file;
  }
  function showError(error) {
    if (error.status === 401) {
      sessionEpoch++;
      pageRequest++;
      totals = null;
      auth = { isLoggedIn: false, name: '', email: '', provider: '', username: '', loading: false };
      files = []; selectedFiles.clear(); renderAuthUI(); renderFileList();
    }
    showToast(error.message || '操作失败，请重试', 'danger');
  }
  async function synchronize(checkClipboard = false) {
    if (synchronizing) return synchronizing;
    const epoch = sessionEpoch;
    synchronizing = (async () => {
      const session = await api.session();
      if (epoch !== sessionEpoch) return;
      serviceReady = true;
      maxFileBytes = session.maxFileBytes;
      passwordLogin = !!session.passwordLogin;
      googleLogin = !!session.googleLogin;
      linuxdoLogin = !!session.linuxdoLogin;
      passkeyLogin = !!session.passkeyLogin;
      setupRequired = !!session.setupRequired;
      setupAvailable = !!session.setupAvailable;
      canonicalOrigin = session.canonicalOrigin || '';
      const owner = session.user?.sub || 'admin:api';
      const newSession = !auth.isLoggedIn || auth.owner !== owner;
      auth = { isLoggedIn: session.authenticated, owner, name: session.user?.name || '', email: session.user?.email || '',
        provider: session.user?.provider || '', username: session.user?.username || '',
        limited: !!session.user?.limited, local: !!session.user?.local, loading: false };
      renderAuthUI();
      renderNav();
      if (auth.isLoggedIn) {
        if (newSession || checkClipboard) void clipboard.refresh();
        if (newSession) void fillFolderOptions();
        await loadPage();
      }
      else { ++pageRequest; files = []; totals = null; pageIndex = 0; renderFileList();
        document.getElementById('folder-options').replaceChildren(); }
      document.getElementById('service-message').hidden = true;
    })();
    try { await synchronizing; } finally { synchronizing = null; }
  }
  async function loadPage(page = pageIndex) {
    const generation = ++pageRequest;
    const result = await api.dashboard({ page, q: searchQuery, filter: activeFilter, sort: sortMode });
    if (generation !== pageRequest || !auth.isLoggedIn) return;
    if (page && !result.items.length) return loadPage(0);
    pageIndex = page; totals = result.totals; hasMore = result.hasMore;
    files = result.items.map(adaptFile);
    for (const file of files) if (selectedFiles.has(file.id)) selectedFiles.set(file.id, file);
    renderFileList(true);
    if (sharingFileId) {
      const shared = files.find(file => file.id === sharingFileId);
      if (shared) populateShareModal(shared);
    }
  }
  function changePage(page) {
    clearTimeout(searchTimer);
    pageIndex = page;
    loadPage(page).catch(showError);
  }
  async function refreshSafely(checkClipboard = false) {
    try { await synchronize(checkClipboard === true); } catch (error) { showError(error); }
  }
  async function updateMany(ids, operation, label) {
    let succeeded = 0; const errors = [];
    for (const id of ids) {
      try { applyFile(await operation(id)); succeeded++; }
      catch (error) { errors.push(error); }
    }
    if (succeeded) showToast('已' + label + ' ' + succeeded + ' 个文件', 'success');
    if (errors.length) showError(new Error(errors.length + ' 个文件操作失败：' + errors[0].message));
    if (succeeded) await refreshSafely();
    return errors.length === 0;
  }
  const sections = ['upload', 'downloads', 'clipboard'];
  const homeView = () => sections.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'upload';

  function syncLocation() {
    const folder = new URLSearchParams(location.search).get('folder') || '';
    if (folder !== homeFolder) {
      homeFolder = folder;
      document.getElementById('upload-prefix-input').value = folder;
      clipboard.setContext(auth.isLoggedIn ? auth.owner : null, folder, auth.loading);
      void clipboard.refresh();
    }
    renderNav();
  }
  function renderNav() {
    const html = workspaceNav('home', homeFolder, auth.limited, canonicalOrigin);
    if (html !== navHtml) document.getElementById('workspace-navigation').innerHTML = navHtml = html;
  }
  function setFolder(folder) {
    if (new TextEncoder().encode(folder).length > 160) {
      showToast('分组名最多 160 个 UTF-8 字节', 'danger');
      return false;
    }
    if (folder !== homeFolder) {
      history.pushState(null, '', workspaceHref(homeView(), folder));
      syncLocation();
    }
    return true;
  }

  // Folder candidates come from GET /api/folders; stale responses after a session change
  // or a closed dialog are dropped, and failures just leave manual input.
  let folderOptionsEpoch = 0;
  async function fillFolderOptions() {
    const datalist = document.getElementById('folder-options');
    datalist.replaceChildren();
    const epoch = ++folderOptionsEpoch;
    try {
      const { items } = await api.folders();
      if (epoch !== folderOptionsEpoch || !auth.isLoggedIn) return;
      for (const name of items || []) {
        const option = document.createElement('option');
        option.value = name;
        datalist.append(option);
      }
    } catch { /* typing a folder still works without suggestions */ }
  }
  let groupCandidatesEpoch = 0;
  async function fillGroupCandidates() {
    const dialog = document.getElementById('group-dialog');
    const box = document.getElementById('group-candidates');
    box.replaceChildren();
    const add = folder => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = folder || '未分组';
      button.addEventListener('click', () => { if (setFolder(folder)) dialog.close(); });
      box.append(button);
    };
    add('');
    const epoch = ++groupCandidatesEpoch;
    try {
      const { items } = await api.folders();
      if (epoch !== groupCandidatesEpoch || !dialog.open || !auth.isLoggedIn) return;
      for (const folder of items || []) add(folder);
    } catch { /* keep only the ungrouped shortcut */ }
  }

  async function initialize() {
    const url = new URL(location.href);
    const oldView = url.searchParams.get('view');
    if (sections.includes(oldView)) {
      url.searchParams.delete('view');
      if (!url.hash) url.hash = oldView;
      history.replaceState(null, '', url);
      document.getElementById(homeView()).scrollIntoView();
    }
    syncLocation();
    initWorkspaceTransitions('home');
    initTheme(); renderAuthUI(); renderFileList(); bindEvents(); startLiveExpiryTicker();
    try { await synchronize(); }
    catch (error) {
      auth.loading = false; renderAuthUI();
      const message = document.getElementById('service-message'); message.hidden = false;
      message.querySelector('span').textContent = error.code === 'CONFIG_MISSING'
        ? '服务尚未完成连接，暂时无法登录和上传。' : '暂时无法连接服务，请重试。';
    }
    const params = new URLSearchParams(window.location.search);
    const invite = params.get('invite');
    const next = safeNext(params.get('next'), location.origin);
    if (invite && serviceReady && !auth.isLoggedIn) openLogin(null, invite);
    else if (next && auth.isLoggedIn && !auth.limited) location.assign(next);
    else if (serviceReady && setupRequired && !auth.isLoggedIn) openSetup();
    else if (next && serviceReady && (!auth.isLoggedIn || auth.limited)) openLogin(null, '', true);
    const loginError = new URLSearchParams(window.location.search).get('login_error');
    if (loginError) {
      const linuxdoId = /^[1-9][0-9]{0,15}$/.test(params.get('linuxdo_id') || '') ? params.get('linuxdo_id') : '';
      const messages = {
        ACCOUNT_NOT_ALLOWED: '此 Google 账号没有文件管理权限，请切换账号',
        GOOGLE_LOGIN_CANCELLED: '已取消 Google 登录',
        OAUTH_STATE_INVALID: '登录请求已过期，请重新登录',
        CONFIG_MISSING: '服务尚未完成连接',
        LINUXDO_ACCOUNT_NOT_ALLOWED: linuxdoId
          ? `此 Linux.do 账号（Connect ID：${linuxdoId}）没有管理权限。如需开通，请把该 ID 加入 ALLOWED_LINUXDO_IDS`
          : '此 Linux.do 账号没有管理权限，请切换账号',
        LINUXDO_ACCOUNT_INACTIVE: 'Linux.do 账号未激活或处于禁言状态，暂时无法用 Linux.do 登录',
        LINUXDO_LOGIN_CANCELLED: '已取消 Linux.do 登录',
        LINUXDO_TOKEN_FAILED: 'Linux.do 登录校验失败，请重新尝试',
        LINUXDO_USERINFO_FAILED: 'Linux.do 登录校验失败，请重新尝试',
        LINUXDO_CODE_MISSING: 'Linux.do 登录校验失败，请重新尝试',
        LINUXDO_USE_CANONICAL_ORIGIN: canonicalOrigin
          ? `请在站点规范地址 ${canonicalOrigin} 使用 Linux.do 登录`
          : '请在站点规范地址使用 Linux.do 登录',
      };
      showToast(messages[loginError] || (loginError.startsWith('LINUXDO_') ? 'Linux.do 登录未完成，请重新尝试' : 'Google 登录未完成，请重新尝试'), 'danger');
      window.history.replaceState(null, '', window.location.pathname);
    }
    window.addEventListener('focus', () => { if (serviceReady && !uploadsRunning) refreshSafely(true); });
    let ticks = 0;
    setInterval(() => {
      if (!auth.isLoggedIn || document.hidden || uploadsRunning) return;
      // The file list reads every file record in D1, so it reloads less often than the one-row clipboard.
      if (++ticks % 4 === 0) refreshSafely(true); else void clipboard.refresh();
    }, 30000);
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    const val = bytes / Math.pow(1024, i);
    return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[i]}`;
  }

  function getExtensionLabel(filename) {
    const parts = filename.split('.');
    if (parts.length < 2) return 'FILE';
    return parts.pop().toUpperCase().slice(0, 4);
  }

  function getDirectUrl(file) { return file.url; }

  function getFileLifecycleStatus(file, now = Date.now()) {
    const isTimeExpired = file.serverStatus === 'expired' || (file.expiresAt !== null && file.expiresAt <= now);
    const isLimitReached = file.maxDownloads > 0 && file.downloads >= file.maxDownloads;

    if (isTimeExpired) {
      return {
        code: 'expired',
        reason: 'time',
        badgeClass: 'status-expired',
        label: '已过期',
        detail: `已于 ${formatRelativeTime(file.expiresAt - now)}过期`,
      };
    }

    if (isLimitReached) {
      return {
        code: 'expired',
        reason: 'limit',
        badgeClass: 'status-expired',
        label: '次数用完',
        detail: '已达最大下载上限',
      };
    }

    const remainingMs = file.expiresAt !== null ? file.expiresAt - now : Infinity;
    const remainingDl = file.maxDownloads > 0 ? file.maxDownloads - file.downloads : Infinity;
    const isTimeSoon = remainingMs <= 24 * 3600 * 1000;
    const isDlSoon = file.maxDownloads > 1 && remainingDl <= 2;

    if (isTimeSoon || isDlSoon) {
      return {
        code: 'soon',
        reason: isTimeSoon ? 'time_soon' : 'dl_soon',
        badgeClass: 'status-soon',
        label: file.expiresAt === null
          ? `仅剩 ${remainingDl} 次下载`
          : `剩余 ${formatCountdown(remainingMs)}`,
        detail: formatExactDateTime(file.expiresAt),
      };
    }

    if (file.expiresAt === null) {
      return {
        code: 'permanent',
        reason: 'permanent',
        badgeClass: 'status-permanent',
        label: '长期',
        detail: file.maxDownloads > 0 ? `限 ${file.maxDownloads} 次下载` : '无时间与次数限制',
      };
    }

    return {
      code: 'active',
      reason: 'active',
      badgeClass: 'status-active',
      label: `剩余 ${formatCountdown(remainingMs)}`,
      detail: formatExactDateTime(file.expiresAt),
    };
  }

  function formatCountdown(ms) {
    if (ms <= 0) return '0秒';
    const totalSeconds = Math.floor(ms / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (days > 0) {
      return `${days}天 ${hours}小时`;
    }
    if (hours > 0) {
      return `${hours}小时 ${minutes}分`;
    }
    return `${minutes}分 ${String(seconds).padStart(2, '0')}秒`;
  }

  function formatRelativeTime(diffMs) {
    const abs = Math.abs(diffMs);
    const mins = Math.floor(abs / 60000);
    if (mins < 60) return `${Math.max(1, mins)} 分钟前`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours} 小时前`;
    const days = Math.floor(hours / 24);
    return `${days} 天前`;
  }

  function formatExactDateTime(ts) {
    if (!ts) return '永久保留';
    const d = new Date(ts);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
  }

  function toDatetimeLocalValue(ts) {
    const d = new Date(ts);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
  }

  /* ========================================================================
     3. Toast Notification System (With Optional Action Button like Undo)
     ======================================================================== */

  function showToast(message, type = 'default', actionLabel = null, onAction = null) {
    const stack = document.getElementById('toast-stack');
    if (!stack) return;

    const toast = document.createElement('div');
    toast.className = `toast ${type === 'success' ? 'toast-success' : type === 'danger' ? 'toast-danger' : ''}`;

    const textSpan = document.createElement('span');
    textSpan.textContent = message;
    toast.appendChild(textSpan);

    if (actionLabel && typeof onAction === 'function') {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'btn btn-sm btn-soft-brand';
      actionBtn.textContent = actionLabel;
      actionBtn.addEventListener('click', () => {
        onAction();
        toast.remove();
      });
      toast.appendChild(actionBtn);
    }

    stack.appendChild(toast);
    setTimeout(() => {
      if (toast.parentNode) {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(8px)';
        toast.style.transition = 'all 180ms ease';
        setTimeout(() => toast.remove(), 180);
      }
    }, 4800);
  }

  async function copyToClipboard(text, label = '直链', triggerEl = null) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const input = document.createElement('textarea'); input.value = text;
      input.style.cssText = 'position:fixed;opacity:0'; document.body.appendChild(input); input.select();
      const ok = document.execCommand('copy'); input.remove();
      if (!ok) { showToast('复制失败，请长按分享窗口中的链接复制', 'danger'); return; }
    }
    if (triggerEl) triggerCopyMorph(triggerEl, '已复制');
    showToast('已复制' + label, 'success');
  }

  function renderAuthUI() {
    clipboard.setContext(auth.isLoggedIn ? auth.owner : null, homeFolder, auth.loading);
    renderNav();
    const login = document.getElementById('btn-google-login-top');
    login.textContent = '登录';
    login.style.display = auth.isLoggedIn ? 'none' : 'inline-flex';
    login.disabled = auth.loading || !serviceReady;
    document.getElementById('clip-login').disabled = login.disabled;
    document.getElementById('user-profile-chip').style.display = auth.isLoggedIn ? 'block' : 'none';
    document.getElementById('user-avatar-initial').textContent = (auth.name || auth.email || 'G').trim().charAt(0).toUpperCase();
    document.getElementById('user-display-name').textContent = auth.name || '账户';
    document.getElementById('user-display-email').textContent = auth.email ||
      (auth.provider === 'linuxdo' ? '@' + auth.username + ' · Linux.do'
        : auth.local ? '本地管理员' : auth.limited ? '青春版账号 · 仅文件和粘贴板' : '');
    document.getElementById('btn-passkeys').hidden = auth.limited || !passkeySupported();
    const grantsLink = document.getElementById('menu-agent-grants');
    grantsLink.hidden = document.getElementById('btn-accounts').hidden = auth.limited;
    grantsLink.href = canonicalOrigin + '/agent/grants';
    document.getElementById('btn-clipboard-upload').hidden = !auth.isLoggedIn || !navigator.clipboard?.read;
    const upload = document.getElementById('btn-trigger-upload');
    upload.textContent = auth.isLoggedIn ? '选择文件' : '登录后上传';
    upload.disabled = auth.loading || !serviceReady;
    document.getElementById('upload-dropzone').setAttribute('aria-disabled', String(auth.loading || !serviceReady));
    document.getElementById('checkbox-select-all').disabled = !auth.isLoggedIn;
    if (!auth.isLoggedIn) { selectedFiles.clear(); document.getElementById('checkbox-select-all').checked = false; }
  }

  function requireGoogleAuth(actionDescription = '执行此操作') {
    if (auth.isLoggedIn) return true;
    showToast(`请先登录以${actionDescription}`, 'danger');
    openLogin();
    return false;
  }

  let registering = false;
  function setLoginMode(register) {
    registering = register;
    const code = document.getElementById('login-code'), password = document.getElementById('login-password');
    code.hidden = !register; code.required = register;
    password.autocomplete = register ? 'new-password' : 'current-password';
    password.placeholder = register ? '密码（至少 8 位）' : '密码';
    password.minLength = register ? 8 : 0;
    document.getElementById('login-title').textContent = document.getElementById('login-submit').textContent = register ? '注册' : '登录';
    document.getElementById('login-mode').textContent = register ? '已有账号？直接登录' : '有邀请码？注册账号';
    const error = document.getElementById('login-error');
    error.textContent = '';
    error.hidden = true;
  }
  const loginNext = () => safeNext(new URLSearchParams(location.search).get('next'), location.origin);
  function googleSignIn() {
    const next = loginNext();
    api.login(next ? { next } : { view: homeView(), folder: homeFolder });
  }
  function linuxdoSignIn() {
    const next = loginNext();
    api.linuxdoLogin(next ? { next } : { view: homeView(), folder: homeFolder }, canonicalOrigin || location.origin);
  }
  // After any successful login, a valid allowlisted next target wins over a reload.
  function afterLogin() {
    const next = loginNext();
    if (next) location.assign(next); else location.reload();
  }
  async function passkeyLoginFlow() {
    const error = document.getElementById('login-error');
    error.hidden = true;
    try {
      const options = await api.passkeyLoginOptions();
      const assertion = await getPasskey(options);
      await api.passkeyLoginVerify(assertion);
      afterLogin();
    } catch (failure) {
      error.textContent = failure.message || '通行密钥登录失败，请重试';
      error.hidden = false;
    }
  }
  // adminOnly narrows the dialog to owner sign-in methods (passkey/Google): used when a
  // limited account or a signed-out visitor hits an admin `next` target like /agent/grants.
  function openLogin(event, invite = '', adminOnly = false) {
    if (auth.loading || !serviceReady) { showToast('服务暂未连接，请重试', 'danger'); return; }
    if (setupRequired && !invite) { openSetup(); return; }
    const soleProvider = !passkeyLogin && googleLogin !== linuxdoLogin ? (googleLogin ? googleSignIn : linuxdoSignIn) : null;
    if (adminOnly && soleProvider) { soleProvider(); return; }
    if (soleProvider && !passwordLogin && !invite && !adminOnly) { soleProvider(); return; }
    setLoginMode(!!invite);
    if (invite) document.getElementById('login-code').value = invite;
    document.getElementById('login-passkey').hidden = !(passkeyLogin && passkeySupported());
    document.getElementById('login-google').hidden = !googleLogin;
    document.getElementById('login-linuxdo').hidden = !linuxdoLogin;
    const showForm = !adminOnly && (passwordLogin || invite);
    document.getElementById('login-form').style.display = showForm ? '' : 'none';
    document.getElementById('login-submit').hidden = !showForm;
    document.getElementById('login-mode').hidden = !showForm;
    document.getElementById('login-recovery').hidden = !(setupAvailable && passkeyLogin);
    document.getElementById('login-dialog').showModal();
    if (invite) document.getElementById('login-username').focus();
  }
  function openSetup(recovery = false) {
    const dialog = document.getElementById('setup-dialog');
    document.getElementById('setup-name').hidden = recovery;
    document.getElementById('setup-title').textContent = recovery ? '恢复管理员通行密钥' : '创建管理员通行密钥';
    const unavailable = !setupAvailable;
    document.getElementById('setup-note').textContent = unavailable
      ? '请在 Cloudflare 中为该 Worker 添加 SETUP_TOKEN 密钥（至少 16 个字符），然后刷新本页。'
      : recovery
        ? '设置口令（SETUP_TOKEN）用于为本地管理员补建当前规范域名的通行密钥；更换自定义域名时请先更新 PUBLIC_BASE_URL，再从新域名打开本页补建。Google 或 Linux.do 管理员可直接用对应方式登录，然后在账户菜单为本人添加通行密钥。'
        : '这是首次设置：创建一个通行密钥作为本站点的管理员登录方式。';
    for (const element of document.querySelectorAll('#setup-form input, #setup-form button')) element.disabled = unavailable;
    document.getElementById('setup-error').hidden = true;
    dialog.showModal();
    if (!unavailable) document.getElementById('setup-token').focus();
  }
  async function submitSetup(event) {
    event.preventDefault();
    const submit = document.getElementById('setup-submit'), error = document.getElementById('setup-error');
    submit.disabled = true; error.hidden = true;
    try {
      const token = document.getElementById('setup-token').value;
      const name = document.getElementById('setup-name').value.trim() || '管理员';
      const options = await api.setupOptions(token, name);
      const creation = await createPasskey(options);
      await api.setupVerify(creation);
      afterLogin();
    } catch (failure) {
      error.textContent = failure.message || '创建失败，请重试';
      error.hidden = false;
      submit.disabled = false;
    }
  }
  async function showPasskeys() {
    const body = document.getElementById('passkeys-body'), dialog = document.getElementById('passkeys-dialog');
    document.getElementById('passkeys-unsupported').hidden = passkeySupported();
    document.getElementById('passkey-add-form').style.display = passkeySupported() ? '' : 'none';
    if (!dialog.open) { body.innerHTML = '<p class="empty">加载中…</p>'; dialog.showModal(); }
    try {
      const items = await api.passkeys();
      const day = time => time ? new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '从未使用';
      body.innerHTML = items.length ? items.map(item =>
        `<div class="account-row"><span>${escapeHtml(item.label)}</span><small>${day(item.createdAt)} 创建 · ${item.lastUsedAt ? day(item.lastUsedAt) + ' 使用' : '从未使用'}</small>` +
        `<button class="link-btn" type="button" data-passkey-delete="${escapeHtml(item.id)}">删除</button></div>`).join('')
        : '<p class="empty">还没有通行密钥</p>';
    } catch (failure) { body.innerHTML = '<p class="empty">' + escapeHtml(failure.message || '加载失败，请重试') + '</p>'; }
  }
  async function passkeyAction(event) {
    const button = event.target.closest('button[data-passkey-delete]');
    if (!button) return;
    if (!confirm('删除这个通行密钥？删除后无法用它登录。')) return;
    try {
      await api.deletePasskey(button.dataset.passkeyDelete);
      showToast('已删除通行密钥');
    } catch (failure) {
      showToast(failure.message || '删除失败，请重试', 'danger');
    }
    await showPasskeys();
  }
  async function submitAddPasskey(event) {
    event.preventDefault();
    const button = document.getElementById('passkey-add');
    button.disabled = true;
    try {
      const options = await api.addPasskeyOptions();
      const creation = await createPasskey(options);
      await api.addPasskeyVerify(creation, document.getElementById('passkey-label').value.trim());
      passkeyLogin = true;
      document.getElementById('passkey-label').value = '';
      showToast('已添加通行密钥');
    } catch (failure) {
      showToast(failure.message || '添加失败，请重试', 'danger');
    }
    button.disabled = false;
    await showPasskeys();
  }
  async function submitPasswordLogin(event) {
    event.preventDefault();
    const submit = document.getElementById('login-submit'), error = document.getElementById('login-error');
    const username = document.getElementById('login-username').value, password = document.getElementById('login-password').value;
    submit.disabled = true; error.hidden = true;
    try {
      if (registering) {
        await api.register(document.getElementById('login-code').value, username, password);
        // The code is spent: keep it out of the address bar and history.
        history.replaceState(null, '', location.pathname);
      } else await api.passwordLogin(username, password);
      // Same as returning from Google: start again with the new session.
      afterLogin();
    } catch (failure) {
      error.textContent = failure.message || (registering ? '注册失败，请重试' : '登录失败，请重试'); error.hidden = false;
      submit.disabled = false;
      document.getElementById(failure.code === 'INVALID_INVITE' ? 'login-code' : failure.code === 'INVALID_PASSWORD' || !registering ? 'login-password' : 'login-username').select();
    }
  }

  // Owner only: invite codes and the lite accounts created from them.
  async function showAccounts() {
    const body = document.getElementById('accounts-body'), dialog = document.getElementById('accounts-dialog');
    if (!dialog.open) { body.innerHTML = '<p class="empty">加载中…</p>'; dialog.showModal(); }
    try {
      const { accounts, invites } = await api.accounts();
      const day = time => new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
      body.innerHTML = '<h3>未使用的邀请码</h3>' + (invites.length ? invites.map(invite =>
        `<div class="account-row"><code>${escapeHtml(invite.code)}</code><small>${day(invite.validUntil)} 前有效</small>` +
        `<button class="link-btn" type="button" data-copy="${escapeHtml(invite.code)}">复制链接</button>` +
        `<button class="link-btn" type="button" data-remove="invite" data-id="${escapeHtml(invite.code)}">作废</button></div>`).join('')
        : '<p class="empty">没有未使用的邀请码</p>') +
        '<h3>已注册的账号</h3>' + (accounts.length ? accounts.map(account =>
        `<div class="account-row"><span>${escapeHtml(account.username)}</span><small>${day(account.createdAt)} 注册</small>` +
        `<button class="link-btn" type="button" data-remove="account" data-id="${escapeHtml(account.username)}">删除</button></div>`).join('')
        : '<p class="empty">还没有账号</p>');
    } catch (failure) { body.innerHTML = '<p class="empty">' + escapeHtml(failure.message || '加载失败，请重试') + '</p>'; }
  }
  const inviteLink = code => location.origin + '/?invite=' + encodeURIComponent(code);
  async function accountAction(event) {
    const button = event.target.closest('button');
    if (!button) return;
    try {
      if (button.dataset.copy) { await copyToClipboard(inviteLink(button.dataset.copy), '邀请链接'); return; }
      if (button.id === 'accounts-invite') {
        const invite = await api.createInvite();
        await copyToClipboard(inviteLink(invite.code), '邀请链接');
      } else if (button.dataset.remove === 'invite') await api.deleteInvite(button.dataset.id);
      else if (button.dataset.remove === 'account') {
        if (!confirm(`删除账号「${button.dataset.id}」？该账号会立即退出登录，已上传的文件不受影响。`)) return;
        await api.deleteAccount(button.dataset.id);
      } else return;
      await showAccounts();
    } catch (failure) { showToast(failure.message || '操作失败，请重试', 'danger'); }
  }



  async function revokeSessions() {
    try {
      await api.revokeSessions();
      sessionEpoch++; pageRequest++; totals = null;
      auth = { isLoggedIn: false, name: '', email: '', provider: '', username: '', loading: false };
      files = []; selectedFiles.clear(); renderAuthUI(); renderFileList(); closeShareModal();
      showToast('已退出所有设备');
    } catch (error) { showError(error); }
  }

  async function logoutGoogle() {
    try {
      await api.logout();
      sessionEpoch++; pageRequest++; totals = null;
      auth = { isLoggedIn: false, name: '', email: '', provider: '', username: '', loading: false };
      files = []; selectedFiles.clear(); renderAuthUI(); renderFileList(); closeShareModal();
      showToast('已退出登录');
    } catch (error) { showError(error); }
  }

  function renderQuotaAndCounts() {
    const stats = (auth.isLoggedIn && totals) || {total:0,bytes:0,downloads:0,active:0,soon:0,permanent:0,expired:0};
    const summary = document.getElementById('quota-summary'); summary.hidden = !auth.isLoggedIn || !stats.total;
    summary.textContent = stats.total + ' 个文件 · ' + formatBytes(stats.bytes);
    const counts = { all:stats.total, active:stats.active, soon:stats.soon, permanent:stats.permanent, expired:stats.expired };
    const pager = document.getElementById('file-pager');
    pager.hidden = !auth.isLoggedIn || (!pageIndex && !hasMore);
    document.getElementById('page-prev').disabled = pageIndex === 0;
    document.getElementById('page-next').disabled = !hasMore;
    document.getElementById('page-label').textContent = '第 ' + (pageIndex + 1) + ' 页';
    for (const [key, value] of Object.entries(counts)) {
      document.getElementById('count-' + key).textContent = value;
      const button = document.getElementById('tab-filter-' + key);
      button.hidden = value === 0 && activeFilter !== key && key !== 'all'; button.classList.toggle('active', activeFilter === key); button.setAttribute('aria-selected', String(activeFilter === key));
    }
    document.getElementById('file-toolbar').hidden = !stats.total && !searchQuery;
    document.getElementById('checkbox-select-all').hidden = !auth.isLoggedIn || files.length === 0;
    document.getElementById('btn-purge-expired').hidden = !auth.isLoggedIn || counts.expired === 0;
    syncSpringTabs(document.querySelector('.filter-tabs'), '.filter-tab.active');
  }

  function renderFileList(preserveMenu = false) {
    const menuId = preserveMenu && fileMenuAnchor?.dataset.id;
    closeFileMenu(false); renderQuotaAndCounts(); renderBatchBar();
    const list = document.getElementById('file-list-body'), visible = files;
    viewport.disconnect(); visibleBadges.clear();
    if (!visible.length) {
      list.innerHTML = '<div class="empty-state">' + (!auth.isLoggedIn ? (auth.loading ? '连接中…' : '登录后查看') : totals?.total ? '无匹配文件' : '暂无文件') + '</div>';
      if (pendingFilterDir) {
        const dir = pendingFilterDir; pendingFilterDir = 0;
        animateDirectionalList(list, dir);
      }
      return;
    }
    list.innerHTML = visible.map(file => {
      const status = getFileLifecycleStatus(file);
      const usage = file.maxDownloads > 0 ? file.downloads + ' / ' + file.maxDownloads : (file.downloads > 0 ? file.downloads + ' 次下载' : '');
      const metadata = [file.folder, formatBytes(file.size), usage].filter(Boolean).join(' · ');
      return '<div class="file-item' + (selectedFiles.has(file.id) ? ' is-selected' : '') + '" data-file-id="' + file.id + '" role="listitem">' +
        '<div class="checkbox-wrap"><input type="checkbox" class="custom-checkbox row-select-checkbox" data-select-id="' + file.id + '" ' + (selectedFiles.has(file.id) ? 'checked ' : '') + 'aria-label="选择文件 ' + escapeHtml(file.name) + '"></div>' +
        '<div class="file-main"><div class="file-type-badge">' + escapeHtml(getExtensionLabel(file.name)) + '</div><div class="file-info"><span class="file-name" title="' + escapeHtml(file.name) + '">' + (file.passwordProtected ? '<svg class="file-lock" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="需要访问密码"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>' : '') + escapeHtml(file.name) + '</span><div class="file-submeta">' + escapeHtml(metadata) + '</div></div></div>' +
        '<div class="file-expiry-cell"><span class="expiry-badge ' + status.badgeClass + '" data-expiry-badge-id="' + file.id + '" title="' + escapeHtml(status.detail) + '"><span class="expiry-badge-text">' + escapeHtml(status.label) + '</span></span></div>' +
        '<div class="file-actions"><button type="button" class="btn btn-primary" data-action="download" data-id="' + file.id + '" ' + (status.code === 'expired' ? 'disabled' : '') + '>下载</button><button type="button" class="btn btn-secondary" data-action="copy-link" data-id="' + file.id + '">复制直链</button><button type="button" class="icon-btn" data-action="more" data-id="' + file.id + '" aria-label="更多操作：' + escapeHtml(file.name) + '" aria-haspopup="menu" aria-expanded="false">⋯</button></div></div>';
    }).join('');
    if (pendingFilterDir) {
      const dir = pendingFilterDir; pendingFilterDir = 0;
      animateDirectionalList(list, dir, '.file-item');
    }
    const badges = list.querySelectorAll('[data-expiry-badge-id]');
    badges.forEach((badge, index) => {
      badge.fileRecord = visible[index]; viewport.observe(badge);
    });
    if (menuId) {
      const file = visible.find(item => item.id === menuId);
      const trigger = list.querySelector('[data-action="more"][data-id="' + menuId + '"]');
      if (file && trigger) openFileMenu(file, trigger);
    }
  }

  function closeFileMenu(restoreFocus = true) {
    const menu = document.getElementById('file-more-menu'); if (menu) menu.hidden = true;
    if (fileMenuAnchor?.isConnected) { fileMenuAnchor.setAttribute('aria-expanded', 'false'); if (restoreFocus) fileMenuAnchor.focus(); }
    fileMenuAnchor = null;
  }

  function openFileMenu(file, trigger) {
    if (fileMenuAnchor === trigger) { closeFileMenu(); return; }
    closeFileMenu(false); fileMenuAnchor = trigger; trigger.setAttribute('aria-expanded', 'true');
    const menu = document.getElementById('file-more-menu');
    const item = (action, label, attrs = '') => '<button type="button" role="menuitem" data-action="' + action + '" data-id="' + file.id + '" ' + attrs + '>' + label + '</button>';
    let content = item('share', '分享链接');
    const format = clipboardFormat(file.mime);
    if (format && getFileLifecycleStatus(file).code !== 'expired') {
      const label = format !== file.mime ? '复制为 PNG' : format.startsWith('image/') ? '复制图片' : format === 'text/plain' ? '复制文本内容' : '复制文件内容';
      content += item('copy-content', label + '（计 1 次下载）');
    }
    content += item('open-expiry-modal', '有效期与次数');
    content += item('set-password', '设置访问密码…');
    if (file.passwordProtected) content += item('remove-password', '移除访问密码');
    if (file.expiresAt !== null) content += item('quick-extend', '延期 1 天', 'data-hours="24"') + item('quick-extend', '延期 7 天', 'data-hours="168"');
    if (file.maxDownloads > 0 && file.downloads >= file.maxDownloads) content += item('quick-add-dl', '增加 5 次下载', 'data-add="5"');
    menu.innerHTML = content + '<div role="separator"></div>' + item('delete', '删除文件', 'class="danger"'); menu.hidden = false;
    positionFileMenu();
    menu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
  }

  function positionFileMenu() {
    if (!fileMenuAnchor) return;
    const rect = fileMenuAnchor.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= innerHeight) { closeFileMenu(false); return; }
    const menu = document.getElementById('file-more-menu');
    const width = menu.offsetWidth, height = menu.offsetHeight;
    menu.style.left = Math.max(16, Math.min(rect.right - width, document.documentElement.clientWidth - width - 16)) + 'px';
    menu.style.top = Math.max(16, rect.bottom + height + 8 <= window.innerHeight - 16 ? rect.bottom + 6 : rect.top - height - 6) + 'px';
  }

  function refreshUploadSummary() {
    const labels = { '1': '1 小时', '24': '24 小时', '168': '7 天', '720': '30 天', '0': '长期' };
    let period = labels[uploadTtlMode] || '自定义时间';
    if (uploadTtlMode === 'custom') {
      const date = new Date(document.getElementById('custom-upload-expiry-input').value);
      if (Number.isFinite(date.getTime())) period = (date.getMonth() + 1) + '/' + date.getDate() + ' ' + String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
    }
    let maximum = uploadMaxDownloadsMode;
    if (maximum === 'custom') maximum = document.getElementById('custom-upload-limit-input').value;
    const password = document.getElementById('upload-password-input').value;
    document.getElementById('upload-policy-summary').textContent = period + ' · ' + (maximum === '0' ? '不限次' : Number(maximum) > 0 ? maximum + ' 次' : '自定义次数') + (password ? ' · 有密码' : '');
  }

  function runFileAction(action, id, element) {
    const file = files.find(f => f.id === id); if (!file) return;
    if (action === 'copy-link') copyToClipboard(file.url, '直链', element);
    else if (action === 'copy-content') {
      copyFileContent(file).then(() => showToast('文件内容已复制到设备剪贴板', 'success'))
        .catch(error => showToast(error.name === 'NotAllowedError' ? '未能写入剪贴板，请检查权限或下载文件' : '复制失败，请下载文件后重试', 'danger'))
        .finally(refreshSafely);
    }
    else if (action === 'download') triggerFileDownload(id);
    else if (action === 'share') openShareModal(id);
    else if (action === 'open-expiry-modal') openExpiryModal([id]);
    else if (action === 'quick-extend') quickExtendFileExpiry(id, Number(element.dataset.hours) || 24);
    else if (action === 'quick-add-dl') quickAddDownloadLimit(id, Number(element.dataset.add) || 5);
    else if (action === 'set-password') openPasswordDialog(file);
    else if (action === 'remove-password') removeFilePassword(file);
    else if (action === 'delete') deleteFilesByIds([id]);
    else if (action === 'more') openFileMenu(file, element);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ========================================================================
     7. Upload Logic (Requires Google Login, Supports TTL & Download Limit)
     ======================================================================== */

  function computeUploadExpiresAt() {
    if (uploadTtlMode === '0') return null;
    if (uploadTtlMode === 'custom') {
      const result = Date.parse(document.getElementById('custom-upload-expiry-input').value);
      if (!Number.isFinite(result) || result <= Date.now()) throw new Error('请选择晚于当前时间的到期时间');
      return result;
    }
    return Date.now() + Number(uploadTtlMode) * 3600000;
  }

  function computeUploadMaxDownloads() {
    if (uploadMaxDownloadsMode === '0') return 0;
    const value = Number(uploadMaxDownloadsMode === 'custom' ? document.getElementById('custom-upload-limit-input').value : uploadMaxDownloadsMode);
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000000) throw new Error('下载次数须为 1 至 1000000 的整数');
    return value;
  }

  async function handleFilesSelectedForUpload(fileList) {
    if (!fileList?.length || !requireGoogleAuth('上传文件')) return;
    let expiresAt, maxDownloads;
    try { expiresAt = computeUploadExpiresAt(); maxDownloads = computeUploadMaxDownloads(); }
    catch (error) { showError(error); return; }
    const folder = document.getElementById('upload-prefix-input').value;
    const container = document.getElementById('upload-progress-list'); container.classList.add('active');
    for (const rawFile of Array.from(fileList)) {
      if (rawFile.size > maxFileBytes) { showToast(rawFile.name + ' 超过单文件上限 ' + formatBytes(maxFileBytes), 'danger'); continue; }
      const task = document.createElement('div'); task.className = 'upload-task-item';
      task.innerHTML = '<div class="upload-task-info"><div class="upload-task-top"><span class="upload-task-name">' + escapeHtml(rawFile.name) + '</span><span class="upload-task-status">准备上传</span></div><div class="quota-bar-track"><div class="quota-bar-fill" style="width:0%"></div></div></div><button type="button" class="btn btn-sm btn-ghost">取消</button>';
      const status = task.querySelector('.upload-task-status'), bar = task.querySelector('.quota-bar-fill'), cancel = task.querySelector('button');
      const controller = new AbortController(); cancel.addEventListener('click', () => controller.abort()); container.prepend(task);
      uploadsRunning++;
      dropMotion?.begin(rawFile.name, '0 B / ' + formatBytes(rawFile.size));
      try {
        const record = await api.upload(rawFile, { folder, ttlSeconds: expiresAt === null ? null : Number(uploadTtlMode) * 3600,
          ...(uploadTtlMode === 'custom' ? { ttlSeconds: 604800, expiresAt: new Date(expiresAt).toISOString() } : {}),
          maxDownloads: maxDownloads || null, password: document.getElementById('upload-password-input').value, signal: controller.signal,
          onProgress: ({ loaded, total, percent }) => {
            bar.style.width = percent + '%';
            status.textContent = percent === 100 ? '正在生成直链…' : '上传中 ' + percent + '%';
            dropMotion?.progress(percent, percent === 100 ? '正在生成直链…' : formatBytes(loaded) + ' / ' + formatBytes(total));
          }
        });
        applyFile(record); status.textContent = '上传完成'; bar.classList.add('fill-success');
        dropMotion?.done(rawFile.name, rawFile.name + ' · ' + formatBytes(rawFile.size));
        cancel.remove();
        setTimeout(() => { task.remove(); if (!container.children.length) container.classList.remove('active'); }, 1800);
        showToast('「' + rawFile.name + '」已上传', 'success', '查看文件', () => {
          location.hash = 'downloads';
          const list = document.getElementById('downloads');
          list.focus({ preventScroll: true });
          list.scrollIntoView();
        });
      } catch (error) {
        dropMotion?.reset();
        cancel.disabled = true; status.textContent = controller.signal.aborted ? '已取消上传' : '上传失败';
        if (!controller.signal.aborted) showError(error);
      } finally { uploadsRunning--; }
    }
    await refreshSafely();
  }



  function triggerFileDownload(fileId) {
    const file = files.find(item => item.id === fileId); if (!file) return;
    const status = getFileLifecycleStatus(file);
    if (status.code === 'expired') { showToast(status.reason === 'limit' ? '下载次数已用完，可在设置中增加次数' : '分享已过期，可延期后重新下载', 'danger'); return; }
    const link = document.createElement('a'); link.href = file.url; link.download = file.name;
    document.body.appendChild(link); link.click(); link.remove();
    showToast('已请求下载「' + file.name + '」');
    setTimeout(() => { if (auth.isLoggedIn) refreshSafely(); }, 1000);
  }

  async function quickExtendFileExpiry(fileIds, addHours) {
    if (!requireGoogleAuth('延长有效期')) return;
    const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).filter(id => (selectedFiles.get(id) || files.find(file => file.id === id))?.expiresAt !== null);
    if (!ids.length) { showToast('长期有效文件无需延期'); return; }
    await updateMany(ids, id => api.update(id, { extendSeconds: addHours * 3600 }), '延期');
  }

  function openPasswordDialog(file) {
    const dialog = document.getElementById('password-dialog');
    dialog.dataset.fileId = file.id;
    document.getElementById('password-input').value = '';
    dialog.showModal();
  }

  async function submitFilePassword(event) {
    event.preventDefault();
    const dialog = document.getElementById('password-dialog');
    const password = document.getElementById('password-input').value;
    try {
      applyFile(await api.update(dialog.dataset.fileId, { password }));
      dialog.close();
      showToast('访问密码已设置', 'success');
    } catch (error) { showError(error); }
  }

  async function removeFilePassword(file) {
    try {
      applyFile(await api.update(file.id, { password: null }));
      showToast('访问密码已移除', 'success');
    } catch (error) { showError(error); }
  }

  async function quickAddDownloadLimit(fileId, addCount) {
    if (!requireGoogleAuth('增加下载次数')) return;
    const file = files.find(item => item.id === fileId); if (!file) return;
    if (!file.maxDownloads) { showToast('此文件不限下载次数'); return; }
    try { applyFile(await api.update(fileId, { maxDownloads: file.maxDownloads + addCount })); showToast('下载上限已增加 ' + addCount + ' 次', 'success'); await refreshSafely(); }
    catch (error) { showError(error); }
  }

  async function openExpiryModal(targetIds) {
    if (!requireGoogleAuth('修改有效期与下载次数限制')) return;
    editingTargetIds = Array.isArray(targetIds) ? targetIds : [targetIds];
    if (editingTargetIds.length === 0) return;

    if (editingTargetIds.length === 1) {
      try { applyFile(await api.get(editingTargetIds[0])); }
      catch (error) { showError(error); return; }
    }
    const firstFile = selectedFiles.get(editingTargetIds[0]) || files.find(f => f.id === editingTargetIds[0]);
    if (!firstFile) return;

    modalResetUsedDownloads = false;
    const targets = editingTargetIds.map(id => selectedFiles.get(id) || files.find(file => file.id === id));
    originalExpiresAt = targets.every(file => file.expiresAt === firstFile.expiresAt) ? firstFile.expiresAt : undefined;
    originalMaxDownloads = targets.every(file => file.maxDownloads === firstFile.maxDownloads) ? firstFile.maxDownloads : undefined;
    modalTempExpiresAt = originalExpiresAt;

    const subtitleEl = document.getElementById('expiry-modal-subtitle');
    if (editingTargetIds.length === 1) {
      subtitleEl.textContent = firstFile.name;
      document.getElementById('modal-dl-current-readout').textContent = `已下载 ${firstFile.downloads} 次`;
    } else {
      subtitleEl.textContent = `批量设置已选中的 ${editingTargetIds.length} 个文件`;
      document.getElementById('modal-dl-current-readout').textContent = `批量修改 ${editingTargetIds.length} 个文件的次数上限`;
    }

    const limitInput = document.getElementById('modal-max-downloads-input');
    limitInput.value = originalMaxDownloads ?? '';
    limitInput.placeholder = originalMaxDownloads === undefined ? '各文件不同' : '';
    document.querySelectorAll('[data-quick-extend-hours]').forEach(button => button.disabled = originalExpiresAt === undefined);
    document.querySelectorAll('[data-add-dl-limit]').forEach(button => button.disabled = originalMaxDownloads === undefined);
    syncModalExpiryPreview();

    document.getElementById('expiry-modal').classList.add('open');
  }

  function syncModalExpiryPreview() {
    document.querySelectorAll('#modal-preset-grid .preset-card-btn').forEach(button => button.classList.remove('selected'));
    document.getElementById('modal-custom-datetime').value = modalTempExpiresAt == null ? '' : toDatetimeLocalValue(modalTempExpiresAt);
    document.getElementById('modal-expiry-result-preview').textContent = modalTempExpiresAt === undefined ? '各文件不同' : modalTempExpiresAt === null ? '长期有效' : formatExactDateTime(modalTempExpiresAt);
    if (modalTempExpiresAt === null) document.querySelector('#modal-preset-grid [data-set-hours="0"]')?.classList.add('selected');
  }

  function closeExpiryModal() {
    document.getElementById('expiry-modal').classList.remove('open');
    editingTargetIds = [];
  }

  async function saveExpiryModalChanges() {
    if (!editingTargetIds.length || !requireGoogleAuth('修改分享设置')) return;
    const limitInput = document.getElementById('modal-max-downloads-input');
    const maximum = limitInput.value === '' ? undefined : Number(limitInput.value);
    if (limitInput.validity.badInput || (maximum !== undefined && (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > 1000000))) { showToast('下载次数须为 0 至 1000000 的整数', 'danger'); return; }
    const button = document.getElementById('btn-save-expiry-modal'); button.disabled = true;
    try {
      const changes = {};
      if (modalTempExpiresAt !== originalExpiresAt) changes.expiresAt = modalTempExpiresAt === null ? null : new Date(modalTempExpiresAt).toISOString();
      if (maximum !== undefined && maximum !== originalMaxDownloads) changes.maxDownloads = maximum || null;
      if (modalResetUsedDownloads) changes.resetDownloads = true;
      if (!Object.keys(changes).length) { closeExpiryModal(); return; }
      const success = await updateMany([...editingTargetIds], id => api.update(id, changes), '更新设置');
      if (success) closeExpiryModal();
    } finally { button.disabled = false; }
  }

  async function deleteFilesByIds(targetIds, reasonLabel = '删除') {
    if (!requireGoogleAuth('删除文件')) return;
    const ids = [...new Set(Array.isArray(targetIds) ? targetIds : [targetIds])]; if (!ids.length) return;
    if (!window.confirm('确认' + reasonLabel + ' ' + ids.length + ' 个文件？删除后直链立即失效，文件无法恢复。')) return;
    let count = 0; const errors = [];
    for (const id of ids) {
      try {
        await api.remove(id); files = files.filter(file => file.id !== id); selectedFiles.delete(id); count++;
        if (sharingFileId === id) closeShareModal();
      } catch (error) { errors.push(error); }
    }
    await refreshSafely(); if (count) showToast('已删除 ' + count + ' 个文件', 'success');
    if (errors.length) showError(new Error(errors.length + ' 个文件删除失败：' + errors[0].message));
  }

  async function purgeAllExpiredOrExhausted() {
    if (!requireGoogleAuth('清理已失效文件')) return;
    const expiredIds = [];
    try {
      let page = 0, result;
      do {
        result = await api.dashboard({page:page++, filter:'expired'});
        expiredIds.push(...result.items.map(file => file.id));
      } while (result.hasMore);
    } catch (error) { showError(error); return; }

    if (expiredIds.length === 0) {
      showToast('当前没有已过期或下载次数耗尽的失效文件');
      return;
    }

    deleteFilesByIds(expiredIds, '清理失效文件');
  }

  /* ========================================================================
     11. Share & Pure-SVG QR Matrix Generator Modal
     ======================================================================== */



  function openShareModal(fileId) {
    const file = files.find((f) => f.id === fileId);
    if (!file) return;
    sharingFileId = file.id;
    populateShareModal(file);
    document.getElementById('share-modal').classList.add('open');
  }

  function populateShareModal(file) {
    const directUrl = getDirectUrl(file);
    const status = getFileLifecycleStatus(file);
    const dlLimitText = file.maxDownloads > 0 ? `已下载 ${file.downloads}/${file.maxDownloads} 次` : `已下载 ${file.downloads} 次 (不限上限)`;

    document.getElementById('share-modal-subtitle').textContent = `分组 / 文件名： ${file.key}`;
    document.getElementById('share-file-title').textContent = file.name;
    document.getElementById('share-file-size').textContent = formatBytes(file.size);
    document.getElementById('share-file-mime').textContent = file.mime;
    document.getElementById('share-file-dl-badge').textContent = dlLimitText;

    const badgeContainer = document.getElementById('share-file-expiry-badge');
    badgeContainer.innerHTML = `<span class="expiry-badge ${status.badgeClass}"><span class="status-dot"></span>${status.label}</span>`;

    document.getElementById('share-input-direct').value = directUrl;
    document.getElementById('share-input-markdown').value =
      `[${file.name.replace(/[\[\]\\]/g, '\\$&')} (${formatBytes(file.size)})](${directUrl})`;
    document.getElementById('share-input-curl').value = 'curl ' + (file.passwordProtected ? "-u ':访问密码' " : '') + '-fL --remote-header-name --remote-name ' + JSON.stringify(directUrl);
    document.getElementById('share-password-hint').hidden = !file.passwordProtected;

    const extendBtn = document.getElementById('btn-modal-quick-extend');
    extendBtn.style.display = auth.isLoggedIn ? 'inline-flex' : 'none';
  }

  function closeShareModal() {
    document.getElementById('share-modal').classList.remove('open');
    sharingFileId = null;
  }

  /* ========================================================================
     12. Batch Selection Bar Logic
     ======================================================================== */

  function renderBatchBar() {
    const bar = document.getElementById('batch-action-bar');
    const countEl = document.getElementById('batch-selected-count');
    const selectAllEl = document.getElementById('checkbox-select-all');

    const checked = files.filter(file => selectedFiles.has(file.id)).length;
    selectAllEl.checked = files.length > 0 && checked === files.length;
    selectAllEl.indeterminate = checked > 0 && checked < files.length;
    if (!auth.isLoggedIn || selectedFiles.size === 0) {
      bar.classList.remove('visible');
      if (selectAllEl) selectAllEl.checked = false;
      return;
    }

    bar.classList.add('visible');
    countEl.textContent = `已选中 ${selectedFiles.size} 个文件`;
  }

  /* ========================================================================
     13. Theme Toggle & Settings Modal
     ======================================================================== */

  function initTheme() {
    let saved = 'light'; try { saved = localStorage.getItem(STORAGE_KEY_THEME) || 'light'; } catch {}
    applyTheme(saved);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem(STORAGE_KEY_THEME, theme); } catch {}
    const sun = document.getElementById('icon-sun');
    const moon = document.getElementById('icon-moon');
    if (theme === 'dark') {
      sun.style.display = 'block';
      moon.style.display = 'none';
    } else {
      sun.style.display = 'none';
      moon.style.display = 'block';
    }
  }

  function openSettingsModal() { document.getElementById('settings-modal').classList.add('open'); }

  function closeSettingsModal() {
    document.getElementById('settings-modal').classList.remove('open');
  }

  /* ========================================================================
     14. Live Countdown Ticker (Updates Expiring-Soon Badges Every Second)
     ======================================================================== */

  function startLiveExpiryTicker() {
    setInterval(() => {
      const now = Date.now();
      if (document.hidden) return;
      visibleBadges.forEach(badgeEl => {
        const status = getFileLifecycleStatus(badgeEl.fileRecord, now);
        badgeEl.className = `expiry-badge ${status.badgeClass}`;
        const textSpan = badgeEl.querySelector('.expiry-badge-text');
        if (textSpan) textSpan.textContent = status.label;
      });
    }, 1000);
  }

  /* ========================================================================
     15. Event Listeners & Initialization
     ======================================================================== */

  function bindEvents() {
    const on = (id, event, fn) => document.getElementById(id).addEventListener(event, fn);
    const closeHeaders = () => document.querySelectorAll('.header-menu[open]').forEach(menu => { menu.open = false; });
    on('btn-service-retry', 'click', refreshSafely);
    on('btn-theme-toggle', 'click', () => applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));
    on('btn-google-login-top', 'click', openLogin);
    on('login-form', 'submit', submitPasswordLogin);
    on('login-cancel', 'click', () => document.getElementById('login-dialog').close());
    on('login-google', 'click', googleSignIn);
    on('login-linuxdo', 'click', linuxdoSignIn);
    on('login-passkey', 'click', passkeyLoginFlow);
    on('login-recovery', 'click', () => { document.getElementById('login-dialog').close(); openSetup(true); });
    on('setup-form', 'submit', submitSetup);
    on('setup-cancel', 'click', () => document.getElementById('setup-dialog').close());
    on('btn-passkeys', 'click', () => { closeHeaders(); showPasskeys(); });
    on('passkeys-body', 'click', passkeyAction);
    on('passkey-add-form', 'submit', submitAddPasskey);
    on('passkeys-close', 'click', () => document.getElementById('passkeys-dialog').close());
    on('login-mode', 'click', () => setLoginMode(!registering));
    on('btn-accounts', 'click', showAccounts);
    on('accounts-dialog', 'click', accountAction);
    on('accounts-close', 'click', () => document.getElementById('accounts-dialog').close());
    const logoutDialog = document.getElementById('logout-dialog');
    on('btn-google-logout', 'click', () => {
      closeHeaders();
      const note = logoutDialog.querySelector('p');
      note.textContent = clipboard.hasDrafts() ? '尚未保存的剪贴板草稿会丢失。' : '';
      note.hidden = !note.textContent;
      logoutDialog.returnValue = '';
      logoutDialog.showModal();
    });
    logoutDialog.addEventListener('close', () => {
      document.querySelector('#user-profile-chip summary').focus();
      if (logoutDialog.returnValue === 'logout') logoutGoogle();
    });
    const revokeDialog = document.getElementById('revoke-dialog');
    on('btn-revoke-sessions', 'click', () => {
      closeHeaders();
      const note = revokeDialog.querySelector('p');
      note.textContent = '所有设备上的登录都会失效，包括当前设备。' + (clipboard.hasDrafts() ? '尚未保存的剪贴板草稿会丢失。' : '');
      revokeDialog.returnValue = '';
      revokeDialog.showModal();
    });
    revokeDialog.addEventListener('close', () => {
      document.querySelector('#user-profile-chip summary').focus();
      if (revokeDialog.returnValue === 'revoke') revokeSessions();
    });
    const groupDialog = document.getElementById('group-dialog');
    on('clip-group', 'click', () => {
      document.getElementById('group-name').value = homeFolder;
      groupDialog.showModal();
      void fillGroupCandidates();
    });
    on('group-cancel', 'click', () => groupDialog.close());
    on('password-form', 'submit', submitFilePassword);
    on('password-cancel', 'click', () => document.getElementById('password-dialog').close());
    on('upload-password-input', 'input', refreshUploadSummary);
    on('group-form', 'submit', event => {
      event.preventDefault();
      if (setFolder(document.getElementById('group-name').value)) groupDialog.close();
    });
    on('clip-login', 'click', () => openLogin());
    on('upload-prefix-input', 'change', event => {
      if (!setFolder(event.target.value)) event.target.value = homeFolder;
    });
    window.addEventListener('popstate', syncLocation);
    on('btn-open-settings', 'click', () => { closeHeaders(); openSettingsModal(); });
    on('btn-purge-expired', 'click', () => { closeHeaders(); purgeAllExpiredOrExhausted(); });
    const choose = (selector, selected) => document.querySelectorAll(selector).forEach(button => { const active = button === selected; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
    document.querySelectorAll('[data-ttl-hours]').forEach(button => button.addEventListener('click', () => {
      choose('[data-ttl-hours]', button); uploadTtlMode = button.dataset.ttlHours;
      document.getElementById('custom-ttl-wrapper').classList.toggle('visible', uploadTtlMode === 'custom');
      const input = document.getElementById('custom-upload-expiry-input');
      if (uploadTtlMode === 'custom' && !input.value) input.value = toDatetimeLocalValue(Date.now() + 172800000);
      refreshUploadSummary();
    }));
    document.querySelectorAll('[data-max-dl]').forEach(button => button.addEventListener('click', () => {
      choose('[data-max-dl]', button); uploadMaxDownloadsMode = button.dataset.maxDl;
      document.getElementById('custom-limit-wrapper').classList.toggle('visible', uploadMaxDownloadsMode === 'custom');
      refreshUploadSummary();
    }));
    on('custom-upload-expiry-input', 'input', refreshUploadSummary); on('custom-upload-limit-input', 'input', refreshUploadSummary); refreshUploadSummary();
    const zone = document.getElementById('upload-dropzone'), input = document.getElementById('file-input-hidden');
    const pick = () => { if (!auth.loading && requireGoogleAuth('上传文件')) input.click(); };
    zone.addEventListener('click', e => { if (e.target !== input) pick(); });
    zone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    on('btn-trigger-upload', 'click', pick);
    on('btn-clipboard-upload', 'click', async e => {
      const button = e.currentTarget;
      button.disabled = true;
      try {
        const incoming = await readClipboardFiles();
        if (incoming.length) await handleFilesSelectedForUpload(incoming);
        else showToast('剪贴板里没有设备可提供的文件或图片，可使用「选择文件」');
      } catch {
        showToast('无法读取系统剪贴板，请允许粘贴，或使用「选择文件」', 'danger');
      } finally { button.disabled = false; }
    });
    input.addEventListener('change', () => { handleFilesSelectedForUpload(input.files); input.value = ''; });
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('dragover'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
    zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('dragover'); handleFilesSelectedForUpload(e.dataTransfer.files); });
    window.addEventListener('paste', e => {
      if (document.querySelector('dialog[open], .modal-backdrop.open') || e.target.closest?.('input, textarea, [contenteditable="true"]')) return;
      const incoming = e.clipboardData?.files.length ? Array.from(e.clipboardData.files) : Array.from(e.clipboardData?.items || []).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
      if (incoming.length) { e.preventDefault(); handleFilesSelectedForUpload(incoming); }
    });
    document.querySelectorAll('.filter-tab').forEach(button => button.addEventListener('click', () => {
      const nextFilter = button.dataset.filter;
      if (nextFilter === activeFilter) return;
      pendingFilterDir = FILTER_ORDER.indexOf(nextFilter) >= FILTER_ORDER.indexOf(activeFilter) ? 1 : -1;
      activeFilter = nextFilter;
      document.querySelectorAll('.filter-tab').forEach(b => {
        const on = b.dataset.filter === activeFilter;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      syncSpringTabs(document.querySelector('.filter-tabs'), '.filter-tab.active');
      changePage(0);
    }));
    on('search-files-input', 'input', e => { searchQuery = e.target.value; clearTimeout(searchTimer); searchTimer = setTimeout(() => changePage(0), 180); });
    on('sort-files-select', 'change', e => { sortMode = e.target.value; changePage(0); });
    on('page-prev','click', () => changePage(Math.max(0,pageIndex - 1)));
    on('page-next','click', () => changePage(pageIndex + 1));
    on('checkbox-select-all', 'change', e => { for (const file of files) { if (e.target.checked) selectedFiles.set(file.id, file); else selectedFiles.delete(file.id); } renderFileList(); });
    on('btn-batch-clear-selection', 'click', () => { selectedFiles.clear(); renderFileList(); });
    on('btn-batch-copy-links', 'click', e => copyToClipboard([...selectedFiles.values()].map(f => f.url).join('\n'), '直链', e.currentTarget));
    on('btn-batch-extend-1d', 'click', () => quickExtendFileExpiry([...selectedFiles.keys()], 24));
    on('btn-batch-extend-7d', 'click', () => quickExtendFileExpiry([...selectedFiles.keys()], 168));
    on('btn-batch-set-expiry', 'click', () => openExpiryModal([...selectedFiles.keys()]));
    on('btn-batch-delete', 'click', () => deleteFilesByIds([...selectedFiles.keys()]));
    on('file-list-body', 'click', e => {
      const checkbox = e.target.closest('.row-select-checkbox');
      if (checkbox) { if (checkbox.checked) selectedFiles.set(checkbox.dataset.selectId, files.find(file => file.id === checkbox.dataset.selectId)); else selectedFiles.delete(checkbox.dataset.selectId); renderFileList(); return; }
      const action = e.target.closest('[data-action]'); if (action) runFileAction(action.dataset.action, action.dataset.id, action);
    });
    on('file-more-menu', 'click', e => { const action = e.target.closest('button[data-action]'); if (!action || action.disabled) return; closeFileMenu(false); runFileAction(action.dataset.action, action.dataset.id, action); });
    on('file-more-menu', 'keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); closeFileMenu(); return; }
      const buttons = [...document.getElementById('file-more-menu').querySelectorAll('button:not(:disabled)')], current = buttons.indexOf(document.activeElement);
      let next;
      if (e.key === 'ArrowDown') next = (current + 1) % buttons.length;
      if (e.key === 'ArrowUp') next = (current - 1 + buttons.length) % buttons.length;
      if (e.key === 'Home') next = 0;
      if (e.key === 'End') next = buttons.length - 1;
      if (next !== undefined) { e.preventDefault(); buttons[next].focus(); }
      if (e.key === 'Tab') closeFileMenu(false);
    });
    document.addEventListener('click', e => {
      if (!e.target.closest('#file-more-menu, [data-action="more"]')) closeFileMenu(false);
      document.querySelectorAll('.header-menu[open]').forEach(menu => { if (!menu.contains(e.target) || e.target.closest('.header-menu-panel a, .header-menu-panel button')) menu.open = false; });
      const options = document.getElementById('upload-settings'); if (options.open && !options.contains(e.target)) options.open = false;
    });
    window.addEventListener('resize', positionFileMenu);
    window.addEventListener('scroll', positionFileMenu, { passive: true });
    on('btn-close-expiry-modal', 'click', closeExpiryModal); on('btn-cancel-expiry-modal', 'click', closeExpiryModal); on('btn-save-expiry-modal', 'click', saveExpiryModalChanges);
    document.querySelectorAll('[data-quick-extend-hours]').forEach(button => button.addEventListener('click', () => { modalTempExpiresAt = Math.max(Date.now(), modalTempExpiresAt || 0) + Number(button.dataset.quickExtendHours) * 3600000; syncModalExpiryPreview(); }));
    document.querySelectorAll('[data-set-hours]').forEach(button => button.addEventListener('click', () => { const hours = Number(button.dataset.setHours); modalTempExpiresAt = hours ? Date.now() + hours * 3600000 : null; syncModalExpiryPreview(); }));
    on('modal-custom-datetime', 'change', e => { const value = Date.parse(e.target.value); if (Number.isFinite(value)) { modalTempExpiresAt = value; syncModalExpiryPreview(); } });
    document.querySelectorAll('[data-add-dl-limit]').forEach(button => button.addEventListener('click', () => { const input = document.getElementById('modal-max-downloads-input'); input.value = (Number(input.value) || 0) + Number(button.dataset.addDlLimit); }));
    on('btn-modal-dl-unlimited', 'click', () => { document.getElementById('modal-max-downloads-input').value = 0; });
    on('btn-modal-dl-reset-used', 'click', () => { modalResetUsedDownloads = true; document.getElementById('modal-dl-current-readout').textContent = '保存后清零'; });
    on('btn-close-share-modal', 'click', closeShareModal); on('btn-done-share-modal', 'click', closeShareModal);
    on('btn-modal-direct-download', 'click', () => { if (sharingFileId) triggerFileDownload(sharingFileId); });
    on('btn-modal-quick-extend', 'click', () => { if (sharingFileId) quickExtendFileExpiry(sharingFileId, 168); });
    document.querySelectorAll('[data-copy-target]').forEach(button => button.addEventListener('click', () => copyToClipboard(document.getElementById(button.dataset.copyTarget).value, '内容', button)));
    on('btn-close-settings-modal', 'click', closeSettingsModal); on('btn-cancel-settings-modal', 'click', closeSettingsModal);
    document.querySelectorAll('.modal-backdrop').forEach(backdrop => backdrop.addEventListener('click', e => { if (e.target === backdrop) backdrop.classList.remove('open'); }));
    window.addEventListener('keydown', e => { if (e.key === 'Escape') { const activeMenu = document.activeElement?.closest('.header-menu[open]'); closeFileMenu(); document.querySelectorAll('.modal-backdrop.open').forEach(m => m.classList.remove('open')); document.querySelectorAll('details[open]').forEach(d => { d.open = false; }); activeMenu?.querySelector('summary').focus(); } });
    const topbarTools = document.getElementById('topbar-tools');
    if (topbarTools) {
      mountMorphTooltip(topbarTools, [
        { el: document.getElementById('btn-theme-toggle'), label: '外观' },
        { el: document.getElementById('site-menu-trigger'), label: '更多' },
      ], { placement: 'bottom' });
    }
  }

  void initialize();
})();
