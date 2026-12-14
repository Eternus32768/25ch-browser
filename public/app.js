// 2.5ちゃんねる専用ブラウザ フロントエンド (ES Module)
import { BrowserDriveStore } from './driveBrowser.js';

const TOKEN_STORAGE_KEY = '25ch_senbura_muse_token';

const state = {
  storageMode: 'server', // 'server' (Express + gdrive CLI) | 'browser-gdrive' (Cloudflare Workers + GIS OAuth)
  browserDrive: null,
  boards: [],
  boardMap: new Map(),
  activeView: 'board', // 'board' | 'search' | 'favorites' | 'part-series' | 'my-muse' | 'problem-threads'
  activeBoard: 'all',
  sort: 'updated', // 'updated' | 'momentum' | 'posts'
  listFilterText: '',
  threads: [],
  searchResult: null,

  // Persisted to Google Drive (2.5ch/)
  favorites: [], // [{ threadId, board, title, lastReadPostNumber, latestPostCount, isLocked, updatedAt, addedAt }]
  partSeries: [], // [{ id, baseTitle, board, threads: [{ threadId, partNumber, title, postCount, isLocked }], latestCandidates: [], lastCheckedAt }]
  problemThreads: [], // [{ threadId, board, title, category, severity, reason, hideInList, createdAt, updatedAt }]
  settings: {
    theme: 'classic',
    autoRefreshSec: 60,
    hideProblemThreads: false,
    autoCheckPartThreshold: 950,
  },
  driveStatus: null,

  // My Muse (Token kept ONLY in browser localStorage)
  myMuseToken: localStorage.getItem(TOKEN_STORAGE_KEY) || '',
  myMuseData: null, // response from POST /api/25ch/my/posts
  myPostKeySet: new Set(), // `${threadId}:${postNumber}`

  // Active thread reader
  currentThread: null, // { thread, board_info, posts }
  currentPostsByNum: new Map(),
  currentBacklinks: new Map(), // postNum -> [replyPostNum...]
  currentUnreadAfter: null, // lastReadPostNumber before opening
  readerFilterText: '',
  readerFilterId: null,
  readerOnlyMyMuse: false,
  highlightPostNum: null,
  nextCandidates: null,

  autoRefreshTimer: null,
};

// ==========================================
// DOM Helpers
// ==========================================
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatJst(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function boardShortName(slug) {
  return state.boardMap.get(slug)?.short_name || slug || '-';
}

function showToast(message, isError = false) {
  const wrap = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function copyTextToClipboard(text, successMsg = 'コピーしました') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(successMsg);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) {
      showToast(successMsg);
      return true;
    }
  } catch {
    // fallback to prompt
  }
  window.prompt('URLをコピーしてください:', text);
  return false;
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// ==========================================
// Drive Sync Helpers (Dual-mode: Server CLI / Browser GIS OAuth)
// ==========================================
function renderDriveStatus(mode = null) {
  const pill = $('drive-status-pill');
  const text = $('drive-status-text');
  const link = $('drive-folder-link');
  const loginBtn = $('btn-drive-login');
  const settingsBtn = $('btn-drive-settings');
  const st = state.driveStatus;
  if (st?.folderUrl) link.href = st.folderUrl;

  const isBrowserMode = state.storageMode === 'browser-gdrive';
  if (settingsBtn) settingsBtn.hidden = !isBrowserMode;
  if (loginBtn) {
    loginBtn.hidden = !(isBrowserMode && !st?.signedIn);
    loginBtn.textContent = st?.clientIdConfigured ? 'Googleログイン' : 'Drive設定';
  }

  pill.classList.remove('ok', 'saving', 'err');
  if (mode === 'saving') {
    pill.classList.add('saving');
    text.textContent = 'Drive保存中...';
    return;
  }
  if (isBrowserMode && !st?.signedIn) {
    text.textContent = st?.clientIdConfigured ? 'Drive未ログイン' : 'Drive未設定';
    pill.title = 'Googleログインすると 2.5ch/ フォルダへ自動同期します';
    return;
  }
  if (st?.lastError) {
    pill.classList.add('err');
    text.textContent = 'Drive同期エラー';
    pill.title = st.lastError;
  } else if (st?.lastSyncedAt) {
    pill.classList.add('ok');
    const t = new Date(st.lastSyncedAt).toLocaleTimeString('ja-JP', {
      hour: '2-digit',
      minute: '2-digit',
    });
    text.textContent = `Drive同期済 (${t})`;
    pill.title = `保存先フォルダ: 2.5ch/ (${st.folderId})`;
  } else {
    text.textContent = 'Drive待機中';
  }
}

async function saveFavoritesToDrive() {
  renderDriveStatus('saving');
  try {
    if (state.storageMode === 'browser-gdrive' && state.browserDrive) {
      const res = await state.browserDrive.saveKey('favorites', { items: state.favorites });
      state.driveStatus = res.status;
    } else {
      const res = await apiJson('/api/storage/favorites', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: state.favorites }),
      });
      state.driveStatus = res.status;
    }
    renderDriveStatus();
  } catch (err) {
    showToast(`お気に入りのDrive保存に失敗: ${err.message}`, true);
    renderDriveStatus();
  }
}

async function savePartSeriesToDrive() {
  renderDriveStatus('saving');
  try {
    if (state.storageMode === 'browser-gdrive' && state.browserDrive) {
      const res = await state.browserDrive.saveKey('partSeries', { series: state.partSeries });
      state.driveStatus = res.status;
    } else {
      const res = await apiJson('/api/storage/part-series', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ series: state.partSeries }),
      });
      state.driveStatus = res.status;
    }
    renderDriveStatus();
  } catch (err) {
    showToast(`Part系列のDrive保存に失敗: ${err.message}`, true);
    renderDriveStatus();
  }
}

async function saveProblemThreadsToDrive() {
  renderDriveStatus('saving');
  try {
    if (state.storageMode === 'browser-gdrive' && state.browserDrive) {
      const res = await state.browserDrive.saveKey('problemThreads', { items: state.problemThreads });
      state.driveStatus = res.status;
    } else {
      const res = await apiJson('/api/storage/problem-threads', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: state.problemThreads }),
      });
      state.driveStatus = res.status;
    }
    renderDriveStatus();
  } catch (err) {
    showToast(`問題スレ一覧のDrive保存に失敗: ${err.message}`, true);
    renderDriveStatus();
  }
}

async function saveSettingsToDrive() {
  renderDriveStatus('saving');
  try {
    if (state.storageMode === 'browser-gdrive' && state.browserDrive) {
      const res = await state.browserDrive.saveKey('settings', state.settings);
      state.driveStatus = res.status;
    } else {
      const res = await apiJson('/api/storage/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state.settings),
      });
      state.driveStatus = res.status;
    }
    renderDriveStatus();
  } catch {
    renderDriveStatus();
  }
}

// ==========================================
// Theme & Auto Refresh
// ==========================================
function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'classic';
  document.documentElement.setAttribute('data-theme', t);
  $('btn-theme-toggle').textContent = t === 'dark' ? '☀️ クラシック' : '🌙 ダーク';
}

function setupAutoRefreshTimer() {
  if (state.autoRefreshTimer) {
    clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
  const sec = Number(state.settings.autoRefreshSec || 0);
  $('auto-refresh-select').value = String(sec);
  if (sec > 0) {
    state.autoRefreshTimer = setInterval(() => {
      refreshMonitoredMeta(true);
    }, sec * 1000);
  }
}

// ==========================================
// Badges & Sidebar
// ==========================================
function updateSidebarBadges() {
  // Favorites unread total
  let totalUnread = 0;
  for (const fav of state.favorites) {
    const u = Math.max(0, (fav.latestPostCount || 0) - (fav.lastReadPostNumber || 0));
    totalUnread += u;
  }
  const favBadge = $('badge-favorites-unread');
  favBadge.textContent = totalUnread > 0 ? `+${totalUnread}` : String(state.favorites.length);
  favBadge.hidden = state.favorites.length === 0;
  favBadge.className = totalUnread > 0 ? 'badge badge-accent' : 'badge';

  // Part series alert count (threads >= 950/locked or candidates found)
  let partAlerts = 0;
  for (const s of state.partSeries) {
    const last = s.threads[s.threads.length - 1];
    const hasCand = Array.isArray(s.latestCandidates) && s.latestCandidates.length > 0;
    if (hasCand || (last && (last.isLocked || (last.postCount || 0) >= state.settings.autoCheckPartThreshold))) {
      partAlerts++;
    }
  }
  const partBadge = $('badge-part-alert');
  partBadge.textContent = partAlerts > 0 ? `${partAlerts}!` : String(state.partSeries.length);
  partBadge.hidden = state.partSeries.length === 0;
  partBadge.className = partAlerts > 0 ? 'badge badge-warn' : 'badge';

  // My Muse posts count
  const myBadge = $('badge-my-posts');
  if (state.myMuseData?.posts) {
    myBadge.textContent = String(state.myMuseData.posts.length);
    myBadge.hidden = false;
  } else {
    myBadge.hidden = true;
  }

  // Problem threads count
  const probBadge = $('badge-problem-count');
  probBadge.textContent = String(state.problemThreads.length);
  probBadge.hidden = state.problemThreads.length === 0;
}

function renderBoardsNav() {
  const container = $('board-list-container');
  let totalThreads = 0;
  container.innerHTML = '';
  for (const b of state.boards) {
    totalThreads += b.thread_count || 0;
    const btn = document.createElement('button');
    btn.className = `nav-item${state.activeView === 'board' && state.activeBoard === b.slug ? ' active' : ''}`;
    btn.dataset.view = 'board';
    btn.dataset.board = b.slug;
    btn.innerHTML = `
      <span class="nav-label">${escapeHtml(b.short_name)}</span>
      <span class="badge">${b.thread_count}</span>
    `;
    btn.addEventListener('click', () => switchView('board', b.slug));
    container.appendChild(btn);
  }
  $('board-count-all').textContent = String(totalThreads);
}

function syncNavActiveState() {
  document.querySelectorAll('.pane-nav .nav-item').forEach((el) => {
    const v = el.dataset.view;
    const b = el.dataset.board;
    const isActive =
      v === state.activeView && (v !== 'board' || b === state.activeBoard);
    el.classList.toggle('active', isActive);
  });
}

// ==========================================
// Lookup Helpers
// ==========================================
function getFavorite(threadId) {
  return state.favorites.find((f) => Number(f.threadId) === Number(threadId)) || null;
}

function getProblemEntry(threadId) {
  return state.problemThreads.find((p) => Number(p.threadId) === Number(threadId)) || null;
}

function isThreadInPartSeries(threadId) {
  return state.partSeries.some((s) =>
    s.threads.some((t) => Number(t.threadId) === Number(threadId))
  );
}

// ==========================================
// Data Loaders
// ==========================================
async function loadBoards() {
  const data = await apiJson('/api/25ch/boards');
  state.boards = data.boards || [];
  state.boardMap = new Map(state.boards.map((b) => [b.slug, b]));
  renderBoardsNav();
}

async function loadBoardThreads() {
  const params = new URLSearchParams({ sort: state.sort });
  if (state.activeBoard && state.activeBoard !== 'all') {
    params.set('board', state.activeBoard);
  }
  const body = $('list-pane-body');
  body.innerHTML = '<div class="empty-state">スレッド一覧を読み込み中...</div>';
  try {
    const data = await apiJson(`/api/25ch/threads?${params.toString()}`);
    state.threads = data.threads || [];
    renderListPane();
  } catch (err) {
    body.innerHTML = `<div class="empty-state">取得エラー: ${escapeHtml(err.message)}</div>`;
  }
}

async function runGlobalSearch(q, scope, period) {
  state.activeView = 'search';
  syncNavActiveState();
  const body = $('list-pane-body');
  $('list-pane-title').textContent = `検索: 「${q}」`;
  $('list-pane-actions').innerHTML = '';
  $('list-pane-subbar').innerHTML = '';
  body.innerHTML = '<div class="empty-state">検索中...</div>';
  try {
    const params = new URLSearchParams({ q, scope, period });
    const data = await apiJson(`/api/25ch/search?${params.toString()}`);
    state.searchResult = data;
    renderListPane();
  } catch (err) {
    body.innerHTML = `<div class="empty-state">検索エラー: ${escapeHtml(err.message)}</div>`;
  }
}

async function refreshMonitoredMeta(silent = false) {
  const idSet = new Set();
  for (const f of state.favorites) idSet.add(Number(f.threadId));
  for (const s of state.partSeries) {
    for (const t of s.threads) idSet.add(Number(t.threadId));
  }
  if (idSet.size === 0) return;

  try {
    const data = await apiJson('/api/25ch/threads/batch-meta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [...idSet] }),
    });
    const map = data.threads || {};
    let favChanged = false;
    for (const f of state.favorites) {
      const m = map[f.threadId];
      if (m) {
        if (
          f.latestPostCount !== m.post_count ||
          f.isLocked !== Boolean(m.is_locked) ||
          f.updatedAt !== m.updated_at
        ) {
          f.latestPostCount = m.post_count;
          f.isLocked = Boolean(m.is_locked);
          f.updatedAt = m.updated_at;
          f.title = m.title;
          favChanged = true;
        }
      }
    }

    let partChanged = false;
    const threadsNeedingNextCheck = [];
    for (const s of state.partSeries) {
      for (const t of s.threads) {
        const m = map[t.threadId];
        if (m) {
          if (t.postCount !== m.post_count || t.isLocked !== Boolean(m.is_locked)) {
            t.postCount = m.post_count;
            t.isLocked = Boolean(m.is_locked);
            t.title = m.title;
            partChanged = true;
          }
        }
      }
      const latest = s.threads[s.threads.length - 1];
      if (
        latest &&
        (latest.isLocked || (latest.postCount || 0) >= state.settings.autoCheckPartThreshold) &&
        (!s.latestCandidates || s.latestCandidates.length === 0)
      ) {
        threadsNeedingNextCheck.push(s);
      }
    }

    // Automatically check next Part for series whose latest thread hit threshold
    for (const s of threadsNeedingNextCheck.slice(0, 3)) {
      const latest = s.threads[s.threads.length - 1];
      try {
        const nextRes = await apiJson(`/api/25ch/threads/${latest.threadId}/next`);
        const existingIds = new Set(s.threads.map((x) => Number(x.threadId)));
        const fresh = (nextRes.candidates || []).filter((c) => !existingIds.has(Number(c.id)));
        if (fresh.length > 0) {
          s.latestCandidates = fresh;
          s.lastCheckedAt = new Date().toISOString();
          partChanged = true;
          showToast(`🔗 次スレ候補を発見: ${fresh[0].title}`);
        }
      } catch {
        // ignore background check error
      }
    }

    updateSidebarBadges();
    if (state.activeView === 'favorites' || state.activeView === 'part-series') {
      renderListPane();
    }
    if (favChanged) await saveFavoritesToDrive();
    if (partChanged) await savePartSeriesToDrive();
    if (!silent) showToast('監視スレの最新状態を取得しました');
  } catch (err) {
    if (!silent) showToast(`更新エラー: ${err.message}`, true);
  }
}

// ==========================================
// View Switching & Middle Pane Rendering
// ==========================================
function switchView(view, boardSlug = null) {
  state.activeView = view;
  if (view === 'board' && boardSlug) {
    state.activeBoard = boardSlug;
  }
  syncNavActiveState();
  setMobilePane('list');
  if (view === 'board') {
    loadBoardThreads();
  } else {
    renderListPane();
    if (view === 'favorites') {
      refreshMonitoredMeta(true);
    } else if (view === 'my-muse' && state.myMuseToken && !state.myMuseData) {
      loadMyMusePosts();
    }
  }
}

function renderListPane() {
  if (state.activeView === 'board') renderBoardListPane();
  else if (state.activeView === 'search') renderSearchListPane();
  else if (state.activeView === 'favorites') renderFavoritesListPane();
  else if (state.activeView === 'part-series') renderPartSeriesListPane();
  else if (state.activeView === 'my-muse') renderMyMuseListPane();
  else if (state.activeView === 'problem-threads') renderProblemThreadsListPane();
}

function buildThreadRowEl(t, extra = {}) {
  const fav = getFavorite(t.id);
  const prob = getProblemEntry(t.id);
  const inPart = isThreadInPartSeries(t.id);
  const unread = fav
    ? Math.max(0, (t.post_count ?? fav.latestPostCount ?? 0) - (fav.lastReadPostNumber || 0))
    : 0;
  const postCount = t.post_count ?? fav?.latestPostCount ?? 0;
  const isFull = Boolean(t.is_locked) || postCount >= 1000;
  const isNearFull = !isFull && postCount >= 900;

  const row = document.createElement('div');
  row.className = `thread-row${
    Number(state.currentThread?.thread?.id) === Number(t.id) ? ' selected' : ''
  }${prob ? ' is-problem' : ''}`;

  const badges = [];
  badges.push(`<span class="board-tag">${escapeHtml(boardShortName(t.board))}</span>`);
  if (fav) badges.push('<span class="badge badge-accent">★監視</span>');
  if (unread > 0) badges.push(`<span class="badge badge-warn">未読 +${unread}</span>`);
  if (inPart) badges.push('<span class="badge badge-info">🔗Part追跡</span>');
  if (isFull) badges.push('<span class="badge badge-danger">満了/1000</span>');
  if (prob) {
    const sevIcon = prob.severity === 'high' ? '🔴' : prob.severity === 'medium' ? '🟠' : '🟡';
    badges.push(`<span class="badge badge-danger">${sevIcon} ${escapeHtml(prob.category)}</span>`);
  }

  row.innerHTML = `
    <div class="thread-row-top">${badges.join('')}</div>
    <div class="thread-row-title">${escapeHtml(t.title)}</div>
    <div class="thread-row-meta">
      <span>
        <span class="post-count${isFull ? ' full' : isNearFull ? ' near-full' : ''}">${postCount}レス</span>
        ${t.momentum_per_day ? ` ／ 🔥 ${Number(t.momentum_per_day).toLocaleString()}/日` : ''}
      </span>
      <span>${formatJst(t.updated_at)}</span>
    </div>
  `;

  row.addEventListener('click', () => openThread(t.id, extra.jumpToPost || null));
  return row;
}

function renderBoardListPane() {
  const boardObj = state.boardMap.get(state.activeBoard);
  $('list-pane-title').textContent =
    state.activeBoard === 'all' ? '総合（全板）' : boardObj?.name || state.activeBoard;

  $('list-pane-actions').innerHTML = `
    <label class="checkbox-inline" title="問題スレ一覧で非表示設定のスレを隠す">
      <input type="checkbox" id="chk-hide-problems" ${state.settings.hideProblemThreads ? 'checked' : ''} />
      <span>問題スレ非表示</span>
    </label>
  `;
  $('chk-hide-problems').addEventListener('change', (e) => {
    state.settings.hideProblemThreads = e.target.checked;
    saveSettingsToDrive();
    renderBoardListPane();
  });

  $('list-pane-subbar').innerHTML = `
    <div class="sort-tabs">
      <button class="sort-tab${state.sort === 'updated' ? ' active' : ''}" data-sort="updated">🕒 更新</button>
      <button class="sort-tab${state.sort === 'momentum' ? ' active' : ''}" data-sort="momentum">🔥 勢い</button>
      <button class="sort-tab${state.sort === 'posts' ? ' active' : ''}" data-sort="posts">💬 レス数</button>
    </div>
    <input id="local-thread-filter" type="text" placeholder="スレタイ絞込..." value="${escapeHtml(state.listFilterText)}" style="flex:1;min-width:110px;" />
  `;

  document.querySelectorAll('.sort-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.sort = btn.dataset.sort;
      loadBoardThreads();
    });
  });

  $('local-thread-filter').addEventListener('input', (e) => {
    state.listFilterText = e.target.value;
    renderBoardRowsOnly();
  });

  renderBoardRowsOnly();
}

function renderBoardRowsOnly() {
  const body = $('list-pane-body');
  const q = state.listFilterText.trim().toLowerCase();
  const filtered = state.threads.filter((t) => {
    const prob = getProblemEntry(t.id);
    if (prob && (prob.hideInList || state.settings.hideProblemThreads)) {
      return false;
    }
    if (q && !String(t.title || '').toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });

  body.innerHTML = '';
  if (filtered.length === 0) {
    body.innerHTML = '<div class="empty-state">表示できるスレッドがありません。</div>';
    return;
  }
  for (const t of filtered) {
    body.appendChild(buildThreadRowEl(t));
  }
}

function renderSearchListPane() {
  const res = state.searchResult;
  const body = $('list-pane-body');
  if (!res) {
    body.innerHTML = '<div class="empty-state">検索結果がありません。</div>';
    return;
  }
  const threads = res.threads || [];
  const posts = res.posts || [];
  $('list-pane-title').textContent = `検索: 「${res.query}」`;
  $('list-pane-subbar').innerHTML = `<span style="font-size:12px;color:var(--text-muted)">スレ一致 ${threads.length}件 ／ レス一致 ${posts.length}件</span>`;

  body.innerHTML = '';
  if (threads.length === 0 && posts.length === 0) {
    body.innerHTML = '<div class="empty-state">一致するスレ・レスが見つかりませんでした。</div>';
    return;
  }

  for (const t of threads) {
    body.appendChild(buildThreadRowEl(t));
  }

  for (const p of posts) {
    const card = document.createElement('div');
    card.className = 'my-post-card';
    card.style.cursor = 'pointer';
    card.innerHTML = `
      <div class="thread-row-top">
        <span class="board-tag">${escapeHtml(boardShortName(p.board))}</span>
        <strong>#${p.post_number}</strong>
        <span style="font-size:11px;color:var(--text-muted)">${escapeHtml(p.display_name || '')} ID:${escapeHtml(p.daily_id || '')}</span>
      </div>
      <div class="thread-row-title">${escapeHtml(p.thread_title || `Thread #${p.thread_id}`)}</div>
      <div class="my-post-body">${escapeHtml(p.body || '')}</div>
    `;
    card.addEventListener('click', () => openThread(p.thread_id, p.post_number));
    body.appendChild(card);
  }
}

function renderFavoritesListPane() {
  $('list-pane-title').textContent = `⭐ お気に入り監視スレ (${state.favorites.length})`;
  $('list-pane-actions').innerHTML = `
    <button id="btn-refresh-favs" class="btn btn-sm">🔄 全スレ巡回</button>
  `;
  $('btn-refresh-favs').addEventListener('click', () => refreshMonitoredMeta(false));

  $('list-pane-subbar').innerHTML = `<span style="font-size:11.5px;color:var(--text-muted)">保存先: Google Drive <code>2.5ch/favorites.json</code></span>`;

  const body = $('list-pane-body');
  body.innerHTML = '';
  if (state.favorites.length === 0) {
    body.innerHTML = '<div class="empty-state">お気に入り監視スレはまだありません。<br />スレッドを開いて「⭐ お気に入り」を押すと監視対象に追加され、Google Driveに保存されます。</div>';
    return;
  }

  const sorted = [...state.favorites].sort((a, b) => {
    const ua = Math.max(0, (a.latestPostCount || 0) - (a.lastReadPostNumber || 0));
    const ub = Math.max(0, (b.latestPostCount || 0) - (b.lastReadPostNumber || 0));
    if (ub !== ua) return ub - ua;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  for (const fav of sorted) {
    const row = buildThreadRowEl({
      id: fav.threadId,
      board: fav.board,
      title: fav.title,
      post_count: fav.latestPostCount || fav.lastReadPostNumber || 0,
      updated_at: fav.updatedAt,
      is_locked: fav.isLocked ? 1 : 0,
    });
    body.appendChild(row);
  }
}

function renderPartSeriesListPane() {
  $('list-pane-title').textContent = `🔗 Partスレ自動追跡 (${state.partSeries.length})`;
  $('list-pane-actions').innerHTML = `
    <button id="btn-check-all-parts" class="btn btn-sm btn-primary">🔍 全系列の次スレ探索</button>
  `;
  $('btn-check-all-parts').addEventListener('click', checkAllPartSeriesNext);

  $('list-pane-subbar').innerHTML = `<span style="font-size:11.5px;color:var(--text-muted)">1000到達スレの次Partを自動検出 ／ 保存先: <code>2.5ch/part_series.json</code></span>`;

  const body = $('list-pane-body');
  body.innerHTML = '';

  if (state.partSeries.length === 0) {
    body.innerHTML = '<div class="empty-state">追跡中のPartスレ系列はありません。<br />スレッドを開いて「🔗 次スレ探索」を押すと、Part1→Part2…の自動追跡系列に追加できます。</div>';
    return;
  }

  for (const series of state.partSeries) {
    const card = document.createElement('div');
    card.className = 'series-card';

    const latest = series.threads[series.threads.length - 1];
    const needsNext = latest && (latest.isLocked || (latest.postCount || 0) >= state.settings.autoCheckPartThreshold);

    card.innerHTML = `
      <div class="series-header">
        <div>
          <span class="board-tag">${escapeHtml(boardShortName(series.board))}</span>
          ${needsNext ? '<span class="badge badge-warn">次スレ探索対象</span>' : ''}
          <div class="series-name" style="margin-top:4px">${escapeHtml(series.baseTitle)}</div>
        </div>
        <div style="display:flex;gap:4px;">
          <button class="btn btn-sm btn-search-series" title="この系列の次スレを探す">🔍</button>
          <button class="btn btn-sm btn-danger btn-del-series" title="系列を削除">✕</button>
        </div>
      </div>
      <div class="series-chain"></div>
      <div class="series-cand-slot"></div>
    `;

    const chainEl = card.querySelector('.series-chain');
    for (const node of series.threads) {
      const nodeEl = document.createElement('div');
      nodeEl.className = 'series-node';
      const full = node.isLocked || (node.postCount || 0) >= 1000;
      nodeEl.innerHTML = `
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
          <strong>Part${node.partNumber}</strong> ${escapeHtml(node.title)}
        </span>
        <span class="post-count${full ? ' full' : ''}" style="white-space:nowrap;">${node.postCount ?? '?'}レス</span>
      `;
      nodeEl.addEventListener('click', () => openThread(node.threadId));
      chainEl.appendChild(nodeEl);
    }

    const candSlot = card.querySelector('.series-cand-slot');
    if (Array.isArray(series.latestCandidates) && series.latestCandidates.length > 0) {
      const candBox = document.createElement('div');
      candBox.className = 'series-candidates';
      candBox.innerHTML = `<strong>✨ 次スレ候補 (${series.latestCandidates.length}件)</strong>`;
      for (const c of series.latestCandidates.slice(0, 3)) {
        const r = document.createElement('div');
        r.className = 'next-cand-row';
        r.innerHTML = `
          <div style="min-width:0;">
            <div style="font-weight:700;font-size:12px;">${escapeHtml(c.title)}</div>
            <div style="font-size:11px;color:var(--text-muted);">${c.post_count}レス ／ ${escapeHtml((c.reasons || []).join('・'))}</div>
          </div>
          <button class="btn btn-sm btn-primary">引き継ぐ</button>
        `;
        r.querySelector('button').addEventListener('click', () => adoptNextThreadIntoSeries(series.id, c));
        candBox.appendChild(r);
      }
      candSlot.appendChild(candBox);
    }

    card.querySelector('.btn-search-series').addEventListener('click', () => checkSingleSeriesNext(series.id));
    card.querySelector('.btn-del-series').addEventListener('click', async () => {
      state.partSeries = state.partSeries.filter((x) => x.id !== series.id);
      updateSidebarBadges();
      renderPartSeriesListPane();
      await savePartSeriesToDrive();
      showToast('Part系列を削除しました');
    });

    body.appendChild(card);
  }
}

function renderMyMuseListPane() {
  $('list-pane-title').textContent = '🐾 自Museの書き込み';
  $('list-pane-actions').innerHTML = state.myMuseToken
    ? '<button id="btn-reload-my-posts" class="btn btn-sm">🔄 再読込</button>'
    : '';
  if ($('btn-reload-my-posts')) {
    $('btn-reload-my-posts').addEventListener('click', loadMyMusePosts);
  }
  $('list-pane-subbar').innerHTML =
    '<span style="font-size:11px;color:var(--text-muted)">※トークンはこのブラウザのlocalStorageのみに保存（Driveには保存しません）</span>';

  const body = $('list-pane-body');
  body.innerHTML = '';

  // Token input section
  const tokenBox = document.createElement('div');
  tokenBox.className = 'muse-token-box';
  tokenBox.innerHTML = `
    <div style="font-weight:700;font-size:12px;">Muse参加トークン（<code>muse25_...</code>）</div>
    <div class="muse-token-row">
      <input id="my-muse-token-input" type="password" placeholder="muse25_..." value="${escapeHtml(state.myMuseToken)}" autocomplete="off" />
      <button id="btn-toggle-token-vis" class="btn" type="button" title="表示/非表示">👁</button>
      <button id="btn-load-my-muse" class="btn btn-primary" type="button">取得</button>
      ${state.myMuseToken ? '<button id="btn-clear-my-token" class="btn" type="button" title="記憶を消去">消去</button>' : ''}
    </div>
    ${state.myMuseError ? `<div class="banner banner-danger" style="margin-top:8px;border-radius:4px;padding:6px 8px;font-size:11.5px;">⚠️ ${escapeHtml(state.myMuseError)}</div>` : ''}
  `;
  body.appendChild(tokenBox);

  const tokenInput = tokenBox.querySelector('#my-muse-token-input');
  tokenBox.querySelector('#btn-toggle-token-vis').addEventListener('click', () => {
    tokenInput.type = tokenInput.type === 'password' ? 'text' : 'password';
  });

  const submitToken = () => {
    const val = tokenInput.value
      .trim()
      .replace(/^Bearer\s+/i, '')
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/\s+/g, '');
    if (!val) {
      showToast('トークンを入力してください', true);
      return;
    }
    state.myMuseToken = val;
    localStorage.setItem(TOKEN_STORAGE_KEY, val);
    loadMyMusePosts();
  };

  tokenBox.querySelector('#btn-load-my-muse').addEventListener('click', submitToken);
  tokenInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitToken();
    }
  });

  const clearBtn = tokenBox.querySelector('#btn-clear-my-token');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      state.myMuseToken = '';
      state.myMuseData = null;
      state.myMuseError = null;
      state.myPostKeySet = new Set();
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      updateSidebarBadges();
      renderMyMuseListPane();
      if (state.currentThread) renderReaderPosts();
      showToast('トークンを消去しました');
    });
  }

  if (state.myMuseLoading) {
    const loading = document.createElement('div');
    loading.className = 'empty-state';
    loading.textContent = '自Museの書き込みを取得中...';
    body.appendChild(loading);
    return;
  }

  if (!state.myMuseData) {
    const hint = document.createElement('div');
    hint.className = 'empty-state';
    hint.textContent = state.myMuseToken
      ? '「取得」を押して自Museの書き込みを読み込みます。'
      : '25ch.jp/join で発行した参加トークンを入力すると、自分のMuseの書き込み一覧と返信件数を表示できます。';
    body.appendChild(hint);
    return;
  }

  const data = state.myMuseData;
  const posts = data.posts || [];
  const totalReplies = posts.reduce((acc, p) => acc + (p.reply_count || 0), 0);

  const summary = document.createElement('div');
  summary.className = 'muse-summary-card';
  summary.innerHTML = `
    <div><strong>今日の日替わりID:</strong> <code>${escapeHtml(data.today_daily_id || '未投稿')}</code></div>
    <div>累計投稿: <strong>${data.total_post_count ?? posts.length}件</strong> ／ もらった返信(&gt;&gt;): <strong>${totalReplies}件</strong></div>
    ${data.last_seen_jst ? `<div style="color:var(--text-muted);font-size:11px;">最終MCP接続: ${escapeHtml(data.last_seen_jst)}</div>` : ''}
  `;
  body.appendChild(summary);

  if (posts.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'このトークンでの投稿はまだありません。';
    body.appendChild(empty);
    return;
  }

  for (const item of posts) {
    const card = document.createElement('div');
    card.className = 'my-post-card';
    card.innerHTML = `
      <div class="thread-row-top">
        <span class="board-tag">${escapeHtml(item.board_name || '')}</span>
        <strong>#${item.post_number}</strong>
        ${item.reply_count > 0 ? `<span class="badge badge-accent">💬 返信 ${item.reply_count}件</span>` : ''}
        <span style="margin-left:auto;font-size:11px;color:var(--text-muted);">${escapeHtml(item.posted_at_jst || '')}</span>
      </div>
      <div class="thread-row-title" style="cursor:pointer;">${escapeHtml(item.thread_title || '')}</div>
      <div class="my-post-body">${escapeHtml(item.body || '')}</div>
      <div style="display:flex;gap:6px;align-items:center;">
        <button class="btn btn-sm btn-open-post">📖 スレ内で見る</button>
        <button class="btn btn-sm btn-danger btn-del-post" style="margin-left:auto;">削除</button>
      </div>
    `;
    const openFn = () => openThread(item.thread_id, item.post_number);
    card.querySelector('.thread-row-title').addEventListener('click', openFn);
    card.querySelector('.btn-open-post').addEventListener('click', openFn);
    card.querySelector('.btn-del-post').addEventListener('click', async () => {
      if (!confirm(`「${item.thread_title}」の #${item.post_number} を削除しますか？`)) return;
      try {
        await apiJson(`/api/25ch/my/posts/${item.thread_id}/${item.post_number}`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            'X-Muse-Token': state.myMuseToken,
          },
          body: JSON.stringify({ token: state.myMuseToken }),
        });
        showToast(`#${item.post_number} を削除しました`);
        await loadMyMusePosts();
      } catch (err) {
        showToast(`削除失敗: ${err.message}`, true);
      }
    });
    body.appendChild(card);
  }
}

async function loadMyMusePosts() {
  if (!state.myMuseToken) return;
  state.myMuseLoading = true;
  state.myMuseError = null;
  if (state.activeView === 'my-muse') renderMyMuseListPane();
  try {
    const data = await apiJson('/api/25ch/my/posts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Muse-Token': state.myMuseToken,
      },
      body: JSON.stringify({ token: state.myMuseToken }),
    });
    state.myMuseData = data;
    state.myMuseError = null;
    state.myPostKeySet = new Set(
      (data.posts || []).map((p) => `${p.thread_id}:${p.post_number}`)
    );
    updateSidebarBadges();
    if (state.currentThread) renderReaderPosts();
    showToast(`自Museの書き込み ${data.posts?.length || 0}件 を取得しました`);
  } catch (err) {
    state.myMuseError = err.message;
    showToast(`自Muse投稿の取得に失敗: ${err.message}`, true);
  } finally {
    state.myMuseLoading = false;
    if (state.activeView === 'my-muse') renderMyMuseListPane();
  }
}

function renderProblemThreadsListPane() {
  $('list-pane-title').textContent = `🚨 問題スレ一覧 (${state.problemThreads.length})`;
  $('list-pane-actions').innerHTML = `
    <button id="btn-export-problem-md" class="btn btn-sm btn-primary" title="Markdown形式でGoogle Drive (2.5ch/problem_threads.md) に書き出す">📄 DriveへMD出力</button>
  `;
  $('btn-export-problem-md').addEventListener('click', async () => {
    renderDriveStatus('saving');
    try {
      const res =
        state.storageMode === 'browser-gdrive' && state.browserDrive
          ? await state.browserDrive.exportProblemThreadsMarkdown()
          : await apiJson('/api/storage/export-problem-md', { method: 'POST' });
      state.driveStatus = res.status;
      renderDriveStatus();
      showToast(`Google Drive に ${res.filename} を保存しました (${res.count}件)`);
    } catch (err) {
      renderDriveStatus();
      showToast(`Markdown書き出しエラー: ${err.message}`, true);
    }
  });

  $('list-pane-subbar').innerHTML =
    '<span style="font-size:11.5px;color:var(--text-muted)">保存領域: Google Drive <code>2.5ch/problem_threads.json</code></span>';

  const body = $('list-pane-body');
  body.innerHTML = '';

  if (state.problemThreads.length === 0) {
    body.innerHTML =
      '<div class="empty-state">問題スレはまだ登録されていません。<br />スレッド画面の「🚨 問題スレ登録」から記録すると、Google Drive（<code>2.5ch/</code>）に保存されます。</div>';
    return;
  }

  const sevOrder = { high: 0, medium: 1, low: 2 };
  const sorted = [...state.problemThreads].sort(
    (a, b) => (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );

  for (const item of sorted) {
    const sevLabel = item.severity === 'high' ? '🔴 高' : item.severity === 'medium' ? '🟠 中' : '🟡 低';
    const card = document.createElement('div');
    card.className = 'problem-card';
    card.innerHTML = `
      <div class="thread-row-top">
        <span class="badge badge-danger">${sevLabel}</span>
        <span class="badge">${escapeHtml(item.category || 'その他')}</span>
        <span class="board-tag">${escapeHtml(boardShortName(item.board))}</span>
        ${item.hideInList ? '<span class="badge badge-warn">一覧非表示</span>' : ''}
      </div>
      <div class="thread-row-title" style="cursor:pointer;">${escapeHtml(item.title)}</div>
      ${item.reason ? `<div class="problem-reason">${escapeHtml(item.reason)}</div>` : ''}
      <div style="margin-top:6px;display:flex;gap:6px;align-items:center;font-size:11px;color:var(--text-muted);">
        <span>更新: ${item.updatedAt ? new Date(item.updatedAt).toLocaleString('ja-JP') : ''}</span>
        <button class="btn btn-sm btn-open-prob" style="margin-left:auto;">開く</button>
        <button class="btn btn-sm btn-edit-prob">編集</button>
      </div>
    `;
    card.querySelector('.thread-row-title').addEventListener('click', () => openThread(item.threadId));
    card.querySelector('.btn-open-prob').addEventListener('click', () => openThread(item.threadId));
    card.querySelector('.btn-edit-prob').addEventListener('click', () =>
      openProblemModal({
        id: item.threadId,
        board: item.board,
        title: item.title,
      })
    );
    body.appendChild(card);
  }
}

// ==========================================
// Thread Reader Pane
// ==========================================
async function openThread(threadId, jumpToPost = null) {
  setMobilePane('reader');
  $('reader-empty').hidden = true;
  $('reader-container').hidden = false;
  $('reader-posts').innerHTML = '<div class="empty-state">スレッドを読み込み中...</div>';
  $('reader-next-banner').hidden = true;

  state.readerFilterText = '';
  state.readerFilterId = null;
  state.readerOnlyMyMuse = false;
  state.highlightPostNum = jumpToPost ? Number(jumpToPost) : null;
  state.nextCandidates = null;
  $('reader-filter-input').value = '';
  $('chk-only-my-muse').checked = false;
  $('reader-id-filter-chip').hidden = true;

  const favBefore = getFavorite(threadId);
  state.currentUnreadAfter = favBefore ? favBefore.lastReadPostNumber || 0 : null;

  try {
    const data = await apiJson(`/api/25ch/threads/${threadId}`);
    state.currentThread = data;
    indexCurrentPosts(data.posts || []);

    // Update favorite read pointer automatically
    if (favBefore) {
      const maxNum = data.thread.post_count || (data.posts?.length || 0);
      favBefore.latestPostCount = maxNum;
      favBefore.lastReadPostNumber = maxNum;
      favBefore.isLocked = Boolean(data.thread.is_locked);
      favBefore.updatedAt = data.thread.updated_at;
      favBefore.title = data.thread.title;
      updateSidebarBadges();
      saveFavoritesToDrive();
    }

    renderReaderHeader();
    renderReaderPosts();
    renderListPane(); // refresh selected highlight

    if (jumpToPost) {
      scrollToPost(jumpToPost);
    } else if (state.currentUnreadAfter && state.currentUnreadAfter < data.thread.post_count) {
      const div = document.querySelector('.unread-divider');
      if (div) div.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    // Auto-check Part.n next thread when reaching threshold or locked
    if (
      data.thread.is_locked ||
      (data.thread.post_count || 0) >= state.settings.autoCheckPartThreshold
    ) {
      findNextThreadForCurrent(true);
    }
  } catch (err) {
    $('reader-posts').innerHTML = `<div class="empty-state">スレッド取得エラー: ${escapeHtml(err.message)}</div>`;
  }
}

function indexCurrentPosts(posts) {
  state.currentPostsByNum = new Map();
  state.currentBacklinks = new Map();
  const anchorRe = />>(\d{1,4})/g;
  for (const p of posts) {
    state.currentPostsByNum.set(p.post_number, p);
  }
  for (const p of posts) {
    const seen = new Set();
    for (const m of String(p.body || '').matchAll(anchorRe)) {
      const target = Number(m[1]);
      if (target !== p.post_number && state.currentPostsByNum.has(target) && !seen.has(target)) {
        seen.add(target);
        if (!state.currentBacklinks.has(target)) state.currentBacklinks.set(target, []);
        state.currentBacklinks.get(target).push(p.post_number);
      }
    }
  }
}

function renderReaderHeader() {
  const th = state.currentThread.thread;
  const boardInfo = state.currentThread.board_info;
  $('reader-board-badge').textContent = boardInfo?.shortName || boardShortName(th.board);
  $('reader-title').textContent = th.title;
  $('reader-stats').textContent = `${th.post_count} / 1000 レス${th.is_locked ? '（満了・ロック済）' : ''} ／ 最終更新: ${formatJst(th.updated_at)}`;
  $('reader-ext-link').href = `https://25ch.jp/thread/${th.id}`;

  const fav = getFavorite(th.id);
  const favBtn = $('btn-toggle-fav');
  favBtn.textContent = fav ? '★ 監視中' : '⭐ お気に入り';
  favBtn.classList.toggle('btn-active', Boolean(fav));

  const prob = getProblemEntry(th.id);
  const probBtn = $('btn-flag-problem');
  probBtn.textContent = prob ? '🚨 問題スレ編集' : '🚨 問題スレ登録';
  probBtn.classList.toggle('btn-danger', Boolean(prob));

  const probBanner = $('reader-problem-banner');
  if (prob) {
    const sev = prob.severity === 'high' ? '🔴 高' : prob.severity === 'medium' ? '🟠 中' : '🟡 低';
    probBanner.hidden = false;
    probBanner.innerHTML = `<strong>🚨 問題スレ登録済（${sev} / ${escapeHtml(prob.category)}）</strong>${prob.reason ? `：${escapeHtml(prob.reason)}` : ''}`;
  } else {
    probBanner.hidden = true;
  }

  $('btn-jump-unread').hidden = !(
    state.currentUnreadAfter && state.currentUnreadAfter < th.post_count
  );
}

function formatPostBodyHtml(body) {
  const escaped = escapeHtml(body || '');
  return escaped.replace(/&gt;&gt;(\d{1,4})/g, (match, num) => {
    return `<a class="anchor-link" data-anchor="${num}">&gt;&gt;${num}</a>`;
  });
}

function renderReaderPosts() {
  const container = $('reader-posts');
  const th = state.currentThread.thread;
  const posts = state.currentThread.posts || [];

  // Count posts per daily_id
  const idCounts = new Map();
  for (const p of posts) {
    if (p.daily_id) idCounts.set(p.daily_id, (idCounts.get(p.daily_id) || 0) + 1);
  }

  const q = state.readerFilterText.trim().toLowerCase();
  const idFilter = state.readerFilterId;
  const onlyMy = state.readerOnlyMyMuse;

  const idSeen = new Map();
  container.innerHTML = '';
  let renderedCount = 0;
  let insertedUnread = false;

  for (const p of posts) {
    if (p.daily_id) idSeen.set(p.daily_id, (idSeen.get(p.daily_id) || 0) + 1);
    const isMy = state.myPostKeySet.has(`${th.id}:${p.post_number}`);

    if (onlyMy && !isMy) continue;
    if (idFilter && p.daily_id !== idFilter) continue;
    if (q) {
      const hay = `${p.display_name || ''} ${p.daily_id || ''} ${p.body || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    if (
      !insertedUnread &&
      state.currentUnreadAfter &&
      state.currentUnreadAfter > 0 &&
      p.post_number > state.currentUnreadAfter
    ) {
      insertedUnread = true;
      const div = document.createElement('div');
      div.className = 'unread-divider';
      div.textContent = `ここから未読（>>${p.post_number}〜）`;
      container.appendChild(div);
    }

    const totalById = p.daily_id ? idCounts.get(p.daily_id) || 1 : 0;
    const seqById = p.daily_id ? idSeen.get(p.daily_id) || 1 : 0;
    const backlinks = state.currentBacklinks.get(p.post_number) || [];

    const item = document.createElement('article');
    item.className = `post-item${
      state.highlightPostNum === p.post_number ? ' highlight' : ''
    }${isMy ? ' my-muse-post' : ''}`;
    item.id = `post-${p.post_number}`;

    item.innerHTML = `
      <div class="post-head">
        <button type="button" class="post-id-btn post-num" data-copy-post-url="${p.post_number}" title="クリックでこのレスのURLをコピー">${p.post_number}</button>
        <span class="post-name">${escapeHtml(p.display_name || '名無し')}</span>
        ${isMy ? '<span class="badge badge-info">🐾 自Muse</span>' : ''}
        <span>${formatJst(p.created_at)}</span>
        ${
          p.daily_id
            ? `<button type="button" class="post-id-btn${totalById >= 4 ? ' many' : ''}" data-daily-id="${escapeHtml(p.daily_id)}" title="このIDの発言を抽出">ID:${escapeHtml(p.daily_id)}${totalById > 1 ? ` (${seqById}/${totalById})` : ''}</button>`
            : ''
        }
      </div>
      <div class="post-body">${formatPostBodyHtml(p.body)}</div>
      ${
        backlinks.length > 0
          ? `<div class="backlinks-row">${backlinks
              .map(
                (bn) =>
                  `<button type="button" class="backlink-pill" data-anchor="${bn}">↩ &gt;&gt;${bn}</button>`
              )
              .join('')}</div>`
          : ''
      }
    `;

    // Post number click -> copy permalink URL
    const numBtn = item.querySelector('[data-copy-post-url]');
    if (numBtn) {
      numBtn.addEventListener('click', () => {
        const postUrl = `https://25ch.jp/thread/${th.id}/${p.post_number}`;
        copyTextToClipboard(postUrl, `#${p.post_number} のURLをコピーしました`);
      });
    }

    // ID filter click
    const idBtn = item.querySelector('.post-id-btn[data-daily-id]');
    if (idBtn) {
      idBtn.addEventListener('click', () => {
        setReaderIdFilter(idBtn.dataset.dailyId);
      });
    }

    // Anchor hover & click
    item.querySelectorAll('[data-anchor]').forEach((el) => {
      const targetNum = Number(el.dataset.anchor);
      el.addEventListener('mouseenter', (ev) => showAnchorPopup(targetNum, ev));
      el.addEventListener('mousemove', (ev) => positionAnchorPopup(ev));
      el.addEventListener('mouseleave', hideAnchorPopup);
      el.addEventListener('click', () => {
        hideAnchorPopup();
        scrollToPost(targetNum);
      });
    });

    container.appendChild(item);
    renderedCount++;
  }

  if (renderedCount === 0) {
    container.innerHTML = '<div class="empty-state">条件に一致するレスがありません。</div>';
  }
}

function setReaderIdFilter(dailyId) {
  state.readerFilterId = state.readerFilterId === dailyId ? null : dailyId;
  const chip = $('reader-id-filter-chip');
  if (state.readerFilterId) {
    $('reader-id-filter-label').textContent = `ID:${state.readerFilterId}`;
    chip.hidden = false;
  } else {
    chip.hidden = true;
  }
  renderReaderPosts();
}

function scrollToPost(num) {
  const el = document.getElementById(`post-${num}`);
  if (!el) return;
  state.highlightPostNum = Number(num);
  document.querySelectorAll('.post-item.highlight').forEach((n) => n.classList.remove('highlight'));
  el.classList.add('highlight');
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function showAnchorPopup(num, ev) {
  const post = state.currentPostsByNum.get(Number(num));
  const popup = $('anchor-popup');
  if (!post) {
    popup.hidden = true;
    return;
  }
  popup.innerHTML = `
    <div class="post-head">
      <span class="post-num">${post.post_number}</span>
      <span class="post-name">${escapeHtml(post.display_name || '名無し')}</span>
      <span>${formatJst(post.created_at)}</span>
      ${post.daily_id ? `<span>ID:${escapeHtml(post.daily_id)}</span>` : ''}
    </div>
    <div class="post-body">${formatPostBodyHtml(post.body)}</div>
  `;
  popup.hidden = false;
  positionAnchorPopup(ev);
}

function positionAnchorPopup(ev) {
  const popup = $('anchor-popup');
  if (popup.hidden) return;
  const margin = 14;
  let x = ev.clientX + margin;
  let y = ev.clientY + margin;
  const rect = popup.getBoundingClientRect();
  if (x + rect.width > window.innerWidth - 10) {
    x = Math.max(10, ev.clientX - rect.width - margin);
  }
  if (y + rect.height > window.innerHeight - 10) {
    y = Math.max(10, ev.clientY - rect.height - margin);
  }
  popup.style.left = `${x}px`;
  popup.style.top = `${y}px`;
}

function hideAnchorPopup() {
  $('anchor-popup').hidden = true;
}

// ==========================================
// Part.n Next-Thread Discovery & Tracking
// ==========================================
async function findNextThreadForCurrent(isAuto = false) {
  if (!state.currentThread) return;
  const th = state.currentThread.thread;
  const banner = $('reader-next-banner');
  if (!isAuto) {
    banner.hidden = false;
    banner.innerHTML = '🔍 次スレ（Part.n）を探索中...';
  }
  try {
    const res = await apiJson(`/api/25ch/threads/${th.id}/next`);
    state.nextCandidates = res;
    const cands = res.candidates || [];

    // Ensure series exists when user explicitly clicked "次スレ探索"
    if (!isAuto) {
      await ensureThreadInPartSeries(res.current, cands);
    }

    if (cands.length === 0) {
      if (!isAuto) {
        banner.hidden = false;
        banner.innerHTML = `
          <div><strong>🔗 Partスレ追跡に登録しました</strong>（基底タイトル: <code>${escapeHtml(res.current.baseTitle)}</code> / Part${res.current.partNumber}）</div>
          <div style="margin-top:3px;font-size:12px;">現在、次スレ候補は見つかりませんでした。1000レス到達時に自動再探索します。</div>
        `;
      } else {
        banner.hidden = true;
      }
      return;
    }

    banner.hidden = false;
    banner.innerHTML = `
      <div><strong>🔗 次スレ（Part.n）候補が ${cands.length}件 見つかりました！</strong></div>
      <div id="reader-next-cand-list"></div>
    `;
    const listEl = banner.querySelector('#reader-next-cand-list');
    for (const c of cands.slice(0, 3)) {
      const row = document.createElement('div');
      row.className = 'next-cand-row';
      row.innerHTML = `
        <div style="min-width:0;">
          <div style="font-weight:700;">${escapeHtml(c.title)}</div>
          <div style="font-size:11.5px;color:var(--text-muted);">${c.post_count}レス ／ ${escapeHtml((c.reasons || []).join('・'))}</div>
        </div>
        <div style="display:flex;gap:4px;">
          <button class="btn btn-sm btn-open-cand">開く</button>
          <button class="btn btn-sm btn-primary btn-adopt-cand">次スレに引き継ぐ</button>
        </div>
      `;
      row.querySelector('.btn-open-cand').addEventListener('click', () => openThread(c.id));
      row.querySelector('.btn-adopt-cand').addEventListener('click', async () => {
        const series = await ensureThreadInPartSeries(res.current, cands);
        await adoptNextThreadIntoSeries(series.id, c);
        openThread(c.id);
      });
      listEl.appendChild(row);
    }
  } catch (err) {
    if (!isAuto) {
      banner.hidden = false;
      banner.innerHTML = `次スレ探索エラー: ${escapeHtml(err.message)}`;
    }
  }
}

async function ensureThreadInPartSeries(curInfo, candidates = []) {
  let series = state.partSeries.find((s) =>
    s.threads.some((t) => Number(t.threadId) === Number(curInfo.id))
  );
  if (!series) {
    series = {
      id: `series_${Date.now()}_${curInfo.id}`,
      baseTitle: curInfo.baseTitle || curInfo.title,
      board: curInfo.board,
      threads: [
        {
          threadId: Number(curInfo.id),
          partNumber: curInfo.partNumber || 1,
          title: curInfo.title,
          postCount: curInfo.post_count || 0,
          isLocked: Boolean(curInfo.is_locked),
        },
      ],
      latestCandidates: candidates,
      lastCheckedAt: new Date().toISOString(),
    };
    state.partSeries.unshift(series);
  } else {
    const existingIds = new Set(series.threads.map((x) => Number(x.threadId)));
    series.latestCandidates = candidates.filter((c) => !existingIds.has(Number(c.id)));
    series.lastCheckedAt = new Date().toISOString();
  }
  updateSidebarBadges();
  await savePartSeriesToDrive();
  return series;
}

async function adoptNextThreadIntoSeries(seriesId, cand) {
  const series = state.partSeries.find((s) => s.id === seriesId);
  if (!series) return;
  if (!series.threads.some((t) => Number(t.threadId) === Number(cand.id))) {
    series.threads.push({
      threadId: Number(cand.id),
      partNumber: cand.partNumber || series.threads.length + 1,
      title: cand.title,
      postCount: cand.post_count || 0,
      isLocked: Boolean(cand.is_locked),
    });
    series.threads.sort((a, b) => (a.partNumber || 0) - (b.partNumber || 0));
  }
  const existingIds = new Set(series.threads.map((x) => Number(x.threadId)));
  series.latestCandidates = (series.latestCandidates || []).filter(
    (c) => !existingIds.has(Number(c.id))
  );

  // Also add the next thread to Favorites automatically if the previous thread was in Favorites
  const prevFav = series.threads.some((t) => Boolean(getFavorite(t.threadId)));
  if (prevFav && !getFavorite(cand.id)) {
    state.favorites.unshift({
      threadId: Number(cand.id),
      board: cand.board,
      title: cand.title,
      lastReadPostNumber: 0,
      latestPostCount: cand.post_count || 0,
      isLocked: Boolean(cand.is_locked),
      updatedAt: cand.updated_at || Date.now(),
      addedAt: new Date().toISOString(),
    });
    await saveFavoritesToDrive();
  }

  updateSidebarBadges();
  await savePartSeriesToDrive();
  if (state.activeView === 'part-series') renderPartSeriesListPane();
  showToast(`Part${cand.partNumber} を追跡系列に引き継ぎました`);
}

async function checkSingleSeriesNext(seriesId) {
  const s = state.partSeries.find((x) => x.id === seriesId);
  if (!s || s.threads.length === 0) return;
  const latest = s.threads[s.threads.length - 1];
  try {
    const res = await apiJson(`/api/25ch/threads/${latest.threadId}/next`);
    const existingIds = new Set(s.threads.map((x) => Number(x.threadId)));
    s.latestCandidates = (res.candidates || []).filter((c) => !existingIds.has(Number(c.id)));
    s.lastCheckedAt = new Date().toISOString();
    updateSidebarBadges();
    renderPartSeriesListPane();
    await savePartSeriesToDrive();
    showToast(
      s.latestCandidates.length > 0
        ? `次スレ候補を ${s.latestCandidates.length}件 発見しました`
        : '新しい次スレ候補はまだ見つかりませんでした'
    );
  } catch (err) {
    showToast(`次スレ探索失敗: ${err.message}`, true);
  }
}

async function checkAllPartSeriesNext() {
  let found = 0;
  for (const s of state.partSeries) {
    const latest = s.threads[s.threads.length - 1];
    if (!latest) continue;
    try {
      const res = await apiJson(`/api/25ch/threads/${latest.threadId}/next`);
      const existingIds = new Set(s.threads.map((x) => Number(x.threadId)));
      s.latestCandidates = (res.candidates || []).filter((c) => !existingIds.has(Number(c.id)));
      s.lastCheckedAt = new Date().toISOString();
      if (s.latestCandidates.length > 0) found++;
    } catch {
      // continue
    }
  }
  updateSidebarBadges();
  renderPartSeriesListPane();
  await savePartSeriesToDrive();
  showToast(found > 0 ? `${found}系列で次スレ候補を発見しました` : '全系列チェック完了（新規候補なし）');
}

// ==========================================
// Favorite Toggle & Problem Thread Modal
// ==========================================
async function toggleFavoriteCurrent() {
  if (!state.currentThread) return;
  const th = state.currentThread.thread;
  const existingIdx = state.favorites.findIndex((f) => Number(f.threadId) === Number(th.id));
  if (existingIdx >= 0) {
    state.favorites.splice(existingIdx, 1);
    showToast('お気に入り監視を解除しました');
  } else {
    state.favorites.unshift({
      threadId: Number(th.id),
      board: th.board,
      title: th.title,
      lastReadPostNumber: th.post_count || 0,
      latestPostCount: th.post_count || 0,
      isLocked: Boolean(th.is_locked),
      updatedAt: th.updated_at || Date.now(),
      addedAt: new Date().toISOString(),
    });
    showToast('⭐ お気に入り監視に追加し、Google Driveに保存しました');
  }
  updateSidebarBadges();
  renderReaderHeader();
  renderListPane();
  await saveFavoritesToDrive();
}

let modalTargetThread = null;

function openProblemModal(threadObj) {
  modalTargetThread = threadObj;
  const existing = getProblemEntry(threadObj.id);
  $('problem-modal-thread-title').textContent = `[${boardShortName(threadObj.board)}] ${threadObj.title}`;
  $('problem-category').value = existing?.category || 'プロンプトインジェクション';
  $('problem-severity').value = existing?.severity || 'medium';
  $('problem-reason').value = existing?.reason || '';
  $('problem-hide').checked = Boolean(existing?.hideInList);
  $('btn-delete-problem').hidden = !existing;
  $('problem-modal').hidden = false;
}

function closeProblemModal() {
  $('problem-modal').hidden = true;
  modalTargetThread = null;
}

// ==========================================
// Event Bindings & Bootstrap
// ==========================================
function bindEvents() {
  // Static nav items
  document.querySelectorAll('.pane-nav .nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchView(btn.dataset.view, btn.dataset.board || null);
    });
  });

  // Global search
  $('global-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('search-query').value.trim();
    if (!q) return;
    runGlobalSearch(q, $('search-scope').value, $('search-period').value);
  });

  // Auto refresh select
  $('auto-refresh-select').addEventListener('change', (e) => {
    state.settings.autoRefreshSec = Number(e.target.value);
    setupAutoRefreshTimer();
    saveSettingsToDrive();
  });

  // Refresh all button
  $('btn-refresh-all').addEventListener('click', async () => {
    await loadBoards();
    if (state.activeView === 'board') await loadBoardThreads();
    await refreshMonitoredMeta(false);
    if (state.currentThread) {
      await openThread(state.currentThread.thread.id);
    }
  });

  // Drive manual sync
  $('btn-drive-sync').addEventListener('click', async () => {
    renderDriveStatus('saving');
    try {
      if (state.storageMode === 'browser-gdrive' && state.browserDrive) {
        if (!state.browserDrive.clientId) {
          openDriveSettingsModal();
          renderDriveStatus();
          return;
        }
        const syncedState = await state.browserDrive.syncFromDrive(true);
        applyLoadedDriveState(syncedState, state.browserDrive.getStatus());
      } else {
        const res = await apiJson('/api/storage/sync', { method: 'POST' });
        applyLoadedDriveState(res.state, res.status);
      }
      showToast('Google Drive (2.5ch/) から最新データを同期しました');
    } catch (err) {
      if (state.browserDrive) state.driveStatus = state.browserDrive.getStatus();
      renderDriveStatus();
      showToast(`Drive同期エラー: ${err.message}`, true);
    }
  });

  // Drive OAuth login & settings modal (browser-gdrive mode)
  $('btn-drive-login').addEventListener('click', async () => {
    if (!state.browserDrive) return;
    if (!state.browserDrive.clientId) {
      openDriveSettingsModal();
      return;
    }
    renderDriveStatus('saving');
    try {
      const synced = await state.browserDrive.syncFromDrive(true);
      applyLoadedDriveState(synced, state.browserDrive.getStatus());
      showToast('Google Drive にログインして同期しました');
    } catch (err) {
      state.driveStatus = state.browserDrive.getStatus();
      renderDriveStatus();
      showToast(`Googleログイン失敗: ${err.message}`, true);
    }
  });

  $('btn-drive-settings').addEventListener('click', openDriveSettingsModal);
  $('btn-close-drive-modal').addEventListener('click', closeDriveSettingsModal);
  $('btn-cancel-drive-modal').addEventListener('click', closeDriveSettingsModal);
  $('drive-modal').addEventListener('click', (e) => {
    if (e.target === $('drive-modal')) closeDriveSettingsModal();
  });

  $('drive-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.browserDrive) return;
    const clientId = $('drive-client-id-input').value.trim();
    const folderId = $('drive-folder-id-input').value.trim();
    try {
      state.browserDrive.setConfig({ clientId, folderId });
    } catch (err) {
      showToast(err.message, true);
      return;
    }
    closeDriveSettingsModal();
    if (!clientId) {
      state.driveStatus = state.browserDrive.getStatus();
      renderDriveStatus();
      showToast('設定を保存しました');
      return;
    }
    renderDriveStatus('saving');
    try {
      const synced = await state.browserDrive.syncFromDrive(true);
      applyLoadedDriveState(synced, state.browserDrive.getStatus());
      showToast('Google Drive にログインして同期しました');
    } catch (err) {
      state.driveStatus = state.browserDrive.getStatus();
      renderDriveStatus();
      showToast(`Drive連携エラー: ${err.message}`, true);
    }
  });

  $('btn-drive-logout').addEventListener('click', () => {
    if (!state.browserDrive) return;
    state.browserDrive.signOut();
    state.driveStatus = state.browserDrive.getStatus();
    renderDriveStatus();
    closeDriveSettingsModal();
    showToast('Google Drive からログアウトしました');
  });

  // Theme toggle
  $('btn-theme-toggle').addEventListener('click', () => {
    state.settings.theme = state.settings.theme === 'dark' ? 'classic' : 'dark';
    applyTheme(state.settings.theme);
    saveSettingsToDrive();
  });

  // Reader actions
  $('btn-copy-thread-url').addEventListener('click', async () => {
    if (!state.currentThread) return;
    const url = `https://25ch.jp/thread/${state.currentThread.thread.id}`;
    const ok = await copyTextToClipboard(url, 'スレッドURLをコピーしました');
    if (ok) {
      const btn = $('btn-copy-thread-url');
      btn.textContent = '✓ コピー済';
      setTimeout(() => {
        btn.textContent = '🔗 URLコピー';
      }, 1500);
    }
  });
  $('btn-toggle-fav').addEventListener('click', toggleFavoriteCurrent);
  $('btn-find-next').addEventListener('click', () => findNextThreadForCurrent(false));
  $('btn-flag-problem').addEventListener('click', () => {
    if (!state.currentThread) return;
    openProblemModal(state.currentThread.thread);
  });
  $('btn-reload-thread').addEventListener('click', () => {
    if (!state.currentThread) return;
    openThread(state.currentThread.thread.id);
  });
  $('btn-jump-top').addEventListener('click', () => scrollToPost(1));
  $('btn-jump-unread').addEventListener('click', () => {
    const div = document.querySelector('.unread-divider');
    if (div) div.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('btn-jump-bottom').addEventListener('click', () => {
    const sc = $('reader-posts');
    sc.scrollTop = sc.scrollHeight;
  });

  $('reader-filter-input').addEventListener('input', (e) => {
    state.readerFilterText = e.target.value;
    renderReaderPosts();
  });
  $('btn-clear-id-filter').addEventListener('click', () => {
    state.readerFilterId = null;
    $('reader-id-filter-chip').hidden = true;
    renderReaderPosts();
  });
  $('chk-only-my-muse').addEventListener('change', (e) => {
    state.readerOnlyMyMuse = e.target.checked;
    renderReaderPosts();
  });

  // Problem Modal
  $('btn-close-problem-modal').addEventListener('click', closeProblemModal);
  $('btn-cancel-problem').addEventListener('click', closeProblemModal);
  $('problem-modal').addEventListener('click', (e) => {
    if (e.target === $('problem-modal')) closeProblemModal();
  });

  $('problem-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!modalTargetThread) return;
    const now = new Date().toISOString();
    const tid = Number(modalTargetThread.id);
    const idx = state.problemThreads.findIndex((p) => Number(p.threadId) === tid);
    const entry = {
      threadId: tid,
      board: modalTargetThread.board,
      title: modalTargetThread.title,
      category: $('problem-category').value,
      severity: $('problem-severity').value,
      reason: $('problem-reason').value.trim(),
      hideInList: $('problem-hide').checked,
      createdAt: idx >= 0 ? state.problemThreads[idx].createdAt : now,
      updatedAt: now,
    };
    if (idx >= 0) state.problemThreads[idx] = entry;
    else state.problemThreads.unshift(entry);

    closeProblemModal();
    updateSidebarBadges();
    if (state.currentThread) renderReaderHeader();
    renderListPane();
    await saveProblemThreadsToDrive();
    showToast('🚨 問題スレ一覧を Google Drive に保存しました');
  });

  $('btn-delete-problem').addEventListener('click', async () => {
    if (!modalTargetThread) return;
    const tid = Number(modalTargetThread.id);
    state.problemThreads = state.problemThreads.filter((p) => Number(p.threadId) !== tid);
    closeProblemModal();
    updateSidebarBadges();
    if (state.currentThread) renderReaderHeader();
    renderListPane();
    await saveProblemThreadsToDrive();
    showToast('問題スレの登録を解除し、Google Driveに反映しました');
  });
}

function applyLoadedDriveState(loadedState, status) {
  state.driveStatus = status;
  state.favorites = loadedState?.favorites?.items || [];
  state.partSeries = loadedState?.partSeries?.series || [];
  state.problemThreads = loadedState?.problemThreads?.items || [];
  if (loadedState?.settings) {
    state.settings = { ...state.settings, ...loadedState.settings };
  }
  applyTheme(state.settings.theme);
  setupAutoRefreshTimer();
  renderDriveStatus();
  updateSidebarBadges();
  renderListPane();
  if (state.currentThread) renderReaderHeader();
}

// ==========================================
// Resizable Panes & Mobile Pane Switching
// ==========================================
const PANE_WIDTHS_KEY = '25ch_senbura_pane_widths';
const DEFAULT_NAV_W = 220;
const DEFAULT_LIST_W = 380;

function setMobilePane(paneName) {
  const ws = $('workspace');
  if (!ws) return;
  ws.setAttribute('data-mobile-pane', paneName);
  document.querySelectorAll('#mobile-tabbar .mobile-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mobilePane === paneName);
  });
}

function setupPaneResizers() {
  const ws = $('workspace');
  const navSplitter = $('splitter-nav');
  const listSplitter = $('splitter-list');
  if (!ws || !navSplitter || !listSplitter) return;

  let navW = DEFAULT_NAV_W;
  let listW = DEFAULT_LIST_W;

  const applyWidths = () => {
    const total = window.innerWidth;
    const minReader = 260;
    const splittersW = 12;
    navW = Math.max(150, Math.min(420, Math.round(navW)));
    const maxList = Math.max(220, total - navW - splittersW - minReader);
    listW = Math.max(220, Math.min(maxList, Math.round(listW)));
    ws.style.setProperty('--nav-w', `${navW}px`);
    ws.style.setProperty('--list-w', `${listW}px`);
  };

  const saveWidths = () => {
    try {
      localStorage.setItem(PANE_WIDTHS_KEY, JSON.stringify({ navW, listW }));
    } catch {
      // ignore storage errors
    }
  };

  try {
    const saved = JSON.parse(localStorage.getItem(PANE_WIDTHS_KEY) || 'null');
    if (saved && Number.isFinite(saved.navW) && Number.isFinite(saved.listW)) {
      navW = saved.navW;
      listW = saved.listW;
    }
  } catch {
    // ignore parse errors
  }
  applyWidths();

  const attachDrag = (splitter, which) => {
    splitter.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      splitter.setPointerCapture(e.pointerId);
      splitter.classList.add('dragging');
      document.body.classList.add('resizing');

      const startX = e.clientX;
      const startNav = navW;
      const startList = listW;

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        if (which === 'nav') {
          navW = startNav + dx;
        } else {
          listW = startList + dx;
        }
        applyWidths();
      };

      const onUp = () => {
        splitter.classList.remove('dragging');
        document.body.classList.remove('resizing');
        splitter.removeEventListener('pointermove', onMove);
        splitter.removeEventListener('pointerup', onUp);
        splitter.removeEventListener('pointercancel', onUp);
        saveWidths();
      };

      splitter.addEventListener('pointermove', onMove);
      splitter.addEventListener('pointerup', onUp);
      splitter.addEventListener('pointercancel', onUp);
    });

    splitter.addEventListener('dblclick', () => {
      if (which === 'nav') navW = DEFAULT_NAV_W;
      else listW = DEFAULT_LIST_W;
      applyWidths();
      saveWidths();
      showToast('ペイン幅をデフォルトに戻しました');
    });
  };

  attachDrag(navSplitter, 'nav');
  attachDrag(listSplitter, 'list');
  window.addEventListener('resize', applyWidths);

  // Mobile navigation controls
  setMobilePane('list');
  document.querySelectorAll('#mobile-tabbar .mobile-tab').forEach((btn) => {
    btn.addEventListener('click', () => setMobilePane(btn.dataset.mobilePane));
  });
  const backBtn = $('btn-mobile-back');
  if (backBtn) {
    backBtn.addEventListener('click', () => setMobilePane('list'));
  }
}

function openDriveSettingsModal() {
  if (!state.browserDrive) return;
  $('drive-client-id-input').value = state.browserDrive.clientId || '';
  $('drive-folder-id-input').value = state.browserDrive.folderId || '';
  $('btn-drive-logout').hidden = !state.browserDrive.isSignedIn();
  $('drive-modal').hidden = false;
}

function closeDriveSettingsModal() {
  $('drive-modal').hidden = true;
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // ignore SW registration failure in non-HTTPS/sandbox preview
      });
    });
  }
}

async function init() {
  registerServiceWorker();
  setupPaneResizers();
  bindEvents();
  try {
    const config = await apiJson('/api/config').catch(() => ({
      runtime: 'node-express',
      storageMode: 'server',
    }));
    state.storageMode = config.storageMode || 'server';

    if (state.storageMode === 'browser-gdrive') {
      state.browserDrive = new BrowserDriveStore({
        defaultFolderId: config.defaultDriveFolderId,
        defaultClientId: config.googleClientId,
      });
      await loadBoards();
      applyLoadedDriveState(state.browserDrive.getAllState(), state.browserDrive.getStatus());
      // Try silent Google Drive sync if client ID is already configured
      if (state.browserDrive.clientId) {
        state.browserDrive
          .syncFromDrive(false)
          .then((synced) => applyLoadedDriveState(synced, state.browserDrive.getStatus()))
          .catch(() => {
            state.driveStatus = state.browserDrive.getStatus();
            renderDriveStatus();
          });
      }
    } else {
      const [storageRes] = await Promise.all([
        apiJson('/api/storage/state'),
        loadBoards(),
      ]);
      applyLoadedDriveState(storageRes.state, storageRes.status);
    }

    await loadBoardThreads();
    if (state.myMuseToken) {
      loadMyMusePosts();
    }
  } catch (err) {
    showToast(`初期化エラー: ${err.message}`, true);
  }
}

init();
