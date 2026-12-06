// style.js -- backgrounds: the page's, a group's, a tile's colour (docs/free-layout.md).
//
// One of nav's page scripts (classic, shared globals; see widgets.js). Loads
// after layouts.js and before tiles.js.
//
// A colour is a THEME NAME, drawn from the series palette so it follows light
// and dark mode, or "#rrggbb". It is always MIXED into the surface it sits on
// (the card for tiles and groups, the page for the page), never painted at
// full strength: text stays legible on any choice. An image is an https URL
// to a picture hosted elsewhere; text over it gets a scrim of the page colour.
'use strict';

// layouts.py COLOURS, in that order: name -> palette slot.
var BG_COLOURS = ['blue', 'orange', 'green', 'amber', 'pink', 'leaf', 'violet', 'red'];

function colourVar(c) {
  var i = BG_COLOURS.indexOf(c);
  if (i >= 0) { return 'var(--series-' + (i + 1) + ')'; }
  return /^#[0-9a-f]{6}$/i.test(c || '') ? c : null;
}

/** A colour mixed `pct`% into a surface variable, or null. */
function colourMix(c, pct, surface) {
  var v = colourVar(c);
  return v ? 'color-mix(in srgb, ' + v + ' ' + pct + '%, var(' + surface + '))' : null;
}

/** Paint a {c, img, pos?, zoom?, fit?} background onto an element. `scrim`:
 *  how much of the surface lies over an image (0-1), so what sits on it stays
 *  readable. Where the picture sits: photo.js. */
function paintBg(el, bg, pct, surface, scrim) {
  el.style.background = '';
  var zoomed = !!(bg && bg.img && bg.zoom && bg.zoom !== 100);
  if (typeof photoWatch === 'function') {
    photoWatch(el, function () { paintBg(el, bg, pct, surface, scrim); }, zoomed);
  }
  if (!bg) { return; }
  var base = colourMix(bg.c, pct, surface) || '';
  if (bg.img && imageUrlOk(bg.img)) {
    var veil = 'color-mix(in srgb, var(' + surface + ') ' + Math.round(scrim * 100) + '%, transparent)';
    var layer = typeof photoLayer === 'function'
      ? photoLayer(bg, el, function () { if (el._repaint) { el._repaint(); } })
      : 'url("' + bg.img.replace(/"/g, '%22') + '") center / cover no-repeat';
    el.style.background = 'linear-gradient(' + veil + ', ' + veil + '), ' + layer + (base ? ', ' + base : '');
  } else if (base) {
    el.style.background = base;
  }
}

/** An image a background may use: an https link, or one uploaded to nav. */
function imageUrlOk(u) { return /^https:\/\//.test(u || '') || /^api\/images\/[0-9a-f]{64}$/.test(u || ''); }

var IMG_LONG_SIDE = 2400;       // px: plenty for a background on a big screen

/** A picture made small enough to send: its longest side at most
 *  IMG_LONG_SIDE, re-encoded as JPEG. A phone photo is several MB and
 *  4000px; this makes it a few hundred KB, and the server's 3 MB cap is
 *  then a guard rather than a wall. Rejects what the browser can't decode.
 *  `longSide` overrides the limit (an avatar needs far less). */
/** Whether any pixel the canvas holds is less than opaque. */
function hasTransparency(ctx, w, h) {
  var d;
  try { d = ctx.getImageData(0, 0, w, h).data; } catch (e) { return false; }
  for (var i = 3; i < d.length; i += 4) { if (d[i] < 255) { return true; } }
  return false;
}

/** The box [x, y, w, h] around the pixels you can clearly see (alpha >= 64:
 *  a faint glow or shadow doesn't count), or null when there are none or the
 *  canvas can't be read. */
function visibleBox(ctx, w, h) {
  var d;
  try { d = ctx.getImageData(0, 0, w, h).data; } catch (e) { return null; }
  var x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] >= 64) {
        if (x < x0) { x0 = x; } if (x > x1) { x1 = x; }
        if (y < y0) { y0 = y; } if (y > y1) { y1 = y; }
      }
    }
  }
  return x1 < 0 ? null : [x0, y0, x1 - x0 + 1, y1 - y0 + 1];
}

/** `opts.square` (avatars): trim see-through margins, then centre what is
 *  left on a square, so the picture fills the round frame it is shown in. */
function shrinkImage(file, longSide, opts) {
  var load = window.createImageBitmap ? createImageBitmap(file) : new Promise(function (ok, fail) {
    var img = new Image();
    img.onload = function () { ok(img); };
    img.onerror = function () { fail(new Error('this browser cannot read that picture')); };
    img.src = URL.createObjectURL(file);
  });
  return load.then(function (img) {
    var want = longSide || IMG_LONG_SIDE;
    var square = opts && opts.square;
    // A square avatar is trimmed first, from a larger copy, so what is left
    // still has `want` pixels of detail.
    var w = img.width, h = img.height, k = Math.min(1, (square ? 2048 : want) / Math.max(w, h));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    var ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, c.width, c.height);
    if (square) {
      var box = visibleBox(ctx, c.width, c.height) || [0, 0, c.width, c.height];
      var side = Math.max(box[2], box[3]);
      var out = Math.min(want, side);
      var f = out / side;
      var sq = document.createElement('canvas');
      sq.width = sq.height = out;
      var sctx = sq.getContext('2d');
      sctx.drawImage(c, box[0], box[1], box[2], box[3],
                     Math.round((side - box[2]) / 2 * f), Math.round((side - box[3]) / 2 * f),
                     Math.round(box[2] * f), Math.round(box[3] * f));
      c = sq;
      ctx = sctx;
    }
    // JPEG has no transparency (it comes out black), so a picture with any
    // see-through pixel stays a PNG; a solid one becomes a small JPEG.
    var clear = hasTransparency(ctx, c.width, c.height);
    return new Promise(function (ok, fail) {
      c.toBlob(function (b) { if (b) { ok(b); } else { fail(new Error('could not encode the picture')); } },
               clear ? 'image/png' : 'image/jpeg', clear ? undefined : 0.85);
    });
  }, function () { throw new Error('this browser cannot read that picture (HEIC? save it as JPEG first)'); });
}

/** Upload a picture; resolves to its URL (api/images/<sha>). */
function uploadImage(file) {
  return shrinkImage(file).then(uploadBlob);
}

/** Send an encoded picture as it is (a crop is already small). */
function uploadBlob(blob) {
  return fetch('api/images', { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (b) {
      if (!r.ok) { throw new Error((b && typeof b.detail === 'string' && b.detail) || 'upload failed: ' + r.status); }
      return b.url;
    });
  });
}

/** The page's own background, from the layout on screen. */
function applyPageBg(over) {
  var bg = over !== undefined ? over : LAYOUT && LAYOUT.style && LAYOUT.style.bg;
  paintBg(document.body, bg || null, 14, '--bg', 0.55);
  if (bg && bg.img) { document.body.style.backgroundAttachment = 'fixed'; }
}
// The page's box is the window: a zoomed picture is sized again with it.
window.addEventListener('resize', function () {
  var bg = LAYOUT && LAYOUT.style && LAYOUT.style.bg;
  if (bg && bg.img && bg.zoom && bg.zoom !== 100) { applyPageBg(); }
});

function savePageBg(bg) {
  LAYOUT.style = bg ? { bg: bg } : {};
  applyPageBg();
  return api('PUT', layoutPath('/style'), { bg: bg })
    .catch(function (e) { alert('Saving the background failed: ' + e.message); refresh(); });
}

/** A small picker by `anchor`: none, the theme colours, a custom one, and
 *  (opts.image) an image URL. Calls onPick(bg) with {c?, img?} or null as
 *  you choose -- each click is a choice; there is no Save.
 *  opts.place: the picture can be moved, zoomed and fitted in its space
 *  (photo.js); opts.box() gives that space's [w, h], opts.live(bg) draws a
 *  change while it is still moving (onPick saves when it settles). Your
 *  uploads can be cropped and resized into new ones (✂). */
function bgPicker(anchor, cur, opts, onPick) {
  closeBgPicker();
  cur = cur || {};
  var box = document.createElement('div');
  box.className = 'bg-picker';
  box.id = 'bg-picker';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', opts.title || 'Background');
  var h = document.createElement('div');
  h.className = 'bg-picker-h';
  h.textContent = opts.title || 'Background';
  box.appendChild(h);
  var row = document.createElement('div');
  row.className = 'bg-swatches';
  function pick(c) {
    cur = Object.assign({}, cur, { c: c || undefined });
    if (!cur.c) { delete cur.c; }
    Array.prototype.forEach.call(row.children, function (b) { b.classList.toggle('on', (b.dataset.c || '') === (c || '')); });
    onPick(cur.c || cur.img ? cur : null);
  }
  // opts.colours === false: a picture only (a shape's photo).
  (opts.colours === false ? [] : [''].concat(BG_COLOURS)).forEach(function (c) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'bg-sw' + ((cur.c || '') === c ? ' on' : '');
    b.dataset.c = c;
    b.title = c || 'None';
    b.setAttribute('aria-label', c || 'No colour');
    if (c) { b.style.background = colourVar(c); } else { b.textContent = '∅'; }
    b.addEventListener('click', function () { pick(c); });
    row.appendChild(b);
  });
  var custom = document.createElement('input');
  custom.type = 'color';
  custom.className = 'bg-custom';
  custom.title = 'Any colour';
  custom.value = /^#/.test(cur.c || '') ? cur.c : '#888888';
  custom.addEventListener('change', function () { pick(custom.value.toLowerCase()); });
  row.appendChild(custom);
  if (opts.colours !== false) { box.appendChild(row); }
  if (opts.image) {
    var lab = document.createElement('label');
    lab.className = 'bg-img';
    lab.textContent = 'Image — upload one, or an https:// link';
    var url = document.createElement('input');
    url.type = 'text';
    url.placeholder = 'https://…';
    url.value = cur.img || '';
    function setImg(v) {
      var changed = (cur.img || '') !== (v || '');
      cur = Object.assign({}, cur, { img: v || undefined });
      if (!cur.img) { delete cur.img; }
      // A new picture starts centred: the old one's placement was for it.
      if (changed) { delete cur.pos; delete cur.zoom; delete cur.fit; }
      onPick(cur.c || cur.img ? cur : null);
      showPlacer();
    }
    function aspect() {
      var b = opts.box ? opts.box() : null;
      return b && b[0] && b[1] ? b[0] / b[1] : null;
    }
    // Where the picture sits: a preview of its space to drag it in.
    var placeHead = document.createElement('div');
    placeHead.className = 'bg-picker-h';
    var placeBox = document.createElement('div');
    placeBox.className = 'bg-place';
    function showPlacer() {
      placeBox.innerHTML = '';
      placeHead.textContent = '';
      if (!opts.place || !cur.img || !imageUrlOk(cur.img) || typeof photoPlacer !== 'function') { return; }
      placeHead.textContent = 'Position';
      var pl = photoPlacer(cur, aspect(), function (p) {
        cur = Object.assign({}, cur, { pos: p.pos, zoom: p.zoom, fit: p.fit });
        Object.keys(cur).forEach(function (k) { if (cur[k] === undefined) { delete cur[k]; } });
        if (opts.live) { opts.live(cur); }
      }, function () { onPick(cur); });
      placeBox.appendChild(pl.el);
      var crop = document.createElement('button');
      crop.type = 'button';
      crop.className = 'bg-crop';
      crop.textContent = '✂ Crop / size…';
      crop.title = 'Make a cropped or smaller copy of this picture (the original is kept)';
      crop.addEventListener('click', function () { cropThen(cur.img); });
      placeBox.appendChild(crop);
    }
    function cropThen(u) {
      if (typeof cropDialog !== 'function') { return; }
      cropDialog(u, aspect(), function (nu) { url.value = nu; setImg(nu); loadMine(); });
    }
    var up = document.createElement('button');
    up.type = 'button';
    up.className = 'bg-upload';
    up.textContent = 'Upload image…';
    var file = document.createElement('input');
    file.type = 'file';
    file.accept = 'image/*';
    file.hidden = true;
    var note = document.createElement('span');
    note.className = 'bg-note';
    up.addEventListener('click', function () { file.click(); });
    file.addEventListener('change', function () {
      var f = file.files && file.files[0];
      if (!f) { return; }
      up.disabled = true;
      note.textContent = 'Uploading…';
      uploadImage(f).then(function (u) {
        url.value = u;
        note.textContent = '';
        setImg(u);
        loadMine();
      }).catch(function (e) { note.textContent = e.message; })
        .then(function () { up.disabled = false; file.value = ''; });
    });
    box.appendChild(up);
    box.appendChild(file);
    box.appendChild(note);

    // Your uploads: click one to use it again, x to delete it. A picture
    // still in use is refused by the server, which says where.
    var mineHead = document.createElement('div');
    mineHead.className = 'bg-picker-h';
    var mine = document.createElement('div');
    mine.className = 'bg-mine';
    box.appendChild(mineHead);
    box.appendChild(mine);
    function loadMine() {
      fetch('api/images').then(function (r) { return r.ok ? r.json() : { images: [] }; })
        .catch(function () { return { images: [] }; })
        .then(function (b) {
          var list = (b && b.images) || [];
          mineHead.textContent = list.length ? 'Your images' : '';
          mine.innerHTML = '';
          list.forEach(function (im) {
            var cell = document.createElement('div');
            cell.className = 'bg-thumb' + (cur.img === im.url ? ' on' : '');
            var use = document.createElement('button');
            use.type = 'button';
            use.className = 'bg-thumb-use';
            use.title = 'Use this' + (im.used ? ' (in use in ' + im.used + ' place' + (im.used === 1 ? '' : 's') + ')' : '');
            use.style.backgroundImage = 'url("' + im.url + '")';
            use.addEventListener('click', function () { url.value = im.url; setImg(im.url); loadMine(); });
            var cut = document.createElement('button');
            cut.type = 'button';
            cut.className = 'bg-thumb-crop';
            cut.textContent = '✂';
            cut.title = 'Crop or resize into a new picture';
            cut.addEventListener('click', function () { cropThen(im.url); });
            cell.appendChild(cut);
            var del = document.createElement('button');
            del.type = 'button';
            del.className = 'bg-thumb-del';
            del.textContent = '\u00d7';
            del.title = im.used ? 'In use -- remove it from those backgrounds first' : 'Delete this upload';
            del.addEventListener('click', function () {
              if (!confirm('Delete this picture?')) { return; }
              api('DELETE', im.url).then(loadMine).catch(function (e) { note.textContent = e.message; });
            });
            cell.appendChild(use);
            cell.appendChild(del);
            mine.appendChild(cell);
          });
        });
    }
    loadMine();
    url.addEventListener('change', function () {
      var v = url.value.trim();
      if (v && !imageUrlOk(v)) { url.setCustomValidity('An https:// link'); url.reportValidity(); return; }
      url.setCustomValidity('');
      setImg(v);
    });
    lab.appendChild(url);
    box.appendChild(lab);
    box.appendChild(placeHead);
    box.appendChild(placeBox);
    showPlacer();
  }
  document.body.appendChild(box);
  var r = anchor.getBoundingClientRect();
  box.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 260)) + 'px';
  box.style.top = (r.bottom + 6) + 'px';
  setTimeout(function () { document.addEventListener('mousedown', outside); }, 0);
  document.addEventListener('keydown', esc);
  function outside(ev) { if (!box.contains(ev.target) && ev.target !== anchor) { closeBgPicker(); } }
  function esc(ev) { if (ev.key === 'Escape') { closeBgPicker(); } }
  box._off = function () { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', esc); };
  return box;
}

function closeBgPicker() {
  var b = document.getElementById('bg-picker');
  if (b) { if (b._off) { b._off(); } b.parentNode.removeChild(b); }
}

(function () {
  Array.prototype.forEach.call(document.querySelectorAll('.page-bg-btn'), function (b) {
    b.addEventListener('click', function () {
      bgPicker(b, LAYOUT && LAYOUT.style && LAYOUT.style.bg, {
        image: true, place: true, title: 'Page background',
        box: function () { return [window.innerWidth, window.innerHeight]; },
        live: function (bg) { applyPageBg(bg); }
      }, savePageBg);
    });
  });
})();
