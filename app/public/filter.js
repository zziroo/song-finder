'use strict';
// Popularity ("Bilinirlik") filter of the result page: pure functions, no DOM. Loaded by index.html before app.js and
// required by the unit tests. A stored result holds more songs than the default view shows (main picks, the "known"
// section, reserves), ordered from most to least similar; the slider only chooses which of them are visible.
(function (root) {
  const LEVEL = { discovery: 0, lesser: 1, known: 2, mega: 3 };
  const TIER_LABEL = { discovery: 'keşif', lesser: 'az bilinen', known: 'bilinen', mega: 'çok bilinen' };
  // Slider positions = the most popular tier a shown song may have.
  const POSITIONS = [
    { label: 'yalnız keşif', title: 'Keşifler' },
    { label: 'az bilinenler (varsayılan)', title: 'Keşifler' },
    { label: 'bilinenler dahil', title: 'Benzer şarkılar' },
    { label: 'hepsi', title: 'Benzer şarkılar' },
  ];
  const DEFAULT_POS = 1;

  const levelOf = (r) => (r && Object.prototype.hasOwnProperty.call(LEVEL, r.tier) ? LEVEL[r.tier] : null);
  // Results stored before tiers existed have none: no slider for them.
  const hasTiers = (results) => Array.isArray(results) && results.some((r) => levelOf(r) !== null);
  // A number, or the digit string a range input / localStorage hands over; anything else is the default.
  const clampPos = (pos) => { const n = typeof pos === 'number' ? pos : typeof pos === 'string' && /^\d$/.test(pos) ? Number(pos) : NaN; return Number.isInteger(n) && n >= 0 && n < POSITIONS.length ? n : DEFAULT_POS; };

  /**
   * results + slider position -> what to show, in stored (similarity) order.
   *   default position: `main` = the main picks, `known` = the "Bilinen benzerler" section (exactly the default view)
   *   below the default: the songs of the default view whose tier is at or below the position (no reserves)
   *   above the default: the default view plus every reserve whose tier is at or below the position, as one list
   *   results without tiers: everything in `main`, whatever the position
   * Each step down shows a subset of the step above.
   */
  function visible(results, pos) {
    const list = Array.isArray(results) ? results.filter((r) => r && typeof r === 'object') : [];
    if (!hasTiers(list)) return { tiered: false, pos: DEFAULT_POS, main: list, known: [] };
    const p = clampPos(pos);
    if (p === DEFAULT_POS) return { tiered: true, pos: p, main: list.filter((r) => r.section === 'main'), known: list.filter((r) => r.section === 'known') };
    // A song without a tier (no popularity data) counts as "lesser".
    const fits = (r) => { const l = levelOf(r); return (l === null ? 1 : l) <= p; };
    const inDefault = (r) => r.section === 'main' || r.section === 'known';
    return { tiered: true, pos: p, main: list.filter((r) => (p < DEFAULT_POS ? inDefault(r) && fits(r) : inDefault(r) || fits(r))), known: [] };
  }

  const api = { LEVEL, TIER_LABEL, POSITIONS, DEFAULT_POS, levelOf, hasTiers, clampPos, visible };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SFFilter = api;
})(typeof self !== 'undefined' ? self : this);
