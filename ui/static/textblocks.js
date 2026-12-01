// textblocks.js -- plain text written on a free page (docs/free-layout.md).
//
// One of nav's page scripts (classic, shared globals; see widgets.js). Loads
// after free.js and shapes.js, before select.js and main.js.
//
// A text block is a free group of kind "text" (layouts.py): cells like a
// frame, its `text` (plain: line breaks, no markup), a `style` -- the same
// text style a group title takes (font, size, weight, colour, alignment,
// case, shadow), applied to the whole block -- and an optional `bg`. It is
// part of the page, like a group: no widget, nothing in the library.
//
// Arranging, the text is edited where it is (contenteditable, plain text
// only) and saved when you leave it; the ✥ moves it, Aa styles it, 🎨 gives
// it a background, × deletes it, the corner resizes it. It follows the rules
// of a tile: it may sit inside a frame, not on a tile, a growing group or
// another text block.
'use strict';

function freeTexts() { return freeGroups().filter(function (g) { return g.kind === 'text'; }); }

/** The text itself, styled. Shared with the phone view. */
function textBody(g) {
  var t = document.createElement('div');
  t.className = 'ft-text';
  t.textContent = g.text || '';
  if (g.style) { applyTextStyle(t, g.style); t.style.display = ''; }
  return t;
}

function textEl(g) {
  var el = document.createElement('li');
  el.className = 'ftext';
  el.dataset.key = 'g:' + g.id;
  el.style.gridColumn = (g.x + 1) + ' / span ' + g.w;
  el.style.gridRow = (g.y + 1) + ' / span ' + g.h;
  if (g.bg) { paintBg(el, g.bg, 16, '--card', 0.45); }
  var t = textBody(g);
  el.appendChild(t);
  if (!arranging()) {
    if (!g.text && !g.bg) { el.classList.add('ft-empty'); }
    return el;
  }

  // Edited where it is: plain text, saved on leaving it.
  // Plain text only where the browser has it (the paste handler below keeps
  // formatting out elsewhere).
  t.setAttribute('contenteditable', 'plaintext-only');
  if (t.contentEditable !== 'plaintext-only') { t.setAttribute('contenteditable', 'true'); }
  t.spellcheck = true;
  t.setAttribute('role', 'textbox');
  t.setAttribute('aria-multiline', 'true');
  t.setAttribute('aria-label', 'Text');
  t.dataset.placeholder = 'Type here';
  t.addEventListener('paste', function (ev) {
    // Only the words: what is pasted never brings its formatting.
    var txt = ev.clipboardData && ev.clipboardData.getData('text/plain');
    if (txt == null) { return; }
    ev.preventDefault();
    document.execCommand('insertText', false, txt);
  });
  t.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') { t.blur(); }
    ev.stopPropagation();               // typing is not a page shortcut
  });
  t.addEventListener('blur', function () {
    var v = (t.innerText || t.textContent || '').replace(/ /g, ' ').replace(/\n$/, '');
    if (v === (g.text || '')) { return; }
    g.text = v;
    saveFreeGroups();
  });

  var tools = document.createElement('div');
  tools.className = 'fs-tools ft-tools';
  function btn(cls, text, title, fn) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'fg-btn ' + cls;
    b.textContent = text;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', function (ev) { ev.stopPropagation(); fn(b); });
    tools.appendChild(b);
    return b;
  }
  var grip = document.createElement('span');
  grip.className = 'fs-move';
  grip.textContent = '✥';
  grip.title = 'Drag to move the text';
  grip.draggable = true;
  grip.addEventListener('dragstart', function (ev) {
    DRAG.fgroup = g.id; DRAG.slug = null; DRAG.widget = null; DRAG.def = null; DRAG.newWidget = false;
    if (ev.dataTransfer) { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', 'text:' + g.id); }
  });
  grip.addEventListener('dragend', function () { DRAG.fgroup = null; });
  tools.appendChild(grip);
  btn('ft-style', 'Aa', 'Text style: font, size, colour, shadow', function () {
    freeGroupStyleDialog(g, function () { render(); saveFreeGroups(); });
  });
  btn('ft-bg', '🎨', 'Background', function (b) {
    bgPicker(b, g.bg, {
      image: true, place: true, title: 'Text background',
      box: function () { return [el.clientWidth, el.clientHeight]; },
      live: function (bg) { paintBg(el, bg, 16, '--card', 0.45); }
    }, function (bg) {
      if (bg) { g.bg = bg; } else { delete g.bg; }
      paintBg(el, g.bg || null, 16, '--card', 0.45);
      saveFreeGroups();
    });
  });
  btn('ft-del', '×', 'Delete the text', function () {
    if ((g.text || '').trim() && !confirm('Delete this text?')) { return; }
    LAYOUT.free_groups = freeGroups().filter(function (x) { return x.id !== g.id; });
    render();
    saveFreeGroups();
  });
  el.appendChild(tools);
  el.appendChild(groupResizeHandle(el, g));
  return el;
}

/** A new, empty block at (x, y), ready to type into. */
function addText(x, y, w, h) {
  var g = { id: newGroupId(), name: '', kind: 'text', x: x, y: y, w: w, h: h, text: '' };
  LAYOUT.free_groups = freeGroups().concat([g]);
  render();
  saveFreeGroups();
  var t = document.querySelector('li.ftext[data-key="g:' + g.id + '"] .ft-text');
  if (t && t.focus) { t.focus(); }
  return g;
}

/** "+ Text": drag onto the page to write there, or click for the first free spot. */
function newTextBlockButton() {
  var b = document.createElement('button');
  b.type = 'button';
  b.id = 'text-new';
  b.className = 'wl-new';
  b.textContent = '+ Text';
  b.title = 'Text on the page: drag it where you want it (or click), then type';
  b.draggable = true;
  b.addEventListener('click', function () {
    var w = Math.max(4, Math.round(FREE_COLS / 4)), h = 2 * rowScale();
    for (var y = 0; y < 400; y++) {
      for (var x = 0; x + w <= FREE_COLS; x++) {
        if (freeFits({ x: x, y: y, w: w, h: h }, 'text', null)) { addText(x, y, w, h); return; }
      }
    }
  });
  b.addEventListener('dragstart', function (ev) {
    DRAG.newText = true; DRAG.newShape = false; DRAG.newGroup = false; DRAG.slug = null; DRAG.widget = null;
    DRAG.def = null; DRAG.newWidget = false; DRAG.fgroup = null;
    if (ev.dataTransfer) { ev.dataTransfer.effectAllowed = 'copy'; ev.dataTransfer.setData('text/plain', 'new-text'); }
  });
  b.addEventListener('dragend', function () { DRAG.newText = false; });
  return b;
}
