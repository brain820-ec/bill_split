/* Split the Bill (a duck-themed bill splitter): plain JS, no dependencies.
 * Money is held as integer pence throughout to avoid float drift.
 */

/* ===================== Core (pure, testable) ===================== */
const Core = (() => {
  'use strict';

  const BILL_WIDE_RE = /service|discount|gratuity|\btips?\b|charge|promo|voucher|coupon/i;

  /** Split one CSV line into fields (RFC 4180-ish: quotes, "" escapes). */
  function splitCSVLine(line) {
    const out = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; } else { inQ = false; }
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQ = true;
      } else if (ch === ',') {
        out.push(cur); cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out.map(s => s.trim());
  }

  /** "£1,234.50" -> 123450 pence; "(2.00)" -> -200; returns NaN if unreadable. */
  function parseMoney(raw) {
    if (raw == null) return NaN;
    let s = String(raw).trim();
    let neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    s = s.replace(/[£$€,\s]/g, '').replace(/^GBP/i, '');
    if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
    if (s.startsWith('+')) s = s.slice(1);
    if (!/^\d*\.?\d+$|^\d+\.$/.test(s)) return NaN;
    const pence = Math.round(parseFloat(s) * 100);
    return neg ? -pence : pence;
  }

  const norm = s => s.toLowerCase().replace(/[^a-z]/g, '');

  /** Find the header row's column positions, or null if the line isn't a header. */
  function headerMap(fields) {
    const n = fields.map(norm);
    const qty = n.findIndex(f => f === 'quantity' || f === 'qty');
    const name = n.findIndex(f => ['itemname', 'item', 'name', 'description'].includes(f));
    const cost = n.findIndex(f => ['cost', 'price', 'total', 'linetotal', 'amount'].includes(f));
    if (name === -1 || cost === -1) return null;
    return { qty, name, cost };
  }

  function isBillWide(name, cost) {
    return cost < 0 || BILL_WIDE_RE.test(name);
  }

  /**
   * Parse CSV text (possibly wrapped in AI chatter / ``` fences).
   * Returns { rows: [{qty, name, cost}], skipped: [line], headerFound }
   */
  function parseCSV(text) {
    const lines = String(text || '')
      .replace(/^﻿/, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !/^```/.test(l));

    let cols = null;
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = headerMap(splitCSVLine(lines[i]));
      if (m) { cols = m; start = i + 1; break; }
    }
    const headerFound = !!cols;
    if (!cols) cols = { qty: 0, name: 1, cost: 2 };

    const rows = [];
    const skipped = [];
    for (let i = start; i < lines.length; i++) {
      const line = lines[i];
      const f = splitCSVLine(line);
      if (f.length < 2) { skipped.push(line); continue; }
      // A repeated header row is ignored quietly.
      if (headerMap(f)) continue;

      const name = (f[cols.name] || '').trim();
      const cost = parseMoney(f[cols.cost]);
      let qty = 1;
      if (cols.qty !== -1) {
        const rawQ = (f[cols.qty] || '').trim();
        if (rawQ !== '') {
          qty = parseFloat(rawQ.replace(/x$/i, ''));
          if (!isFinite(qty)) { skipped.push(line); continue; }
        }
      }
      if (!name || !isFinite(cost)) { skipped.push(line); continue; }
      rows.push({ qty, name, cost });
    }
    return { rows, skipped, headerFound };
  }

  /** Split `total` pence into n near-equal integer parts that sum exactly to total. */
  function splitEven(total, n) {
    if (n <= 0) return [];
    const base = Math.trunc(total / n);
    let rem = total - base * n;
    const step = Math.sign(rem);
    const out = new Array(n).fill(base);
    for (let i = 0; rem !== 0; i++, rem -= step) out[i] += step;
    return out;
  }

  /**
   * Allocate `total` pence across buckets in proportion to `weights`
   * using the largest-remainder method (shares sum exactly to total).
   * Negative weights are treated as 0. If all weights are 0, returns null.
   */
  function allocate(total, weights) {
    const w = weights.map(x => Math.max(0, x));
    const sumW = w.reduce((a, b) => a + b, 0);
    if (sumW <= 0) return null;
    const sign = total < 0 ? -1 : 1;
    const abs = Math.abs(total);
    const raw = w.map(x => (abs * x) / sumW);
    const out = raw.map(Math.floor);
    let left = abs - out.reduce((a, b) => a + b, 0);
    const order = raw
      .map((r, i) => ({ i, frac: r - Math.floor(r) }))
      .sort((a, b) => b.frac - a.frac || a.i - b.i);
    for (let k = 0; left > 0; k++, left--) out[order[k % order.length].i] += 1;
    return out.map(x => x * sign);
  }

  /**
   * Compute the full split.
   * state: { people:[{id,name}], items:[{id,qty,name,cost,shared,assignees}], tipPct }
   */
  function compute(state) {
    const people = state.people;
    const ids = people.map(p => p.id);
    const known = new Set(ids);
    const per = {};
    ids.forEach(id => { per[id] = { lines: [], sub: 0, extra: 0, total: 0 }; });

    let itemsTotal = 0;
    let sharedTotal = 0;
    let unassignedItems = 0;
    let unassignedCount = 0;

    for (const it of state.items) {
      if (it.shared) { sharedTotal += it.cost; continue; }
      itemsTotal += it.cost;
      const who = it.assignees.filter(id => known.has(id));
      if (!who.length) { unassignedItems += it.cost; unassignedCount++; continue; }
      const shares = splitEven(it.cost, who.length);
      who.forEach((id, i) => {
        per[id].sub += shares[i];
        per[id].lines.push({ itemId: it.id, name: it.name, qty: it.qty, n: who.length, amount: shares[i] });
      });
    }

    const tipPct = Number(state.tipPct) || 0;
    const tip = Math.round((itemsTotal * tipPct) / 100);
    const extras = sharedTotal + tip;
    const grand = itemsTotal + sharedTotal + tip;

    // Spread extras by spend; unassigned items get a bucket too so their
    // share of the extras isn't pushed onto the people already assigned.
    let unassignedExtra = 0;
    if (extras !== 0) {
      const weights = ids.map(id => per[id].sub).concat([unassignedItems]);
      let alloc = allocate(extras, weights);
      if (!alloc) {
        // Nobody has (positive) items yet: split equally among people.
        alloc = ids.length ? splitEven(extras, ids.length).concat([0]) : [extras];
      }
      ids.forEach((id, i) => { per[id].extra = alloc[i]; });
      unassignedExtra = alloc[alloc.length - 1] || 0;
      if (!ids.length) unassignedExtra = extras;
    }

    ids.forEach(id => { per[id].total = per[id].sub + per[id].extra; });
    const unassigned = unassignedItems + unassignedExtra;

    return {
      per, itemsTotal, sharedTotal, tip, tipPct, extras, grand,
      unassigned, unassignedCount,
      balanced: ids.length > 0 && state.items.length > 0 && unassignedCount === 0 && unassigned === 0,
    };
  }

  return { splitCSVLine, parseMoney, parseCSV, splitEven, allocate, compute, isBillWide };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Core;

/* ===================== UI ===================== */
if (typeof document !== 'undefined') (() => {
  'use strict';

  const PROMPT = 'Extract every line from this receipt into CSV with the header Quantity,item_name,cost. Cost is the line total, without £, to 2 dp. List add-ons, discounts (as negatives) and service charges as their own rows. If possible check that the rows sum to the receipt total and flag any mismatch or unreadable text.';
  const STORAGE_KEY = 'billsplit.state.v1';
  const THEME_KEY = 'billsplit.theme';
  const SOUND_KEY = 'billsplit.sound';
  const COLORS = ['#7c3aed', '#0891b2', '#db2777', '#d97706', '#059669', '#2563eb', '#dc2626', '#65a30d', '#9333ea', '#0d9488'];
  const DUCK_RATE = 2; // the official breadcrumb exchange rate: Ɖ2 = £1
  const BREAD_RE = /\b(bread|breads|baguettes?|focaccia|ciabatta|sourdough|toast|naan|pittas?|pitas?|brioche|loaf|bagels?|croissants?|crumpets?|dough ?balls?)\b/i;
  const SAILOR_RE = /^(donald|daffy)\b/i;
  const ACCESSORIES = ['bowtie', 'beanie', 'sunglasses', 'none', 'flower', 'party', 'crown', 'tophat'];

  /* ---------- duck drawings ---------- */
  const BILL = '#f59e0b';
  const BILL_DARK = '#c2410c';
  const EYE = '#1f1a17';

  const ACC_SVG = {
    none: '',
    bowtie: '<path d="M24 26.5l-6-3.6v7.2zM24 26.5l6-3.6v7.2z" fill="#e11d48"/><circle cx="24" cy="26.5" r="1.6" fill="#9f1239"/>',
    beanie: '<path d="M13 9.5a11 10 0 0 1 22 0z" fill="#2563eb"/><rect x="12" y="7.8" width="24" height="4" rx="2" fill="#1e40af"/><circle cx="24" cy="-1" r="2.6" fill="#f8fafc"/>',
    sunglasses: '<rect x="15" y="10.5" width="8" height="5.4" rx="2.4" fill="#111827"/><rect x="25" y="10.5" width="8" height="5.4" rx="2.4" fill="#111827"/><rect x="22.5" y="11.8" width="3" height="1.3" fill="#111827"/><rect x="16.3" y="11.5" width="3" height="1.1" rx=".5" fill="#fff" opacity=".55"/><rect x="26.3" y="11.5" width="3" height="1.1" rx=".5" fill="#fff" opacity=".55"/>',
    flower: '<g fill="#f472b6"><circle cx="32" cy="1.6" r="2.3"/><circle cx="35.3" cy="4" r="2.3"/><circle cx="34.1" cy="7.8" r="2.3"/><circle cx="29.9" cy="7.8" r="2.3"/><circle cx="28.7" cy="4" r="2.3"/></g><circle cx="32" cy="5" r="1.9" fill="#fde047"/>',
    party: '<path d="M24 -8L30.5 6H17.5z" fill="#a855f7"/><path d="M20.5 2.5l7 1.4M22.3 -2.5l4.2 .9" stroke="#fde047" stroke-width="1.4" stroke-linecap="round"/><circle cx="24" cy="-8.5" r="2" fill="#fde047"/>',
    crown: '<path d="M15 7.5l1-8 4.5 4.5L24 -2l3.5 6 4.5-4.5 1 8z" fill="#fbbf24"/><rect x="15" y="6" width="18" height="2.6" rx="1" fill="#f59e0b"/><circle cx="24" cy="2.5" r="1.3" fill="#ef4444"/>',
    tophat: '<rect x="17" y="-7" width="14" height="13" rx="1.5" fill="#1f2937"/><rect x="17" y="1.6" width="14" height="2.4" fill="#e11d48"/><rect x="12.5" y="5.2" width="23" height="3" rx="1.5" fill="#1f2937"/>',
    sailor: '<path d="M13.5 8.5q10.5-9 21 0z" fill="#f8fafc"/><rect x="13" y="7.4" width="22" height="3.2" rx="1.6" fill="#1d4ed8"/><path d="M33 9.5l3 4.5M31 10l1.5 5" stroke="#1d4ed8" stroke-width="1.6" stroke-linecap="round"/>',
  };

  /** A front-facing duckling. */
  function duckSVG({ color = '#fcd34d', acc = 'none', label = '', tight = false } = {}) {
    return `<svg class="duck" viewBox="${tight ? '0 -0.5 48 49' : '-2 -10 52 58'}" aria-hidden="true">
      <ellipse cx="17" cy="45.5" rx="5" ry="2.2" fill="${BILL}"/>
      <ellipse cx="31" cy="45.5" rx="5" ry="2.2" fill="${BILL}"/>
      <ellipse cx="9.5" cy="33" rx="4.2" ry="7" fill="${color}" transform="rotate(25 9.5 33)"/>
      <ellipse cx="38.5" cy="33" rx="4.2" ry="7" fill="${color}" transform="rotate(-25 38.5 33)"/>
      <ellipse cx="24" cy="34" rx="15" ry="11.5" fill="${color}"/>
      <ellipse cx="24" cy="36.5" rx="9.5" ry="7.2" fill="#fff" opacity=".3"/>
      ${label ? `<text x="24" y="39.6" text-anchor="middle" font-size="8.5" font-weight="800" fill="#fff" font-family="system-ui, sans-serif">${esc(label)}</text>` : ''}
      <path d="M22.5 4.6c-.6-2.2.3-3.6 1.6-4.1M25.2 4.7c.4-1.8 1.7-2.6 2.9-2.5" stroke="${color}" stroke-width="2" fill="none" stroke-linecap="round"/>
      <circle cx="24" cy="15" r="11" fill="${color}"/>
      <ellipse cx="19.5" cy="9" rx="4" ry="2.2" fill="#fff" opacity=".25" transform="rotate(-25 19.5 9)"/>
      <circle cx="16.3" cy="18.5" r="2.1" fill="#fb7185" opacity=".4"/>
      <circle cx="31.7" cy="18.5" r="2.1" fill="#fb7185" opacity=".4"/>
      <g class="d-eyes"><circle cx="19.6" cy="13.6" r="1.9" fill="${EYE}"/><circle cx="28.4" cy="13.6" r="1.9" fill="${EYE}"/><circle cx="20.2" cy="12.9" r=".65" fill="#fff"/><circle cx="29" cy="12.9" r=".65" fill="#fff"/></g>
      <ellipse cx="24" cy="19.2" rx="6.2" ry="3.1" fill="${BILL}"/>
      <path d="M18.6 19.3q5.4 1.6 10.8 0" stroke="${BILL_DARK}" stroke-width=".8" fill="none" opacity=".55"/>
      ${ACC_SVG[acc] || ''}
    </svg>`;
  }

  /** A side-on duck. With receipt=true its bill is a little receipt (the logo). */
  function sideDuckSVG({ receipt = false, color = '#fcd34d' } = {}) {
    const bill = receipt
      ? '<path d="M30.5 14.5h13l-1.6 2 1.6 2-1.6 2 1.6 2-1.6 2H30.5z" fill="#fff"/><path d="M33 17.4h7M33 20.4h5" stroke="#f59e0b" stroke-width="1.2" stroke-linecap="round"/>'
      : `<path d="M30 16.5q8-1 11 2.2-3 3-11 2.3z" fill="${BILL}"/>`;
    return `<svg class="duck side-duck" viewBox="0 0 48 48" aria-hidden="true"><g class="bob">
      <path d="M6.5 30q-4.5-7 .5-10.5 1.5 4.5 5.5 6.5z" fill="${color}"/>
      <ellipse cx="20" cy="33" rx="15" ry="10" fill="${color}"/>
      <path class="wing" d="M11 30q8-6.5 16.5 .5-8 6.5-16.5-.5z" fill="#fbbf24"/>
      <circle cx="23" cy="18" r="10" fill="${color}"/>
      <circle cx="26.5" cy="15.5" r="1.8" fill="${EYE}"/><circle cx="27.1" cy="14.9" r=".6" fill="#fff"/>
      <circle cx="25" cy="21.5" r="1.8" fill="#fb7185" opacity=".4"/>
      ${bill}
    </g></svg>`;
  }

  const SLEEPY_DUCK = `<svg class="duck" viewBox="-2 -1.3 48 48" aria-hidden="true">
    <ellipse cx="25" cy="32" rx="17" ry="11" fill="#fcd34d"/>
    <circle cx="14" cy="27" r="8.5" fill="#fcd34d"/>
    <path d="M9.5 26.5q2.5 2.2 5 0" stroke="${EYE}" stroke-width="1.5" fill="none" stroke-linecap="round"/>
    <path d="M6.5 30.5q-3 .5-4.5 2.5 3.5 1 6.5-.5z" fill="${BILL}"/>
    <path d="M17 30q10-9.5 22-2-6.5 9-22 2z" fill="#fbbf24"/>
    <text class="zz" x="29" y="16" font-size="11" font-weight="900" fill="#a5f3fc" font-family="system-ui, sans-serif">z</text>
    <text class="zz two" x="37" y="8" font-size="8" font-weight="900" fill="#a5f3fc" font-family="system-ui, sans-serif">z</text>
  </svg>`;

  const ICONS = {
    x: '<svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
    // webbed duck foot: "split into single items"
    foot: '<svg viewBox="0 0 24 24"><path d="M12 21.5v-5"/><path d="M12 16.5L4.5 6.5c2.6 1.4 5 1 7.5-3.5 2.5 4.5 4.9 4.9 7.5 3.5z"/><path d="M12 16.5V7M12 16.5l-4.5-7.2M12 16.5l4.5-7.2"/></svg>',
    // ripples on the water: "spread across everyone"
    ripples: '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="15" rx="2.5" ry="1.2"/><ellipse cx="12" cy="15" rx="6.5" ry="3.2"/><ellipse cx="12" cy="15" rx="10.5" ry="5.4"/><path d="M12 3.5c1.6 2 2.2 3.2 2.2 4.2a2.2 2.2 0 0 1-4.4 0c0-1 .6-2.2 2.2-4.2z"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
    checkCircle: '<svg viewBox="0 0 24 24"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>',
    alert: '<svg viewBox="0 0 24 24"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>',
    info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>',
    chevron: '<svg class="chev" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  };

  /* ---------- helpers ---------- */
  const $ = sel => document.querySelector(sel);
  const gbp = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
  const num2 = new Intl.NumberFormat('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtGBP = p => gbp.format(p / 100);
  const fmt = p => (state.duckBucks
    ? `${p < 0 ? '-' : ''}Ɖ${num2.format((Math.abs(p) * DUCK_RATE) / 100)}`
    : fmtGBP(p));
  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);
  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const initials = name => {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  };
  const fmtQty = q => (Number.isInteger(q) ? String(q) : String(+q.toFixed(3)));
  const fraction = n => ({ 2: '½', 3: '⅓', 4: '¼', 5: '⅕', 6: '⅙', 8: '⅛' }[n] || `1/${n}`);
  const isBread = it => BREAD_RE.test(it.name);
  const accFor = p => (SAILOR_RE.test(p.name) ? 'sailor' : (p.acc || 'none'));
  const restartAnim = (el, cls) => { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); };

  /* ---------- sound (synthesised, opt-in) ---------- */
  const Sound = (() => {
    let ctx = null;
    let on = false;
    try { on = localStorage.getItem(SOUND_KEY) === 'on'; } catch (e) { /* ignore */ }

    function audio() {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC();
      }
      if (ctx.state === 'suspended') ctx.resume();
      return ctx;
    }

    /** A nasal "quack": a falling sawtooth through two formant filters. */
    function quack(pitch = 1, delay = 0, vol = 0.22) {
      if (!on) return;
      const c = audio();
      if (!c) return;
      const t = c.currentTime + delay;
      const o = c.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(560 * pitch, t);
      o.frequency.exponentialRampToValueAtTime(420 * pitch, t + 0.07);
      o.frequency.exponentialRampToValueAtTime(290 * pitch, t + 0.2);
      const f1 = c.createBiquadFilter(); f1.type = 'bandpass'; f1.frequency.value = 1000 * pitch; f1.Q.value = 3;
      const f2 = c.createBiquadFilter(); f2.type = 'bandpass'; f2.frequency.value = 2300 * pitch; f2.Q.value = 5;
      const mix = c.createGain(); mix.gain.value = 3.5;
      const g = c.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.015);
      g.gain.setValueAtTime(vol, t + 0.1);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
      o.connect(f1); o.connect(f2); f1.connect(mix); f2.connect(mix); mix.connect(g); g.connect(c.destination);
      o.start(t); o.stop(t + 0.26);
    }

    /** A rubber-duck squeak. */
    function squeak(delay = 0) {
      if (!on) return;
      const c = audio();
      if (!c) return;
      const t = c.currentTime + delay;
      const o = c.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(1200, t);
      o.frequency.exponentialRampToValueAtTime(2500, t + 0.06);
      o.frequency.exponentialRampToValueAtTime(1500, t + 0.15);
      const g = c.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.2, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.17);
      o.connect(g); g.connect(c.destination);
      o.start(t); o.stop(t + 0.18);
    }

    function chorus(n) {
      const k = Math.min(Math.max(n, 3), 8);
      for (let i = 0; i < k; i++) quack(0.8 + Math.random() * 0.5, i * 0.17 + Math.random() * 0.06, 0.16);
    }

    function set(v) {
      on = v;
      try { localStorage.setItem(SOUND_KEY, v ? 'on' : 'off'); } catch (e) { /* ignore */ }
    }

    return { quack, squeak, chorus, set, get on() { return on; } };
  })();

  /* ---------- state ---------- */
  const defaultState = () => ({ people: [], items: [], tipPct: 0, duckBucks: false });

  function normalise(s) {
    const out = { ...defaultState(), ...s };
    out.items = (s.items || []).map(it => ({ qty: 1, shared: false, assignees: [], ...it }));
    out.people = (s.people || []).map((p, i) => ({ acc: ACCESSORIES[i % ACCESSORIES.length], ...p }));
    return out;
  }

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (s && Array.isArray(s.people) && Array.isArray(s.items)) return normalise(s);
    } catch (e) { /* ignore corrupt storage */ }
    return defaultState();
  }

  let state = load();
  let saveTimer = null;

  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* storage full / disabled */ }
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 150);
  }
  window.addEventListener('pagehide', () => { if (saveTimer) saveNow(); });

  const personById = id => state.people.find(p => p.id === id);
  const itemById = id => state.items.find(i => i.id === id);

  function nextColor() {
    const used = new Set(state.people.map(p => p.color));
    return COLORS.find(c => !used.has(c)) || COLORS[state.people.length % COLORS.length];
  }

  /* ---------- render bookkeeping ---------- */
  const seen = new Set();          // ids already shown (so only new rows animate in)
  let popKey = null;               // "itemId:personId" chip to bob on next render
  let hatPopId = null;             // person whose duck just changed hat
  const openPeople = new Set();    // expanded person breakdowns
  const shownTotals = {};          // last displayed total per person (for count-up)
  let wasBalanced = null;
  let hadBread = null;

  function enterIndex(id, ctr) {
    if (seen.has(id)) return -1;
    seen.add(id);
    return Math.min(ctr.n++, 14);
  }

  /* ---------- people ---------- */
  function renderPeople() {
    const list = $('#people-list');
    const ctr = { n: 0 };
    list.innerHTML = state.people.map(p => {
      const ei = enterIndex(p.id, ctr);
      return `<li class="person${ei >= 0 ? ' enter' : ''}" data-id="${p.id}" style="--c:${p.color};--i:${Math.max(ei, 0)}">
        <button type="button" class="duck-avatar${hatPopId === p.id ? ' pop' : ''}" data-act="hat" style="--c:${p.color}"
          title="Tap to change ${esc(p.name)}'s hat" aria-label="Change ${esc(p.name)}'s hat">${duckSVG({ color: p.color, acc: accFor(p) })}</button>
        <span class="person-name">${esc(p.name)}</span>
        <button class="icon-btn" type="button" data-act="remove-person" aria-label="Remove ${esc(p.name)}">${ICONS.x}</button>
      </li>`;
    }).join('');
    hatPopId = null;
    const n = state.people.length;
    const badge = $('#people-count');
    badge.hidden = n === 0;
    badge.textContent = `${n} ${n === 1 ? 'duck' : 'ducks'}`;
    $('#clear-people').hidden = n === 0;
    $('#people-hint').hidden = n > 0;
  }

  /* ---------- items ---------- */
  const LOST_DUCK = `<span class="lost" aria-hidden="true">${duckSVG({ color: '#d6d3d1' })}<b>?</b></span>`;

  function chipsHTML(it) {
    if (it.shared) {
      return `<span class="shared-note">${ICONS.ripples} Shared by the whole flock, split by spend</span>`;
    }
    if (!state.people.length) {
      return '<span class="muted-note">Add some ducks above to assign this</span>';
    }
    const valid = it.assignees.filter(personById);
    const allOn = valid.length === state.people.length;
    const chips = state.people.map(p => {
      const on = it.assignees.includes(p.id);
      const pop = popKey === `${it.id}:${p.id}` ? ' pop' : '';
      return `<button type="button" class="chip${pop}" data-act="toggle" data-pid="${p.id}" aria-pressed="${on}" style="--c:${p.color}">
        <span class="chip-dot">${duckSVG({ color: p.color, acc: accFor(p) })}</span>${esc(p.name)}</button>`;
    }).join('');
    const all = state.people.length > 1
      ? `<button type="button" class="chip chip-all${popKey === `${it.id}:all` ? ' pop' : ''}" data-act="all" aria-pressed="${allOn}">Whole flock</button>`
      : '';
    const each = valid.length > 1
      ? `<span class="per-head">${fmt(Core.splitEven(it.cost, valid.length)[0])} each</span>`
      : '';
    return chips + all + each;
  }

  function actionsHTML(it) {
    const canSplit = !it.shared && Number.isInteger(it.qty) && it.qty > 1 && it.qty <= 50;
    return `${canSplit ? `<button type="button" class="icon-btn" data-act="split" title="Split into ${it.qty} single items (one per duck)" aria-label="Split into ${it.qty} separate items">${ICONS.foot}</button>` : ''}
      <button type="button" class="icon-btn" data-act="shared" aria-pressed="${it.shared}" title="Bill-wide (service, discount…): ripples across the whole flock by spend" aria-label="Bill-wide charge">${ICONS.ripples}</button>
      <button type="button" class="icon-btn danger" data-act="delete" title="Delete" aria-label="Delete ${esc(it.name)}">${ICONS.trash}</button>`;
  }

  function itemClass(it) {
    const unassigned = !it.shared && !it.assignees.some(personById);
    return `item${unassigned ? ' unassigned' : ''}${it.shared ? ' is-shared' : ''}${isBread(it) ? ' is-bread' : ''}`;
  }

  function itemHTML(it, ctr) {
    const ei = enterIndex(it.id, ctr);
    return `<li class="${itemClass(it)}${ei >= 0 ? ' enter' : ''}" data-id="${it.id}" style="--i:${Math.max(ei, 0)}">
      ${LOST_DUCK}
      <div class="item-main">
        <label class="qty-wrap"><input data-field="qty" type="number" min="0" step="any" value="${fmtQty(it.qty)}" aria-label="Quantity"><span>×</span></label>
        <span class="bread" title="The ducks have noticed this" aria-hidden="true">🍞</span>
        <input class="name" data-field="name" type="text" value="${esc(it.name)}" aria-label="Item name" placeholder="Item name">
        <label class="cost-wrap${it.cost < 0 ? ' negative' : ''}"><span>£</span><input data-field="cost" type="text" inputmode="decimal" value="${(it.cost / 100).toFixed(2)}" aria-label="Line total"></label>
      </div>
      <div class="item-foot">
        <div class="chips">${chipsHTML(it)}</div>
        <div class="item-actions">${actionsHTML(it)}</div>
      </div>
    </li>`;
  }

  function renderItems() {
    const ctr = { n: 0 };
    $('#items-list').innerHTML = state.items.map(it => itemHTML(it, ctr)).join('');
    $('#items-empty').hidden = state.items.length > 0;
    updateUnassignedBadge();
    popKey = null;
  }

  function updateUnassignedBadge() {
    const n = state.items.filter(it => !it.shared && !it.assignees.some(personById)).length;
    const badge = $('#unassigned-badge');
    badge.hidden = n === 0 || state.items.length === 0;
    badge.textContent = `${n} need${n === 1 ? 's' : ''} a home ↓`;
  }

  /* Scroll to the next unassigned item (cycles through them on repeat clicks). */
  let lastJumpId = null;
  function jumpToUnassigned() {
    const rows = Array.from(document.querySelectorAll('#items-list .item.unassigned'));
    if (!rows.length) return;
    const prev = rows.findIndex(li => li.dataset.id === lastJumpId);
    const li = rows[(prev + 1) % rows.length];
    lastJumpId = li.dataset.id;
    li.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
    document.querySelectorAll('#items-list .item.flash').forEach(el => el.classList.remove('flash'));
    restartAnim(li, 'flash');
    li.addEventListener('animationend', e => { if (e.animationName === 'ring-ripple') li.classList.remove('flash'); }, { once: true });
    const target = li.querySelector('.chip') || li.querySelector('[data-field="name"]');
    if (target) target.focus({ preventScroll: true });
  }

  /** Re-render one item row in place (keeps the rest of the list stable). */
  function refreshItemRow(id, { keepInputs = false } = {}) {
    const it = itemById(id);
    const li = document.querySelector(`.item[data-id="${id}"]`);
    if (!it || !li) return;
    li.className = itemClass(it);
    li.querySelector('.chips').innerHTML = chipsHTML(it);
    li.querySelector('.item-actions').innerHTML = actionsHTML(it);
    li.querySelector('.cost-wrap').classList.toggle('negative', it.cost < 0);
    if (!keepInputs) {
      li.querySelector('[data-field="qty"]').value = fmtQty(it.qty);
      li.querySelector('[data-field="name"]').value = it.name;
      li.querySelector('[data-field="cost"]').value = (it.cost / 100).toFixed(2);
    }
    updateUnassignedBadge();
    popKey = null;
  }

  /* ---------- summary ---------- */
  let lastResult = null;
  let shownGrand = null;
  let dipTimer = null;

  /** The grand total dips under like a duck and pops up with the new number. */
  function setGrand(p) {
    const el = $('#sum-grand');
    const txt = fmt(p);
    if (shownGrand === txt) return;
    const first = shownGrand === null;
    shownGrand = txt;
    if (first || reducedMotion()) { el.textContent = txt; return; }
    restartAnim($('#grand'), 'dip');
    clearTimeout(dipTimer);
    dipTimer = setTimeout(() => { el.textContent = shownGrand; }, 210);
  }

  function renderSummary() {
    const r = Core.compute(state);
    lastResult = r;

    $('#sum-items').textContent = fmt(r.itemsTotal);
    $('#sum-extras-row').hidden = r.sharedTotal === 0;
    $('#sum-extras').textContent = fmt(r.sharedTotal);
    $('#sum-tip-row').hidden = r.tip === 0;
    $('#sum-tip-label').textContent = `Tip (${+r.tipPct.toFixed(2)}%)`;
    $('#sum-tip').textContent = fmt(r.tip);
    setGrand(r.grand);

    // Tip pills
    const presets = ['0', '10', '12.5', '15'];
    const tipStr = String(+(+state.tipPct || 0).toFixed(2));
    const isPreset = presets.includes(tipStr);
    document.querySelectorAll('#tip-pills [data-tip]').forEach(b => {
      b.setAttribute('aria-pressed', String(b.dataset.tip === tipStr));
    });
    const custom = $('#tip-custom');
    custom.parentElement.classList.toggle('active', !isPreset);
    if (document.activeElement !== custom) custom.value = isPreset ? '' : tipStr;

    $('#duck-bucks').setAttribute('aria-pressed', String(!!state.duckBucks));

    // Check line
    const check = $('#check');
    if (!state.items.length) {
      check.className = 'check';
      check.innerHTML = '';
    } else if (!state.people.length) {
      check.className = 'check warn';
      check.innerHTML = `${ICONS.info}<span>Add some ducks to start splitting</span>`;
    } else if (r.balanced) {
      check.className = 'check ok';
      check.innerHTML = `${ICONS.checkCircle}<span>All your ducks in a row! Totals add up to ${fmt(r.grand)}</span>`;
    } else {
      check.className = 'check warn';
      const items = `${r.unassignedCount} item${r.unassignedCount === 1 ? '' : 's'}`;
      check.innerHTML = r.unassignedCount
        ? `<button type="button" class="check-btn" data-jump>${ICONS.alert}<span>${fmt(r.unassigned)} still needs a home (${items})</span><span class="check-cta">Find${r.unassignedCount > 1 ? ' next' : ' it'}</span></button>`
        : `${ICONS.alert}<span>${fmt(r.unassigned)} still needs a home</span>`;
    }

    // Person cards
    const list = $('#person-totals');
    list.innerHTML = state.people.map(p => {
      const d = r.per[p.id];
      const lines = d.lines.map(l => `<li><span>${l.qty !== 1 ? `${fmtQty(l.qty)}× ` : ''}${esc(l.name)}${l.n > 1 ? ` <em>(${fraction(l.n)})</em>` : ''}</span><span>${fmt(l.amount)}</span></li>`).join('');
      const extra = d.extra !== 0
        ? `<li class="extra-line"><span>Share of ${r.tip && r.sharedTotal ? 'service, discounts &amp; tip' : r.tip ? 'tip' : 'service &amp; discounts'}</span><span>${fmt(d.extra)}</span></li>`
        : '';
      const body = lines || extra ? `<ul class="pbreak">${lines}${extra}</ul>` : '<ul class="pbreak"><li><span>Nothing pecked at yet</span></li></ul>';
      return `<li><details class="ptotal" data-pid="${p.id}" style="--c:${p.color}"${openPeople.has(p.id) ? ' open' : ''}>
        <summary>
          <span class="duck-avatar" style="--c:${p.color}">${duckSVG({ color: p.color, acc: accFor(p) })}</span>
          <span class="pname">${esc(p.name)}</span>
          <span class="pamount" data-pid="${p.id}">${fmt(shownTotals[p.id] ?? 0)}</span>
          ${ICONS.chevron}
        </summary>
        ${body}
      </details></li>`;
    }).join('');

    state.people.forEach(p => {
      const el = list.querySelector(`.pamount[data-pid="${p.id}"]`);
      countUp(el, shownTotals[p.id] ?? 0, r.per[p.id].total);
      shownTotals[p.id] = r.per[p.id].total;
    });

    // Bread on the bill? The ducks notice.
    const hasBread = state.items.some(isBread);
    document.body.classList.toggle('has-bread', hasBread);
    if (hadBread === false && hasBread) {
      toast('The ducks have spotted bread 👀', { type: 'info', detail: 'Everyone suddenly looks very interested.' });
      Sound.quack(1.2); Sound.quack(1.35, 0.15);
    }
    hadBread = hasBread;

    // Celebrate the moment everything balances (not on page load)
    if (wasBalanced === false && r.balanced) duckParade();
    wasBalanced = r.balanced;
  }

  function countUp(el, from, to) {
    if (from === to || reducedMotion()) { el.textContent = fmt(to); return; }
    const dur = 500;
    const t0 = performance.now();
    const tick = now => {
      const t = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - t, 3);
      el.textContent = fmt(Math.round(from + (to - from) * e));
      if (t < 1 && el.isConnected) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  function render() {
    renderPeople();
    renderItems();
    renderSummary();
  }

  function commit(...parts) {
    save();
    if (parts.includes('people')) renderPeople();
    if (parts.includes('items')) renderItems();
    renderSummary();
  }

  /* ---------- duck parade ---------- */
  function duckParade() {
    Sound.chorus(state.people.length);
    if (reducedMotion()) {
      toast('All your ducks in a row! 🦆', { type: 'ok', duration: 3500 });
      return;
    }
    const old = document.querySelector('.parade');
    if (old) old.remove();
    const host = document.createElement('div');
    host.className = 'parade';
    host.setAttribute('aria-hidden', 'true');
    host.innerHTML = `<div class="parade-banner">All your ducks in a row! 🦆</div>
      <div class="parade-line">${state.people.map((p, i) => `<div class="parade-duck" style="--d:${i}">
        ${duckSVG({ color: p.color, acc: accFor(p), label: initials(p.name) })}<span>${esc(p.name)}</span></div>`).join('')}</div>`;
    document.body.appendChild(host);
    setTimeout(() => host.remove(), 6300);
  }

  /* ---------- toasts ---------- */
  function toast(msg, { type = 'ok', detail = '', action = null, duration = 2600 } = {}) {
    const icon = { ok: ICONS.checkCircle, warn: ICONS.alert, err: ICONS.alert, info: ICONS.info }[type] || ICONS.info;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = `<span class="t-icon">${icon}</span><span class="t-body">${esc(msg)}${detail ? `<span class="t-detail">${esc(detail)}</span>` : ''}</span>`;
    if (action) {
      const b = document.createElement('button');
      b.className = 't-action';
      b.type = 'button';
      b.textContent = action.label;
      b.addEventListener('click', () => { action.onClick(); dismiss(); });
      el.appendChild(b);
    }
    const host = $('#toasts');
    host.appendChild(el);
    while (host.children.length > 3) host.firstElementChild.remove();
    let timer = setTimeout(dismiss, duration);
    el.addEventListener('mouseenter', () => clearTimeout(timer));
    el.addEventListener('mouseleave', () => { timer = setTimeout(dismiss, 1200); });
    function dismiss() {
      clearTimeout(timer);
      if (!el.isConnected) return;
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 260);
    }
  }

  /* ---------- clipboard ---------- */
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* fall through */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  /* ---------- actions ---------- */
  function addPerson(name) {
    name = name.trim();
    if (!name) return;
    const p = { id: uid(), name, color: nextColor(), acc: ACCESSORIES[state.people.length % ACCESSORIES.length] };
    state.people.push(p);
    commit('people', 'items');
    Sound.quack(1 + Math.random() * 0.2);
    if (SAILOR_RE.test(name)) toast(`${name} came dressed for the occasion ⚓`, { type: 'info' });
  }

  function cycleHat(id) {
    const p = personById(id);
    if (!p) return;
    if (SAILOR_RE.test(p.name)) {
      toast('Some ducks never take off the sailor hat ⚓', { type: 'info' });
      Sound.quack(0.9);
      hatPopId = id;
      renderPeople();
      return;
    }
    const i = ACCESSORIES.indexOf(p.acc);
    p.acc = ACCESSORIES[(i + 1) % ACCESSORIES.length];
    hatPopId = id;
    Sound.quack(1.1 + Math.random() * 0.2);
    commit('people', 'items');
  }

  function removePerson(id) {
    const idx = state.people.findIndex(p => p.id === id);
    if (idx === -1) return;
    const snapshot = JSON.stringify(state);
    const [p] = state.people.splice(idx, 1);
    state.items.forEach(it => { it.assignees = it.assignees.filter(a => a !== id); });
    delete shownTotals[id];
    openPeople.delete(id);
    commit('people', 'items');
    Sound.squeak();
    toast(`${p.name} waddled off`, { type: 'info', action: { label: 'Undo', onClick: () => restore(snapshot) } });
  }

  function clearPeople() {
    if (!state.people.length) return;
    const snapshot = JSON.stringify(state);
    const n = state.people.length;
    state.people = [];
    state.items.forEach(it => { it.assignees = []; });
    Object.keys(shownTotals).forEach(k => delete shownTotals[k]);
    openPeople.clear();
    commit('people', 'items');
    Sound.squeak(); Sound.squeak(0.12);
    toast(`Flock scattered (${n} ${n === 1 ? 'duck' : 'ducks'})`, { type: 'info', duration: 5000, action: { label: 'Undo', onClick: () => restore(snapshot) } });
  }

  function restore(snapshot) {
    state = normalise(JSON.parse(snapshot));
    commit('people', 'items');
  }

  function importCSV(text) {
    const { rows, skipped } = Core.parseCSV(text);
    if (!rows.length) {
      toast('No rows found', { type: 'err', detail: 'Expected the header Quantity,item_name,cost followed by one row per line.', duration: 4500 });
      return false;
    }
    const mode = document.querySelector('input[name="import-mode"]:checked').value;
    const newItems = rows.map(r => ({
      id: uid(),
      qty: r.qty,
      name: r.name,
      cost: r.cost,
      shared: Core.isBillWide(r.name, r.cost),
      assignees: [],
    }));
    const snapshot = JSON.stringify(state);
    state.items = mode === 'append' ? state.items.concat(newItems) : newItems;
    commit('items');
    Sound.quack(1.15);

    const sum = rows.reduce((a, r) => a + r.cost, 0);
    const msg = `${rows.length} item${rows.length === 1 ? '' : 's'} paddled in · ${fmt(sum)}`;
    if (skipped.length) {
      const shown = skipped.slice(0, 3).map(s => `• ${s.length > 90 ? s.slice(0, 87) + '…' : s}`).join('\n');
      toast(msg, {
        type: 'warn',
        detail: `Skipped ${skipped.length} line${skipped.length === 1 ? '' : 's'} (check for AI notes about mismatches):\n${shown}${skipped.length > 3 ? '\n…' : ''}`,
        duration: 8000,
        action: { label: 'Undo', onClick: () => restore(snapshot) },
      });
    } else {
      toast(msg, { action: { label: 'Undo', onClick: () => restore(snapshot) } });
    }
    return true;
  }

  function splitUnits(it) {
    const parts = Core.splitEven(it.cost, it.qty);
    const idx = state.items.indexOf(it);
    const units = parts.map(c => ({ id: uid(), qty: 1, name: it.name, cost: c, shared: false, assignees: [] }));
    state.items.splice(idx, 1, ...units);
    commit('items');
    Sound.quack(1.3);
  }

  function deleteItem(id, li) {
    const idx = state.items.findIndex(i => i.id === id);
    if (idx === -1) return;
    const snapshot = JSON.stringify(state);
    Sound.squeak();
    const finish = () => {
      const [it] = state.items.splice(idx, 1);
      commit('items');
      toast(`Ducked out: ${it.name}`, { type: 'info', action: { label: 'Undo', onClick: () => restore(snapshot) } });
    };
    if (li && !reducedMotion()) {
      li.classList.add('leaving-row');
      setTimeout(finish, 200);
    } else {
      finish();
    }
  }

  /** Plain-text summary for the group chat. Always in real pounds. */
  function summaryText() {
    const r = Core.compute(state);
    const out = [`🦆 Split the Bill: ${fmtGBP(r.grand)} total`];
    const extrasBits = [];
    if (r.sharedTotal) extrasBits.push(`${fmtGBP(r.sharedTotal)} service/discounts`);
    if (r.tip) extrasBits.push(`${fmtGBP(r.tip)} tip (${+r.tipPct.toFixed(2)}%)`);
    if (extrasBits.length) out.push(`Includes ${extrasBits.join(' + ')}, shared in proportion to spend`);
    out.push('');
    for (const p of state.people) {
      const d = r.per[p.id];
      out.push(`${p.name}: ${fmtGBP(d.total)}`);
      for (const l of d.lines) {
        out.push(`   • ${l.qty !== 1 ? fmtQty(l.qty) + '× ' : ''}${l.name}${l.n > 1 ? ` (${fraction(l.n)})` : ''}: ${fmtGBP(l.amount)}`);
      }
      if (d.extra) out.push(`   • Extras share: ${fmtGBP(d.extra)}`);
    }
    out.push('');
    out.push(r.balanced ? '✅ All ducks in a row' : `⚠️ ${fmtGBP(r.unassigned)} still needs a home`);
    return out.join('\n');
  }

  /* ---------- wiring ---------- */
  // Static duck drawings
  $('#logo-duck').innerHTML = sideDuckSVG({ receipt: true });
  $('#pond-duck').innerHTML = sideDuckSVG({});
  $('#grand-duck').innerHTML = duckSVG({ color: '#fcd34d' });
  $('#duck-awake').innerHTML = duckSVG({ color: '#fcd34d', tight: true });
  $('#duck-asleep').innerHTML = SLEEPY_DUCK;

  // Theme
  function setTheme(t, persist) {
    document.documentElement.dataset.theme = t;
    document.querySelector('meta[name="theme-color"]').setAttribute('content', t === 'dark' ? '#07111f' : '#fdf8ec');
    $('#theme-toggle').setAttribute('aria-label', t === 'dark' ? 'Wake the duck (light mode)' : 'Put the duck to bed (dark mode)');
    $('#theme-toggle').title = t === 'dark' ? 'Wake the duck' : 'Put the duck to bed';
    if (persist) { try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* ignore */ } }
  }
  setTheme(document.documentElement.dataset.theme || 'light', false);
  $('#theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    setTheme(next, true);
    if (next === 'light') Sound.quack(1.2);
  });
  const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
  if (darkMq.addEventListener) {
    darkMq.addEventListener('change', e => {
      let saved = null;
      try { saved = localStorage.getItem(THEME_KEY); } catch (err) { /* ignore */ }
      if (!saved) setTheme(e.matches ? 'dark' : 'light', false);
    });
  }

  // Sound
  const soundBtn = $('#sound-toggle');
  function syncSoundBtn() {
    soundBtn.setAttribute('aria-pressed', String(Sound.on));
    soundBtn.setAttribute('aria-label', Sound.on ? 'Turn quacks off' : 'Turn quacks on');
    soundBtn.title = Sound.on ? 'Quacks on' : 'Quacks off';
  }
  syncSoundBtn();
  soundBtn.addEventListener('click', () => {
    Sound.set(!Sound.on);
    syncSoundBtn();
    if (Sound.on) {
      Sound.quack(1); Sound.quack(1.15, 0.18);
      toast('Quacks on 🔊', { type: 'info' });
    } else {
      toast('Quacks off. A silent pond.', { type: 'info' });
    }
  });

  // Logo: tap five times
  let logoTaps = 0;
  let logoTimer = null;
  $('#logo').addEventListener('click', () => {
    logoTaps++;
    clearTimeout(logoTimer);
    logoTimer = setTimeout(() => { logoTaps = 0; }, 1500);
    if (logoTaps < 5) return;
    logoTaps = 0;
    const mark = $('#logo');
    if (mark.classList.contains('flying')) return;
    restartAnim($('#quack-bubble'), 'show');
    Sound.quack(1.1); Sound.quack(1.25, 0.22);
    if (!reducedMotion()) {
      mark.classList.add('flying');
      setTimeout(() => mark.classList.remove('flying'), 2500);
    }
  });

  // People
  $('#add-person-form').addEventListener('submit', e => {
    e.preventDefault();
    const input = $('#person-name');
    if (!input.value.trim()) { input.focus(); return; }
    addPerson(input.value);
    input.value = '';
    input.focus();
  });
  $('#people-list').addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('.person').dataset.id;
    if (btn.dataset.act === 'remove-person') removePerson(id);
    else if (btn.dataset.act === 'hat') cycleHat(id);
  });
  $('#clear-people').addEventListener('click', clearPeople);

  // Unassigned warnings jump to the item
  $('#unassigned-badge').addEventListener('click', jumpToUnassigned);
  $('#check').addEventListener('click', e => { if (e.target.closest('[data-jump]')) jumpToUnassigned(); });

  // Toolbar
  const copyBtn = $('#copy-prompt');
  let copyTimer;
  copyBtn.addEventListener('click', async () => {
    const ok = await copyText(PROMPT);
    if (ok) {
      copyBtn.classList.add('copied');
      copyBtn.querySelector('.label').textContent = 'Copied!';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.classList.remove('copied');
        copyBtn.querySelector('.label').textContent = 'Copy AI prompt';
      }, 2200);
      Sound.quack(1.1);
      toast('Prompt copied! Feed it to your AI with a photo of the receipt');
    } else {
      toast("Couldn't copy to the clipboard", { type: 'err', detail: PROMPT, duration: 9000 });
    }
  });

  function setPanel(btn, panel, open) {
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  }
  const importBtn = $('#toggle-import');
  const importPanel = $('#import-panel');
  const addBtn = $('#toggle-add-item');
  const addForm = $('#add-item-form');

  importBtn.addEventListener('click', () => {
    const open = importPanel.hidden;
    setPanel(importBtn, importPanel, open);
    if (open) { setPanel(addBtn, addForm, false); $('#csv-input').focus(); }
  });
  addBtn.addEventListener('click', () => {
    const open = addForm.hidden;
    setPanel(addBtn, addForm, open);
    if (open) { setPanel(importBtn, importPanel, false); $('#new-name').focus(); }
  });

  // Import
  $('#do-import').addEventListener('click', () => {
    const ta = $('#csv-input');
    if (!ta.value.trim()) { ta.focus(); toast('Paste some CSV first', { type: 'info' }); return; }
    if (importCSV(ta.value)) {
      ta.value = '';
      setPanel(importBtn, importPanel, false);
    }
  });
  $('#csv-input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('#do-import').click(); }
  });

  function readFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      $('#csv-input').value = String(reader.result);
      setPanel(importBtn, importPanel, true);
      $('#do-import').click();
    };
    reader.onerror = () => toast("Couldn't read that file", { type: 'err' });
    reader.readAsText(file);
  }
  $('#csv-file').addEventListener('change', e => { readFile(e.target.files[0]); e.target.value = ''; });

  // Drag & drop anywhere on the page opens the import panel
  const dz = $('#dropzone');
  let dragDepth = 0;
  const hasFiles = e => Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes('Files');
  document.addEventListener('dragenter', e => {
    if (!hasFiles(e)) return;
    dragDepth++;
    setPanel(importBtn, importPanel, true);
    setPanel(addBtn, addForm, false);
    dz.classList.add('dragover');
  });
  document.addEventListener('dragleave', e => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dz.classList.remove('dragover');
  });
  document.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    dz.classList.remove('dragover');
    readFile(e.dataTransfer.files[0]);
  });

  // Manual add
  addForm.addEventListener('submit', e => {
    e.preventDefault();
    const name = $('#new-name').value.trim();
    const cost = Core.parseMoney($('#new-cost').value);
    let qty = parseFloat($('#new-qty').value);
    if (!isFinite(qty) || qty <= 0) qty = 1;
    if (!name) { $('#new-name').focus(); return; }
    if (!isFinite(cost)) { $('#new-cost').focus(); toast('Enter a price like 12.50', { type: 'err' }); return; }
    state.items.push({ id: uid(), qty, name, cost, shared: Core.isBillWide(name, cost), assignees: [] });
    commit('items');
    Sound.quack(1.1);
    $('#new-name').value = '';
    $('#new-cost').value = '';
    $('#new-qty').value = '1';
    $('#new-name').focus();
  });

  // Item list: clicks
  const itemsList = $('#items-list');
  itemsList.addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const li = btn.closest('.item');
    const it = itemById(li.dataset.id);
    if (!it) return;
    switch (btn.dataset.act) {
      case 'toggle': {
        const pid = btn.dataset.pid;
        const adding = !it.assignees.includes(pid);
        it.assignees = adding ? it.assignees.concat(pid) : it.assignees.filter(a => a !== pid);
        popKey = `${it.id}:${pid}`;
        Sound.quack(adding ? 0.95 + Math.random() * 0.25 : 0.8);
        save(); refreshItemRow(it.id, { keepInputs: true }); renderSummary();
        break;
      }
      case 'all': {
        const all = state.people.every(p => it.assignees.includes(p.id));
        it.assignees = all ? [] : state.people.map(p => p.id);
        popKey = `${it.id}:all`;
        if (!all) Sound.chorus(Math.min(state.people.length, 3)); else Sound.quack(0.8);
        save(); refreshItemRow(it.id, { keepInputs: true }); renderSummary();
        break;
      }
      case 'shared':
        it.shared = !it.shared;
        save(); refreshItemRow(it.id, { keepInputs: true }); renderSummary();
        break;
      case 'split':
        splitUnits(it);
        break;
      case 'delete':
        deleteItem(it.id, li);
        break;
    }
  });

  // Item list: inline edits (commit on change, i.e. blur or Enter)
  itemsList.addEventListener('change', e => {
    const input = e.target.closest('[data-field]');
    if (!input) return;
    const it = itemById(input.closest('.item').dataset.id);
    if (!it) return;
    const field = input.dataset.field;
    if (field === 'name') {
      const v = input.value.trim();
      if (v) it.name = v;
      input.value = it.name;
    } else if (field === 'cost') {
      const v = Core.parseMoney(input.value);
      if (isFinite(v)) it.cost = v;
      else toast('Enter a price like 12.50', { type: 'err' });
      input.value = (it.cost / 100).toFixed(2);
    } else if (field === 'qty') {
      const v = parseFloat(input.value);
      if (isFinite(v) && v > 0) it.qty = v;
      input.value = fmtQty(it.qty);
    }
    save();
    refreshItemRow(it.id, { keepInputs: true });
    renderSummary();
  });
  itemsList.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.matches('[data-field]')) e.target.blur();
  });

  // Tip
  $('#tip-pills').addEventListener('click', e => {
    const b = e.target.closest('[data-tip]');
    if (!b) return;
    state.tipPct = parseFloat(b.dataset.tip);
    $('#tip-custom').value = '';
    commit();
  });
  $('#tip-custom').addEventListener('input', e => {
    const v = parseFloat(e.target.value.replace('%', ''));
    state.tipPct = isFinite(v) && v >= 0 ? Math.min(v, 100) : 0;
    commit();
  });

  // Duck bucks
  $('#duck-bucks').addEventListener('click', () => {
    state.duckBucks = !state.duckBucks;
    commit('items');
    if (state.duckBucks) {
      Sound.quack(1.3);
      toast('Converted at the official breadcrumb rate', { type: 'info', detail: 'Ɖ2 = £1. Copy summary still uses real pounds.' });
    }
  });

  // Summary
  $('#person-totals').addEventListener('toggle', e => {
    const d = e.target;
    if (!d.matches || !d.matches('details')) return;
    if (d.open) openPeople.add(d.dataset.pid); else openPeople.delete(d.dataset.pid);
  }, true);

  $('#copy-summary').addEventListener('click', async () => {
    if (!state.people.length || !state.items.length) {
      toast('Add some ducks and items first', { type: 'info' });
      return;
    }
    const ok = await copyText(summaryText());
    if (ok) Sound.quack(1.05);
    toast(ok ? 'Summary copied. Quack it into the group chat 🦆' : "Couldn't copy to the clipboard", { type: ok ? 'ok' : 'err' });
  });

  // New bill
  $('#new-bill').addEventListener('click', () => {
    if (!state.items.length && !state.tipPct) { toast("The pond's already empty", { type: 'info' }); return; }
    if (!confirm('Start a new bill? Items and tip are cleared; the flock stays.')) return;
    const snapshot = JSON.stringify(state);
    state.items = [];
    state.tipPct = 0;
    state.people.forEach(p => { shownTotals[p.id] = 0; });
    commit('items');
    setPanel(importBtn, importPanel, false);
    toast('Fresh pond! New bill started', { type: 'info', action: { label: 'Undo', onClick: () => restore(snapshot) } });
  });

  /* ---------- go ---------- */
  render();
})();
