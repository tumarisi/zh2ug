/*
 * engine.js —— 槽位抽取的纯前端实现
 * 与 zh2ug/medical/extract.py 同源：字符归一化 + 前缀命中 + 词头比对 + 辅音骨架
 */

const CHAR_MAP = {
  '\u064a': '\u0649', // ي -> ى
  '\u06cc': '\u0649', // ی -> ى
  '\u0643': '\u06a9', // ك -> ک
  '\u0647': '\u06d5', // ه -> ە
  '\u0640': '',       // tatweel
  '\u200c': '',
  '\u200d': '',
};
const VOWELS = new Set(['ا', 'ە', 'ې', 'ى', 'و', 'ۆ', 'ۈ']);
const PUNCT = /[.,!?;:，。！？；：、（）()\[\]{}"'“”‘’…—\-–/\\|]+/g;
const NUM_VALUE = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '半': 0.5, '几': null };
const UNIT_NORMAL = { '星期': '周', '礼拜': '周', '日': '天' };
const UNIT_DAYS = { '天': 1, '周': 7, '月': 30, '年': 365, '小时': 1 / 24, '分钟': 1 / 1440 };

function normalize(text) {
  let s = (text || '').normalize('NFC');
  let out = '';
  for (const ch of s) out += Object.prototype.hasOwnProperty.call(CHAR_MAP, ch) ? CHAR_MAP[ch] : ch;
  out = out.replace(PUNCT, ' ');
  return out.trim().split(/\s+/).filter(Boolean).join(' ');
}

function skeleton(w) {
  let out = '';
  for (const ch of w) if (!VOWELS.has(ch)) out += ch;
  return out;
}

// difflib.SequenceMatcher.ratio 的同构实现（无 autojunk）
function seqRatio(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const alen = a.length, blen = b.length;
  const b2j = new Map();
  for (let j = 0; j < blen; j++) {
    const ch = b[j];
    if (!b2j.has(ch)) b2j.set(ch, []);
    b2j.get(ch).push(j);
  }
  const queue = [[0, alen, 0, blen]];
  let total = 0;
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop();
    let besti = alo, bestj = blo, bestsize = 0;
    let j2len = new Map();
    for (let i = alo; i < ahi; i++) {
      const newj2len = new Map();
      const inds = b2j.get(a[i]) || [];
      for (const j of inds) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) || 0) + 1;
        newj2len.set(j, k);
        if (k > bestsize) { besti = i - k + 1; bestj = j - k + 1; bestsize = k; }
      }
      j2len = newj2len;
    }
    if (bestsize) {
      total += bestsize;
      if (besti > alo && bestj > blo) queue.push([alo, besti, blo, bestj]);
      if (besti + bestsize < ahi && bestj + bestsize < bhi) queue.push([besti + bestsize, ahi, bestj + bestsize, bhi]);
    }
  }
  return (2.0 * total) / (alen + blen);
}

function matchScore(tok, target) {
  if (tok === target) return 1;
  if (target.length >= 3 && tok.startsWith(target)) {
    return 0.88 + 0.12 * (target.length / tok.length);
  }
  let score = seqRatio(tok, target);
  if (tok.length > target.length && target.length >= 3) {
    const head = tok.slice(0, target.length);
    score = Math.max(score, 0.95 * seqRatio(head, target));
  }
  const st = skeleton(tok), sg = skeleton(target);
  if (sg.length >= 2 && st.length) {
    score = Math.max(score, 0.93 * seqRatio(st, sg));
  }
  return score;
}

function findInTokens(tokens, entryUg) {
  const target = normalize(entryUg);
  if (!target) return { score: 0, start: -1, surface: '' };
  const n = target.split(' ').length;
  let best = { score: 0, start: -1, surface: '' };
  const limit = Math.max(1, tokens.length - n + 1);
  for (let i = 0; i < limit; i++) {
    const span = tokens.slice(i, i + n);
    if (!span.length) break;
    const score = n === 1 ? matchScore(span[0], target) : seqRatio(span.join(' '), target);
    if (score > best.score) best = { score, start: i, surface: span.join(' ') };
    if (score === 1) break;
  }
  return best;
}

function extractDuration(tokens, numEntries, unitEntries, threshold) {
  function hit(entries, tok) {
    let best = { score: 0, zh: '' };
    for (const e of entries) {
      const s = matchScore(tok, normalize(e.ug));
      if (s > best.score) best = { score: s, zh: e.zh };
    }
    return best.score >= threshold ? best : { score: 0, zh: '' };
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    const n = hit(numEntries, tokens[i]);
    if (!n.zh) continue;
    for (const j of [i + 1, i + 2]) {
      if (j >= tokens.length) break;
      const u = hit(unitEntries, tokens[j]);
      if (u.zh) {
        const value = Object.prototype.hasOwnProperty.call(NUM_VALUE, n.zh) ? NUM_VALUE[n.zh] : undefined;
        const unit = UNIT_NORMAL[u.zh] || u.zh;
        const days = (value !== null && value !== undefined && UNIT_DAYS[unit] !== undefined)
          ? Math.round(value * UNIT_DAYS[unit] * 1000) / 1000 : null;
        const label = (value !== null && value !== undefined) ? `${value}${unit}` : `${n.zh}${unit}`;
        return {
          zh: label,
          ug: `${tokens[i]} ${tokens[j]}`,
          surface: tokens.slice(i, j + 1).join(' '),
          score: Math.round(Math.min(n.score, u.score) * 1000) / 1000,
          value, unit, days,
        };
      }
    }
  }
  return null;
}

function extractSlots(text, lexicon, threshold) {
  threshold = threshold === undefined ? 0.70 : threshold;
  const norm = normalize(text);
  const tokens = norm.split(' ').filter(Boolean);
  const result = {};
  const direct = ['body_part', 'nature', 'severity', 'associated'];
  for (const slot of direct) {
    let best = { score: 0, zh: '', ug: '', surface: '' };
    for (const e of (lexicon[slot] || [])) {
      const r = findInTokens(tokens, e.ug);
      if (r.score > best.score) best = { score: r.score, zh: e.zh, ug: e.ug, surface: r.surface };
    }
    if (best.score >= threshold) {
      result[slot] = { zh: best.zh, ug: best.ug, surface: best.surface, score: Math.round(best.score * 1000) / 1000 };
    }
  }
  const dur = extractDuration(tokens, lexicon.num || [], lexicon.unit || [], threshold);
  if (dur) result.duration = dur;
  result._unfilled = ['body_part', 'duration', 'nature', 'severity', 'associated'].filter(k => !result[k]);
  result._raw = norm;
  return result;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { normalize, skeleton, seqRatio, matchScore, findInTokens, extractDuration, extractSlots };
}
