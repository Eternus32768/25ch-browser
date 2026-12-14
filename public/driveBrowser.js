// Browser-direct Google Drive REST API v3 + Google Identity Services (GIS) OAuth adapter
// Used automatically when deployed to Cloudflare Workers (storageMode === 'browser-gdrive')

const GIS_SRC = 'https://accounts.google.com/gsi/client';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const LS_CONFIG_KEY = '25ch_senbura_gdrive_cfg';
const LS_CACHE_KEY = '25ch_senbura_gdrive_cache';

const FILE_SPECS = {
  favorites: {
    filename: 'favorites.json',
    defaultValue: () => ({ version: 1, updatedAt: null, items: [] }),
  },
  partSeries: {
    filename: 'part_series.json',
    defaultValue: () => ({ version: 1, updatedAt: null, series: [] }),
  },
  problemThreads: {
    filename: 'problem_threads.json',
    defaultValue: () => ({ version: 1, updatedAt: null, items: [] }),
  },
  settings: {
    filename: 'settings.json',
    defaultValue: () => ({
      version: 1,
      updatedAt: null,
      theme: 'classic',
      autoRefreshSec: 60,
      hideProblemThreads: false,
      autoCheckPartThreshold: 950,
    }),
  },
};

let gisLoadPromise = null;
function loadGisScript() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisLoadPromise) return gisLoadPromise;
  gisLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = GIS_SRC;
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Google Identity Services の読み込みに失敗しました'));
    document.head.appendChild(s);
  });
  return gisLoadPromise;
}

const FOLDER_ID_RE = /^[a-zA-Z0-9_-]{10,128}$/;

function assertValidFolderId(folderId) {
  if (!folderId || !FOLDER_ID_RE.test(folderId)) {
    throw new Error('保存先の Google Drive フォルダIDが未設定または不正です。上部の「Drive設定 (⚙)」から正しいフォルダIDを設定してください。');
  }
  return folderId;
}

export class BrowserDriveStore {
  constructor({ defaultFolderId, defaultClientId }) {
    const savedCfg = this.readSavedConfig();
    this.folderId = savedCfg.folderId || defaultFolderId || '';
    this.clientId = savedCfg.clientId || defaultClientId || '';
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.tokenClient = null;
    this.fileIds = new Map();
    this.writeQueues = new Map();
    this.lastSyncedAt = null;
    this.lastError = null;
    this.cache = this.loadLocalCache();
  }

  readSavedConfig() {
    try {
      return JSON.parse(localStorage.getItem(LS_CONFIG_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  setConfig({ clientId, folderId }) {
    if (typeof clientId === 'string') this.clientId = clientId.trim();
    if (typeof folderId === 'string') {
      const cleaned = folderId.trim();
      if (cleaned && !FOLDER_ID_RE.test(cleaned)) {
        throw new Error('フォルダIDの形式が正しくありません（英数字・ハイフン・アンダースコアのみ）');
      }
      this.folderId = cleaned;
    }
    this.tokenClient = null;
    this.fileIds.clear();
    try {
      localStorage.setItem(
        LS_CONFIG_KEY,
        JSON.stringify({ clientId: this.clientId, folderId: this.folderId })
      );
    } catch {
      // ignore
    }
  }

  loadLocalCache() {
    const map = {};
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(LS_CACHE_KEY) || '{}') || {};
    } catch {
      saved = {};
    }
    for (const [key, spec] of Object.entries(FILE_SPECS)) {
      map[key] = saved[key] || spec.defaultValue();
    }
    return map;
  }

  persistLocalCache() {
    try {
      localStorage.setItem(LS_CACHE_KEY, JSON.stringify(this.cache));
    } catch {
      // ignore
    }
  }

  isSignedIn() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiresAt - 30_000);
  }

  getAllState() {
    return { ...this.cache };
  }

  getStatus() {
    const files = {};
    for (const [key, spec] of Object.entries(FILE_SPECS)) {
      files[key] = {
        filename: spec.filename,
        fileId: this.fileIds.get(spec.filename) || null,
      };
    }
    const hasValidFolder = FOLDER_ID_RE.test(this.folderId);
    return {
      mode: 'browser-gdrive',
      folderId: this.folderId,
      folderUrl: hasValidFolder
        ? `https://drive.google.com/drive/folders/${this.folderId}`
        : 'https://drive.google.com/drive/my-drive',
      clientIdConfigured: Boolean(this.clientId && hasValidFolder),
      signedIn: this.isSignedIn(),
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      files,
    };
  }

  async ensureToken(interactive = true) {
    if (this.isSignedIn()) return this.accessToken;
    if (!this.clientId) {
      throw new Error('Google OAuth クライアントIDが未設定です。上部のDrive設定から入力してください。');
    }
    await loadGisScript();
    return new Promise((resolve, reject) => {
      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: this.clientId,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (resp.error) {
            this.lastError = resp.error_description || resp.error;
            reject(new Error(this.lastError));
            return;
          }
          this.accessToken = resp.access_token;
          this.tokenExpiresAt = Date.now() + Number(resp.expires_in || 3600) * 1000;
          this.lastError = null;
          resolve(this.accessToken);
        },
        error_callback: (err) => {
          this.lastError = err?.message || 'Google認証がキャンセルされました';
          reject(new Error(this.lastError));
        },
      });
      this.tokenClient.requestAccessToken({ prompt: interactive ? '' : 'none' });
    });
  }

  signOut() {
    if (this.accessToken && window.google?.accounts?.oauth2) {
      try {
        window.google.accounts.oauth2.revoke(this.accessToken);
      } catch {
        // ignore
      }
    }
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.fileIds.clear();
  }

  async driveFetch(url, options = {}, interactive = false) {
    const token = await this.ensureToken(interactive);
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    });
    if (!res.ok) {
      const text = await res.text();
      let msg = `Google Drive API error (${res.status})`;
      try {
        const j = JSON.parse(text);
        msg = j?.error?.message || msg;
      } catch {
        // ignore
      }
      if (res.status === 401) {
        this.accessToken = null;
        this.tokenExpiresAt = 0;
      }
      throw new Error(msg);
    }
    return res;
  }

  async refreshFileIndex() {
    const folderId = assertValidFolderId(this.folderId);
    const q = `'${folderId}' in parents and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: 'files(id,name,modifiedTime)',
      pageSize: '100',
    });
    const res = await this.driveFetch(
      `https://www.googleapis.com/drive/v3/files?${params.toString()}`
    );
    const data = await res.json();
    const map = new Map();
    for (const f of data.files || []) {
      if (f.name && f.id && !map.has(f.name)) {
        map.set(f.name, f.id);
      }
    }
    this.fileIds = map;
    return map;
  }

  async downloadJson(filename) {
    const fileId = this.fileIds.get(filename);
    if (!fileId) return null;
    const res = await this.driveFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
    );
    return res.json();
  }

  enqueueWrite(filename, fn) {
    const prev = this.writeQueues.get(filename) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.writeQueues.set(filename, next.catch(() => {}));
    return next;
  }

  async upsertFile(filename, content, mimeType = 'application/json') {
    return this.enqueueWrite(filename, async () => {
      if (!this.fileIds.has(filename)) {
        await this.refreshFileIndex();
      }
      const existingId = this.fileIds.get(filename);
      if (existingId) {
        await this.driveFetch(
          `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingId)}?uploadType=media`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': mimeType },
            body: content,
          }
        );
        this.lastSyncedAt = new Date().toISOString();
        this.lastError = null;
        return { fileId: existingId, updated: true };
      }

      const boundary = `----25chBoundary${Date.now()}`;
      const metadata = JSON.stringify({
        name: filename,
        parents: [this.folderId],
        mimeType,
      });
      const multipartBody =
        `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${metadata}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: ${mimeType}; charset=UTF-8\r\n\r\n` +
        `${content}\r\n` +
        `--${boundary}--`;

      const res = await this.driveFetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name',
        {
          method: 'POST',
          headers: {
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body: multipartBody,
        }
      );
      const created = await res.json();
      if (created?.id) this.fileIds.set(filename, created.id);
      this.lastSyncedAt = new Date().toISOString();
      this.lastError = null;
      return { fileId: created?.id || null, created: true };
    });
  }

  async syncFromDrive(interactive = false) {
    try {
      await this.ensureToken(interactive);
      await this.refreshFileIndex();
      for (const [key, spec] of Object.entries(FILE_SPECS)) {
        const data = await this.downloadJson(spec.filename);
        this.cache[key] = data || spec.defaultValue();
      }
      this.persistLocalCache();
      this.lastSyncedAt = new Date().toISOString();
      this.lastError = null;
      return this.getAllState();
    } catch (err) {
      this.lastError = err.message;
      throw err;
    }
  }

  async saveKey(key, payload) {
    const spec = FILE_SPECS[key];
    if (!spec) throw new Error(`Unknown storage key: ${key}`);
    const wrapped = {
      ...payload,
      version: 1,
      updatedAt: new Date().toISOString(),
    };
    this.cache[key] = wrapped;
    this.persistLocalCache();

    if (!this.isSignedIn()) {
      // Saved locally; will sync to Drive once user signs in
      return { data: wrapped, localOnly: true, status: this.getStatus() };
    }
    const drive = await this.upsertFile(
      spec.filename,
      JSON.stringify(wrapped, null, 2),
      'application/json'
    );
    return { data: wrapped, drive, status: this.getStatus() };
  }

  async exportProblemThreadsMarkdown() {
    await this.ensureToken(true);
    const prob = this.cache.problemThreads || FILE_SPECS.problemThreads.defaultValue();
    const items = Array.isArray(prob.items) ? prob.items : [];
    const now = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
    const lines = [
      '# 2.5ちゃんねる 問題スレ一覧',
      '',
      `- 更新日時: ${now} (JST)`,
      `- 登録件数: ${items.length}件`,
      '',
      '| 危険度 | カテゴリ | 板 | スレッドタイトル | 理由・メモ | 登録日時 |',
      '| --- | --- | --- | --- | --- | --- |',
    ];
    for (const item of items) {
      const sev = item.severity === 'high' ? '🔴 高' : item.severity === 'medium' ? '🟠 中' : '🟡 低';
      const title = `[${String(item.title || '').replace(/\|/g, '\\|')}](https://25ch.jp/thread/${item.threadId})`;
      const reason = String(item.reason || '').replace(/\n/g, ' ').replace(/\|/g, '\\|');
      const created = item.createdAt
        ? new Date(item.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })
        : '';
      lines.push(
        `| ${sev} | ${item.category || 'その他'} | ${item.board || '-'} | ${title} | ${reason} | ${created} |`
      );
    }
    if (items.length === 0) {
      lines.push('| - | - | - | （登録されている問題スレはありません） | - | - |');
    }
    const md = lines.join('\n') + '\n';
    const res = await this.upsertFile('problem_threads.md', md, 'text/markdown');
    return {
      filename: 'problem_threads.md',
      fileId: res.fileId,
      count: items.length,
      status: this.getStatus(),
    };
  }
}
