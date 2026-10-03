'use strict';
// Model output is untrusted text. Here it is turned into JSON and validated strictly
// (types, lengths, array sizes). Nothing from here is ever executed or used as a path.
const { squash } = require('./text');

const MAX_MODEL_TEXT = 600 * 1024;

// Finds the first JSON object in a model answer: raw JSON, a ```json fence, or JSON followed/preceded by prose.
function extractJson(text) {
  if (typeof text !== 'string' || !text || text.length > MAX_MODEL_TEXT) return null;
  const tryParse = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : null; } catch { return null; } };
  let v = tryParse(text.trim());
  if (v) return v;
  // The capture is trimmed anyway, so no whitespace is matched before it (that backtracked quadratically).
  const fence = /```(?:json|JSON)?([\s\S]*?)```/g;
  let m;
  while ((m = fence.exec(text))) { v = tryParse(m[1].trim()); if (v) return v; }
  // Balanced-brace scan, string aware. Bounded: at most 40 start positions.
  let starts = 0;
  for (let i = text.indexOf('{'); i >= 0 && starts < 40; i = text.indexOf('{', i + 1), starts++) {
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) { v = tryParse(text.slice(i, j + 1)); if (v) return v; break; }
      }
    }
  }
  return null;
}

// ---------- field validators ----------
// Short identifying strings: must be a string within the limit, otherwise the whole item is rejected.
function strictStr(v, max) {
  if (typeof v !== 'string') return null;
  const s = squash(v);
  return s && s.length <= max ? s : null;
}
// Prose: must be a string; overlong text is cut (never rejected).
function prose(v, max) {
  if (typeof v !== 'string') return '';
  const s = squash(v);
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}
function strList(v, maxItems, maxLen) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v) {
    const s = strictStr(x, maxLen);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}
// Only absolute http(s) URLs without credentials survive.
function safeUrl(v) {
  if (typeof v !== 'string' || v.length > 600) return null;
  let u;
  try { u = new URL(v.trim()); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || !u.hostname.includes('.')) return null;
  return u.href.length <= 600 ? u.href : null;
}

const hostLabel = (url) => new URL(url).hostname.replace(/^www\./, '').slice(0, 40);

const LIMITS = { candidates: 40, characterCandidates: 50, name: 150, why: 400, sourceName: 40, tags: 6, tag: 40, results: 30 };

function validateCommunity(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.candidates)) return null;
  const candidates = [];
  for (const c of obj.candidates.slice(0, LIMITS.candidates * 2)) {
    if (!c || typeof c !== 'object') continue;
    const artist = strictStr(c.artist, LIMITS.name), title = strictStr(c.title, LIMITS.name);
    const url = safeUrl(c.source_url);
    if (!artist || !title || !url) continue;   // community picks must come with a real source link
    // The badge label is the page's own host name: a model-supplied name is never shown (an injected page could label
    // an attacker link "Reddit").
    candidates.push({ artist, title, sourceName: hostLabel(url), sourceUrl: url, evidence: c.evidence === 'page' ? 'page' : 'snippet', why: prose(c.why, LIMITS.why) });
    if (candidates.length >= LIMITS.candidates) break;
  }
  return { candidates, notes: prose(obj.notes, 300) };
}

const PROFILE_TEXT = ['summary', 'energy', 'tempo', 'vocals', 'production', 'era', 'theme', 'distinctive'];
const PROFILE_LIST = ['mood', 'instrumentation'];
function validateProfile(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {};
  for (const k of PROFILE_TEXT) out[k] = prose(p[k], k === 'summary' || k === 'distinctive' ? 400 : 160);
  for (const k of PROFILE_LIST) out[k] = strList(p[k], 8, 60);
  const filled = PROFILE_TEXT.filter((k) => out[k]).length + PROFILE_LIST.filter((k) => out[k].length).length;
  return filled >= 3 ? out : null;
}
function validateCharacter(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const profile = validateProfile(obj.profile);
  const candidates = [];
  for (const c of (Array.isArray(obj.candidates) ? obj.candidates : []).slice(0, LIMITS.characterCandidates * 2)) {
    if (!c || typeof c !== 'object') continue;
    const artist = strictStr(c.artist, LIMITS.name), title = strictStr(c.title, LIMITS.name);
    if (!artist || !title) continue;
    // "outside" = the worker says the song is not from the seed's own scene (same country + genre + era).
    candidates.push({ artist, title, scope: c.scope === 'outside' ? 'outside' : 'scene', traits: strList(c.traits, 6, 60), why: prose(c.why, LIMITS.why) });
    if (candidates.length >= LIMITS.characterCandidates) break;
  }
  if (!profile && !candidates.length) return null;
  const fam = ['high', 'medium', 'low'].includes(obj.familiarity) ? obj.familiarity : 'medium';
  return { profile, familiarity: fam, candidates };
}

// Ranker output refers to candidates by index only, so it cannot introduce new songs.
function validateRank(obj, candidateCount) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.results)) return null;
  const seen = new Set(), results = [];
  for (const r of obj.results.slice(0, LIMITS.results * 2)) {
    if (!r || typeof r !== 'object') continue;
    const ref = r.ref;
    if (!Number.isInteger(ref) || ref < 0 || ref >= candidateCount || seen.has(ref)) continue;
    const why = prose(r.why, LIMITS.why);
    if (!why) continue;
    seen.add(ref);
    results.push({ ref, why, tags: strList(r.tags, LIMITS.tags, LIMITS.tag) });
    if (results.length >= LIMITS.results) break;
  }
  return results.length ? { results } : null;
}

// Structured output if the CLI produced it, otherwise robust extraction from the text.
function modelJson(run) {
  if (run && run.structured && typeof run.structured === 'object') return run.structured;
  return extractJson(run ? run.text : '');
}

module.exports = { extractJson, modelJson, safeUrl, strictStr, prose, strList, validateCommunity, validateCharacter, validateProfile, validateRank, LIMITS };
