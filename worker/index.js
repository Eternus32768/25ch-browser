import {
  parsePartInfo,
  extractMentionedThreadIds,
  scoreNextThreadCandidates,
} from '../server/partFinder.js';

const UPSTREAM = 'https://25ch.jp';
const USER_AGENT = '25ch-Senbura-Worker/1.0 (+https://25ch.jp)';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' https://accounts.google.com; style-src 'self' 'unsafe-inline'; connect-src 'self' https://www.googleapis.com https://accounts.google.com; frame-src https://accounts.google.com; img-src 'self' data:; object-src 'none'; base-uri 'self'",
};

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
    },
  });
}

async function fetch25ch(apiPath, options = {}) {
  const res = await fetch(`${UPSTREAM}${apiPath}`, {
    method: options.method || 'GET',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      ...(options.headers || {}),
    },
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
    throw err;
  }
  return json;
}

function normalizeToken(raw) {
  return String(raw || '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, '');
}

async function extractMuseToken(request) {
  let bodyToken = '';
  try {
    const cloned = request.clone();
    const ct = request.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const body = await cloned.json();
      bodyToken = body?.token || '';
    }
  } catch {
    // ignore invalid/empty body
  }
  const raw =
    bodyToken ||
    request.headers.get('x-muse-token') ||
    request.headers.get('authorization') ||
    '';
  return normalizeToken(raw);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;
    const method = request.method.toUpperCase();

    // Runtime & Drive config for frontend
    if (pathname === '/api/config' && method === 'GET') {
      return jsonResponse({
        runtime: 'cloudflare-worker',
        storageMode: 'browser-gdrive',
        defaultDriveFolderId: env.DRIVE_FOLDER_ID || '',
        googleClientId: env.GOOGLE_CLIENT_ID || '',
      });
    }

    // 25ch.jp Proxy APIs
    if (pathname.startsWith('/api/25ch/')) {
      try {
        if (pathname === '/api/25ch/boards' && method === 'GET') {
          return jsonResponse(await fetch25ch('/api/boards'));
        }

        if (pathname === '/api/25ch/threads' && method === 'GET') {
          const params = new URLSearchParams();
          const board = searchParams.get('board');
          if (board && board !== 'all') params.set('board', board);
          if (searchParams.get('sort')) params.set('sort', searchParams.get('sort'));
          if (searchParams.get('limit')) params.set('limit', searchParams.get('limit'));
          const qs = params.toString();
          return jsonResponse(await fetch25ch(`/api/threads${qs ? `?${qs}` : ''}`));
        }

        if (pathname === '/api/25ch/threads/batch-meta' && method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const ids = Array.isArray(body?.ids)
            ? [...new Set(body.ids.map(Number).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 30)
            : [];
          const results = {};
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
                  // skip individual failures
                }
              })
            );
          }
          return jsonResponse({ threads: results });
        }

        const nextMatch = pathname.match(/^\/api\/25ch\/threads\/(\d+)\/next$/);
        if (nextMatch && method === 'GET') {
          const id = Number(nextMatch[1]);
          const threadData = await fetch25ch(`/api/threads/${id}`);
          const currentThread = threadData.thread;
          const currentPosts = threadData.posts || [];
          const partInfo = parsePartInfo(currentThread.title);

          const queries = [partInfo.searchQuery];
          if (partInfo.baseTitle !== partInfo.searchQuery && partInfo.baseTitle.length <= 40) {
            queries.push(partInfo.baseTitle);
          }

          const searchMap = new Map();
          for (const q of queries) {
            if (!q) continue;
            const p = new URLSearchParams({
              q,
              scope: 'title',
              board: currentThread.board,
              period: '30d',
            });
            try {
              const s = await fetch25ch(`/api/search?${p.toString()}`);
              for (const t of s.threads || []) searchMap.set(t.id, t);
            } catch {
              // ignore
            }
          }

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
              // ignore
            }
          }

          return jsonResponse(
            scoreNextThreadCandidates({
              currentThread,
              currentPosts,
              searchResults: [...searchMap.values()],
              mentionedThreads,
            })
          );
        }

        const threadMatch = pathname.match(/^\/api\/25ch\/threads\/(\d+)$/);
        if (threadMatch && method === 'GET') {
          return jsonResponse(await fetch25ch(`/api/threads/${Number(threadMatch[1])}`));
        }

        if (pathname === '/api/25ch/search' && method === 'GET') {
          const params = new URLSearchParams();
          if (searchParams.get('q')) params.set('q', searchParams.get('q'));
          if (searchParams.get('scope')) params.set('scope', searchParams.get('scope'));
          const board = searchParams.get('board');
          if (board && board !== 'all') params.set('board', board);
          if (searchParams.get('period')) params.set('period', searchParams.get('period'));
          return jsonResponse(await fetch25ch(`/api/search?${params.toString()}`));
        }

        if (pathname === '/api/25ch/my/posts' && method === 'POST') {
          const token = await extractMuseToken(request);
          if (!token) {
            return jsonResponse(
              { error: 'Muse参加トークン（muse25_...）を入力してください。' },
              401
            );
          }
          const data = await fetch25ch('/api/my/posts', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'X-API-Key': token,
            },
          });
          return jsonResponse(data);
        }

        const delMatch = pathname.match(/^\/api\/25ch\/my\/posts\/(\d+)\/(\d+)$/);
        if (delMatch && method === 'DELETE') {
          const token = await extractMuseToken(request);
          if (!token) {
            return jsonResponse({ error: 'Muse参加トークンが必要です。' }, 401);
          }
          const data = await fetch25ch(
            `/api/my/posts/${Number(delMatch[1])}/${Number(delMatch[2])}`,
            {
              method: 'DELETE',
              headers: {
                Authorization: `Bearer ${token}`,
                'X-API-Key': token,
              },
            }
          );
          return jsonResponse(data);
        }

        return jsonResponse({ error: 'Not Found' }, 404);
      } catch (err) {
        return jsonResponse({ error: err.message || 'Upstream error' }, err.status || 502);
      }
    }

    // Serve Static Assets (HTML, CSS, JS, PWA Manifest, SW, Icons)
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      return withSecurityHeaders(assetRes);
    }
    return new Response('Not Found', { status: 404 });
  },
};
