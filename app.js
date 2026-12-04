/* Bill Split: plain JS, no dependencies.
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
  const COLORS = ['#7c3aed', '#0891b2', '#db2777', '#d97706', '#059669', '#2563eb', '#dc2626', '#65a30d', '#9333ea', '#0d9488'];

  const ICONS = {
    x: '<svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
    scissors: '<svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.12 15.88M14.47 14.48L20 20M8.12 8.12L12 12"/></svg>',
    spread: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
    checkCircle: '<svg viewBox="0 0 24 24"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>',
    alert: '<svg viewBox="0 0 24 24"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>',
    info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>',
    chevron: '<svg class="chev" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  };

  /* ---------- helpers ---------- */
  const $ = sel => document.querySelector(sel);
  const gbp = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
  const fmt = p => gbp.format(p / 100);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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

  /* ---------- state ---------- */
  const defaultState = () => ({ people: [], items: [], tipPct: 0 });

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (s && Array.isArray(s.people) && Array.isArray(s.items)) {
        return {
          ...defaultState(),
          ...s,
          items: s.items.map(it => ({ qty: 1, shared: false, assignees: [], ...it })),
        };
      }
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
  let popKey = null;               // "itemId:personId" chip to pop on next render
  const openPeople = new Set();    // expanded person breakdowns
  const shownTotals = {};          // last displayed total per person (for count-up)
  let wasBalanced = null;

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
        <span class="avatar">${esc(initials(p.name))}</span>
        <span class="person-name">${esc(p.name)}</span>
        <button class="icon-btn" type="button" data-act="remove-person" aria-label="Remove ${esc(p.name)}">${ICONS.x}</button>
      </li>`;
    }).join('');
    const badge = $('#people-count');
    badge.hidden = state.people.length === 0;
    badge.textContent = `${state.people.length} ${state.people.length === 1 ? 'person' : 'people'}`;
    $('#clear-people').hidden = state.people.length === 0;
  }

  /* ---------- items ---------- */
  function chipsHTML(it) {
    if (it.shared) {
      return `<span class="shared-note">${ICONS.spread} Shared by everyone, split by spend</span>`;
    }
    if (!state.people.length) {
      return '<span class="muted-note">Add people above to assign this</span>';
    }
    const valid = it.assignees.filter(personById);
    const allOn = valid.length === state.people.length;
    const chips = state.people.map(p => {
      const on = it.assignees.includes(p.id);
      const pop = popKey === `${it.id}:${p.id}` ? ' pop' : '';
      return `<button type="button" class="chip${pop}" data-act="toggle" data-pid="${p.id}" aria-pressed="${on}" style="--c:${p.color}">
        <span class="chip-dot">${esc(initials(p.name))}</span>${esc(p.name)}</button>`;
    }).join('');
    const all = state.people.length > 1
      ? `<button type="button" class="chip chip-all${popKey === `${it.id}:all` ? ' pop' : ''}" data-act="all" aria-pressed="${allOn}">Everyone</button>`
      : '';
    const each = valid.length > 1
      ? `<span class="per-head">${fmt(Core.splitEven(it.cost, valid.length)[0])} each</span>`
      : '';
    return chips + all + each;
  }

  function actionsHTML(it) {
    const canSplit = !it.shared && Number.isInteger(it.qty) && it.qty > 1 && it.qty <= 50;
    return `${canSplit ? `<button type="button" class="icon-btn" data-act="split" title="Split into ${it.qty} separate items" aria-label="Split into ${it.qty} separate items">${ICONS.scissors}</button>` : ''}
      <button type="button" class="icon-btn" data-act="shared" aria-pressed="${it.shared}" title="Bill-wide (service, discount…): spread across everyone by spend" aria-label="Bill-wide charge">${ICONS.spread}</button>
      <button type="button" class="icon-btn danger" data-act="delete" title="Delete" aria-label="Delete ${esc(it.name)}">${ICONS.trash}</button>`;
  }

  function itemClass(it) {
    const unassigned = !it.shared && !it.assignees.some(personById);
    return `item${unassigned ? ' unassigned' : ''}${it.shared ? ' is-shared' : ''}`;
  }

  function itemHTML(it, ctr) {
    const ei = enterIndex(it.id, ctr);
    return `<li class="${itemClass(it)}${ei >= 0 ? ' enter' : ''}" data-id="${it.id}" style="--i:${Math.max(ei, 0)}">
      <div class="item-main">
        <label class="qty-wrap"><input data-field="qty" type="number" min="0" step="any" value="${fmtQty(it.qty)}" aria-label="Quantity"><span>×</span></label>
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
    badge.textContent = `${n} unassigned ↓`;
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
    void li.offsetWidth; // restart the animation
    li.classList.add('flash');
    li.addEventListener('animationend', () => li.classList.remove('flash'), { once: true });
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

  function renderSummary() {
    const r = Core.compute(state);
    lastResult = r;

    $('#sum-items').textContent = fmt(r.itemsTotal);
    $('#sum-extras-row').hidden = r.sharedTotal === 0;
    $('#sum-extras').textContent = fmt(r.sharedTotal);
    $('#sum-tip-row').hidden = r.tip === 0;
    $('#sum-tip-label').textContent = `Tip (${+r.tipPct.toFixed(2)}%)`;
    $('#sum-tip').textContent = fmt(r.tip);
    $('#sum-grand').textContent = fmt(r.grand);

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

    // Check line
    const check = $('#check');
    if (!state.items.length) {
      check.className = 'check';
      check.innerHTML = '';
    } else if (!state.people.length) {
      check.className = 'check warn';
      check.innerHTML = `${ICONS.info}<span>Add people to start splitting</span>`;
    } else if (r.balanced) {
      check.className = 'check ok';
      check.innerHTML = `${ICONS.checkCircle}<span>All assigned. Totals add up to ${fmt(r.grand)}</span>`;
    } else {
      check.className = 'check warn';
      const items = `${r.unassignedCount} item${r.unassignedCount === 1 ? '' : 's'}`;
      check.innerHTML = r.unassignedCount
        ? `<button type="button" class="check-btn" data-jump>${ICONS.alert}<span>${fmt(r.unassigned)} still unassigned (${items})</span><span class="check-cta">Show${r.unassignedCount > 1 ? ' next' : ''}</span></button>`
        : `${ICONS.alert}<span>${fmt(r.unassigned)} still unassigned</span>`;
    }

    // Person cards
    const list = $('#person-totals');
    list.innerHTML = state.people.map(p => {
      const d = r.per[p.id];
      const lines = d.lines.map(l => `<li><span>${l.qty !== 1 ? `${fmtQty(l.qty)}× ` : ''}${esc(l.name)}${l.n > 1 ? ` <em>(${fraction(l.n)})</em>` : ''}</span><span>${fmt(l.amount)}</span></li>`).join('');
      const extra = d.extra !== 0
        ? `<li class="extra-line"><span>Share of ${r.tip && r.sharedTotal ? 'service, discounts &amp; tip' : r.tip ? 'tip' : 'service &amp; discounts'}</span><span>${fmt(d.extra)}</span></li>`
        : '';
      const body = lines || extra ? `<ul class="pbreak">${lines}${extra}</ul>` : '<ul class="pbreak"><li><span>Nothing assigned yet</span></li></ul>';
      return `<li><details class="ptotal" data-pid="${p.id}" style="--c:${p.color}"${openPeople.has(p.id) ? ' open' : ''}>
        <summary>
          <span class="avatar">${esc(initials(p.name))}</span>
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

    // Celebrate the moment everything balances (not on page load)
    if (wasBalanced === false && r.balanced) confetti(check);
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

  /* ---------- confetti ---------- */
  function confetti(originEl) {
    if (reducedMotion()) return;
    const canvas = $('#confetti');
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    canvas.width = innerWidth * dpr;
    canvas.height = innerHeight * dpr;
    ctx.scale(dpr, dpr);
    const rect = originEl.getBoundingClientRect();
    const ox = rect.left + rect.width / 2;
    const oy = rect.top + rect.height / 2;
    const parts = Array.from({ length: 140 }, () => {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.1;
      const v = 6 + Math.random() * 9;
      return {
        x: ox, y: oy,
        vx: Math.cos(a) * v, vy: Math.sin(a) * v,
        w: 6 + Math.random() * 6, h: 3 + Math.random() * 4,
        r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.4,
        c: COLORS[(Math.random() * COLORS.length) | 0],
      };
    });
    const t0 = performance.now();
    const frame = now => {
      const t = now - t0;
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      ctx.globalAlpha = Math.max(0, 1 - t / 1800);
      for (const p of parts) {
        p.vy += 0.32; p.vx *= 0.985; p.vy *= 0.985;
        p.x += p.vx; p.y += p.vy; p.r += p.vr;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.r);
        ctx.fillStyle = p.c;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.r * 2)) + 1);
        ctx.restore();
      }
      if (t < 1800) requestAnimationFrame(frame);
      else ctx.clearRect(0, 0, innerWidth, innerHeight);
    };
    requestAnimationFrame(frame);
  }

  /* ---------- actions ---------- */
  function addPerson(name) {
    name = name.trim();
    if (!name) return;
    state.people.push({ id: uid(), name, color: nextColor() });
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
    toast(`Removed ${p.name}`, { type: 'info', action: { label: 'Undo', onClick: () => restore(snapshot) } });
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
    toast(`Cleared ${n} ${n === 1 ? 'name' : 'names'}`, { type: 'info', duration: 5000, action: { label: 'Undo', onClick: () => restore(snapshot) } });
  }

  function restore(snapshot) {
    state = JSON.parse(snapshot);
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

    const sum = rows.reduce((a, r) => a + r.cost, 0);
    const msg = `Imported ${rows.length} row${rows.length === 1 ? '' : 's'} · ${fmt(sum)}`;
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
    const n = it.qty;
    const parts = Core.splitEven(it.cost, n);
    const idx = state.items.indexOf(it);
    const unitName = it.name;
    const units = parts.map(c => ({ id: uid(), qty: 1, name: unitName, cost: c, shared: false, assignees: [] }));
    state.items.splice(idx, 1, ...units);
    commit('items');
  }

  function deleteItem(id, li) {
    const idx = state.items.findIndex(i => i.id === id);
    if (idx === -1) return;
    const snapshot = JSON.stringify(state);
    const finish = () => {
      const [it] = state.items.splice(idx, 1);
      commit('items');
      toast(`Deleted ${it.name}`, { type: 'info', action: { label: 'Undo', onClick: () => restore(snapshot) } });
    };
    if (li && !reducedMotion()) {
      li.classList.add('leaving-row');
      setTimeout(finish, 200);
    } else {
      finish();
    }
  }

  function summaryText() {
    const r = lastResult || Core.compute(state);
    const out = [`🧾 Bill split: ${fmt(r.grand)} total`];
    const extrasBits = [];
    if (r.sharedTotal) extrasBits.push(`${fmt(r.sharedTotal)} service/discounts`);
    if (r.tip) extrasBits.push(`${fmt(r.tip)} tip (${+r.tipPct.toFixed(2)}%)`);
    if (extrasBits.length) out.push(`Includes ${extrasBits.join(' + ')}, shared in proportion to spend`);
    out.push('');
    for (const p of state.people) {
      const d = r.per[p.id];
      out.push(`${p.name}: ${fmt(d.total)}`);
      for (const l of d.lines) {
        out.push(`   • ${l.qty !== 1 ? fmtQty(l.qty) + '× ' : ''}${l.name}${l.n > 1 ? ` (${fraction(l.n)})` : ''}: ${fmt(l.amount)}`);
      }
      if (d.extra) out.push(`   • Extras share: ${fmt(d.extra)}`);
    }
    if (r.unassigned) {
      out.push('');
      out.push(`⚠️ ${fmt(r.unassigned)} still unassigned`);
    }
    return out.join('\n');
  }

  /* ---------- wiring ---------- */
  // Theme
  function setTheme(t, persist) {
    document.documentElement.dataset.theme = t;
    document.querySelector('meta[name="theme-color"]').setAttribute('content', t === 'dark' ? '#0b0a12' : '#f4f3fa');
    $('#theme-toggle').setAttribute('aria-label', t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    if (persist) { try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* ignore */ } }
  }
  setTheme(document.documentElement.dataset.theme || 'light', false);
  $('#theme-toggle').addEventListener('click', () => {
    setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true);
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', e => {
    let saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch (err) { /* ignore */ }
    if (!saved) setTheme(e.matches ? 'dark' : 'light', false);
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
    const btn = e.target.closest('[data-act="remove-person"]');
    if (btn) removePerson(btn.closest('.person').dataset.id);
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
      toast('Prompt copied. Paste it into your AI with a photo of the receipt');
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
  const hasFiles = e => Array.from(e.dataTransfer?.types || []).includes('Files');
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
        it.assignees = it.assignees.includes(pid) ? it.assignees.filter(a => a !== pid) : it.assignees.concat(pid);
        popKey = `${it.id}:${pid}`;
        save(); refreshItemRow(it.id, { keepInputs: true }); renderSummary();
        break;
      }
      case 'all': {
        const all = state.people.every(p => it.assignees.includes(p.id));
        it.assignees = all ? [] : state.people.map(p => p.id);
        popKey = `${it.id}:all`;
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

  // Summary
  $('#person-totals').addEventListener('toggle', e => {
    const d = e.target;
    if (!d.matches || !d.matches('details')) return;
    if (d.open) openPeople.add(d.dataset.pid); else openPeople.delete(d.dataset.pid);
  }, true);

  $('#copy-summary').addEventListener('click', async () => {
    if (!state.people.length || !state.items.length) {
      toast('Add people and items first', { type: 'info' });
      return;
    }
    const ok = await copyText(summaryText());
    toast(ok ? 'Summary copied, ready to paste in the group chat' : "Couldn't copy to the clipboard", { type: ok ? 'ok' : 'err' });
  });

  // New bill
  $('#new-bill').addEventListener('click', () => {
    if (!state.items.length && !state.tipPct) { toast('Already a fresh bill', { type: 'info' }); return; }
    if (!confirm('Start a new bill? Items and tip will be cleared (people are kept).')) return;
    const snapshot = JSON.stringify(state);
    state.items = [];
    state.tipPct = 0;
    state.people.forEach(p => { shownTotals[p.id] = 0; });
    commit('items');
    setPanel(importBtn, importPanel, false);
    toast('New bill started', { type: 'info', action: { label: 'Undo', onClick: () => restore(snapshot) } });
  });

  /* ---------- go ---------- */
  render();
})();
