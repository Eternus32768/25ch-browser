import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DriveStore } from './driveStore.js';
import {
  parsePartInfo,
  extractMentionedThreadIds,
  scoreNextThreadCandidates,
} from './partFinder.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3250);
const UPSTREAM = 'https://25ch.jp';
const USER_AGENT = '25ch-Senbura/1.0 (+https://25ch.jp)';

const app = express();
app.use(express.json({ limit: '5mb' }));

const driveStore = new DriveStore();

async function fetch25ch(apiPath, options = {}) {
  const url = `${UPSTREAM}${apiPath}`;
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    ...(options.headers || {}),
  };
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(json?.error || `25ch API error (${res.status})`);
    err.status = res.status;
    err.payload = json;
    throw err;
  }
  return json;
}

// ==========================================
// Runtime Config
// ==========================================
app.get('/api/config', (_req, res) => {
  res.json({
    runtime: 'node-express',
    storageMode: 'server',
    defaultDriveFolderId: driveStore.folderId,
    googleClientId: '',
  });
});

// ==========================================
// 2.5ch Upstream Proxy APIs
// ==========================================

app.get('/api/25ch/boards', async (_req, res) => {
  try {
    const data = await fetch25ch('/api/boards');
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

app.get('/api/25ch/threads', async (req, res) => {
  try {
    const params = new URLSearchParams();
    if (req.query.board && req.query.board !== 'all') {
      params.set('board', String(req.query.board));
    }
    if (req.query.sort) {
      params.set('sort', String(req.query.sort));
    }
    if (req.query.limit) {
      params.set('limit', String(req.query.limit));
    }
    const qs = params.toString();
    const data = await fetch25ch(`/api/threads${qs ? `?${qs}` : ''}`);
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

app.get('/api/25ch/threads/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid thread id' });
    }
    const data = await fetch25ch(`/api/threads/${id}`);
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

app.get('/api/25ch/search', async (req, res) => {
  try {
    const params = new URLSearchParams();
    if (req.query.q) params.set('q', String(req.query.q));
    if (req.query.scope) params.set('scope', String(req.query.scope));
    if (req.query.board && req.query.board !== 'all') {
      params.set('board', String(req.query.board));
    }
    if (req.query.period) params.set('period', String(req.query.period));
    const data = await fetch25ch(`/api/search?${params.toString()}`);
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

function extractMuseToken(req) {
  const raw =
    req.body?.token ||
    req.headers['x-muse-token'] ||
    req.headers.authorization ||
    '';
  return String(raw)
    .trim()
    .replace(/^Bearer\s+/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, '');
}

// Own Muse Posts (Token forwarded via JSON body / X-Muse-Token to avoid proxy stripping Authorization; never persisted on server)
app.post('/api/25ch/my/posts', async (req, res) => {
  try {
    const token = extractMuseToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Muse参加トークン（muse25_...）を入力してください。' });
    }
    const data = await fetch25ch('/api/my/posts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-API-Key': token,
      },
    });
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

app.delete('/api/25ch/my/posts/:threadId/:postNumber', async (req, res) => {
  try {
    const token = extractMuseToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Muse参加トークンが必要です。' });
    }
    const { threadId, postNumber } = req.params;
    const data = await fetch25ch(`/api/my/posts/${Number(threadId)}/${Number(postNumber)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-API-Key': token,
      },
    });
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Part.n / 1000-post Next-Thread Finder
app.get('/api/25ch/threads/:id/next', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid thread id' });
    }
    const threadData = await fetch25ch(`/api/threads/${id}`);
    const currentThread = threadData.thread;
    const currentPosts = threadData.posts || [];
    const partInfo = parsePartInfo(currentThread.title);

    // 1. Search by normalized base title on same board (30d then fallback all)
    const queries = [partInfo.searchQuery];
    if (partInfo.baseTitle !== partInfo.searchQuery && partInfo.baseTitle.length <= 40) {
      queries.push(partInfo.baseTitle);
    }

    const searchMap = new Map();
    for (const q of queries) {
      if (!q) continue;
      const params = new URLSearchParams({
        q,
        scope: 'title',
        board: currentThread.board,
        period: '30d',
      });
      try {
        const s = await fetch25ch(`/api/search?${params.toString()}`);
        for (const t of s.threads || []) {
          searchMap.set(t.id, t);
        }
      } catch {
        // ignore individual search failure
      }
    }

    // 2. Fetch any thread IDs explicitly mentioned near the end of the thread
    const mentionedIds = extractMentionedThreadIds(currentPosts, id).slice(0, 5);
    const mentionedThreads = [];
    for (const mid of mentionedIds) {
      if (searchMap.has(mid)) {
        mentionedThreads.push(searchMap.get(mid));
        continue;
      }
      try {
        const md = await fetch25ch(`/api/threads/${mid}`);
        if (md?.thread) mentionedThreads.push(md.thread);
      } catch {
        // ignore invalid/deleted thread link
      }
    }

    const result = scoreNextThreadCandidates({
      currentThread,
      currentPosts,
      searchResults: [...searchMap.values()],
      mentionedThreads,
    });
    res.json(result);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Batch refresh thread metadata (for Favorites / Part Series monitoring)
app.post('/api/25ch/threads/batch-meta', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids)
      ? [...new Set(req.body.ids.map(Number).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 40)
      : [];
    const results = {};
    // Process in small batches of 5 to be polite to 25ch.jp
    for (let i = 0; i < ids.length; i += 5) {
      const chunk = ids.slice(i, i + 5);
      await Promise.all(
        chunk.map(async (tid) => {
          try {
            const d = await fetch25ch(`/api/threads/${tid}`);
            if (d?.thread) {
              results[tid] = {
                id: d.thread.id,
                board: d.thread.board,
                title: d.thread.title,
                post_count: d.thread.post_count,
                updated_at: d.thread.updated_at,
                created_at: d.thread.created_at,
                is_locked: d.thread.is_locked,
              };
            }
          } catch {
            // skip individual errors
          }
        })
      );
    }
    res.json({ threads: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// Google Drive Storage APIs
// ==========================================

app.get('/api/storage/status', async (_req, res) => {
  res.json(driveStore.getStatus());
});

app.get('/api/storage/state', async (_req, res) => {
  try {
    await driveStore.ensureInitialized();
    res.json({
      state: driveStore.getAllState(),
      status: driveStore.getStatus(),
    });
  } catch (err) {
    res.status(200).json({
      state: driveStore.getAllState(),
      status: driveStore.getStatus(),
      warning: err.message,
    });
  }
});

app.post('/api/storage/sync', async (_req, res) => {
  try {
    const state = await driveStore.syncFromDrive();
    res.json({ state, status: driveStore.getStatus() });
  } catch (err) {
    res.status(502).json({ error: err.message, status: driveStore.getStatus() });
  }
});

app.put('/api/storage/favorites', async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const result = await driveStore.saveKey('favorites', { items });
    res.json({ ...result, status: driveStore.getStatus() });
  } catch (err) {
    res.status(502).json({ error: err.message, status: driveStore.getStatus() });
  }
});

app.put('/api/storage/part-series', async (req, res) => {
  try {
    const series = Array.isArray(req.body?.series) ? req.body.series : [];
    const result = await driveStore.saveKey('partSeries', { series });
    res.json({ ...result, status: driveStore.getStatus() });
  } catch (err) {
    res.status(502).json({ error: err.message, status: driveStore.getStatus() });
  }
});

app.put('/api/storage/problem-threads', async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const result = await driveStore.saveKey('problemThreads', { items });
    res.json({ ...result, status: driveStore.getStatus() });
  } catch (err) {
    res.status(502).json({ error: err.message, status: driveStore.getStatus() });
  }
});

app.put('/api/storage/settings', async (req, res) => {
  try {
    const payload = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await driveStore.saveKey('settings', payload);
    res.json({ ...result, status: driveStore.getStatus() });
  } catch (err) {
    res.status(502).json({ error: err.message, status: driveStore.getStatus() });
  }
});

app.post('/api/storage/export-problem-md', async (_req, res) => {
  try {
    const result = await driveStore.exportProblemThreadsMarkdown();
    res.json({ ...result, status: driveStore.getStatus() });
  } catch (err) {
    res.status(502).json({ error: err.message, status: driveStore.getStatus() });
  }
});

// Serve frontend static files
app.use(express.static(path.join(__dirname, '..', 'public')));

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`2.5ch Dedicated Browser running at http://localhost:${PORT}`);
  try {
    await driveStore.syncFromDrive();
    console.log(`Google Drive synced (folder: ${driveStore.folderId})`);
  } catch (err) {
    console.warn('Initial Google Drive sync warning:', err.message);
  }
});
