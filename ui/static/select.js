// select.js -- picking many things on a free page at once (docs/free-layout.md).
//
// One of nav's page scripts (classic, shared globals; see widgets.js). Loads
// after free.js and shapes.js, before main.js.
//
// While arranging a free dashboard, a drag on an empty part of the page draws
// a box; every tile, widget, group and shape it touches is selected (Shift or
// Ctrl/Cmd adds to what is selected; a click on empty page clears it). Then:
//   drag any selected thing   moves them all, keeping their places relative
//                             to each other (a fixed frame still carries what
//                             sits in it); refused, like any move, where
//                             something would overlap what may not be under it
//   Remove (or Delete)        takes them off the page: tiles and widgets go
//                             back to the panel, groups and shapes are deleted
// The selection is kept across redraws while arranging and dropped after it.
'use strict';

var FREE_SEL = new Set();          // 'app:<slug>' | 'w:<id>' | 'g:<id>'

function selKeys() { return Array.from(FREE_SEL); }

/** Wire a free grid for selecting: the box, the marks, the bar. */
function freeSelectable(ul) {
  if (!arranging()) { FREE_SEL.clear(); selBar(); return; }
  // Forget what is no longer on the page.
  var here = {};
  Array.prototype.forEach.call(ul.children, function (li) { if (li.dataset.key) { here[li.dataset.key] = li; } });
  FREE_SEL.forEach(function (k) { if (!here[k]) { FREE_SEL.delete(k); } });
  Object.keys(here).forEach(function (k) { here[k].classList.toggle('sel', FREE_SEL.has(k)); });
  selBar();
  ul.addEventListener('pointerdown', function (ev) {
    if (ev.button !== 0) { return; }
    // Only on empty page: the grid itself, or a fixed frame's body (it lets
    // the pointer through to the grid).
    var li = ev.target.closest ? ev.target.closest('li') : null;
    if (ev.target !== ul && !(li && li.parentNode === ul && li.classList.contains('fg-static') && ev.target === li)) { return; }
    var sx = ev.clientX, sy = ev.clientY, add = ev.shiftKey || ev.metaKey || ev.ctrlKey;
    var box = null, moved = false;
    function move(e) {
      var w = e.clientX - sx, h = e.clientY - sy;
      if (!moved && Math.abs(w) < 5 && Math.abs(h) < 5) { return; }
      if (!moved) { moved = true; box = document.createElement('div'); box.className = 'sel-box'; document.body.appendChild(box); }
      box.style.left = Math.min(sx, e.clientX) + 'px';
      box.style.top = Math.min(sy, e.clientY) + 'px';
      box.style.width = Math.abs(w) + 'px';
      box.style.height = Math.abs(h) + 'px';
    }
    function up(e) {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (box) { box.remove(); }
      if (!add) { FREE_SEL.clear(); }
      if (moved) {
        var r = { l: Math.min(sx, e.clientX), t: Math.min(sy, e.clientY), r: Math.max(sx, e.clientX), b: Math.max(sy, e.clientY) };
        Array.prototype.forEach.call(ul.children, function (c) {
          if (!c.dataset.key || c.classList.contains('free-ghost')) { return; }
          var b = c.getBoundingClientRect();
          if (b.right >= r.l && b.left <= r.r && b.bottom >= r.t && b.top <= r.b) { FREE_SEL.add(c.dataset.key); }
        });
      }
      Array.prototype.forEach.call(ul.children, function (c) { if (c.dataset.key) { c.classList.toggle('sel', FREE_SEL.has(c.dataset.key)); } });
      selBar();
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

/** Where a key's thing is now: {x, y, w, h, what}, what as freeFits has it. */
function selRect(key) {
  if (key.indexOf('g:') === 0) {
    var g = freeGroup(key.slice(2));
    return g ? { x: g.x, y: g.y, w: g.w, h: g.kind === 'shape' || g.kind === 'text' ? g.h : groupHeight(g), what: g.kind, g: g } : null;
  }
  var it = freeItems().filter(function (x) { return x.key === key; })[0];
  if (!it) { return null; }
  var r = itemRect(it);
  return { x: r.x, y: r.y, w: r.w, h: r.h, what: 'item', it: it };
}

/** Everything a move of the selection carries: the selection, plus what sits
 *  inside a selected fixed frame. */
function selMoving() {
  var keys = {};
  FREE_SEL.forEach(function (k) { keys[k] = 1; });
  FREE_SEL.forEach(function (k) {
    var r = selRect(k);
    if (!r || r.what !== 'static') { return; }
    freeItems().forEach(function (it) {
      var ir = itemRect(it);
      if (ir.x >= r.x && ir.y >= r.y && ir.x + ir.w <= r.x + r.w && ir.y + ir.h <= r.y + r.h) { keys[it.key] = 1; }
    });
    freeGroups().forEach(function (t) {
      if (t.kind === 'text' && t.x >= r.x && t.y >= r.y && t.x + t.w <= r.x + r.w && t.y + t.h <= r.y + r.h) { keys['g:' + t.id] = 1; }
    });
  });
  return Object.keys(keys);
}

/** A move of the selection by (dx, dy): its new rects, and whether they fit
 *  among everything that stays put (freeFits' rules). */
function selPlan(dx, dy) {
  var moving = selMoving(), set = {};
  moving.forEach(function (k) { set[k] = 1; });
  var still = freeItems().filter(function (it) { return !set[it.key]; });
  var stillGroups = freeGroups().filter(function (g) { return g.kind !== 'shape' && !set['g:' + g.id]; });
  var moves = [], ok = true;
  moving.forEach(function (k) {
    var r = selRect(k);
    if (!r) { return; }
    var n = { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h };
    moves.push({ key: k, r: r, n: n });
    if (n.x < 0 || n.y < 0 || n.x + n.w > FREE_COLS) { ok = false; return; }
    if (r.what === 'shape') { return; }
    var hitItem = still.some(function (it) { return overlaps(n, itemRect(it)); });
    var hitGroup = function (kinds) {
      return stillGroups.some(function (g) { return kinds.indexOf(g.kind) >= 0 && overlaps(n, groupRect(g)); });
    };
    // freeFits' rules: a text block is placed like a tile.
    if ((r.what === 'item' || r.what === 'text') && (hitItem || hitGroup(['dynamic', 'text']))) { ok = false; }
    if (r.what === 'static' && hitGroup(['static', 'dynamic'])) { ok = false; }
    if (r.what === 'dynamic' && (hitItem || hitGroup(['static', 'dynamic', 'text']))) { ok = false; }
  });
  return { ok: ok, moves: moves };
}

/** free.js's drop target asks: is this drag a move of the selection? Then
 *  the answer is whether the whole selection fits there. */
function selCheck(t, rect) {
  if (!t || FREE_SEL.size < 2 || !FREE_SEL.has(t.key)) { return null; }
  var r = selRect(t.key);
  return r ? selPlan(rect.x - r.x, rect.y - r.y) : null;
}

/** The drop: move the whole selection, or nothing. True when it handled it. */
function selMove(t, rect) {
  var plan = selCheck(t, rect);
  if (!plan) { return false; }
  if (!plan.ok) { return true; }                    // refused: nothing moves
  var writes = [], groupsMoved = false;
  plan.moves.forEach(function (m) {
    if (m.r.g) { m.r.g.x = m.n.x; m.r.g.y = m.n.y; groupsMoved = true; }
    else { writes.push(leaveGroup(m.key, m.n.x, m.n.y)); }
  });
  render();
  Promise.all(writes).then(function () { return groupsMoved ? saveFreeGroups() : null; })
    .catch(function (e) { alert('Moving them failed: ' + e.message); refresh(); });
  return true;
}

/** Take the selection off the page. */
function selRemove() {
  var keys = selKeys();
  if (!keys.length) { return; }
  if (!confirm('Take ' + keys.length + ' thing' + (keys.length === 1 ? '' : 's') + ' off this page? ' +
               'Tiles and widgets go back to the widgets panel; groups and shapes are deleted.')) { return; }
  var writes = [], drop = {}, widgets = false;
  keys.forEach(function (k) {
    if (k.indexOf('app:') === 0) { writes.push(leaveGroup(k, null, null)); }
    else if (k.indexOf('w:') === 0) {
      var p = WIDGETS.placements.filter(function (x) { return 'w:' + x.id === k; })[0];
      if (p) { writes.push(dropPlacement(p.id)); widgets = true; }
    }
    else {
      var g = freeGroup(k.slice(2));
      if (!g) { return; }
      if (g.kind === 'dynamic') {
        var m = groupMembers(g);
        m[0].forEach(function (a) { writes.push(leaveGroup('app:' + a.slug, null, null)); });
        m[1].forEach(function (p) { writes.push(dropPlacement(p.id)); widgets = true; });
      }
      drop[g.id] = 1;
    }
  });
  var groups = Object.keys(drop).length;
  if (groups) { LAYOUT.free_groups = freeGroups().filter(function (g) { return !drop[g.id]; }); }
  FREE_SEL.clear();
  render();
  Promise.all(writes).then(function () { return groups ? saveFreeGroups() : null; })
    .then(function () { return widgets ? reloadWidgets() : null; })
    .catch(function (e) { alert('Removing them failed: ' + e.message); refresh(); });
}

/** The bar while something is selected: how many, Remove, Clear. */
function selBar() {
  var bar = document.getElementById('sel-bar');
  if (!FREE_SEL.size || !arranging() || !freeMode()) { if (bar) { bar.remove(); } return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'sel-bar';
    bar.className = 'sel-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Selected');
    document.body.appendChild(bar);
  }
  bar.innerHTML = '';
  var n = document.createElement('strong');
  n.textContent = FREE_SEL.size + ' selected';
  bar.appendChild(n);
  var hint = document.createElement('span');
  hint.className = 'sel-hint';
  hint.textContent = 'Drag one to move them all';
  bar.appendChild(hint);
  var rm = document.createElement('button');
  rm.type = 'button';
  rm.id = 'sel-remove';
  rm.textContent = 'Remove from page';
  rm.title = 'Tiles and widgets go back to the widgets panel; groups and shapes are deleted (Delete key)';
  rm.addEventListener('click', selRemove);
  bar.appendChild(rm);
  var cl = document.createElement('button');
  cl.type = 'button';
  cl.textContent = 'Clear';
  cl.title = 'Select nothing (Escape)';
  cl.addEventListener('click', function () { FREE_SEL.clear(); render(); });
  bar.appendChild(cl);
}

document.addEventListener('keydown', function (ev) {
  if (!FREE_SEL.size || !arranging() || !freeMode()) { return; }
  var t = ev.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) { return; }
  if (ev.key === 'Escape') { FREE_SEL.clear(); render(); }
  else if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); selRemove(); }
});
