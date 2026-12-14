// Partスレ (Part1 -> Part2 -> Part3...) 正規化＆次スレ自動探索モジュール

const FULLWIDTH_DIGITS = /[０-９]/g;
const CIRCLED_NUMS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';

function toHalfWidth(str) {
  return String(str || '')
    .replace(FULLWIDTH_DIGITS, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[　\s]+/g, ' ')
    .trim();
}

export function parsePartInfo(rawTitle) {
  const title = toHalfWidth(rawTitle);
  let partNumber = null;
  let baseTitle = title;

  // Patterns like: Part2, Part.2, part 12, パート3, その4, 2スレ目, 【Part2】, #2, ★2, ②
  const patterns = [
    /[\[\(【（]?\s*(?:part|パート)\s*\.?\s*(\d+)\s*[\]\)】）]?/gi,
    /[\[\(【（]?\s*その\s*(\d+)\s*[\]\)】）]?/gi,
    /[\[\(【（]?\s*(\d+)\s*スレ目\s*[\]\)】）]?/gi,
    /[\[\(【（]?\s*スレ\s*(\d+)\s*[\]\)】）]?/gi,
    /(?:\s|^)[#★☆]\s*(\d+)(?:\s|$)/g,
    /([①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])/g,
  ];

  for (const re of patterns) {
    const matches = [...baseTitle.matchAll(re)];
    if (matches.length > 0) {
      const last = matches[matches.length - 1];
      if (CIRCLED_NUMS.includes(last[1])) {
        partNumber = CIRCLED_NUMS.indexOf(last[1]) + 1;
      } else {
        partNumber = parseInt(last[1], 10);
      }
      baseTitle = baseTitle.replace(re, ' ');
      break;
    }
  }

  // Clean trailing/redundant punctuation and empty brackets
  baseTitle = baseTitle
    .replace(/【\s*】|\[\s*\]|\(\s*\)|（\s*）/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Extract a concise search query (prefer core text without leading/trailing 【...】 tags if long enough)
  let searchQuery = baseTitle.replace(/【[^】]{1,16}】/g, ' ').replace(/\s+/g, ' ').trim();
  if (searchQuery.length < 6) {
    searchQuery = baseTitle;
  }
  // Keep search query reasonably short for API search
  if (searchQuery.length > 28) {
    searchQuery = searchQuery.slice(0, 28).trim();
  }

  return {
    originalTitle: rawTitle,
    baseTitle,
    partNumber: partNumber ?? 1,
    hasExplicitPart: partNumber !== null,
    searchQuery,
  };
}

function bigrams(str) {
  const s = toHalfWidth(str).toLowerCase().replace(/[\s【】\[\]()（）「」『』・、。!！?？]/g, '');
  const set = new Set();
  if (s.length < 2) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i < s.length - 1; i++) {
    set.add(s.slice(i, i + 2));
  }
  return set;
}

export function titleSimilarity(a, b) {
  const ba = bigrams(a);
  const bb = bigrams(b);
  if (ba.size === 0 || bb.size === 0) return 0;
  let inter = 0;
  for (const x of ba) {
    if (bb.has(x)) inter++;
  }
  return (2 * inter) / (ba.size + bb.size);
}

export function extractMentionedThreadIds(posts = [], currentThreadId) {
  const tail = posts.slice(-40);
  const mentioned = new Set();
  const re = /(?:https?:\/\/25ch\.jp)?\/thread\/(\d+)/g;
  for (const p of tail) {
    const body = String(p.body || '');
    for (const m of body.matchAll(re)) {
      const id = parseInt(m[1], 10);
      if (id && id !== Number(currentThreadId)) {
        mentioned.add(id);
      }
    }
  }
  return [...mentioned];
}

export function scoreNextThreadCandidates({
  currentThread,
  currentPosts = [],
  searchResults = [],
  mentionedThreads = [],
}) {
  const curInfo = parsePartInfo(currentThread.title);
  const mentionedIds = new Set(extractMentionedThreadIds(currentPosts, currentThread.id));

  const byId = new Map();
  for (const t of [...mentionedThreads, ...searchResults]) {
    if (!t || Number(t.id) === Number(currentThread.id)) continue;
    if (!byId.has(t.id)) byId.set(t.id, t);
  }

  const scored = [];
  for (const cand of byId.values()) {
    const candInfo = parsePartInfo(cand.title);
    const sim = titleSimilarity(curInfo.baseTitle, candInfo.baseTitle);
    const isMentioned = mentionedIds.has(Number(cand.id));

    let score = 0;
    const reasons = [];

    if (isMentioned) {
      score += 100;
      reasons.push('スレ末尾で次スレURL言及あり');
    }

    if (sim >= 0.35) {
      score += Math.round(sim * 60);
      reasons.push(`タイトル一致度 ${Math.round(sim * 100)}%`);
    }

    if (cand.board === currentThread.board) {
      score += 20;
      reasons.push('同一板');
    }

    if (candInfo.hasExplicitPart) {
      if (candInfo.partNumber === curInfo.partNumber + 1) {
        score += 45;
        reasons.push(`Part${candInfo.partNumber}（連番）`);
      } else if (candInfo.partNumber > curInfo.partNumber) {
        score += 28;
        reasons.push(`Part${candInfo.partNumber}`);
      }
    }

    if ((cand.created_at || 0) >= (currentThread.created_at || 0)) {
      score += 15;
      reasons.push('後発スレ');
    }

    if (!cand.is_locked && (cand.post_count || 0) < 1000) {
      score += 10;
    }

    // Filter out weak noise unless explicitly mentioned
    if (isMentioned || (sim >= 0.42 && score >= 45)) {
      scored.push({
        id: cand.id,
        board: cand.board,
        title: cand.title,
        post_count: cand.post_count,
        created_at: cand.created_at,
        updated_at: cand.updated_at,
        is_locked: cand.is_locked,
        partNumber: candInfo.partNumber,
        hasExplicitPart: candInfo.hasExplicitPart,
        similarity: Number(sim.toFixed(2)),
        score,
        reasons,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.updated_at || 0) - (a.updated_at || 0));

  return {
    current: {
      id: currentThread.id,
      title: currentThread.title,
      board: currentThread.board,
      post_count: currentThread.post_count,
      is_locked: currentThread.is_locked,
      ...curInfo,
    },
    candidates: scored.slice(0, 10),
  };
}
