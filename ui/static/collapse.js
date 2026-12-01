// collapse.js -- collapsible groups on a free page (docs/free-layout.md).
//
// One of nav's page scripts (classic, shared globals; see widgets.js). Loads
// after free.js, before main.js.
//
// A group (frame or growing) marked `collapsible` gets a ▾/▸ on its title.
// Collapsed, it is its title alone: a frame's contents and a growing group's
// members are hidden. Whether one is collapsed is this viewer's choice, kept
// per device (localStorage, a convenience).
//
// What was below it moves up into the room it gave back, as far as nothing is
// in the way: empty space never holds it, but something it would run into
// (in any column it covers) stops it there; what is below a thing that moved
// follows it. Only the drawing moves; no cell is saved.
// While arranging, everything is drawn open, where it is stored.
'use strict';

function foldKey() { return 'nav.fold.' + (LAYOUT && LAYOUT.id); }

function foldState() {
  try { return JSON.parse(localStorage.getItem(foldKey()) || '{}') || {}; } catch (e) { return {}; }
}

function isFolded(g) {
  return !!(g && g.collapsible && !arranging() && foldState()[g.id]);
}

function setFolded(g, on) {
  var s = foldState();
  if (on) { s[g.id] = 1; } else { delete s[g.id]; }
  try { localStorage.setItem(foldKey(), JSON.stringify(s)); } catch (e) { /* private mode: this view only */ }
  render();
}

/** How the page is drawn with its collapsed groups: {shift: key -> rows up,
 *  hidden: key -> 1, height: group id -> rows}, or null when nothing is
 *  collapsed (or while arranging). Keys as free.js has them: 'app:..',
 *  'w:..', 'g:..'. */
function foldPlan(items, groups) {
  if (arranging()) { return null; }
  var folded = groups.filter(isFolded);
  if (!folded.length) { return null; }
  var tr = titleRows();
  var inside = function (r, g) { return r.x >= g.x && r.y >= g.y && r.x + r.w <= g.x + g.w && r.y + r.h <= g.y + g.h; };
  var things = [];
  groups.forEach(function (g) {
    things.push({ key: 'g:' + g.id, x: g.x, y: g.y, w: g.w, h: g.kind === 'shape' || g.kind === 'text' ? g.h : groupHeight(g),
                  g: g, shape: g.kind === 'shape' });
  });
  items.forEach(function (it) { var r = itemRect(it); things.push({ key: it.key, x: r.x, y: r.y, w: r.w, h: r.h }); });

  var hidden = {}, owner = {};
  // Inside a fixed frame: hidden with it when it is collapsed; otherwise it
  // goes where the frame goes.
  groups.filter(function (g) { return g.kind === 'static'; }).forEach(function (f) {
    var fr = { x: f.x, y: f.y, w: f.w, h: f.h };
    things.forEach(function (t) {
      if (t.g === f || owner[t.key] || !inside(t, fr)) { return; }
      if (t.g && t.g.kind !== 'text' && t.g.kind !== 'shape') { return; }      // frames don't nest
      if (isFolded(f)) { hidden[t.key] = 1; } else { owner[t.key] = 'g:' + f.id; }
    });
  });

  var height = {}, shift = {}, placed = [];
  var order = things.filter(function (t) { return !hidden[t.key] && !owner[t.key]; })
    .sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
  order.forEach(function (t) {
    var foldedHere = t.g && isFolded(t.g);
    var h = foldedHere ? tr : t.h;
    if (foldedHere) { height[t.g.id] = tr; }
    // How far it may come up: into the room freed above it -- as much as the
    // most that anything above it (sharing a column) came up -- but in every
    // column it covers, no further than the space to what is above it there
    // now (the gap it had, plus however far that thing came up). Empty space
    // never holds it; only something it would run into does.
    var most = 0, room = Infinity;
    for (var c = t.x; c < t.x + t.w; c++) {
      var near = null;
      placed.forEach(function (a) {
        if (a.shape || c < a.x || c >= a.x + a.w || a.y + a.h0 > t.y) { return; }
        if (!near || a.y + a.h0 > near.y + near.h0) { near = a; }
      });
      if (!near) { continue; }
      var moved = near.s + near.freed;
      most = Math.max(most, moved);
      room = Math.min(room, t.y - (near.y + near.h0) + moved);
    }
    var want = most > 0 ? Math.max(0, Math.min(most, room)) : 0;
    // As far as that, without landing on anything already placed.
    var s = want;
    if (!t.shape) {
      while (s > 0 && placed.some(function (a) {
        return !a.shape && overlaps({ x: t.x, y: t.y - s, w: t.w, h: h }, { x: a.x, y: a.y - a.s, w: a.w, h: a.h });
      })) { s--; }
    }
    shift[t.key] = s;
    placed.push({ x: t.x, y: t.y, w: t.w, h: h, h0: t.h, s: s, freed: foldedHere ? t.h - tr : 0, shape: t.shape });
  });
  Object.keys(owner).forEach(function (k) { shift[k] = shift[owner[k]] || 0; });
  return { shift: shift, hidden: hidden, height: height };
}

/** The ▾ / ▸ on a collapsible group's title (and, arranging, whether it is). */
function foldButton(g, el) {
  if (arranging()) {
    var t = document.createElement('button');
    t.type = 'button';
    t.className = 'fg-btn fg-collapsible' + (g.collapsible ? ' on' : '');
    t.textContent = '⌃';
    t.setAttribute('aria-pressed', String(!!g.collapsible));
    t.title = g.collapsible ? 'Collapsible: people can fold it to its title. Click to make it always open.'
                            : 'Let people fold this group to its title (what is below moves up)';
    t.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (g.collapsible) { delete g.collapsible; } else { g.collapsible = true; }
      render();
      saveFreeGroups();
    });
    return t;
  }
  if (!g.collapsible) { return null; }
  var on = isFolded(g);
  var b = document.createElement('button');
  b.type = 'button';
  b.className = 'fg-fold';
  b.textContent = on ? '▸' : '▾';
  b.title = on ? 'Open the group' : 'Fold the group to its title';
  b.setAttribute('aria-expanded', String(!on));
  b.addEventListener('click', function (ev) { ev.stopPropagation(); setFolded(g, !on); });
  if (on) { el.classList.add('fg-folded'); }
  return b;
}
