import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);

export const DEFAULT_DRIVE_FOLDER_ID = process.env.DRIVE_FOLDER_ID || '';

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

export class DriveStore {
  constructor(folderId = DEFAULT_DRIVE_FOLDER_ID) {
    this.folderId = folderId;
    this.fileIds = new Map(); // filename -> drive file id
    this.cache = new Map(); // key -> parsed JSON
    this.writeQueues = new Map(); // filename -> Promise chain
    this.lastSyncedAt = null;
    this.lastError = null;
    this.initialized = false;
    this.tmpDir = path.join(os.tmpdir(), '25ch-browser-drive');
  }

  async ensureTmpDir() {
    await fs.mkdir(this.tmpDir, { recursive: true });
  }

  async runGdrive(args) {
    try {
      const { stdout } = await execFileAsync('gdrive', args, {
        timeout: 30000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return stdout;
    } catch (err) {
      const stderr = err.stderr ? String(err.stderr).trim() : '';
      const msg = stderr || err.message || 'gdrive command failed';
      throw new Error(`gdrive ${args.slice(0, 2).join(' ')} failed: ${msg}`);
    }
  }

  async refreshFileIndex() {
    const out = await this.runGdrive(['readonly', 'ls', this.folderId, '--json']);
    const list = JSON.parse(out || '[]');
    const nextMap = new Map();
    for (const entry of list) {
      if (entry && entry.name && entry.id && !entry.trashed) {
        // Keep the most recently modified if duplicates ever existed
        if (!nextMap.has(entry.name)) {
          nextMap.set(entry.name, entry.id);
        }
      }
    }
    this.fileIds = nextMap;
    return nextMap;
  }

  async readJsonFromDrive(filename) {
    const fileId = this.fileIds.get(filename);
    if (!fileId) return null;
    await this.ensureTmpDir();
    const outPath = path.join(this.tmpDir, `dl_${Date.now()}_${filename}`);
    try {
      await this.runGdrive(['readonly', 'download', fileId, '--out', outPath]);
      const raw = await fs.readFile(outPath, 'utf8');
      return JSON.parse(raw);
    } finally {
      await fs.rm(outPath, { force: true }).catch(() => {});
    }
  }

  enqueueWrite(filename, fn) {
    const prev = this.writeQueues.get(filename) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.writeQueues.set(
      filename,
      next.catch(() => {})
    );
    return next;
  }

  async writeFileToDrive(filename, content, mimeType = 'application/json') {
    return this.enqueueWrite(filename, async () => {
      await this.ensureTmpDir();
      const tmpPath = path.join(this.tmpDir, filename);
      await fs.writeFile(tmpPath, content, 'utf8');
      try {
        // Re-check index if we don't know the file ID yet
        if (!this.fileIds.has(filename)) {
          await this.refreshFileIndex();
        }
        const existingId = this.fileIds.get(filename);
        if (existingId) {
          await this.runGdrive([
            'mutate',
            'update',
            existingId,
            tmpPath,
            '--mime-type',
            mimeType,
          ]);
          this.lastSyncedAt = new Date().toISOString();
          this.lastError = null;
          return { fileId: existingId, updated: true };
        } else {
          await this.runGdrive([
            'mutate',
            'upload',
            tmpPath,
            '--parent',
            this.folderId,
            '--mime-type',
            mimeType,
          ]);
          await this.refreshFileIndex();
          this.lastSyncedAt = new Date().toISOString();
          this.lastError = null;
          return { fileId: this.fileIds.get(filename) || null, created: true };
        }
      } catch (err) {
        this.lastError = err.message;
        throw err;
      } finally {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
      }
    });
  }

  async syncFromDrive() {
    try {
      await this.refreshFileIndex();
      for (const [key, spec] of Object.entries(FILE_SPECS)) {
        const data = await this.readJsonFromDrive(spec.filename);
        this.cache.set(key, data || spec.defaultValue());
      }
      this.lastSyncedAt = new Date().toISOString();
      this.lastError = null;
      this.initialized = true;
      return this.getAllState();
    } catch (err) {
      this.lastError = err.message;
      // Ensure defaults exist in cache even if Drive is temporarily unreachable
      for (const [key, spec] of Object.entries(FILE_SPECS)) {
        if (!this.cache.has(key)) {
          this.cache.set(key, spec.defaultValue());
        }
      }
      throw err;
    }
  }

  async ensureInitialized() {
    if (!this.initialized) {
      await this.syncFromDrive();
    }
  }

  getAllState() {
    const state = {};
    for (const [key, spec] of Object.entries(FILE_SPECS)) {
      state[key] = this.cache.get(key) || spec.defaultValue();
    }
    return state;
  }

  async saveKey(key, payload) {
    const spec = FILE_SPECS[key];
    if (!spec) throw new Error(`Unknown storage key: ${key}`);
    const wrapped = {
      ...payload,
      version: 1,
      updatedAt: new Date().toISOString(),
    };
    this.cache.set(key, wrapped);
    const result = await this.writeFileToDrive(
      spec.filename,
      JSON.stringify(wrapped, null, 2),
      'application/json'
    );
    return { data: wrapped, drive: result };
  }

  async exportProblemThreadsMarkdown() {
    await this.ensureInitialized();
    const prob = this.cache.get('problemThreads') || FILE_SPECS.problemThreads.defaultValue();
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
      lines.push(`| ${sev} | ${item.category || 'その他'} | ${item.board || '-'} | ${title} | ${reason} | ${created} |`);
    }
    if (items.length === 0) {
      lines.push('| - | - | - | （登録されている問題スレはありません） | - | - |');
    }
    const md = lines.join('\n') + '\n';
    const res = await this.writeFileToDrive('problem_threads.md', md, 'text/markdown');
    return {
      filename: 'problem_threads.md',
      fileId: res.fileId,
      url: res.fileId ? `https://drive.google.com/file/d/${res.fileId}/view` : null,
      count: items.length,
    };
  }

  getStatus() {
    const files = {};
    for (const [key, spec] of Object.entries(FILE_SPECS)) {
      files[key] = {
        filename: spec.filename,
        fileId: this.fileIds.get(spec.filename) || null,
      };
    }
    return {
      folderId: this.folderId,
      folderUrl: `https://drive.google.com/drive/folders/${this.folderId}`,
      initialized: this.initialized,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      files,
    };
  }
}
