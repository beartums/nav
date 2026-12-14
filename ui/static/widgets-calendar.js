// widgets-calendar.js -- the calendar shape: what is coming up, by week or month.
//
// One of nav's page scripts (classic, shared globals; see widgets.js). Loads
// after widgets.js (div, widgetUi, WIDGET_RENDERERS) and widgets-clock-weather.js
// (cellRoom), and registers into WIDGET_RENDERERS.
//
// Payload (api/media.py): {label, view, events, warnings}. An event has
// `at` (an instant, bucketed by the VIEWER's local day) or `date` (a calendar
// day, never shifted), plus kind (tv | movie | music), title, sub and done.
//
// Three views, the viewer's choice per widget (widgetUi), defaulting to the
// definition's `view`:
//   week    seven columns from the week's first day (payload `week_start`,
//           0 Sunday … 6 Saturday; default Sunday)
//   month   this month as a grid
//   agenda  the next 30 days that have something, each a heading
// A small widget never switches view by itself: week and month shrink to
// initials or coloured dots per day, and the day's popover has the names. ‹ and › step a week or a month, as far as the
// payload's `range` (the days nav-api fetched) covers; the step is not kept --
// a reload is back at today.
'use strict';

var CAL_KINDS = { tv: ['TV', 1], movie: ['Films', 2], music: ['Music', 3] };

/** An event's colour: its own `series` (1-8, e.g. a person in choreboard's
 *  calendar) or its kind's. Events and the legend use the same palette. */
function calColor(e) {
  if (e.series >= 1 && e.series <= 8) { return 'var(--series-' + e.series + ')'; }
  return 'var(--series-' + (CAL_KINDS[e.kind] || ['', 4])[1] + ')';
}
var CAL_SPANS = { M: [4, 4], L: [8, 4], XL: [12, 8], W: [24, 4] };
var CAL_AGENDA_W = 420;     // narrower than this (px of room): an agenda
var CAL_STEP = {};          // widget key -> weeks or months from now

/** The days a view shows at `step`: [first, last, anchor]. Week: seven days
 *  from today + 7*step. Month: that month's days (the grid's spill-over days
 *  are drawn muted and not counted). The agenda's step 0 month is the next
 *  30 days, as before. */
var CAL_WEEK_START = 0;     // set per render from the payload's week_start

/** The payload's first day of the week (0 Sunday … 6 Saturday); Sunday when
 *  it doesn't say. */
function calWeekStart(d) {
  return d && d.week_start >= 0 && d.week_start <= 6 ? d.week_start : 0;
}

function calWeekOf(day) {
  return calAdd(day, -((calParse(day).getDay() - CAL_WEEK_START + 7) % 7));
}

function calSpan(mode, step, today) {
  if (mode === 'week') {
    var a = calAdd(calWeekOf(today), 7 * step);
    return [a, calAdd(a, 6), a];
  }
  if (mode === 'agenda') {
    var g = calAdd(today, 30 * step);
    return [g, calAdd(g, 29), g];
  }
  var t = calParse(today);
  var first = new Date(t.getFullYear(), t.getMonth() + step, 1);
  var last = new Date(t.getFullYear(), t.getMonth() + step + 1, 0);
  return [calDay(first), calDay(last), calDay(first)];
}

/** Whether the data covers a span. An older API sends no range: then what
 *  it always fetched (38 back, 45 on, less a day for the zones). */
function calCovered(d, sp, today) {
  var r = d.range || [calAdd(today, -37), calAdd(today, 44)];
  return sp[0] >= r[0] && sp[1] <= r[1];
}

function calSpanName(mode, sp, today) {
  if (mode === 'month') {
    return calParse(sp[2]).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }
  var a = calParse(sp[0]), b = calParse(sp[1]);
  var f = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
  // "Oct 19 – 25", the locale's own way of saying a range.
  if (f.formatRange) { return f.formatRange(a, b); }
  return f.format(a) + ' – ' + f.format(b);
}

function calDay(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function calParse(s) {
  var p = s.split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

function calAdd(s, n) {
  var d = calParse(s);
  d.setDate(d.getDate() + n);
  return calDay(d);
}

function calWhen(e) { return e.at ? calDay(new Date(e.at)) : e.date; }

function calName(s, today, long) {
  var n = Math.round((calParse(s) - calParse(today)) / 864e5);
  if (n === 0) { return 'Today'; }
  if (n === 1) { return 'Tomorrow'; }
  return calParse(s).toLocaleDateString(undefined, long
    ? { weekday: 'long', day: 'numeric', month: 'short' }
    : { weekday: 'short', day: 'numeric' });
}

/** Sunday or Monday, as the viewer's locale has it. */
function calTip(e, day) {
  return e.title + (e.sub ? ' — ' + e.sub : '') +
    (e.at ? ' · ' + new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '') +
    ' · ' + calParse(day).toLocaleDateString() + (e.done ? (e.kind ? ' · downloaded' : ' · done') : '');
}

function calChip(e, day, withSub) {
  var c = div('cal-chip' + (e.done ? ' cal-done' : '') + (e.struck ? ' cal-struck' : ''));
  c.style.setProperty('--cal-c', calColor(e));
  c.title = calTip(e, day);
  c.appendChild(div('cal-t', (e.done ? '✓ ' : '') + e.title));
  if (withSub && e.sub) { c.appendChild(div('cal-s', e.sub)); }
  return c;
}

function calDot(e, day) {
  var i = document.createElement('i');
  i.className = 'cal-dot' + (e.done ? ' cal-done' : '');
  i.style.background = calColor(e);
  i.title = calTip(e, day);
  return i;
}

/** Too small to read a title: one bright dot per kind of release that day
 *  (TV, film, music), in the legend's colours. What they are is the day's
 *  popover (calDayPeek), on hover or tap. */
var CAL_CHIP_MIN_W = 64;    // px of cell: narrower and a title is three letters

var CAL_MAX_INITIALS = 5;   // then "+N": the day's popover has them all

/* --- whether a chore is done, at the size of an initial -----------------------
 * There may be no room for a ✓ or a word, so the initial itself says it:
 *   done     filled in the person's colour, with a small green tick
 *   to do    a hollow ring in the person's colour (today and ahead)
 *   missed   hollow with a red dashed ring (a day gone by, not done)
 *   skipped  struck through and faded (choreboard's `struck`)
 * Said in words on hover too. */
var CHORE_STATE_WORD = { done: 'done', todo: 'to do', missed: 'missed', struck: 'skipped' };

function choreState(e) {
  if (e.struck) { return 'struck'; }
  if (e.done) { return 'done'; }
  var day = calWhen(e);
  return day && day < calDay(new Date()) ? 'missed' : 'todo';
}

/** Mark an initial with its chore's state (class cs-*, --cal-c, a hover word). */
function choreMark(el, e) {
  var st = choreState(e);
  el.classList.add('cs-' + st);
  el.style.setProperty('--cal-c', calColor(e));
  var word = CHORE_STATE_WORD[st];
  if (!el.title) { el.title = (e.who || e.initial || '') + ' — ' + (e.name || e.title || '') + ': ' + word; }
  return el;
}

/* Events that name a person (choreboard) are drawn as one chip whose parts
 * appear in priority order as width allows: the person's initial, then the
 * chore's icon, then the person's name, then the chore's name. Widths are px
 * of the cell, measured from what each part needs at the chip's font size. */
var CAL_LEVELS = [[40, 1], [66, 2], [118, 3]];   // under this width -> this many parts; wider: all 4

function calPeople(evs) {
  return evs.some(function (e) { return e.initial; });
}

function calLevel(width) {
  for (var i = 0; i < CAL_LEVELS.length; i++) { if (width < CAL_LEVELS[i][0]) { return CAL_LEVELS[i][1]; } }
  return 4;
}

/** Set by renderCalendar for the chips it draws: which widget definition
 *  they belong to, and its payload (people, whether actions are on). */
var CAL_RENDER = null;

/** Where an event's actions go: its own widget's, or -- in the combined week,
 *  which shows other widgets' events -- the source widget's (`e.def`), with
 *  the week redrawn too. Null when the viewer can't act on it. */
function calSource(e, ctx) {
  if (!ctx || !e.key) { return null; }
  if (ctx.rows && e.def != null) {
    var row = ctx.rows[e.def];
    return row && row.actions ? { defId: String(e.def), d: row, also: ctx.defId } : null;
  }
  return ctx.d.actions && ctx.defId ? { defId: ctx.defId, d: ctx.d } : null;
}

/** Interactive: a click (or Enter) opens what this viewer may do with it. */
function calActive(c, e, ctx) {
  var src = calSource(e, ctx);
  if (!src) { return; }
  c.classList.add('cal-act');
  c.tabIndex = 0;
  c.setAttribute('role', 'button');
  c.dataset.key = e.key;
  c.title += ' (click for actions)';
  var open = function (ev) { ev.stopPropagation(); ev.preventDefault(); calSheet(c, e, src.defId, src.d, src.also); };
  c.addEventListener('click', open);
  c.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { open(ev); } });
}

function calPersonChip(e, level, withDetail) {
  var c = div('cal-chip cal-pchip' + (e.done ? ' cal-done' : '') + (e.struck ? ' cal-struck' : '') +
              (e.pending ? ' cal-tentative' : ''));
  var ctx = CAL_RENDER;
  c.style.setProperty('--cal-c', calColor(e));
  var full = (e.who || e.initial || '') + ' — ' + (e.name || e.title || '') + (e.detail ? ' · ' + e.detail : '');
  c.title = full;
  c.setAttribute('aria-label', full);
  calActive(c, e, ctx);
  var line = div('cal-pline');
  var init = document.createElement('i');
  init.className = 'cal-init';
  init.style.background = calColor(e);
  init.textContent = e.initial || '?';
  choreMark(init, e);
  line.appendChild(init);
  // After the initial, the definition's "When space is short, show first":
  // the person's name (default) or the chore's icon; then the other; then the
  // chore's name. At full width the name keeps its room and the chore's
  // name is the one cut short.
  var nameFirst = !(ctx && ctx.d.look && ctx.d.look.first === 'chore');
  if (nameFirst) { line.classList.add('cal-name-first'); }
  var who = level >= (nameFirst ? 2 : 3) ? div('cal-who', e.who || '') : null;
  var ic = level >= (nameFirst ? 3 : 2) && e.icon ? div('cal-ic', e.icon) : null;
  if (ic) { line.appendChild(ic); }
  if (who) { line.appendChild(who); }
  if (level >= 4) { line.appendChild(div('cal-t', e.name || e.title || '')); }    // done: the tick is on the initial
  c.appendChild(line);
  if (withDetail && e.detail) { c.appendChild(div('cal-s', e.detail)); }
  return c;
}

/** Person chips stacked in a cell: as many as `rows` allows, the rest as
 *  "+N" (the day's popover has them all); no room for even one row -> a
 *  wrapping row of initials. */
function calPersonCell(box, evs, width, rows, more) {
  if (rows < 1) { box.appendChild(calKindDots(evs)); return; }
  var level = calLevel(width);
  var fit = evs.length > rows ? Math.max(rows - (more ? 0 : 1), 1) : evs.length;
  evs.slice(0, fit).forEach(function (e) { box.appendChild(calPersonChip(e, level, false)); });
  if (evs.length > fit) { (more || box).appendChild(div('cal-more', '+' + (evs.length - fit))); }
}

function calKindDots(evs, day) {
  // Events that name a person (choreboard): that person's initial, one per
  // event, in their colour -- "who has something that day" is the point.
  if (evs.some(function (e) { return e.initial; })) {
    var row = div('cal-dots cal-inits');
    evs.slice(0, CAL_MAX_INITIALS).forEach(function (e) {
      var b = document.createElement('i');
      b.className = 'cal-init' + (e.struck ? ' cal-struck' : '');
      b.style.background = calColor(e);
      b.textContent = e.initial || '?';
      choreMark(b, e);
      row.appendChild(b);
    });
    if (evs.length > CAL_MAX_INITIALS) { row.appendChild(div('cal-more', '+' + (evs.length - CAL_MAX_INITIALS))); }
    return row;
  }
  var dots = div('cal-dots');
  var seen = {};
  evs.forEach(function (e) {
    if (seen[e.kind]) { return; }
    seen[e.kind] = true;
    var i = calDot(e, day);
    i.removeAttribute('title');
    dots.appendChild(i);
  });
  return dots;
}

function calAgenda(box, byDay, today, mode, sp, step) {
  var first = step === 0 && sp[0] < today ? today : sp[0], last = sp[1];
  var any = false;
  var ul = document.createElement('ul');
  ul.className = 'w-list cal-agenda';
  Object.keys(byDay).sort().forEach(function (day) {
    if (day < first || day > last) { return; }
    any = true;
    var h = document.createElement('li');
    h.className = 'w-section' + (day === today ? ' cal-today' : '');
    h.textContent = calName(day, today, true);
    ul.appendChild(h);
    byDay[day].forEach(function (e) {
      var li = document.createElement('li');
      li.appendChild(e.initial ? calPersonChip(e, 4, true) : calChip(e, day, true));
      ul.appendChild(li);
    });
  });
  if (any) { box.appendChild(ul); }
  else {
    box.appendChild(div('w-sub', step !== 0 ? 'Nothing then.'
      : mode === 'week' ? 'Nothing due this week.' : 'Nothing due in the next month.'));
  }
}

// Under this much height for the days (px, the headline taken off) a week is
// a row of pills: there is no room for a column header and a chip under it.
var CAL_PILLS_H = 46;

function calWeek(box, byDay, start, today, room) {
  // People (chores) keep their row of initials while it fits: who is the point.
  var anyPeople = Object.keys(byDay).some(function (k) { return calPeople(byDay[k]); });
  if (room.h - 24 < (anyPeople ? 22 : CAL_PILLS_H)) {
    // Shorter still: one line a pill, the date alone (the weekday on hover).
    var pills = div('cal-strip cal-pills' + (room.h - 24 < 30 ? ' cal-pills-1' : ''));
    for (var p = 0; p < 7; p++) { var pd = calAdd(start, p); pills.appendChild(calPillCell(pd, byDay[pd] || [], today)); }
    box.appendChild(pills);
    return;
  }
  var grid = div('cal-week');
  // Subtitles where the busiest day still fits with them (a chip with its
  // sub is about 44px when the title wraps, 30 when it does not).
  var most = 0;
  for (var j = 0; j < 7; j++) { most = Math.max(most, (byDay[calAdd(start, j)] || []).length); }
  var per = room.w / 7 < 110 ? 44 : 30;
  var withSub = most * per <= room.h - 44;
  // Columns too narrow, or too short for even one chip: dots, not slivers.
  var dotted = room.w / 7 < CAL_CHIP_MIN_W || room.h - 44 < 24;
  for (var i = 0; i < 7; i++) {
    var day = calAdd(start, i);
    var evs = byDay[day] || [];
    var col = div('cal-col' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : ''));
    col.appendChild(div('cal-h', calName(day, today, false)));
    if (calPeople(evs)) {
      // Chip height ~20px; the column header ~24px.
      calPersonCell(col, evs, room.w / 7 - 6, Math.floor((room.h - 44) / 20), null);
      calDayPeek(col, day, evs, today);
    } else if (dotted) {
      if (evs.length) { calDayPeek(col, day, evs, today); col.appendChild(calKindDots(evs, day)); }
    } else {
      evs.forEach(function (e) { col.appendChild(calChip(e, day, withSub)); });
    }
    grid.appendChild(col);
  }
  box.appendChild(grid);
}

function calMonth(box, byDay, anchor, today, room) {
  var t = calParse(anchor);
  var first = new Date(t.getFullYear(), t.getMonth(), 1);
  var start = new Date(first);
  start.setDate(1 - ((first.getDay() - CAL_WEEK_START + 7) % 7));
  var end = new Date(t.getFullYear(), t.getMonth() + 1, 0);
  var weeks = Math.ceil(((end - start) / 864e5 + 1) / 7);
  var grid = div('cal-month');
  grid.style.gridTemplateRows = '14px repeat(' + weeks + ', 1fr)';
  for (var w = 0; w < 7; w++) {
    var wd = new Date(start);
    wd.setDate(start.getDate() + w);
    grid.appendChild(div('cal-wd', wd.toLocaleDateString(undefined, { weekday: room.w > 600 ? 'short' : 'narrow' })));
  }
  // Rows share what is left under the header and weekday line.
  var cellH = (room.h - 24 - 14) / weeks;
  var lines = Math.floor((cellH - 14) / 14);
  // Rows too short for a number and a mark: each day is its number, filled
  // in its events' colour, the rest on hover.
  if (cellH < 18) { grid.classList.add('cal-month-pills'); }
  for (var n = 0; n < weeks * 7; n++) {
    var d = new Date(start);
    d.setDate(start.getDate() + n);
    var day = calDay(d);
    var evs = byDay[day] || [];
    var cell = div('cal-cell' + (d.getMonth() !== t.getMonth() ? ' cal-out' : '') +
                   (day < today ? ' cal-past' : '') + (day === today ? ' cal-today' : ''));
    var num = div('cal-n', String(d.getDate()));
    cell.appendChild(num);
    if (evs.length && cellH < 18) {
      var lit = evs.filter(function (e) { return !e.struck; });
      if (lit.length) { cell.classList.add('cal-on'); cell.style.setProperty('--ev', calColor(lit[0])); }
      calDayPeek(cell, day, evs, today);
    } else if (evs.length && calPeople(evs)) {
      calDayPeek(cell, day, evs, today);
      // A person chip is ~17px; the overflow count rides beside the day number.
      calPersonCell(cell, evs, room.w / 7 - 6, Math.floor((cellH - 14) / 17), num);
    } else if (evs.length) {
      calDayPeek(cell, day, evs, today);
      if (lines >= 1 && room.w / 7 >= CAL_CHIP_MIN_W) {
        // The overflow count rides beside the day number, so it costs no line.
        var fit = Math.min(evs.length, lines);
        evs.slice(0, fit).forEach(function (e) {
          var c = calChip(e, day, false);
          c.removeAttribute('title');     // the day's popover says it all
          cell.appendChild(c);
        });
        if (evs.length > fit) { num.appendChild(div('cal-more', '+' + (evs.length - fit))); }
      } else {
        cell.appendChild(calKindDots(evs, day));
      }
    }
    grid.appendChild(cell);
  }
  box.appendChild(grid);
}

/** A day enlarged -- a month cell, or a week column drawn as dots: every
 *  event with its sub, where the cell has room for two and a "+3", or for
 *  none. On hover (a short delay), focus or a tap;
 *  Escape, leaving, or a tap elsewhere closes it. One open at a time. */
var CAL_DAY = null;         // { el, cell, timer }

function calDayClose() {
  if (typeof calSubClose === 'function') { calSubClose(); }
  if (!CAL_DAY) { return; }
  clearTimeout(CAL_DAY.timer);
  clearTimeout(CAL_DAY.closing);
  if (CAL_DAY.el && CAL_DAY.el.parentNode) { CAL_DAY.el.parentNode.removeChild(CAL_DAY.el); }
  CAL_DAY = null;
}

/* A day pop-up opened by hover closes a moment after the pointer leaves both
 * it and its day (time to cross the gap between them). Opened by a click --
 * or once you click a chore in it -- it is PINNED: it stays until you click
 * outside it or press Escape. That is what lets a chore's actions open inside
 * it without the pop-up vanishing on the way. After an action the day's
 * pop-up comes back, pinned, drawn from the new data (CAL_REOPEN). */
var CAL_REOPEN = null;      // { def, day, until }: reopen this day's pop-up when its widget redraws

/** Close the day's pop-up shortly, unless the pointer comes back (calDayStay). */
function calDayLater(then) {
  if (!CAL_DAY || CAL_DAY.pinned) { return; }
  var mine = CAL_DAY;
  clearTimeout(mine.closing);
  mine.closing = setTimeout(function () {
    if (CAL_DAY !== mine || mine.pinned) { return; }
    calDayClose();
    if (then) { then(); }
  }, 300);
}
function calDayStay() { if (CAL_DAY) { clearTimeout(CAL_DAY.closing); } }

function calDayOpen(cell, day, evs, today, fill, pinned) {
  calDayClose();
  var pop = div('w-peek cal-day-pop' + (pinned ? ' cal-pinned' : ''));
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', calName(day, today, true));
  pop.appendChild(div('cal-day-h', calName(day, today, true)));
  if (fill) { fill(pop); }
  else evs.forEach(function (e) {
    if (e.initial) { pop.appendChild(calPersonChip(e, 4, true)); return; }
    var c = calChip(e, day, true);
    if (e.at) {
      c.appendChild(div('cal-s', new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })));
    }
    pop.appendChild(c);
  });
  document.body.appendChild(pop);
  var r = cell.getBoundingClientRect(), pw = pop.offsetWidth || 260, ph = pop.offsetHeight || 120;
  var left = r.left - 4, top = r.top - 4;
  if (cell.dataset.peek === 'beside') {
    // Beside the day, never over it: its chores stay there to click. Right,
    // else left, else (a phone) below it, else above.
    if (r.right + 2 + pw <= innerWidth - 8) { left = r.right + 2; }
    else if (r.left - 2 - pw >= 8) { left = r.left - 2 - pw; }
    else { top = r.bottom + 2 + ph <= innerHeight - 8 || r.top - 2 - ph < 8 ? r.bottom + 2 : r.top - 2 - ph; }
  }
  // Otherwise over the cell, grown from its top-left. Kept on screen.
  pop.style.left = Math.min(Math.max(8, left), innerWidth - pw - 8) + 'px';
  pop.style.top = Math.min(Math.max(8, top), Math.max(8, innerHeight - ph - 8)) + 'px';
  pop.addEventListener('mouseenter', calDayStay);
  pop.addEventListener('mouseleave', function (ev) {
    var to = ev.relatedTarget;
    if (CAL_DAY && CAL_DAY.pinned) { return; }
    if (to && to.closest && to.closest('.cal-sub-pop')) { return; }      // into its own pop-up
    if (cell.contains(to)) { return; }
    // Opened from inside a widget's own pop-up, and left both: close that too.
    var peekToo = typeof PEEK !== 'undefined' && PEEK && PEEK.el && !(to && (PEEK.el.contains(to) || PEEK.cell.contains(to)));
    calDayLater(function () { if (peekToo && typeof closePeek === 'function') { closePeek(); } });
  });
  CAL_DAY = { el: pop, cell: cell, timer: null, pinned: !!pinned, day: day,
              def: CAL_RENDER ? CAL_RENDER.defId : null };
}

/** Keep the open day pop-up open (a click in it, or on its day). */
function calDayPin() {
  if (CAL_DAY && CAL_DAY.el) { CAL_DAY.pinned = true; CAL_DAY.el.classList.add('cal-pinned'); }
}

function calDayPeek(cell, day, evs, today, fill) {
  cell.tabIndex = 0;
  cell.classList.add('cal-has');
  cell.setAttribute('aria-label', calName(day, today, true) + ': ' +
    evs.map(function (e) { return e.title; }).join(', '));
  // The popover is drawn later (on hover); its chips must belong to THIS
  // widget even if another calendar rendered since.
  var ctx = CAL_RENDER;
  function open(pinned) {
    var prev = CAL_RENDER;
    CAL_RENDER = ctx;
    try { calDayOpen(cell, day, evs, today, fill, pinned === true); } finally { CAL_RENDER = prev; }
  }
  cell.addEventListener('mouseenter', function () {
    if (CAL_DAY && CAL_DAY.cell === cell) { calDayStay(); return; }
    // Inside a day whose pop-up is open (its weather, its mark): the day's
    // pop-up stays -- the pointer is on its way to it.
    if (CAL_DAY && CAL_DAY.el && CAL_DAY.cell.contains(cell)) { return; }
    // A chore's actions are open on the page: don't cover them on the way there.
    if (CAL_SHEET && !CAL_SHEET_FOR) { return; }
    if (CAL_DAY && CAL_DAY.pinned) { return; }
    calDayClose();
    CAL_DAY = { el: null, cell: cell, timer: setTimeout(open, 250) };
  });
  cell.addEventListener('mouseleave', function (ev) {
    if (!CAL_DAY || CAL_DAY.cell !== cell) { return; }
    if (CAL_DAY.pinned || (CAL_DAY.el && CAL_DAY.el.contains(ev.relatedTarget))) { return; }
    if (CAL_DAY.el) { calDayLater(); } else { calDayClose(); }
  });
  cell.addEventListener('click', function (ev) {
    // A click (or tap: touch has no hover) opens the day PINNED; on a day
    // already open by hover or focus it pins it; on a pinned one it closes.
    ev.stopPropagation();
    if (CAL_DAY && CAL_DAY.cell === cell && CAL_DAY.el) {
      if (CAL_DAY.pinned) { calDayClose(); } else { calDayPin(); }
      return;
    }
    open(true);
  });
  cell.addEventListener('focus', function () { if (!(CAL_DAY && CAL_DAY.cell === cell && CAL_DAY.el)) { open(); } });
  cell.addEventListener('blur', function (ev) {
    if (CAL_DAY && (CAL_DAY.pinned || (CAL_DAY.el && CAL_DAY.el.contains(ev.relatedTarget)))) { return; }
    calDayClose();
  });
  cell.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { calDayClose(); } });
  // A day whose pop-up was open for an action: back, pinned, once drawn.
  var back = CAL_REOPEN;
  if (back && cell.dataset.day === day && ctx && back.def === ctx.defId && back.day === day) {
    CAL_REOPEN = null;
    if (Date.now() < back.until) {
      setTimeout(function () { if (cell.isConnected && !CAL_DAY) { open(true); } }, 0);
    }
  }
}

document.addEventListener('click', function (ev) {
  if (ev.target && ev.target.closest && ev.target.closest('.cal-sub-pop')) { return; }   // its own pop-up
  if (CAL_DAY && CAL_DAY.el && !CAL_DAY.el.contains(ev.target)) {
    var pinned = CAL_DAY.pinned;
    calDayClose();
    // A pinned day kept a widget's pop-up open behind it: a click outside both closes that too.
    if (pinned && typeof PEEK !== 'undefined' && PEEK && PEEK.el && !PEEK.el.contains(ev.target)) { closePeek(); }
  }
});

function renderCalendar(el, d, o) {
  o = o || {};
  CAL_WEEK_START = calWeekStart(d);
  if (d.strip) { calStrip(el, d, o); return; }
  CAL_RENDER = { defId: String(o.key || '').replace(/^def/, ''), d: d };
  var ui = widgetUi(o.key);
  var mode = ui.cal || d.view || 'week';
  el.classList.remove('w-tight');      // measured at the normal padding; tight is decided below
  var room = cellRoom(o, CAL_SPANS, el);
  var look = d.look || {};
  // People's calendars (choreboard) in the week view: one of nine layouts,
  // by size or pinned (CHORE_FIXED) -- the short and the narrow-and-tall ones
  // drawn here, the rest by the ordinary week below.
  var chores = d.events.some(function (e) { return e.initial; }) || (Array.isArray(d.legend) && d.legend.length && d.legend[0].id != null);
  var clay = null;
  if (chores && mode === 'week' && o.size) {
    var csz = calStripSize(room, o.span, null, CHORE_H);
    clay = CHORE_FIXED[look.layout] || csz.w + csz.h;
    el.dataset.calLayout = clay;
    if (clay[1] === 's' || clay === 'st') {
      calChoreCompact(el, d, o, clay, room);
      return;
    }
  }
  // Small: the widget's own padding comes down, and what it frees goes to the days.
  var tight = !!o.size && (room.h < 140 || room.w < 300);
  el.classList.toggle('w-tight', tight);
  if (tight) { room = { w: room.w + 16, h: room.h + 14 }; }
  // The headline and its controls above the days, or in a column beside them.
  var side = look.title_pos === 'left' || look.title_pos === 'right' ? look.title_pos : null;
  var headW = side ? Math.round(Math.max(96, Math.min(180, room.w * 0.28))) : 0;
  var bodyRoom = side ? { w: room.w - headW - 8, h: room.h + 26 } : room;
  var today = calDay(new Date());
  var byDay = {}, kinds = {};
  // Legend people chosen (clicked): only their chores -- the ones they're
  // down for or did. None chosen: everyone.
  var picked = (ui.who || []).filter(function (id) {
    return (d.legend || []).some(function (l) { return l.id === id; });
  });
  d.events.forEach(function (e) {
    if (picked.length && picked.indexOf(e.who_id) < 0 && picked.indexOf(e.person_id) < 0) { return; }
    var day = calWhen(e);
    if (!day) { return; }
    (byDay[day] = byDay[day] || []).push(e);
    kinds[e.kind] = true;
  });
  var agenda = mode === 'agenda';
  el.classList.toggle('cal-is-agenda', agenda);
  var skey = o.key || 'preview';
  var step = CAL_STEP[skey] || 0;
  var sp = calSpan(mode, step, today);
  // A refresh may have narrowed the range under a step: back to today.
  if (step && !calCovered(d, sp, today)) { step = CAL_STEP[skey] = 0; sp = calSpan(mode, 0, today); }
  function redraw() {
    el.innerHTML = '';
    renderCalendar(el, d, o);
    if (typeof scrollIfOver === 'function') { scrollIfOver(el); }
  }

  var head = div('cal-head');
  if (d.label) { head.appendChild(div('w-label', d.label)); }
  if (d.unread > 0 || Array.isArray(d.notes)) {
    // The inbox of the app behind the widget (choreboard): always there once
    // it knows who you are, with the unread count; hover for the latest few.
    var bell = document.createElement(d.inbox_url ? 'a' : 'span');
    bell.className = 'cal-bell' + (d.unread > 0 ? ' has-unread' : '');
    bell.textContent = d.unread > 0 ? '🔔 ' + (d.unread > 99 ? '99+' : d.unread) : '🔔';
    bell.setAttribute('aria-label', d.unread > 0
      ? d.unread + ' unread notification' + (d.unread === 1 ? '' : 's') : 'Notifications');
    if (d.inbox_url) { bell.href = d.inbox_url; bell.target = '_blank'; bell.rel = 'noopener'; }
    bell.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    if (Array.isArray(d.notes)) { calNotesHover(bell, d); }
    head.appendChild(bell);
  }
  if (d.acting_as || d.can_act_as) { head.appendChild(calActAs(d, CAL_RENDER.defId)); }
  if (!agenda && look.legend !== false && !(clay && clay[0] === 's')) {
    var legend = div('cal-legend');
    // The payload's own legend (choreboard: one entry per person), else the kinds present.
    var keyItems = Array.isArray(d.legend) && d.legend.length
      ? d.legend.map(function (l) { return [l.label, calColor({ series: l.series })]; })
      : Object.keys(CAL_KINDS).filter(function (k) { return kinds[k]; })
          .map(function (k) { return [CAL_KINDS[k][0], calColor({ kind: k })]; });
    var people = Array.isArray(d.legend) && d.legend.length && d.legend[0].id != null;
    keyItems.forEach(function (item, n) {
      var s = document.createElement(people ? 'button' : 'span');
      var i = document.createElement('i');
      i.style.background = item[1];
      // A person with an avatar: the picture, their colour inside it should it fail.
      var pic = people && d.legend[n].avatar;
      s.appendChild(pic ? personAvatar(pic, '', 14, i) : i);
      s.appendChild(document.createTextNode(item[0]));
      if (people) {
        // Click a person to show only theirs; click more to add them; click
        // again to drop them. None chosen shows everyone.
        var id = d.legend[n].id, on = picked.indexOf(id) >= 0;
        s.type = 'button';
        s.className = 'cal-who' + (on ? ' on' : '') + (picked.length && !on ? ' off' : '');
        s.setAttribute('aria-pressed', String(on));
        s.title = on ? 'Stop showing only ' + item[0] : 'Show ' + item[0] + '\'s chores';
        s.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
        s.addEventListener('click', function (ev) {
          ev.stopPropagation(); ev.preventDefault();
          var next = on ? picked.filter(function (x) { return x !== id; }) : picked.concat([id]);
          widgetUi(o.key, { who: next });
          if (!o.key) { ui = { who: next }; }
          redraw();
        });
      }
      legend.appendChild(s);
    });
    head.appendChild(legend);
  }
  head.appendChild(calNav(mode, step, sp, today, agenda, d, function (n) { CAL_STEP[skey] = n; redraw(); },
                          side ? 0 : room.w));
  var tog = div('wx-toggle cal-toggle');
  tog.setAttribute('role', 'group');
  tog.setAttribute('aria-label', 'Calendar view');
  var narrow = side ? headW < 150 : room.w < CAL_AGENDA_W;
  var hoverSec = look.view_hover === 'off' ? 0 : Number(look.view_hover || 2);
  [['week', 'Week', 'W'], ['month', 'Month', 'M'], ['agenda', 'Agenda', 'A']].forEach(function (m) {
    var b = document.createElement('button');
    b.type = 'button';
    b.dataset.mode = m[0];
    b.textContent = narrow ? m[2] : m[1];
    b.title = m[1];
    b.setAttribute('aria-pressed', String(mode === m[0]));
    b.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    b.addEventListener('click', function (ev) {
      ev.stopPropagation(); ev.preventDefault();
      calViewPeekClose();
      widgetUi(o.key, { cal: m[0] });
      if (!o.key) { d = Object.assign({}, d, { view: m[0] }); }   // a preview keeps nothing
      CAL_STEP[skey] = 0;
      redraw();
    });
    // Rest on another view's button: it opens over the widget after a moment.
    if (hoverSec > 0 && m[0] !== mode) { calViewPeekOn(b, d, m[0], hoverSec); }
    tog.appendChild(b);
  });
  head.appendChild(tog);

  var box = div('cal-body');
  if (agenda) { calAgenda(box, byDay, today, mode, sp, step); }
  else if (mode === 'month') { calMonth(box, byDay, sp[2], today, bodyRoom); }
  else { calWeek(box, byDay, sp[0], today, bodyRoom); }
  el.classList.toggle('cal-side', !!side);
  el.classList.toggle('cal-side-right', side === 'right');
  if (side) {
    var frame = div('cal-frame');
    head.style.width = headW + 'px';
    frame.appendChild(head);
    frame.appendChild(box);
    el.appendChild(frame);
  } else {
    el.appendChild(head);
    el.appendChild(box);
  }
  if (d.warnings && d.warnings.length) {
    var w = div('w-sub cal-warn', '⚠ ' + d.warnings.join(' · '));
    w.title = d.warnings.join('\n');
    el.appendChild(w);
  }
}

/** One day as a pill: weekday and date, FILLED in its events' colour when
 *  something is on (two colours: split), the rest on hover. Used by the strip
 *  and by a week too short for anything else. */
function calPillCell(day, evs, today) {
  var live = evs.filter(function (e) { return !e.struck; });
  var cell = div('cal-sday' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : '') +
                 (live.length ? ' cal-on' : ''));
  cell.appendChild(div('cal-sdow', calParse(day).toLocaleDateString(undefined, { weekday: 'narrow' })));
  cell.appendChild(div('cal-sn', String(calParse(day).getDate())));
  if (live.length) {
    var cols = [];
    live.forEach(function (e) { var c = calColor(e); if (cols.indexOf(c) < 0) { cols.push(c); } });
    cell.style.setProperty('--ev', cols[0]);
    cell.style.setProperty('--ev2', cols[1] || cols[0]);
  }
  if (evs.length) { calDayPeek(cell, day, evs, today); }
  else { cell.setAttribute('aria-label', calName(day, today, true) + ': nothing'); }
  return cell;
}

/** ‹ the span › -- and Today, once stepped away. A step the data does not
 *  cover is disabled, not empty: "nothing then" would be a lie. */
/** A one-week strip (payload `strip: true`, the venue widget): seven days
 *  from the payload's `week_start`, a day FILLED in its events' colour when
 *  something is on. Laid out from the room it really has, three widths by
 *  three heights:
 *
 *              short (< 260px)        medium               long (520px +)
 *    short     the days only          ‹ days ›             name  ‹ days ›
 *    (1 row)   (name on hover)
 *    medium    name ‹ ›               name ‹ range ›       name ‹ range › key
 *              days                   days, key if room    days with the time
 *    tall      name ‹ ›               name ‹ range ›       name ‹ range › key
 *              a row per day:         days, then the       seven columns of
 *              day, what's on         week's events        events
 *
 *  The range ("1–7 Dec") goes where it fits; a short width keeps just the
 *  arrows. ‹ › step a week while the data covers it. Hover or focus a day
 *  for what and when. */
var STRIP_W = [260, 520];   // px of room: short | medium | long
// Height bands, px of room, from what each widget's layouts were measured to
// need in Chrome (2026-12-01): below the first, one line; from the second, tall.
var STRIP_H = [64, 140];    // the venue strip: a header and the days need ~64
var CHORE_H = [46, 150];    // chores: a week of initials ~46; a row per day ~150
var WX_H = [42, 118];       // weather: a card ~42; a big card ~118

// The definition's Layout (ticketmaster.STRIP_LAYOUTS) -> width x height.
var STRIP_FIXED = { 'days only': 'ss', 'days with arrows': 'ms', 'name and days': 'ls',
                    'days under a small header': 'sm', 'days under a header': 'mm', 'days with times': 'lm',
                    'a row per day': 'st', 'days and a list': 'mt', 'columns': 'lt' };

function calStripSize(room, span, layout, bands) {
  var fixed = STRIP_FIXED[layout];
  if (fixed) { return { w: fixed[0], h: fixed[1] }; }
  var hb = bands || STRIP_H;
  var w = room.w < STRIP_W[0] ? 's' : room.w < STRIP_W[1] ? 'm' : 'l';
  var h = (span && span[1] <= 1) || room.h < hb[0] ? 's' : room.h < hb[1] ? 'm' : 't';
  return { w: w, h: h };
}

function calStrip(el, d, o) {
  var key = o.key || 'preview';
  var today = calDay(new Date());
  var first = calWeekStart(d);
  var step = CAL_STEP[key] || 0;
  var start = calAdd(today, -((calParse(today).getDay() - first + 7) % 7) + 7 * step);
  if (step && !calCovered(d, [start, calAdd(start, 6)], today)) { step = CAL_STEP[key] = 0; start = calAdd(today, -((calParse(today).getDay() - first + 7) % 7)); }
  var byDay = {};
  d.events.forEach(function (e) {
    var day = calWhen(e);
    if (day) { (byDay[day] = byDay[day] || []).push(e); }
  });
  function redraw() { el.innerHTML = ''; calStrip(el, d, o); }
  var room = cellRoom(o, { S: [4, 2], M: [4, 4], L: [8, 4], XL: [12, 8], W: [24, 2] }, el);
  var sz = calStripSize(room, o.span, d.layout);
  el.classList.add('cal-strip-w');
  ['ss', 'sm', 'st', 'ms', 'mm', 'mt', 'ls', 'lm', 'lt'].forEach(function (c) { el.classList.remove('cal-strip-' + c); });
  el.classList.add('cal-strip-' + sz.w + sz.h);
  var thin = sz.h === 's';
  el.classList.toggle('cal-strip-thin', thin);
  var keyText = Array.isArray(d.legend) && d.legend.length ? d.legend.map(function (l) { return l.label; }).join(', ') : '';
  el.title = thin && d.label ? d.label + (keyText ? ' — ' + keyText : '') : '';
  var rangeName = calSpanName('week', [start, calAdd(start, 6)], today);

  function arrow(text, label, n) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.title = label + ' (' + calSpanName('week', [calAdd(start, 7 * n), calAdd(start, 7 * n + 6)], today) + ')';
    b.setAttribute('aria-label', label);
    var s2 = calAdd(start, 7 * n);
    b.disabled = !calCovered(d, [s2, calAdd(s2, 6)], today);
    b.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    b.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); CAL_STEP[key] = step + n; redraw(); });
    return b;
  }
  /** ‹ (range) › -- the range only where the width has room for it. */
  function nav(withRange) {
    var n = div('cal-nav');
    n.appendChild(arrow('‹', 'Previous week', -1));
    if (withRange) { n.appendChild(div('cal-month-name', rangeName)); }
    n.appendChild(arrow('›', 'Next week', 1));
    if (step !== 0) {
      var t = document.createElement('button');
      t.type = 'button'; t.textContent = sz.w === 's' ? '•' : 'Today'; t.title = 'Back to this week';
      t.setAttribute('aria-label', 'Back to this week');
      t.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
      t.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); CAL_STEP[key] = 0; redraw(); });
      n.appendChild(t);
    }
    return n;
  }
  function keyRow() {
    if (!keyText) { return null; }
    var k = div('cal-skey');
    d.legend.forEach(function (l) {
      var sp = document.createElement('span');
      var sw = document.createElement('i');
      sw.style.background = calColor({ series: l.series });
      sp.appendChild(sw);
      sp.appendChild(document.createTextNode(l.label));
      k.appendChild(sp);
    });
    return k;
  }
  /** The seven pills; `times`: the first event's time under the date (wide). */
  function pills(times) {
    var row = div('cal-strip');
    for (var i = 0; i < 7; i++) {
      var day = calAdd(start, i), evs = byDay[day] || [];
      var cell = calPillCell(day, evs, today);
      if (times) {
        var live = evs.filter(function (e) { return !e.struck; });
        var t = live.length ? (/^(\d{1,2}(:\d\d)? [AP]M)/.exec(live[0].title) || [])[1] || '•' : '';
        cell.appendChild(div('cal-stime', t ? t.replace(':00', '').replace(' ', '') + (live.length > 1 ? ' +' + (live.length - 1) : '') : ''));
      }
      row.appendChild(cell);
    }
    return row;
  }
  function head(withRange, withKey) {
    var h = div('cal-head');
    if (d.label) { h.appendChild(div('w-label', d.label)); }
    h.appendChild(nav(withRange));
    if (withKey) { var k = keyRow(); if (k) { k.classList.add('cal-skey-inline'); h.appendChild(k); } }
    return h;
  }

  if (sz.h === 's') {
    // One line: the days, with the arrows round them where the width allows.
    if (sz.w === 's') { el.appendChild(pills(false)); }
    else {
      var line = div('cal-sline');
      if (sz.w === 'l' && d.label) { line.appendChild(div('w-label', d.label)); }
      line.appendChild(arrow('‹', 'Previous week', -1));
      line.appendChild(pills(false));
      line.appendChild(arrow('›', 'Next week', 1));
      el.appendChild(line);
    }
  } else if (sz.h === 'm') {
    el.appendChild(head(sz.w !== 's', sz.w === 'l'));
    el.appendChild(pills(sz.w === 'l'));
    if (sz.w === 'm' && room.h >= 90) { var km = keyRow(); if (km) { el.appendChild(km); } }
  } else if (sz.w === 's') {
    // Tall and narrow: a row per day -- the day, then what's on.
    el.appendChild(head(false, false));
    var list = div('cal-sdays');
    var per = Math.max(1, Math.floor((room.h - 28) / 7 / 16));       // lines a day can take
    for (var i = 0; i < 7; i++) {
      var day = calAdd(start, i), evs = byDay[day] || [];
      var r = div('cal-sdrow' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : ''));
      r.appendChild(div('cal-sdname', calParse(day).toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + calParse(day).getDate()));
      var what = div('cal-sdwhat');
      evs.slice(0, per).forEach(function (e) { what.appendChild(calChip(e, day, false)); });
      if (evs.length > per) { what.appendChild(div('cal-more', '+' + (evs.length - per))); }
      r.appendChild(what);
      if (evs.length) { calDayPeek(r, day, evs, today); }
      list.appendChild(r);
    }
    el.appendChild(list);
  } else if (sz.w === 'm') {
    // Tall: the days, then the week's events as a list, as many as fit.
    el.appendChild(head(true, false));
    el.appendChild(pills(false));
    var evs7 = [];
    for (var j = 0; j < 7; j++) {
      var dj = calAdd(start, j);
      (byDay[dj] || []).forEach(function (e) { evs7.push({ day: dj, e: e }); });
    }
    var room2 = room.h - 24 - 40 - (keyText ? 18 : 0);
    var fit = Math.max(0, Math.floor(room2 / 19));
    var ul = div('cal-slist');
    evs7.slice(0, evs7.length > fit ? Math.max(0, fit - 1) : fit).forEach(function (x) {
      var li = div('cal-slrow' + (x.day < today ? ' cal-past' : ''));
      li.appendChild(div('cal-sldate', calParse(x.day).toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + calParse(x.day).getDate()));
      li.appendChild(calChip(x.e, x.day, false));
      ul.appendChild(li);
    });
    if (evs7.length > fit && fit > 0) { ul.appendChild(div('cal-more', '+' + (evs7.length - fit + 1) + ' more this week')); }
    if (!evs7.length) { ul.appendChild(div('w-sub', 'Nothing on this week.')); }
    el.appendChild(ul);
    var kt = keyRow();
    if (kt) { el.appendChild(kt); }
  } else {
    // Tall and long: seven columns of events.
    el.appendChild(head(true, true));
    var grid = div('cal-week cal-sweek');
    var lines = Math.max(1, Math.floor((room.h - 24 - 18) / 34));     // a chip: two lines of title
    for (var k = 0; k < 7; k++) {
      var dk = calAdd(start, k), ek = byDay[dk] || [];
      var col = div('cal-col' + (dk === today ? ' cal-today' : '') + (dk < today ? ' cal-past' : ''));
      col.appendChild(div('cal-h', calName(dk, today, false)));
      var fitK = ek.length > lines ? lines - 1 : ek.length;
      ek.slice(0, fitK).forEach(function (e) { col.appendChild(calChip(e, dk, false)); });
      if (ek.length > fitK) { col.appendChild(div('cal-more', '+' + (ek.length - fitK))); }
      if (ek.length) { calDayPeek(col, dk, ek, today); }
      grid.appendChild(col);
    }
    el.appendChild(grid);
  }
  if (d.warnings && d.warnings.length) { el.appendChild(div('w-sub cal-warn', '⚠ ' + d.warnings.join(' · '))); }
}

function calNav(mode, step, sp, today, agenda, d, go, roomW) {
  var nav = div('cal-nav');
  function btn(text, label, n, ok) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.disabled = !ok;
    b.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    b.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); go(n); });
    return b;
  }
  var unit = mode === 'week' ? 'week' : mode === 'agenda' ? '30 days' : 'month';
  nav.appendChild(btn('‹', 'Previous ' + unit, step - 1,
                      calCovered(d, calSpan(mode, step - 1, today), today)));
  var name = div('cal-month-name', calSpanName(mode, sp, today));
  // Not needed: the agenda's "next 7/30 days", or a narrow week whose column
  // heads already say the dates (and the header has no room for it).
  if ((agenda && step === 0) || (mode === 'week' && roomW < 600)) { name.hidden = true; }
  nav.appendChild(name);
  nav.appendChild(btn('›', 'Next ' + unit, step + 1,
                      calCovered(d, calSpan(mode, step + 1, today), today)));
  if (step !== 0) { nav.appendChild(btn('Today', 'Back to today', 0, true)); }
  return nav;
}

/* --- people's calendars at small sizes -----------------------------------------
 * The definition's Layout (providers.ChoreboardCalendar) -> width x height:
 *              short width         medium width        long width
 *   short      today: initials     today: names        the week: initials
 *   medium     small week          week                week with names
 *   tall       a row per day       week (tall)         week (tall, names)
 * The short ones and "a row per day" are drawn here; the rest are the week. */
var CHORE_FIXED = { 'today, initials': 'ss', 'today, names': 'ms', 'week of initials': 'ls',
                    'small week': 'sm', 'week': 'mm', 'week with names': 'lm',
                    'a row per day': 'st', 'tall week': 'mt', 'tall week with names': 'lt' };

function calChoreCompact(el, d, o, clay, room) {
  CAL_RENDER = { defId: String(o.key || '').replace(/^def/, ''), d: d };
  var today = calDay(new Date());
  var byDay = {};
  d.events.forEach(function (e) { var k = calWhen(e); if (k) { (byDay[k] = byDay[k] || []).push(e); } });
  var who = (d.legend || []).map(function (l) { return l.label; }).join(', ');
  el.title = (d.label || '') + (who ? ' — ' + who : '');
  if (clay === 'ss' || clay === 'ms') {
    // Today, on one line: who has what, as much as fits.
    var evs = byDay[today] || [];
    var line = div('cal-cline');
    if (clay === 'ms') { line.appendChild(div('cal-cline-h', 'Today')); }
    var level = clay === 'ss' ? 2 : 3;
    var per = clay === 'ss' ? 36 : 84;
    var fit = Math.max(1, Math.floor((room.w - (clay === 'ms' ? 46 : 0)) / per));
    evs.slice(0, evs.length > fit ? fit - 1 : fit).forEach(function (e) { line.appendChild(calPersonChip(e, level, false)); });
    if (evs.length > fit) { line.appendChild(div('cal-more', '+' + (evs.length - fit + 1))); }
    if (!evs.length) { line.appendChild(div('w-sub', 'Nothing today')); }
    if (evs.length) { calDayPeek(line, today, evs, today); }
    el.appendChild(line);
    return;
  }
  var first = calWeekStart(d);
  var start = calAdd(today, -((calParse(today).getDay() - first + 7) % 7));
  if (clay === 'ls') {
    // The week on one line: each day, and the initials of who has something.
    var row = div('cal-cweek');
    if (d.label) { row.appendChild(div('w-label', d.label)); }
    var days = div('cal-cdays');
    for (var i = 0; i < 7; i++) {
      var day = calAdd(start, i), dv = byDay[day] || [];
      var cell = div('cal-cday' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : ''));
      cell.appendChild(div('cal-sn', String(calParse(day).getDate())));
      var ini = div('cal-cinits');
      dv.slice(0, 3).forEach(function (e) {
        var b = document.createElement('i');
        b.className = 'cal-init' + (e.struck ? ' cal-struck' : '');
        b.style.background = calColor(e);
        b.textContent = e.initial || '?';
        choreMark(b, e);
        ini.appendChild(b);
      });
      if (dv.length > 3) { ini.appendChild(div('cal-more', '+' + (dv.length - 3))); }
      cell.appendChild(ini);
      if (dv.length) { calDayPeek(cell, day, dv, today); }
      days.appendChild(cell);
    }
    row.appendChild(days);
    el.appendChild(row);
    return;
  }
  // 'st': a row per day -- the day, then who has what.
  var head = div('cal-head');
  if (d.label) { head.appendChild(div('w-label', d.label)); }
  el.appendChild(head);
  var list = div('cal-sdays');
  // Chips a day: as many lines as its share of the height holds (18px a line),
  // as many across as fit (~70px a chip); the rest as "+N".
  var lines = Math.max(1, Math.floor((room.h - 28) / 7 / 18));
  var across = Math.max(1, Math.floor((room.w - 60) / 70));
  var lv = calLevel(room.w - 56);
  for (var j = 0; j < 7; j++) {
    var dj = calAdd(start, j), ej = byDay[dj] || [];
    var r = div('cal-sdrow' + (dj === today ? ' cal-today' : '') + (dj < today ? ' cal-past' : ''));
    r.appendChild(div('cal-sdname', calName(dj, today, false)));
    var what = div('cal-sdwhat cal-sdpeople');
    var cap = lines * across;
    var fitJ = ej.length > cap ? Math.max(1, cap - 1) : ej.length;
    ej.slice(0, fitJ).forEach(function (e) { what.appendChild(calPersonChip(e, Math.min(lv, 3), false)); });
    if (ej.length > fitJ) { what.appendChild(div('cal-more', '+' + (ej.length - fitJ))); }
    r.appendChild(what);
    if (ej.length) { calDayPeek(r, dj, ej, today); }
    list.appendChild(r);
  }
  el.appendChild(list);
}

/* --- another view on hover ----------------------------------------------------
 * Resting on Week / Month / Agenda (not the one showing) opens that view over
 * the widget after the definition's delay; leaving both closes it. It is a
 * look, not a switch: a click on the button still switches. */
var CAL_VPEEK = null;       // { el, timer, closing }

function calViewPeekClose() {
  if (!CAL_VPEEK) { return; }
  clearTimeout(CAL_VPEEK.timer); clearTimeout(CAL_VPEEK.closing);
  if (CAL_VPEEK.el) { CAL_VPEEK.el.remove(); }
  CAL_VPEEK = null;
}

function calViewPeekOn(btn, d, mode, secs) {
  function later() {
    if (!CAL_VPEEK) { return; }
    clearTimeout(CAL_VPEEK.closing);
    CAL_VPEEK.closing = setTimeout(calViewPeekClose, 250);
  }
  btn.addEventListener('mouseenter', function () {
    if (CAL_VPEEK && CAL_VPEEK.btn === btn) { clearTimeout(CAL_VPEEK.closing); return; }
    calViewPeekClose();
    CAL_VPEEK = { btn: btn, timer: setTimeout(function () {
      if (!btn.isConnected || !CAL_VPEEK || CAL_VPEEK.btn !== btn) { return; }
      var pop = div('widget cal-vpeek');
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', mode[0].toUpperCase() + mode.slice(1) + ' view');
      pop.style.width = Math.min(640, window.innerWidth - 16) + 'px';
      document.body.appendChild(pop);
      var look = Object.assign({}, d.look || {}, { view_hover: 'off', title_pos: 'top' });
      renderCalendar(pop, Object.assign({}, d, { view: mode, look: look }), {});
      var r = btn.getBoundingClientRect();
      var w = pop.offsetWidth || 640, h = pop.offsetHeight || 340;
      pop.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
      pop.style.top = (r.bottom + 6 + h > window.innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
      pop.addEventListener('mouseenter', function () { if (CAL_VPEEK) { clearTimeout(CAL_VPEEK.closing); } });
      pop.addEventListener('mouseleave', later);
      CAL_VPEEK.el = pop;
    }, secs * 1000) };
  });
  btn.addEventListener('mouseleave', later);
}
document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { calViewPeekClose(); } });

/* --- actions: what the viewer may do with a chore ---------------------------
 * The payload says, per chore, what THIS viewer may do (`can`, decided by the
 * app behind the widget) and why not for the common ones (`cannot`). The sheet
 * offers exactly that; nav-api performs it as the viewer, and the app's own
 * rules have the last word -- its refusal is what the sheet shows. */
var CAL_SHEET = null;

/** A choreboard admin acting as someone else in this widget: 👤 picks who;
 *  "as Toby ✕" while it's on. Choreboard checks it on every call and
 *  records the admin with what they do. `asValue` turns a person id into the
 *  widget's `as` (the week's names its source: weekActAs). */
function calActAs(d, defId, asValue) {
  var wrap = div('cal-as');
  var stop = function (ev) { ev.stopPropagation(); };
  wrap.addEventListener('mousedown', stop);
  if (d.acting_as) {
    var chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'cal-as-on';
    // The person you are acting as, by face: avatar, "as Name", ✕ (the old 👤
    // stays as the fallback inside the avatar's box when there is no picture).
    chip.appendChild(personAvatar(d.acting_as.avatar || null, '', 22, document.createTextNode('👤')));
    chip.appendChild(document.createTextNode(' as ' + d.acting_as.name + ' ✕'));
    chip.title = 'You are acting as ' + d.acting_as.name + '; changes are recorded as you, as them. Click to stop.';
    chip.addEventListener('click', function (ev) {
      stop(ev); ev.preventDefault();
      delete WIDGET_AS[defId];
      calSheetClose();
      calRefresh(defId);
    });
    wrap.appendChild(chip);
    return wrap;
  }
  var b = document.createElement('button');
  b.type = 'button';
  b.className = 'cal-ib cal-as-pick';
  // Your own face with a switch mark: "be someone else". 👤 without a picture.
  if (d.me_avatar) {
    b.appendChild(personAvatar(d.me_avatar, '', 22, document.createTextNode('👤')));
    var sw = document.createElement('span');
    sw.className = 'cal-as-sw';
    sw.setAttribute('aria-hidden', 'true');
    sw.textContent = '⇄';
    b.appendChild(sw);
  } else {
    b.textContent = '👤';
  }
  b.title = 'Act as someone else';
  b.setAttribute('aria-label', 'Act as someone else');
  b.setAttribute('aria-haspopup', 'menu');
  b.addEventListener('click', function (ev) {
    stop(ev); ev.preventDefault();
    // Floats on the page like the action sheet: a menu inside the widget is
    // clipped by it.
    var r = b.getBoundingClientRect();
    calSheetClose();
    var pop = div('w-peek cal-sheet cal-as-menu');
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', 'Act as');
    pop.addEventListener('click', stop);
    pop.appendChild(div('cal-as-h', 'Act as:'));
    (d.people || []).forEach(function (p) {
      var it = document.createElement('button');
      it.type = 'button';
      it.setAttribute('role', 'menuitem');
      it.className = 'cal-as-chip';
      if (p.avatar) { it.appendChild(personAvatar(p.avatar, '', 22)); }
      it.appendChild(document.createTextNode(p.name));
      it.addEventListener('click', function (e2) {
        stop(e2); e2.preventDefault();
        WIDGET_AS[defId] = asValue ? asValue(p.id) : p.id;
        calSheetClose();
        calRefresh(defId);
      });
      pop.appendChild(it);
    });
    document.body.appendChild(pop);
    var pw = pop.offsetWidth || 220;
    pop.style.left = Math.min(Math.max(8, r.right - pw), Math.max(8, innerWidth - pw - 8)) + 'px';
    pop.style.top = Math.min(r.bottom + 4, Math.max(8, innerHeight - (pop.offsetHeight || 200) - 8)) + 'px';
    CAL_SHEET = pop;
    b.setAttribute('aria-expanded', 'true');
    var first = pop.querySelector('[role=menuitem]');
    if (first && first.focus) { first.focus(); }
  });
  wrap.appendChild(b);
  return wrap;
}

/** The bell's hover: the latest notifications, unread first-marked, each a
 *  link to its own page in Choreboard. Floats on the page (a popover inside
 *  the widget is clipped), and stays while the pointer moves onto it. */
var CAL_NOTES = null;
function calNotesClose() {
  if (CAL_NOTES && CAL_NOTES.parentNode) { CAL_NOTES.parentNode.removeChild(CAL_NOTES); }
  CAL_NOTES = null;
}
function calAgo(iso) {
  var t = Date.parse(iso);
  if (isNaN(t)) { return ''; }
  var m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd';
}
function calNotesHover(bell, d) {
  var timer = null;
  function hideSoon() { clearTimeout(timer); timer = setTimeout(calNotesClose, 250); }
  function show() {
    clearTimeout(timer);
    if (CAL_NOTES && CAL_NOTES.owner === bell) { return; }
    calNotesClose();
    var r = bell.getBoundingClientRect();
    var pop = div('w-peek cal-sheet cal-notes');
    pop.owner = bell;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Notifications');
    pop.addEventListener('mouseenter', function () { clearTimeout(timer); });
    pop.addEventListener('mouseleave', hideSoon);
    pop.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    pop.appendChild(div('cal-sheet-h', d.unread > 0 ? d.unread + ' unread' : 'Notifications'));
    if (!d.notes.length) { pop.appendChild(div('w-sub', 'Nothing yet.')); }
    d.notes.forEach(function (n) {
      var it = document.createElement(n.url ? 'a' : 'div');
      it.className = 'cal-note-item' + (n.read ? '' : ' unread');
      if (n.url) { it.href = n.url; it.target = '_blank'; it.rel = 'noopener'; }
      var top = div('cal-note-t');
      top.appendChild(document.createTextNode(n.title));
      var ago = document.createElement('span');
      ago.className = 'w-sub';
      ago.textContent = calAgo(n.at);
      top.appendChild(ago);
      it.appendChild(top);
      if (n.body) { it.appendChild(div('w-sub cal-note-b', n.body)); }
      pop.appendChild(it);
    });
    if (d.inbox_url) {
      var all = document.createElement('a');
      all.className = 'cal-note-all';
      all.href = d.inbox_url; all.target = '_blank'; all.rel = 'noopener';
      all.textContent = 'Open the inbox ›';
      pop.appendChild(all);
    }
    document.body.appendChild(pop);
    var pw = pop.offsetWidth || 300;
    pop.style.left = Math.min(Math.max(8, r.left), Math.max(8, innerWidth - pw - 8)) + 'px';
    pop.style.top = Math.min(r.bottom + 4, Math.max(8, innerHeight - (pop.offsetHeight || 200) - 8)) + 'px';
    CAL_NOTES = pop;
  }
  bell.addEventListener('mouseenter', show);
  bell.addEventListener('focus', show);
  bell.addEventListener('mouseleave', hideSoon);
  bell.addEventListener('blur', hideSoon);
}

var CAL_SHEET_FOR = null;    // the chip whose actions are open inline in a day pop-up

function calSheetClose() {
  if (CAL_SHEET && CAL_SHEET.parentNode) { CAL_SHEET.parentNode.removeChild(CAL_SHEET); }
  CAL_SHEET = null;
  CAL_SHEET_FOR = null;
}

/** `asId`: who the chore's payload was fetched as (its `acting_as`), so an
 *  action from the week -- whose `as` is the week's, not the source's -- is
 *  done as the person the sheet showed. */
function calAct(defId, action, params, asId) {
  return fetch('api/widgets/' + defId + '/action', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: action, params: params || {}, as: asId || undefined })
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (b) {
      if (!r.ok) { throw new Error(b.detail || ('HTTP ' + r.status)); }
      return b.result || {};
    });
  });
}

function calRefresh(defId) {
  if (typeof WIDGET_DATA === 'object' && WIDGET_DATA[defId]) { WIDGET_DATA[defId].at = 0; }
  if (typeof fetchWidgetData === 'function') { fetchWidgetData(defId); }
}

/* The sheet's actions, as icons (label in the tooltip and for screen readers).
 * [action, icon, label, needs]. `needs` is what the form asks first; '' runs
 * at once. Rarer ones go in the ⋯ menu. */
var CAL_ICONS = [
  ['done', '✓', 'Mark done', ''],
  ['covered', '✓⁺', 'Someone else did it', 'person'],
  ['propose_swap', '⇄', 'Ask to swap', 'swap'],
  ['swap', '⇄', 'Swap', 'swap'],
  ['give', '⇄⁺', 'Give to someone', 'person note'],
  ['propose_give', '⇄⁺', 'Ask someone to take it', 'person note'],
  ['skip', '⏭', 'Skip this day', 'note'],
  ['failed', '✗', 'Missed', 'deduct note'],
  ['undo', '↶', 'Undo', 'note'],
  ['undo_swap', '⇄↶', 'Undo the swap', ''],
  ['request_undo', '⇄↶', 'Ask to undo the swap', 'note']
];
var CAL_MORE = [
  ['failed_covered', '✗⁺', 'Missed, someone covered', 'person deduct note'],
  ['skipped', '∅', 'Not needed', '']
];

function calSheet(anchor, e, defId, d, also) {
  // Measure BEFORE closing anything: the chip may be inside the day popover,
  // and a removed element measures as 0,0 -- the sheet flew to the corner.
  var r = anchor.getBoundingClientRect();
  var openFor = CAL_SHEET_FOR;
  // A second click on the same chore closes its floating sheet, as it folds
  // the inline one; another chore switches to its own.
  var again = CAL_SHEET && CAL_SHEET.owner === anchor;
  calSheetClose();
  if (again) { return; }
  var inPopover = CAL_DAY && CAL_DAY.el && CAL_DAY.el.contains(anchor);
  if (!inPopover && typeof calDayClose === 'function') { calDayClose(); }
  // In a day pop-up: the actions open right under the chore, inside it, and
  // pin it. A second click on the same chore folds them away.
  if (inPopover && openFor === anchor) { return; }
  CAL_SHEET_FOR = inPopover ? anchor : null;
  if (inPopover) { calDayPin(); }
  var pop = div('w-peek cal-sheet' + (inPopover ? ' cal-sheet-inline' : ''));
  pop.owner = anchor;
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', (e.name || e.title) + ', ' + (e.who || ''));
  pop.addEventListener('click', function (ev) { ev.stopPropagation(); });
  pop.addEventListener('mouseleave', function (ev) { ev.stopPropagation(); });
  pop.appendChild(div('cal-sheet-h', (e.icon ? e.icon + ' ' : '') + (e.name || e.title)));
  pop.appendChild(div('w-sub', (e.who || '') + (e.detail ? ' · ' + e.detail : '') + ' · ' +
    calParse(e.date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })));
  if (e.covered) {
    pop.appendChild(div('cal-note', e.covered.missed
      ? e.covered.for + ' missed it; ' + e.who + ' covered.'
      : e.who + ' did it for ' + e.covered.for + '.'));
  }
  var err = div('cal-err');
  err.setAttribute('role', 'alert');
  var body = div('cal-sheet-b');
  var can = e.can || [];
  var settle = null;          // an admin's answer to a pending swap on this day

  function run(action, extra) {
    err.textContent = '';
    var params = { key: e.key };
    if (settle) { params.pending = settle; }
    if (e.outcome_id) { params.outcome_id = e.outcome_id; }
    if (e.pending) { params.request = e.pending.id; }
    if (e.group) { params.group = e.group; }
    Object.keys(extra || {}).forEach(function (k) { params[k] = extra[k]; });
    pop.classList.add('busy');
    return calAct(defId, action, params, d && d.acting_as ? d.acting_as.id : null).then(function (res) {
      pop.classList.remove('busy');
      if (action !== 'candidates') {
        // Done from a day's pop-up: it comes back with the new state once its
        // widget has redrawn (calDayPeek), rather than closing on you.
        var day = CAL_DAY && CAL_DAY.el && CAL_DAY.el.contains(anchor) ? CAL_DAY : null;
        calSheetClose();
        if (day) {
          calDayClose();
          if (day.def != null) { CAL_REOPEN = { def: day.def, day: day.day, until: Date.now() + 15000 }; }
        }
        calRefresh(defId);
        if (also) { calRefresh(also); }
      }
      return res;
    }, function (x) {
      pop.classList.remove('busy');
      err.textContent = x.message;
      throw x;
    });
  }
  function choose(a) {
    // An admin changing a day in a pending swap settles it first: ask how.
    if (e.pending && !settle && ['give', 'skip', 'swap'].indexOf(a[0]) >= 0) { calSettle(body, a, e, function (how) {
      settle = how;
      choose(a);
    }); return; }
    if (!a[3]) { run(a[0], {}).catch(function () {}); return; }
    calSheetForm(body, a, e, d, run);
  }

  if (e.pending) {
    var p = div('cal-note');
    p.appendChild(document.createTextNode((e.pending.kind === 'undo'
      ? '⇄↶ Undo pending: ' + e.pending.from + ' asked to undo this swap'
      : e.pending.kind === 'give'
        ? '⇄⁺ Hand-off pending: ' + e.pending.from + ' asked ' + e.pending.to + ' to take this'
        : '⇄ Swap pending: ' + e.pending.from + ' ⇄ ' + e.pending.to) +
      (e.pending.reason ? ' — ' + e.pending.reason : '') + '. Nothing changes until ' + e.pending.to + ' approves. '));
    [['approve_swap', e.pending.kind === 'give' ? 'Accept' : 'Approve'], ['decline_swap', 'Decline'],
     ['cancel_swap', 'Cancel request']].forEach(function (x) {
      if (can.indexOf(x[0]) < 0) { return; }
      var b = document.createElement('button');
      b.type = 'button';
      b.className = x[0] === 'approve_swap' ? 'primary' : '';
      b.textContent = x[1];
      b.addEventListener('click', function () { run(x[0], {}).catch(function () {}); });
      p.appendChild(b);
    });
    pop.appendChild(p);
  }

  var bar = div('cal-icons');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Actions');
  CAL_ICONS.forEach(function (a) {
    if (can.indexOf(a[0]) < 0 || ((a[0] === 'propose_swap' || a[0] === 'propose_give') && e.pending)) { return; }
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'cal-ib' + (a[0] === 'done' ? ' primary' : '');
    b.textContent = a[1];
    b.title = a[2];
    b.setAttribute('aria-label', a[2]);
    b.addEventListener('click', function () { choose(a); });
    bar.appendChild(b);
  });
  var more = CAL_MORE.filter(function (a) { return can.indexOf(a[0]) >= 0; });
  if (more.length) {
    var mb = document.createElement('button');
    mb.type = 'button';
    mb.className = 'cal-ib';
    mb.textContent = '⋯';
    mb.title = 'More';
    mb.setAttribute('aria-label', 'More');
    mb.setAttribute('aria-haspopup', 'menu');
    mb.setAttribute('aria-expanded', 'false');
    var menu = div('cal-menu');
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    more.forEach(function (a) {
      var it = document.createElement('button');
      it.type = 'button';
      it.setAttribute('role', 'menuitem');
      it.textContent = a[1] + ' ' + a[2];
      it.addEventListener('click', function () { menu.hidden = true; choose(a); });
      menu.appendChild(it);
    });
    mb.addEventListener('click', function () {
      menu.hidden = !menu.hidden;
      mb.setAttribute('aria-expanded', String(!menu.hidden));
    });
    bar.appendChild(mb);
    bar.appendChild(menu);
  }
  if (!bar.children.length && !e.pending) { bar.appendChild(div('w-sub', 'Nothing you can do with this one.')); }
  body.appendChild(bar);
  var WHY = { done: 'Done', propose_swap: 'Swap', undo: 'Undo', undo_swap: 'Undo swap', request_undo: 'Undo swap' };
  Object.keys(e.cannot || {}).forEach(function (k) {
    if (WHY[k]) { body.appendChild(div('w-sub cal-why', WHY[k] + ': ' + e.cannot[k] + '.')); }
  });
  pop.appendChild(body);
  pop.appendChild(err);

  if (inPopover) {
    anchor.parentNode.insertBefore(pop, anchor.nextSibling);
    CAL_SHEET = pop;
    var f1 = pop.querySelector('button');
    if (f1 && f1.focus) { f1.focus(); }
    return;
  }
  document.body.appendChild(pop);
  // At the chore: just below it, or above if the bottom is close; aligned to
  // its left edge; never off screen.
  var pw = pop.offsetWidth || 280, ph = pop.offsetHeight || 140;
  var below = r.bottom + 4, above = r.top - 4 - ph;
  var top = below + ph <= innerHeight - 8 || above < 8 ? below : above;
  pop.style.left = Math.min(Math.max(8, r.left), Math.max(8, innerWidth - pw - 8)) + 'px';
  pop.style.top = Math.min(Math.max(8, top), Math.max(8, innerHeight - ph - 8)) + 'px';
  CAL_SHEET = pop;
  var first = pop.querySelector('button');
  if (first && first.focus) { first.focus(); }
}

/** Before an admin's change to a day in a pending swap: approve it (the swap
 *  happens, then this) or decline it (the request is dropped, then this). */
function calSettle(body, a, e, then) {
  body.innerHTML = '';
  var undo = e.pending.kind === 'undo';
  body.appendChild(div('cal-sheet-t', a[1] + ' ' + a[2]));
  body.appendChild(div('cal-note', '⇄ This day is in a pending ' + (undo ? 'request to undo a swap' : 'swap') +
    ' (' + e.pending.from + ' asked ' + e.pending.to + (e.pending.reason ? ' — ' + e.pending.reason : '') + '). ' +
    'Doing this settles it first: approving ' + (undo ? 'undoes the swap' : 'makes the swap') +
    ', declining drops the request.'));
  var row = div('cal-settle');
  [['approve', 'Approve it, then ' + a[2].toLowerCase(), 'primary'],
   ['decline', 'Decline it, then ' + a[2].toLowerCase(), '']].forEach(function (x) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = x[2];
    b.textContent = x[1];
    b.addEventListener('click', function () { then(x[0]); });
    row.appendChild(b);
  });
  body.appendChild(row);
  var first = body.querySelector('button');
  if (first && first.focus) { first.focus(); }
}

function calDate(iso) {
  return calParse(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** The details an action needs, asked for in the sheet. */
function calSheetForm(body, a, e, d, run) {
  body.innerHTML = '';
  var f = document.createElement('form');
  f.className = 'cal-sheet-form';
  f.appendChild(div('cal-sheet-t', a[1] + ' ' + a[2]));
  var fields = {};
  function field(label, input) {
    var l = document.createElement('label');
    l.appendChild(document.createTextNode(label));
    l.appendChild(input);
    f.appendChild(l);
    return input;
  }
  var needs = a[3].split(' ');
  if (needs.indexOf('person') >= 0) {
    var sel = document.createElement('select');
    (d.people || []).forEach(function (p) {
      if (p.id === e.person_id) { return; }
      var op = document.createElement('option');
      op.value = p.id; op.textContent = p.name;
      sel.appendChild(op);
    });
    fields.person = field(a[0] === 'give' ? 'Give it to' : a[0] === 'propose_give' ? 'Ask' : 'Who did it', sel);
  }
  if (needs.indexOf('deduct') >= 0) {
    var n = document.createElement('input');
    n.type = 'number'; n.min = '0'; n.value = '0';
    fields.deduct = field('Points to take from ' + (e.who || 'them') + ' (0 for none)', n);
  }
  if (needs.indexOf('swap') >= 0) { fields.swap = calSwapPicker(f, run, e.date, calWeekStart(d)); }
  var note = document.createElement('input');
  note.type = 'text';
  var noteRequired = needs.indexOf('note') >= 0 || needs.indexOf('swap') >= 0 || a[0] === 'covered';
  if (noteRequired) { fields.note = field(a[0] === 'undo' ? 'Why undo it?' : a[0] === 'request_undo' ? 'Why undo the swap?' : 'Why?', note); }
  if (a[0] === 'propose_swap' || a[0] === 'propose_give') {
    f.appendChild(div('w-sub', 'They\'ll be asked to ' + (a[0] === 'propose_give' ? 'accept' : 'approve') +
      ' it; nothing changes until they do.'));
  }
  var go = document.createElement('button');
  go.type = 'submit';
  go.className = 'primary';
  go.textContent = a[0] === 'propose_swap' || a[0] === 'propose_give' || a[0] === 'request_undo' ? 'Ask them' : a[2];
  f.appendChild(go);
  f.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var p = {};
    if (fields.person) { p.person_id = Number(fields.person.value); p.done_by = Number(fields.person.value); }
    if (fields.deduct) { p.deduct = Math.max(0, Number(fields.deduct.value) || 0); }
    if (fields.swap) {
      var picked = fields.swap.querySelector('input[name=cal-swap]:checked');
      if (!picked) { return; }
      p.other = picked.value;
    }
    if (noteRequired) {
      if (!note.value.trim()) { note.focus(); return; }
      p.note = note.value.trim();
    }
    run(a[0], p).catch(function () { /* the sheet shows the error */ });
  });
  body.appendChild(f);
}

/** The other side of a swap, in two steps: choose a person or a date (a
 *  toggle), then one of that person's chores (by date) or that date's chores
 *  (by person). Candidates come from the app: other people's open chores. */
/** The swap's last step: a small calendar (week or month) where only the
 *  days you could swap with can be picked and your own day is marked -- or
 *  the same days as a plain list. Each pickable day holds a radio named
 *  cal-swap, which is what the form reads. The view is remembered. */
var CAL_SWAP_VIEW_KEY = 'nav.swapView';
function calDayPicker(days, own, weekStart) {
  var box = div('cal-daypick');
  var view = 'month';
  try { view = localStorage.getItem(CAL_SWAP_VIEW_KEY) || 'month'; } catch (e) { /* fine */ }
  var anchor = days.length ? days[0].date : calDay(new Date());
  var picked = days.length ? days[0].key : null;
  var byDate = {};
  days.forEach(function (c) { byDate[c.date] = byDate[c.date] || c; });
  var today = calDay(new Date());
  var first = weekStart >= 0 && weekStart <= 6 ? weekStart : 0;

  function radio(c, label, cls) {
    var l = document.createElement('label');
    l.className = cls;
    var r = document.createElement('input');
    r.type = 'radio'; r.name = 'cal-swap'; r.value = c.key;
    r.checked = c.key === picked;
    r.addEventListener('change', function () { picked = c.key; draw(); });
    l.appendChild(r);
    l.appendChild(document.createTextNode(label));
    return l;
  }
  function draw() {
    box.textContent = '';
    var bar = div('cal-dp-bar');
    var seg = div('cal-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Calendar view');
    [['week', 'Week'], ['month', 'Month'], ['list', 'Agenda']].forEach(function (m) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = m[1];
      b.setAttribute('aria-pressed', String(view === m[0]));
      b.addEventListener('click', function () {
        view = m[0];
        try { localStorage.setItem(CAL_SWAP_VIEW_KEY, view); } catch (e) { /* fine */ }
        draw();
      });
      seg.appendChild(b);
    });
    bar.appendChild(seg);
    box.appendChild(bar);
    var group = div(view === 'list' ? 'cal-radios' : 'cal-mini');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', 'Which day');
    if (view === 'list') {
      days.forEach(function (c) {
        group.appendChild(radio(c, ' ' + calDate(c.date) + (c.window ? ' (' + c.window + ')' : ''), 'cal-cand'));
      });
      box.appendChild(group);
      return;
    }
    var a = calParse(anchor), from, to, title;
    if (view === 'week') {
      from = calAdd(anchor, -((a.getDay() - first + 7) % 7));
      to = calAdd(from, 6);
      title = 'Week of ' + calDate(from);
    } else {
      var m1 = calDay(new Date(a.getFullYear(), a.getMonth(), 1));
      var mEnd = calDay(new Date(a.getFullYear(), a.getMonth() + 1, 0));
      from = calAdd(m1, -((calParse(m1).getDay() - first + 7) % 7));
      to = calAdd(mEnd, (first + 6 - calParse(mEnd).getDay() + 7) % 7);
      title = a.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    }
    var nav = div('cal-dp-nav');
    [['‹', -1], [title, 0], ['›', 1]].forEach(function (x) {
      if (!x[1]) { nav.appendChild(div('cal-dp-title', x[0])); return; }
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = x[0];
      b.setAttribute('aria-label', (x[1] < 0 ? 'Previous ' : 'Next ') + view);
      b.addEventListener('click', function () {
        if (view === 'week') { anchor = calAdd(anchor, 7 * x[1]); }
        else { var p = calParse(anchor); anchor = calDay(new Date(p.getFullYear(), p.getMonth() + x[1], 1)); }
        draw();
      });
      nav.appendChild(b);
    });
    box.appendChild(nav);
    for (var i = 0; i < 7; i++) {
      var w = new Date(2024, 0, 7 + ((first + i) % 7));      // a known Sunday, plus offsets
      group.appendChild(div('cal-dow', w.toLocaleDateString(undefined, { weekday: 'narrow' })));
    }
    var month = calParse(anchor).getMonth();
    for (var d = from; d <= to; d = calAdd(d, 1)) {
      var c = byDate[d];
      var cls = 'cal-dp' + (c ? ' ok' : '') + (c && c.key === picked ? ' on' : '') + (d === own ? ' own' : '') +
        (d === today ? ' today' : '') + (view === 'month' && calParse(d).getMonth() !== month ? ' outside' : '');
      var n = String(calParse(d).getDate());
      if (c) {
        var l = radio(c, n, cls);
        l.title = calDate(d) + (c.window ? ' (' + c.window + ')' : '');
        group.appendChild(l);
      } else {
        var sp = div(cls, n);
        if (d === own) { sp.title = 'Your day'; }
        group.appendChild(sp);
      }
    }
    box.appendChild(group);
    var key = div('w-sub cal-dp-key');
    key.innerHTML = '<i class="cal-dp own"></i> your day · <i class="cal-dp ok"></i> can swap';
    box.appendChild(key);
  }
  draw();
  return box;
}

/** The other side of a swap, in three steps (the same as in Choreboard
 *  itself): by person or by chore; which one; then the other; then the day.
 *  Each list shows only what still has days behind it, with a count. */
function calSwapPicker(form, run, own, weekStart) {
  var box = div('cal-swap');
  form.appendChild(box);
  var by = 'person', cands = [], first = null, second = null;
  var toggle = div('cal-seg');
  toggle.setAttribute('role', 'group');
  toggle.setAttribute('aria-label', 'Swap by');
  var list = div('cal-cands', 'Finding chores to swap with…');
  box.appendChild(toggle);
  box.appendChild(list);
  [['person', 'By person'], ['chore', 'By chore']].forEach(function (m) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = m[1];
    b.setAttribute('aria-pressed', String(by === m[0]));
    b.addEventListener('click', function () {
      by = m[0]; first = second = null;
      [].forEach.call(toggle.children, function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      draw();
    });
    toggle.appendChild(b);
  });
  function one(c) { return by === 'person' ? c.who : c.title; }
  function two(c) { return by === 'person' ? c.title : c.who; }
  function counts(rows, key) {
    var n = {}, order = [];
    rows.forEach(function (c) { var k = key(c); if (!n[k]) { n[k] = 0; order.push(k); } n[k]++; });
    order.sort(function (a, b) { return a.localeCompare(b); });
    return order.map(function (k) { return [k, n[k]]; });
  }
  function picks(rows, key, pick) {
    counts(rows, key).forEach(function (kv) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'cal-pick';
      b.textContent = kv[0] + ' (' + kv[1] + ')';
      b.addEventListener('click', function () { pick(kv[0]); draw(); });
      list.appendChild(b);
    });
  }
  function back(label, undo) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'cal-back';
    b.textContent = '‹ ' + label;
    b.addEventListener('click', function () { undo(); draw(); });
    list.appendChild(b);
  }
  function draw() {
    list.textContent = '';
    if (!cands.length) { list.textContent = 'Nothing of anyone else\'s in the next 12 weeks.'; return; }
    if (first === null) { picks(cands, one, function (k) { first = k; }); return; }
    var rows = cands.filter(function (c) { return one(c) === first; });
    back(first, function () { first = second = null; });
    if (second === null) { picks(rows, two, function (k) { second = k; }); return; }
    back(second, function () { second = null; });
    var days = rows.filter(function (c) { return two(c) === second; })
      .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    list.appendChild(calDayPicker(days, own, weekStart));
  }
  run('candidates', { weeks: 12 }).then(function (res) { cands = res.candidates || []; draw(); },
                                        function () { list.textContent = ''; });
  return box;
}

document.addEventListener('click', function () { if (CAL_SHEET) { calSheetClose(); } });
document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && CAL_SHEET) { calSheetClose(); } });

/** The week's 👤: an admin acts as someone in one chore source -- the week's
 *  `as` is "<source def>:<person>", so its chores carry that person's `can`
 *  and the sheet acts as them. One control per source that allows it (named
 *  when there are several), or only the one being acted in. */
function weekActAs(head, d) {
  var weekDef = CAL_RENDER && CAL_RENDER.defId;
  if (!weekDef) { return; }
  var rows = (d.rows || []).filter(function (r) { return r.def != null && (r.acting_as || r.can_act_as); });
  var on = rows.filter(function (r) { return r.acting_as; });
  // Asked as someone but no source is (refused; the week fell back): yourself.
  if (!on.length && typeof WIDGET_AS === 'object') { delete WIDGET_AS[weekDef]; }
  (on.length ? on.slice(0, 1) : rows).forEach(function (r) {
    var c = calActAs(r, weekDef, function (id) { return r.def + ':' + id; });
    if (rows.length > 1) {
      var b = c.querySelector('button');
      if (b) { b.title += ' in ' + r.label; b.setAttribute('aria-label', b.title); }
    }
    head.appendChild(c);
  });
}

/* --- the combined week (shape `week`, provider combined.week) ----------------
 * Seven narrow columns from the week's first day. Top: weather icon and
 * high/low; then an icon per "mark" source with something that day (Barclays);
 * then a row per calendar source -- initials (chores) or coloured dots
 * (releases). Everything else is in the day's popover: hover, focus or tap. */
function renderWeek(el, d, o) {
  o = o || {};
  CAL_WEEK_START = calWeekStart(d);
  // A chore acts through the widget it came from (its row: actions, people).
  var srcRows = {};
  (d.rows || []).forEach(function (r) { if (r.def != null) { srcRows[r.def] = r; } });
  CAL_RENDER = { defId: String(o.key || '').replace(/^def/, ''), d: d, rows: srcRows };
  var key = o.key || 'preview';
  var today = calDay(new Date());
  var step = CAL_STEP[key] || 0;
  var start = calAdd(calWeekOf(today), 7 * step);
  var covered = function (s) { return !d.range || (calAdd(s, 6) >= d.range[0] && s <= d.range[1]); };
  if (step && !covered(start)) { step = CAL_STEP[key] = 0; start = calWeekOf(today); }
  function redraw() { el.innerHTML = ''; renderWeek(el, d, o); }
  function byDay(evs) {
    var m = {};
    (evs || []).forEach(function (e) { var k = calWhen(e); if (k) { (m[k] = m[k] || []).push(e); } });
    return m;
  }
  var marks = (d.marks || []).map(function (m) { return { m: m, days: byDay(m.events) }; });
  var rows = (d.rows || []).map(function (r) { return { r: r, days: byDay(r.events) }; });
  var temp = (d.units && d.units.temp) || '°';
  var hasWx = Object.keys(d.weather || {}).length > 0;

  // The layout (WEEK_FIXED): pinned, or by size. The grid needs a header, the
  // day line and a line per thing it shows; below that it is one line, and
  // with room for a row per day or a list under the grid, it is tall.
  el.classList.remove('w-tight');      // measured at the normal padding
  var room = cellRoom(o, { S: [4, 2], M: [8, 4], L: [12, 4], XL: [16, 6] }, el);
  var need = 24 + 28 + (hasWx ? 16 : 0) + (marks.length ? 14 : 0) + 16 * Math.max(1, rows.length);
  // The compact grid: a header, one-line days, the weather, and everything
  // else merged onto one line a day.
  var needCompact = 22 + 16 + (hasWx ? 16 : 0) + 18;
  // Short of the full grid: less padding, so the compact one fits sooner.
  if (o.size && room.h < need && room.h + 14 >= needCompact) {
    el.classList.add('w-tight');
    room = { w: room.w + 16, h: room.h + 14 };
  }
  var code = WEEK_FIXED[d.layout];
  if (!code) {
    if (!o.size) { code = 'grid'; }      // no size (an old pop-up, a test): the classic grid
    else {
      var wsz = calStripSize(room, o.span, null, [needCompact, Math.max(need + 40, 150)]);
      code = wsz.w + wsz.h;
    }
  }
  el.dataset.wkLayout = code;
  if (code === 'grid') { code = 'lm'; }
  var ctx = { d: d, el: el, today: today, start: start, marks: marks, rows: rows, temp: temp, room: room, need: need };
  if (code[1] === 's') { weekLine(ctx, code); return; }
  if (code === 'st') { weekByDay(ctx); return; }
  if (code === 'sm' || (code[1] === 'm' && o.size && room.h < need && code[0] === 's')) {
    weekCompact(ctx, code, step, covered, redraw, key); return;
  }
  if (el.dataset.wkLayout !== 'grid' && code !== 'sm') { weekCards(ctx, code, step, covered, redraw, key); return; }

  var head = div('cal-head');
  if (d.label) { head.appendChild(div('w-label', d.label)); }
  weekActAs(head, d);
  var nav = div('cal-nav');
  function btn(text, label, n, ok) {
    var b = document.createElement('button');
    b.type = 'button'; b.textContent = text; b.title = label;
    b.setAttribute('aria-label', label);
    b.disabled = !ok;
    b.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    b.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); CAL_STEP[key] = n; redraw(); });
    return b;
  }
  nav.appendChild(btn('‹', 'Previous week', step - 1, covered(calAdd(start, -7))));
  if (code[0] !== 's') { nav.appendChild(div('cal-month-name', calSpanName('week', [start, calAdd(start, 6)], today))); }
  nav.appendChild(btn('›', 'Next week', step + 1, covered(calAdd(start, 7))));
  if (step) { nav.appendChild(btn('Today', 'Back to this week', 0, true)); }
  head.appendChild(nav);
  el.appendChild(head);

  var grid = div('wk-grid wk-' + code);
  // Narrow: no row labels (the pop-up names them); temperatures only where a
  // column has room for "45/33".
  var showLabels = code[0] !== 's' && code !== 'lt';      // big week: the names say what they are
  var colW = (room.w - (showLabels ? 60 : 0)) / 7;
  var showTemps = colW >= 44;
  var chips = code === 'lt';               // big week: names, not dots
  grid.style.gridTemplateColumns = (showLabels ? 'auto ' : '') + 'repeat(7, minmax(0, 1fr))';
  // Row labels down the left; the day columns are one cell each, stacked inside.
  var labels = div('wk-labels');
  labels.appendChild(div('wk-l wk-l-day', ''));
  if (Object.keys(d.weather || {}).length) { labels.appendChild(div('wk-l wk-l-wx', '')); }
  if (marks.length) { labels.appendChild(div('wk-l wk-l-mark', '')); }
  rows.forEach(function (x) { labels.appendChild(div('wk-l', x.r.label)); });
  if (showLabels) { grid.appendChild(labels); }

  for (var i = 0; i < 7; i++) {
    var day = calAdd(start, i);
    var col = div('wk-col' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : ''));
    var h = div('wk-day');
    h.appendChild(div('wk-dow', calParse(day).toLocaleDateString(undefined, { weekday: 'narrow' })));
    h.appendChild(div('wk-n', String(calParse(day).getDate())));
    col.appendChild(h);
    var wx = (d.weather || {})[day];
    if (Object.keys(d.weather || {}).length) {
      var w = div('wk-wx');
      if (wx) {
        if (typeof wxIcon === 'function' && wx.icon) { w.appendChild(wxIcon(wx.icon, true, 14)); }
        if (showTemps) { w.appendChild(div('wk-t', (wx.hi != null ? Math.round(wx.hi) : '–') + '/' + (wx.lo != null ? Math.round(wx.lo) : '–'))); }
        else { w.title = (wx.hi != null ? Math.round(wx.hi) : '–') + '/' + (wx.lo != null ? Math.round(wx.lo) : '–'); }
      }
      col.appendChild(w);
    }
    if (marks.length) {
      var mk = div('wk-marks');
      marks.forEach(function (x) { if (x.days[day]) { mk.appendChild(div('wk-mark', x.m.icon)); } });
      col.appendChild(mk);
    }
    var all = [];
    rows.forEach(function (x) {
      var evs = x.days[day] || [];
      var cell = div('wk-row');
      var people = evs.some(function (e) { return e.initial; });
      if (chips) {
        // Big week: the names themselves, as many as the row's share holds.
        cell.classList.add('wk-row-chips');
        var fitC = Math.max(1, Math.floor((room.h - need) / Math.max(1, rows.length) / 20) + 1);
        evs.slice(0, evs.length > fitC ? fitC - 1 : fitC).forEach(function (e) {
          cell.appendChild(e.initial ? calPersonChip(e, calLevel(colW - 4), false) : calChip(e, day, false));
        });
        if (evs.length > fitC) { cell.appendChild(div('wk-more', '+' + (evs.length - fitC + 1))); }
        col.appendChild(cell);
        all = all.concat(evs);
        return;
      }
      evs.slice(0, people ? 3 : 4).forEach(function (e) {
        if (people) {
          var s = choreMark(div('wk-init' + (e.struck ? ' cal-struck' : ''), e.initial), e);
          s.style.setProperty('--cal-c', calColor(e));
          calActive(s, e, CAL_RENDER);
          cell.appendChild(s);
        } else { cell.appendChild(calDot(e, day)); }
      });
      if (evs.length > (people ? 3 : 4)) { cell.appendChild(div('wk-more', '+' + (evs.length - (people ? 3 : 4)))); }
      col.appendChild(cell);
      all = all.concat(evs);
    });
    marks.forEach(function (x) { all = all.concat(x.days[day] || []); });
    col.dataset.peek = 'beside';
    col.dataset.day = day;
    (function (day, wx) {
      calDayPeek(col, day, all, today, function (pop) {
        if (wx) {
          var line = div('wk-pop-wx');
          if (typeof wxIcon === 'function' && wx.icon) { line.appendChild(wxIcon(wx.icon, true, 18)); }
          line.appendChild(document.createTextNode(' ' + (wx.text || '') + ' · ' +
            (wx.hi != null ? Math.round(wx.hi) + temp : '') + ' / ' + (wx.lo != null ? Math.round(wx.lo) + temp : '') +
            (wx.pop ? ' · ' + wx.pop + '% rain' : '')));
          pop.appendChild(line);
        }
        marks.forEach(function (x) {
          var evs = x.days[day] || [];
          if (!evs.length) { return; }
          pop.appendChild(div('wk-pop-h', x.m.icon + ' ' + x.m.label));
          evs.forEach(function (e) { pop.appendChild(calChip(e, day, true)); });
        });
        rows.forEach(function (x) {
          var evs = x.days[day] || [];
          if (!evs.length) { return; }
          var hdr = div('wk-pop-h', x.r.label);
          if (x.r.day_url) {
            var a = document.createElement('a');
            a.href = x.r.day_url + day; a.target = '_blank'; a.rel = 'noopener';
            a.className = 'wk-pop-link';
            a.textContent = 'open ›';
            hdr.appendChild(a);
          }
          pop.appendChild(hdr);
          evs.forEach(function (e) { pop.appendChild(e.initial ? calPersonChip(e, 4, true) : calChip(e, day, true)); });
        });
        if (!wx && !all.length) { pop.appendChild(div('w-sub', 'Nothing on.')); }
      });
    })(day, wx);
    grid.appendChild(col);
  }
  el.appendChild(grid);
  if (code === 'mt') { weekTodayList(ctx); }
  if (d.warnings && d.warnings.length) { el.appendChild(div('w-sub cal-warn', '⚠ ' + d.warnings.join(' · '))); }
}

/* --- the combined week's other layouts -----------------------------------------
 * The definition's Layout (providers.CombinedWeek) -> width x height:
 *              short width       medium width          long width
 *   short      today             today with names      week strip
 *   medium     small week        week                  week with temperatures
 *   tall       a row per day     week and today's list big week (names)
 * "medium" is however tall the grid needs: a header, the days, a line each for
 * the weather, the marks and every row. */
var WEEK_FIXED = { 'today': 'ss', 'today with names': 'ms', 'week strip': 'ls', 'small week': 'sm',
                   'week': 'mm', 'week with temperatures': 'lm', 'a row per day': 'st',
                   "week and today's list": 'mt', 'big week': 'lt' };

/** A mark's icon: a picture (an uploaded one or an https link) or the text. */
function weekMarkEl(m, px) {
  var ic = (m && m.icon) || '●';
  if (/^(https:\/\/|api\/images\/[0-9a-f]{64}$)/.test(ic)) {
    var im = document.createElement('img');
    im.className = 'wk-mimg';
    im.src = ic;
    im.alt = m.label || '';
    im.style.height = (px || 14) + 'px';
    return im;
  }
  return div('wk-mark', ic);
}

/** A row's app icon (choreboard's, for chores) when the page knows the app. */
function weekRowIcon(r) {
  if (!r || !r.app || typeof APPS === 'undefined' || typeof tileIcon !== 'function') { return null; }
  var a = APPS.filter(function (x) { return x.slug === r.app; })[0];
  if (!a) { return null; }
  var wrap = document.createElement('span');
  wrap.className = 'wk-appicon';
  wrap.title = r.label;
  wrap.appendChild(tileIcon(a));
  return wrap;
}

/** The week as a card a day -- the day and date (with the mark beside it),
 *  the weather, then the chores: initials at medium height, one line per
 *  chore (its icon, its name) when tall. Other rows are a dot per kind. The
 *  marks' details are on hover. */
function weekCards(ctx, code, step, covered, redraw, key) {
  var d = ctx.d, today = ctx.today, start = ctx.start, room = ctx.room;
  var head = div('cal-head');
  if (d.label) { head.appendChild(div('w-label', d.label)); }
  weekActAs(head, d);
  var nav = div('cal-nav');
  [['‹', 'Previous week', -1], ['›', 'Next week', 1]].forEach(function (x, i) {
    var b = document.createElement('button');
    b.type = 'button'; b.textContent = x[0]; b.title = x[1]; b.setAttribute('aria-label', x[1]);
    b.disabled = !covered(calAdd(start, 7 * x[2]));
    b.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    b.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); CAL_STEP[key] = step + x[2]; redraw(); });
    if (i === 1) { nav.appendChild(div('cal-month-name', calSpanName('week', [start, calAdd(start, 6)], today))); }
    nav.appendChild(b);
  });
  if (step) {
    var t = document.createElement('button');
    t.type = 'button'; t.textContent = 'Today'; t.title = 'Back to this week';
    t.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    t.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); CAL_STEP[key] = 0; redraw(); });
    nav.appendChild(t);
  }
  head.appendChild(nav);
  ctx.el.appendChild(head);
  var grid = div('wk-cards');
  var colW = (room.w - 6 * 4) / 7;
  var showTemps = colW >= 50;
  // Lines a card has for chores: what's left under its header and weather.
  var lines = Math.max(1, Math.floor((room.h - 24 - 20 - 18 - 8) / 19));
  var lvl = calLevel(colW - 8);
  for (var i = 0; i < 7; i++) {
    var day = calAdd(start, i), it = weekDay(ctx, day);
    var card = div('wk-card' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : ''));
    var h = div('wk-card-h');
    h.appendChild(div('wk-dow', calParse(day).toLocaleDateString(undefined, { weekday: colW >= 60 ? 'short' : 'narrow' })));
    h.appendChild(div('wk-n', String(calParse(day).getDate())));
    var mk = null;
    if (it.marks.length) {
      // Something on at the venue: a bigger, glowing mark, and a band on the card.
      mk = weekMarkEl(it.marks[0].m, 18);
      mk.classList.add('wk-card-mark');
      h.appendChild(mk);
      card.classList.add('wk-has-mark');
    }
    card.appendChild(h);
    var w = null;
    if (it.wx) {
      w = div('wk-card-wx');
      if (typeof wxIcon === 'function' && it.wx.icon) { w.appendChild(wxIcon(it.wx.icon, true, 14)); }
      var hl = (it.wx.hi != null ? Math.round(it.wx.hi) : '–') + '/' + (it.wx.lo != null ? Math.round(it.wx.lo) : '–');
      if (showTemps) { w.appendChild(div('wk-t', hl)); } else { w.title = hl; }
      card.appendChild(w);
    }
    var left = lines;
    it.rows.forEach(function (x) {
      if (!x.evs.length) { return; }
      var people = x.evs.some(function (e) { return e.initial; });
      // A line a chore wherever they fit (or all but a "+N" line do).
      if (people && (left >= x.evs.length || left >= 2)) {
        var fit = x.evs.length > left ? Math.max(1, left - 1) : x.evs.length;
        // Room for two lines a chore: names wrap rather than cut short -- but
        // only between words: when a day's longest word won't fit the line
        // (initial and icon off it, ~6.2px a letter), one line and an ellipsis.
        var textW = colW - 8 - 16 - 17 - 6;
        var longest = Math.max.apply(null, x.evs.map(function (e) {
          return Math.max.apply(null, String(e.name || e.title || '').split(/\s+/).map(function (w) { return w.length; }));
        }));
        var two = x.evs.length * 2 <= left && longest * 6.2 <= textW;
        x.evs.slice(0, fit).forEach(function (e) {
          var cl = weekChoreLine(e);
          if (two) { cl.classList.add('wk-cline-2'); }
          card.appendChild(cl);
        });
        if (x.evs.length > fit) { card.appendChild(div('wk-more', '+' + (x.evs.length - fit))); }
        left -= (two ? 2 : 1) * fit + (x.evs.length > fit ? 1 : 0);
      } else {
        card.appendChild(weekMarks(x.evs, day, Math.max(1, Math.floor((colW - 12) / 14))));
        left -= 1;
      }
    });
    weekPeek(ctx, card, day, it);
    weekItemPeeks(ctx, day, it, mk, w);
    grid.appendChild(card);
  }
  ctx.el.appendChild(grid);
}

/** One chore on one line: whose (their initial, in their colour), the chore's
 *  icon, its name -- cut short as the card narrows. Who and when on hover. */
function weekChoreLine(e) {
  var c = div('cal-chip cal-pchip wk-cline' + (e.done ? ' cal-done' : '') + (e.struck ? ' cal-struck' : ''));
  c.style.setProperty('--cal-c', calColor(e));
  var full = (e.who || e.initial || '') + ' — ' + (e.name || e.title || '') + (e.detail ? ' · ' + e.detail : '');
  c.title = full;
  c.setAttribute('aria-label', full);
  // A click opens its actions right here, as in the choreboard widget.
  calActive(c, e, CAL_RENDER);
  var line = div('cal-pline');
  var init = document.createElement('i');
  init.className = 'cal-init';
  init.style.background = calColor(e);
  init.textContent = e.initial || '?';
  choreMark(init, e);
  line.appendChild(init);
  if (e.icon) { line.appendChild(div('cal-ic', e.icon)); }
  line.appendChild(div('cal-t', e.name || e.title || ''));     // done: the tick is on the initial
  c.appendChild(line);
  return c;
}

/** Everything on a day: weather, marks, each row's events. */
function weekDay(ctx, day) {
  var out = { wx: (ctx.d.weather || {})[day], marks: [], rows: [] };
  ctx.marks.forEach(function (x) { (x.days[day] || []).forEach(function (e) { out.marks.push({ m: x.m, e: e }); }); });
  ctx.rows.forEach(function (x) { out.rows.push({ r: x.r, evs: x.days[day] || [] }); });
  return out;
}
function weekAll(day) {
  var out = day.marks.map(function (x) { return x.e; });
  day.rows.forEach(function (x) { out = out.concat(x.evs); });
  return out;
}
/** A row's events in a little space: initials for people, a dot per kind otherwise. */
function weekMarks(evs, day, n) {
  var box = div('wk-row');
  var people = evs.some(function (e) { return e.initial; });
  evs.slice(0, n).forEach(function (e) {
    if (people) {
      var s = choreMark(div('wk-init' + (e.struck ? ' cal-struck' : ''), e.initial), e);
      s.style.setProperty('--cal-c', calColor(e));
      calActive(s, e, CAL_RENDER);
      box.appendChild(s);
    } else { box.appendChild(calDot(e, day)); }
  });
  if (evs.length > n) { box.appendChild(div('wk-more', '+' + (evs.length - n))); }
  return box;
}

/** One line: today (ss, ms), or the week as seven small days (ls). */
function weekLine(ctx, code) {
  var d = ctx.d, today = ctx.today;
  ctx.el.title = d.label || '';
  if (code === 'ls') {
    var row = div('cal-cweek');
    if (d.label) { row.appendChild(div('w-label', d.label)); }
    var days = div('cal-cdays');
    for (var i = 0; i < 7; i++) {
      var day = calAdd(ctx.start, i), it = weekDay(ctx, day), all = weekAll(it);
      var cell = div('cal-cday wk-sday' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : ''));
      cell.appendChild(div('cal-sn', String(calParse(day).getDate())));
      if (it.wx && it.wx.icon && typeof wxIcon === 'function') { cell.appendChild(wxIcon(it.wx.icon, true, 13)); }
      if (it.marks.length) { cell.appendChild(weekMarkEl(it.marks[0].m, 13)); }
      var n = it.rows.reduce(function (a, x) { return a + x.evs.length; }, 0);
      if (n) { cell.appendChild(div('wk-count', String(n))); }
      if (all.length || it.wx || weekCanAdd(ctx, day)) { weekPeek(ctx, cell, day, it); }
      days.appendChild(cell);
    }
    row.appendChild(days);
    ctx.el.appendChild(row);
    return;
  }
  var it2 = weekDay(ctx, today);
  var line = div('cal-cline wk-line');
  if (code === 'ms') { line.appendChild(div('cal-cline-h', 'Today')); }
  if (it2.wx) {
    var w = div('wk-lwx');
    if (it2.wx.icon && typeof wxIcon === 'function') { w.appendChild(wxIcon(it2.wx.icon, true, 15)); }
    w.appendChild(div('wk-t', (it2.wx.hi != null ? Math.round(it2.wx.hi) : '–') + '/' + (it2.wx.lo != null ? Math.round(it2.wx.lo) : '–')));
    line.appendChild(w);
  }
  if (it2.marks.length) {
    var lm = div('wk-lmark');
    lm.appendChild(weekMarkEl(it2.marks[0].m, 15));
    lm.title = it2.marks.map(function (x) { return x.e.title; }).join('\n');
    ctx.el.title = (d.label || '') + ' — ' + lm.title;
    line.appendChild(lm);
  }
  it2.rows.forEach(function (x) {
    if (!x.evs.length) { return; }
    var g = div('wk-lrow');
    var ri = weekRowIcon(x.r);
    if (ri) { g.appendChild(ri); } else if (code === 'ms') { g.appendChild(div('wk-lrow-h', x.r.label)); }
    g.appendChild(weekMarks(x.evs, today, code === 'ms' ? 4 : 3));
    line.appendChild(g);
  });
  if (line.childNodes.length <= (code === 'ms' ? 1 : 0)) { line.appendChild(div('w-sub', 'Nothing today')); }
  weekPeek(ctx, line, today, it2);
  ctx.el.appendChild(line);
}

/** A row per day: the day, its weather, its marks, each row's initials or dots. */
function weekByDay(ctx) {
  var d = ctx.d, today = ctx.today;
  var head = div('cal-head');
  if (d.label) { head.appendChild(div('w-label', d.label)); }
  weekActAs(head, d);
  ctx.el.appendChild(head);
  var list = div('cal-sdays');
  for (var i = 0; i < 7; i++) {
    var day = calAdd(ctx.start, i), it = weekDay(ctx, day);
    var r = div('cal-sdrow wk-drow' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : ''));
    r.appendChild(div('cal-sdname', calName(day, today, false)));
    var what = div('wk-dwhat');
    if (it.wx) {
      var w = div('wk-lwx');
      if (it.wx.icon && typeof wxIcon === 'function') { w.appendChild(wxIcon(it.wx.icon, true, 13)); }
      w.appendChild(div('wk-t', (it.wx.hi != null ? Math.round(it.wx.hi) : '–') + '/' + (it.wx.lo != null ? Math.round(it.wx.lo) : '–')));
      what.appendChild(w);
    }
    if (it.marks.length) { r.querySelector('.cal-sdname').appendChild(weekMarkEl(it.marks[0].m, 12)); }
    it.rows.forEach(function (x) { if (x.evs.length) { what.appendChild(weekMarks(x.evs, day, 3)); } });
    r.appendChild(what);
    weekPeek(ctx, r, day, it);
    list.appendChild(r);
  }
  ctx.el.appendChild(list);
}

/** The grid squeezed: one-line days, the weather, then the marks and every
 *  row's initials or dots on one line a day. The pop-up has it all. */
function weekCompact(ctx, code, step, covered, redraw, key) {
  var d = ctx.d, today = ctx.today, start = ctx.start;
  var head = div('cal-head');
  if (d.label) { head.appendChild(div('w-label', d.label)); }
  weekActAs(head, d);
  var nav = div('cal-nav');
  [['‹', 'Previous week', -1], ['›', 'Next week', 1]].forEach(function (x, i) {
    var b = document.createElement('button');
    b.type = 'button'; b.textContent = x[0]; b.title = x[1]; b.setAttribute('aria-label', x[1]);
    b.disabled = !covered(calAdd(start, 7 * x[2]));
    b.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    b.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); CAL_STEP[key] = step + x[2]; redraw(); });
    if (i === 1 && code[0] !== 's') { nav.appendChild(div('cal-month-name', calSpanName('week', [start, calAdd(start, 6)], today))); }
    nav.appendChild(b);
  });
  head.appendChild(nav);
  ctx.el.appendChild(head);
  var grid = div('wk-grid wk-compact');
  grid.style.gridTemplateColumns = 'repeat(7, minmax(0, 1fr))';
  var colW = ctx.room.w / 7;
  var per = Math.max(1, Math.floor((colW - 18) / 13));
  for (var i = 0; i < 7; i++) {
    var day = calAdd(start, i), it = weekDay(ctx, day);
    var col = div('wk-col' + (day === today ? ' cal-today' : '') + (day < today ? ' cal-past' : ''));
    var h = div('wk-day wk-day1');
    h.appendChild(div('wk-dow', calParse(day).toLocaleDateString(undefined, { weekday: 'narrow' })));
    h.appendChild(div('wk-n', String(calParse(day).getDate())));
    // The mark beside the date where the column has room; else by the weather.
    var markBy = it.marks.length ? weekMarkEl(it.marks[0].m, 12) : null;
    var markEl = markBy;
    if (markBy && colW >= 44) { h.appendChild(markBy); markBy = null; }
    col.appendChild(h);
    if (it.wx || markBy) {
      var w = div('wk-wx');
      if (it.wx && typeof wxIcon === 'function' && it.wx.icon) { w.appendChild(wxIcon(it.wx.icon, true, 13)); }
      if (markBy) { w.appendChild(markBy); }
      if (it.wx && colW >= 54) { w.appendChild(div('wk-t', (it.wx.hi != null ? Math.round(it.wx.hi) : '–') + '/' + (it.wx.lo != null ? Math.round(it.wx.lo) : '–'))); }
      col.appendChild(w);
    }
    var line = div('wk-row');
    var evs = [];
    it.rows.forEach(function (x) { evs = evs.concat(x.evs); });
    var people = evs.filter(function (e) { return e.initial; }), other = evs.filter(function (e) { return !e.initial; });
    // Kinds as dots first (one per kind), then initials, as many as fit.
    var seen = {};
    other.forEach(function (e) { if (!seen[e.kind || e.series]) { seen[e.kind || e.series] = 1; line.appendChild(calDot(e, day)); } });
    var room2 = Math.max(0, per - Object.keys(seen).length);
    people.slice(0, room2).forEach(function (e) {
      var sI = choreMark(div('wk-init' + (e.struck ? ' cal-struck' : ''), e.initial), e);
      sI.style.setProperty('--cal-c', calColor(e));
      calActive(sI, e, CAL_RENDER);
      line.appendChild(sI);
    });
    if (people.length > room2) { line.appendChild(div('wk-more', '+' + (people.length - room2))); }
    col.appendChild(line);
    weekPeek(ctx, col, day, it);
    weekItemPeeks(ctx, day, it, markEl, col.querySelector('.wk-wx'));
    grid.appendChild(col);
  }
  ctx.el.appendChild(grid);
}

/** Under the grid: today's things by name, as many as fit. */
function weekTodayList(ctx) {
  var it = weekDay(ctx, ctx.today);
  var items = it.marks.map(function (x) { return x.e; });
  it.rows.forEach(function (x) { items = items.concat(x.evs); });
  var box = div('cal-slist wk-today');
  box.appendChild(div('wk-pop-h', 'Today'));
  var fit = Math.max(1, Math.floor((ctx.room.h - ctx.need - 22) / 19));
  items.slice(0, items.length > fit ? fit - 1 : fit).forEach(function (e) {
    box.appendChild(e.initial ? calPersonChip(e, 4, false) : calChip(e, ctx.today, false));
  });
  if (items.length > fit) { box.appendChild(div('cal-more', '+' + (items.length - fit + 1) + ' more today')); }
  if (!items.length) { box.appendChild(div('w-sub', 'Nothing today.')); }
  ctx.el.appendChild(box);
}

/** A day's weather in words: high / low, and the chance of rain ahead or,
 *  for a day gone by, the rain that fell. */
function weekWxText(ctx, wx, day) {
  var temp = ctx.temp, unit = (ctx.d.units && ctx.d.units.rain) || '';
  var bits = [wx.text || '', (wx.hi != null ? Math.round(wx.hi) + temp : '') + ' / ' + (wx.lo != null ? Math.round(wx.lo) + temp : '')];
  if (day < ctx.today) {
    if (wx.rain != null) { bits.push(wx.rain > 0 ? (Math.round(wx.rain * 10) / 10) + ' ' + unit + ' of rain' : 'no rain'); }
  } else if (wx.pop) { bits.push(wx.pop + '% rain'); }
  return bits.filter(Boolean).join(' · ');
}
function weekWxLine(ctx, wx, day, px) {
  var line = div('wk-pop-wx');
  if (typeof wxIcon === 'function' && wx.icon) { line.appendChild(wxIcon(wx.icon, true, px || 18)); }
  line.appendChild(document.createTextNode(' ' + weekWxText(ctx, wx, day)));
  return line;
}

/** Pop-ups of their own on a day's mark (its events) and its weather. */
/** A mark's own pop-up: everything about each event -- when, what, what
 *  kind, cancelled or not -- and its page (Ticketmaster: details, tickets). */
function weekMarkFill(ctx, day, it, pop) {
  pop.classList.add('wk-mark-pop');
  it.marks.forEach(function (x, i) {
    if (i === 0 || it.marks[i - 1].m !== x.m) {
      var h = div('wk-pop-h');
      h.appendChild(weekMarkEl(x.m, 16));
      h.appendChild(document.createTextNode(' ' + x.m.label));
      pop.appendChild(h);
    }
    var c = calChip(x.e, day, true);
    c.classList.add('wk-mark-ev');
    if (x.e.url && /^https:\/\//.test(x.e.url)) {
      var a = document.createElement('a');
      a.href = x.e.url; a.target = '_blank'; a.rel = 'noopener';
      a.className = 'wk-pop-link';
      a.textContent = 'Tickets \u203a';
      c.appendChild(a);
    }
    pop.appendChild(c);
  });
}

/** The weather's own pop-up: the day's line, then (ahead) the weather widget
 *  itself, full size. */
function weekWxFill(ctx, day, it, pop) {
  pop.appendChild(weekWxLine(ctx, it.wx, day, 22));
  if (day < ctx.today) { pop.appendChild(div('w-sub', 'What the weather was')); return; }
  var id = ctx.d.weather_def;
  if (!id || typeof widgetDataUrl !== 'function') { return; }
  pop.classList.add('wk-wx-pop');
  var box = div('wk-wx-full');
  box.textContent = 'Loading\u2026';
  pop.appendChild(box);
  fetch(widgetDataUrl(id)).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
    .then(function (payload) {
      box.textContent = '';
      if (!payload || payload.error) { box.appendChild(div('w-sub', 'The weather widget did not answer.')); return; }
      var w = div('wk-wx-widget');
      box.appendChild(w);
      renderWidget(w, payload, { key: 'def' + id });        // no size: the full widget
      // Grown since it was placed: keep it on screen.
      var r = pop.getBoundingClientRect();
      if (r.bottom > innerHeight - 8) { pop.style.top = Math.max(8, innerHeight - r.height - 8) + 'px'; }
      if (r.right > innerWidth - 8) { pop.style.left = Math.max(8, innerWidth - r.width - 8) + 'px'; }
    });
}

/** Pop-ups of their own on a day's mark (its events) and its weather. */
function weekItemPeeks(ctx, day, it, markEl, wxEl) {
  if (markEl && it.marks.length) {
    calDayPeek(markEl, day, it.marks.map(function (x) { return x.e; }), ctx.today,
               function (pop) { weekMarkFill(ctx, day, it, pop); });
  }
  if (wxEl && it.wx) {
    calDayPeek(wxEl, day, [], ctx.today, function (pop) { weekWxFill(ctx, day, it, pop); });
  }
}

/* --- a pop-up from inside the day's pop-up ---------------------------------------
 * The day's pop-up is the one calendar pop-up open (CAL_DAY); a second level
 * opens BESIDE it, from the weather or a mark in it, and closes with it. One at
 * a time; leaving both closes both. */
var CAL_SUB = null;         // { el, anchor, timer }

function calSubClose() {
  if (!CAL_SUB) { return; }
  clearTimeout(CAL_SUB.timer);
  if (CAL_SUB.el && CAL_SUB.el.parentNode) { CAL_SUB.el.parentNode.removeChild(CAL_SUB.el); }
  CAL_SUB = null;
}

function calSubPeek(anchor, fill) {
  anchor.classList.add('wk-sub-anchor');
  anchor.tabIndex = 0;
  function open() {
    calSubClose();
    var pop = div('w-peek cal-day-pop cal-sub-pop');
    pop.setAttribute('role', 'dialog');
    fill(pop);
    document.body.appendChild(pop);
    var parent = CAL_DAY && CAL_DAY.el ? CAL_DAY.el.getBoundingClientRect() : anchor.getBoundingClientRect();
    var a = anchor.getBoundingClientRect(), pw = pop.offsetWidth || 300, ph = pop.offsetHeight || 160;
    var left = parent.right + 6 + pw <= innerWidth - 8 ? parent.right + 6 : Math.max(8, parent.left - 6 - pw);
    pop.style.left = left + 'px';
    pop.style.top = Math.min(Math.max(8, a.top - 4), Math.max(8, innerHeight - ph - 8)) + 'px';
    pop.addEventListener('mouseleave', function (ev) {
      var to = ev.relatedTarget;
      if (to && (anchor.contains(to) || (CAL_DAY && CAL_DAY.el && CAL_DAY.el.contains(to)))) { calSubClose(); return; }
      calSubClose();
      calDayClose();
    });
    CAL_SUB = { el: pop, anchor: anchor, timer: null };
  }
  anchor.addEventListener('mouseenter', function () {
    if (CAL_SUB && CAL_SUB.anchor === anchor) { return; }
    calSubClose();
    CAL_SUB = { el: null, anchor: anchor, timer: setTimeout(open, 250) };
  });
  anchor.addEventListener('mouseleave', function (ev) {
    if (CAL_SUB && CAL_SUB.el && CAL_SUB.el.contains(ev.relatedTarget)) { return; }
    calSubClose();
  });
  anchor.addEventListener('click', function (ev) { ev.stopPropagation(); if (CAL_SUB && CAL_SUB.el && CAL_SUB.anchor === anchor) { calSubClose(); } else { open(); } });
  anchor.addEventListener('focus', open);
}

/** The day's pop-up, as the grid's columns have it. */
function weekPeek(ctx, cell, day, it) {
  var wx = it.wx;
  // Beside the day, so what's in it stays clickable; marked for CAL_REOPEN.
  cell.dataset.peek = 'beside';
  cell.dataset.day = day;
  calDayPeek(cell, day, weekAll(it), ctx.today, function (pop) {
    // The weather and each mark open their own pop-up beside this one.
    if (wx) {
      var wl = weekWxLine(ctx, wx, day);
      wl.title = 'More about the weather';
      calSubPeek(wl, function (p) { weekWxFill(ctx, day, it, p); });
      pop.appendChild(wl);
    }
    it.marks.forEach(function (x, i) {
      if (i === 0 || it.marks[i - 1].m !== x.m) {
        var h = div('wk-pop-h');
        h.appendChild(weekMarkEl(x.m, 16));            // the picture, not its address
        h.appendChild(document.createTextNode(' ' + x.m.label));
        h.title = 'Everything about ' + x.m.label + ' that day';
        calSubPeek(h, function (p) { weekMarkFill(ctx, day, it, p); });
        pop.appendChild(h);
      }
      pop.appendChild(calChip(x.e, day, true));
    });
    var adding = day >= ctx.today;      // no adding to days gone by
    it.rows.forEach(function (x) {
      var canAdd = adding && x.r.can_add && x.r.def != null;
      if (!x.evs.length && !canAdd) { return; }
      var hdr = div('wk-pop-h', x.r.label);
      if (x.r.day_url) {
        // The day in the app itself (choreboard's calendar).
        var a = document.createElement('a');
        a.href = x.r.day_url + day; a.target = '_blank'; a.rel = 'noopener';
        a.className = 'wk-pop-link';
        a.textContent = 'open ›';
        hdr.appendChild(a);
      }
      pop.appendChild(hdr);
      x.evs.forEach(function (e) { pop.appendChild(e.initial ? calPersonChip(e, 4, true) : calChip(e, day, true)); });
      if (canAdd) { pop.appendChild(weekAddButton(ctx, x.r, day)); }
    });
    if (!wx && !weekAll(it).length && !weekCanAdd(ctx, day)) { pop.appendChild(div('w-sub', 'Nothing on.')); }
  });
}

/** Whether the viewer may add a chore to `day` in any of the week's rows. */
function weekCanAdd(ctx, day) {
  return day >= ctx.today && ctx.rows.some(function (x) { return x.r.can_add && x.r.def != null; });
}

/** "+ Add a chore" under a choreboard row in a day's pop-up (admins: the
 *  app decides, and checks again). Opens its form in place and pins the day. */
function weekAddButton(ctx, r, day) {
  var b = document.createElement('button');
  b.type = 'button';
  b.className = 'wk-add';
  b.textContent = '+ Add a chore';
  b.title = 'Add a chore to ' + calName(day, ctx.today, true);
  var weekDef = CAL_RENDER && CAL_RENDER.defId;
  b.addEventListener('click', function (ev) {
    ev.stopPropagation();
    calDayPin();
    var f = weekAddForm(r, day, weekDef);
    b.parentNode.replaceChild(f, b);
    var first = f.querySelector('select, input');
    if (first && first.focus) { first.focus(); }
  });
  return b;
}

function weekAddForm(r, day, weekDef) {
  var f = document.createElement('form');
  f.className = 'cal-sheet-form wk-add-form';
  f.addEventListener('click', function (ev) { ev.stopPropagation(); });
  function field(label, input) {
    var l = document.createElement('label');
    l.appendChild(document.createTextNode(label));
    l.appendChild(input);
    f.appendChild(l);
    return input;
  }
  function option(sel, value, text) {
    var op = document.createElement('option');
    op.value = value; op.textContent = text;
    sel.appendChild(op);
  }
  var chore = document.createElement('select');
  (r.chores || []).slice().sort(function (a, b) { return a.title.localeCompare(b.title); }).forEach(function (c) {
    option(chore, c.id, (c.icon ? c.icon + ' ' : '') + c.title);
  });
  option(chore, 'new', 'New chore…');
  field('Chore', chore);
  var title = document.createElement('input');
  title.type = 'text';
  title.placeholder = 'e.g. Take the bins out';
  var titleL = field('New chore', title);
  var icon = document.createElement('input');
  icon.type = 'text';
  icon.maxLength = 4;
  icon.placeholder = '🗑';
  icon.className = 'wk-add-icon';
  var iconL = field('Icon (optional)', icon);
  function showNew() {
    var on = chore.value === 'new';
    titleL.parentNode.hidden = !on;
    iconL.parentNode.hidden = !on;
  }
  chore.addEventListener('change', function () { showNew(); if (chore.value === 'new') { title.focus(); } });
  showNew();
  var who = document.createElement('select');
  option(who, '', 'Anyone');
  (r.people || []).forEach(function (p) { option(who, p.id, p.name); });
  field('Who', who);
  var repeat = document.createElement('select');
  option(repeat, 'once', 'Just this day');
  option(repeat, 'weekly', 'Every ' + calParse(day).toLocaleDateString(undefined, { weekday: 'long' }));
  field('When', repeat);
  var err = div('cal-err');
  err.setAttribute('role', 'alert');
  var go = document.createElement('button');
  go.type = 'submit';
  go.className = 'primary';
  go.textContent = 'Add';
  f.appendChild(go);
  f.appendChild(err);
  f.addEventListener('submit', function (ev) {
    ev.preventDefault();
    err.textContent = '';
    var p = { date: day, repeat: repeat.value, person_id: who.value ? Number(who.value) : null };
    if (chore.value === 'new') {
      if (!title.value.trim()) { title.focus(); return; }
      p.title = title.value.trim();
      p.icon = icon.value.trim();
    } else {
      p.chore_id = Number(chore.value);
    }
    f.classList.add('busy');
    go.disabled = true;
    calAct(String(r.def), 'add', p, r.acting_as ? r.acting_as.id : null).then(function () {
      // As after a chore's action: the day comes back, pinned, with the new chore.
      var open = CAL_DAY;
      calDayClose();
      if (open && open.def != null) { CAL_REOPEN = { def: open.def, day: day, until: Date.now() + 15000 }; }
      calRefresh(String(r.def));
      if (weekDef) { calRefresh(weekDef); }
    }, function (x) {
      f.classList.remove('busy');
      go.disabled = false;
      err.textContent = x.message;
    });
  });
  return f;
}

WIDGET_RENDERERS.week = renderWeek;
WIDGET_RENDERERS.calendar = renderCalendar;
