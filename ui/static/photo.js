// photo.js -- where a picture sits in its box, and cropping or resizing one.
//
// One of nav's page scripts (classic, shared globals; see widgets.js). Loads
// after style.js (paintBg, uploadBlob, smallDialog via textstyle.js) and
// before shapes.js, which fills shapes with photos the same way.
//
// A placed picture is {img, pos?, zoom?, fit?} (api/layouts.py clean_bg):
//   pos   [x, y] in percent: that point of the picture sits on that point of
//         the box (CSS background-position). [50, 50], centred, is the default.
//   zoom  percent past the fit, 100-500. 100 is the default.
//   fit   cover (fill the box; the default) or contain (all of it).
// Zoom needs the picture's own size and the box's, so a zoomed picture is
// re-sized when its box changes (a ResizeObserver per painted element).
'use strict';

var PHOTO_DIMS = {};            // url -> [w, h], once loaded
var PHOTO_WAIT = {};            // url -> callbacks waiting for it

/** The picture's natural size, or null while it loads (then `cb`). */
function photoDims(url, cb) {
  if (PHOTO_DIMS[url]) { return PHOTO_DIMS[url]; }
  if (cb) { (PHOTO_WAIT[url] = PHOTO_WAIT[url] || []).push(cb); }
  if (PHOTO_WAIT[url] && PHOTO_WAIT[url].loading) { return null; }
  PHOTO_WAIT[url] = PHOTO_WAIT[url] || [];
  PHOTO_WAIT[url].loading = true;
  var im = new Image();
  im.onload = function () {
    PHOTO_DIMS[url] = [im.naturalWidth || im.width, im.naturalHeight || im.height];
    var w = PHOTO_WAIT[url] || [];
    delete PHOTO_WAIT[url];
    w.forEach(function (f) { try { f(); } catch (e) { /* a box that left the page */ } });
  };
  im.src = url;
  return null;
}

function photoFit(p) { return p && p.fit === 'contain' ? 'contain' : 'cover'; }
function photoPos(p) {
  var q = (p && p.pos) || [50, 50];
  return q[0] + '% ' + q[1] + '%';
}

/** The box a painted element gives its picture, in px. */
function photoBox(el) {
  if (el === document.body) { return [window.innerWidth, window.innerHeight]; }
  return [el.clientWidth, el.clientHeight];
}

/** CSS background-size for a placed picture in `box` ([w, h]). Unzoomed is
 *  the fit itself; zoomed is px, from the picture's size, once known. */
function photoSize(p, box, onKnown) {
  var fit = photoFit(p), z = (p && p.zoom) || 100;
  if (z === 100) { return fit; }
  var d = photoDims(p.img, onKnown);
  if (!d || !box[0] || !box[1] || !d[0] || !d[1]) { return fit; }
  var k = (fit === 'cover' ? Math.max : Math.min)(box[0] / d[0], box[1] / d[1]) * z / 100;
  return Math.round(d[0] * k) + 'px ' + Math.round(d[1] * k) + 'px';
}

/** One background layer: the picture, placed. */
function photoLayer(p, el, onKnown) {
  return 'url("' + p.img.replace(/"/g, '%22') + '") ' + photoPos(p) + ' / ' +
         photoSize(p, el ? photoBox(el) : [0, 0], onKnown) + ' no-repeat';
}

// Zoomed pictures follow their box: when it is resized, paint again.
var PHOTO_RO = typeof ResizeObserver === 'function' ? new ResizeObserver(function (entries) {
  entries.forEach(function (e) { if (e.target._repaint) { e.target._repaint(); } });
}) : null;

function photoWatch(el, repaint, zoomed) {
  el._repaint = repaint;
  if (!PHOTO_RO) { return; }
  if (zoomed && !el._photoWatched) { PHOTO_RO.observe(el); el._photoWatched = true; }
  else if (!zoomed && el._photoWatched) { PHOTO_RO.unobserve(el); el._photoWatched = false; }
}

// --- placing: a preview of the box to drag in, zoom, fill or whole ----------------

/** Controls to place `p` in a box shaped like `aspect` (w / h). onMove(p) as
 *  it changes (draw it), onDone(p) when a change settles (save it). Returns
 *  {el, set(p)}. */
function photoPlacer(p, aspect, onMove, onDone) {
  var cur = Object.assign({}, p);
  var box = document.createElement('div');
  box.className = 'ph-place';
  var frame = document.createElement('div');
  frame.className = 'ph-frame';
  frame.title = 'Drag the picture to move it in its space';
  frame.setAttribute('role', 'img');
  frame.setAttribute('aria-label', 'Where the picture sits');
  var a = aspect && isFinite(aspect) && aspect > 0 ? aspect : 16 / 10;
  var W = 224, H = Math.max(60, Math.min(170, Math.round(W / a)));
  if (H === 170) { W = Math.round(170 * a); }
  frame.style.width = W + 'px';
  frame.style.height = H + 'px';
  box.appendChild(frame);
  function paint() {
    frame.style.background = 'url("' + cur.img.replace(/"/g, '%22') + '") ' + photoPos(cur) + ' / ' +
                             photoSize(cur, [W, H], paint) + ' no-repeat, var(--bg)';
    zoomN.textContent = (cur.zoom || 100) + '%';
    zoom.value = String(cur.zoom || 100);
    Array.prototype.forEach.call(fits.children, function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.v === photoFit(cur)));
    });
  }
  function clean() {
    var o = { img: cur.img };
    if (cur.pos && (cur.pos[0] !== 50 || cur.pos[1] !== 50)) { o.pos = cur.pos.slice(); }
    if (cur.zoom && cur.zoom !== 100) { o.zoom = cur.zoom; }
    if (cur.fit === 'contain') { o.fit = 'contain'; }
    return o;
  }
  function moved() { paint(); onMove(clean()); }
  function done() { onDone(clean()); }

  // Drag: the picture follows the pointer. A percent of position is a
  // percent of how far the picture overhangs the box, so the step per px
  // depends on that overhang; with none (whole picture, unzoomed) there is
  // nowhere to move it, so it moves at a fixed rate and CSS keeps it in.
  frame.addEventListener('pointerdown', function (ev) {
    ev.preventDefault();
    var sx = ev.clientX, sy = ev.clientY, start = (cur.pos || [50, 50]).slice();
    var sz = photoSize(cur, [W, H]).split(' ');
    var d = PHOTO_DIMS[cur.img] || [W, H];
    var pw = /px$/.test(sz[0]) ? parseFloat(sz[0]) : null, ph = /px$/.test(sz[1] || '') ? parseFloat(sz[1]) : null;
    if (pw == null) {
      var k = (photoFit(cur) === 'cover' ? Math.max : Math.min)(W / d[0], H / d[1]);
      pw = d[0] * k; ph = d[1] * k;
    }
    var ox = pw - W, oy = ph - H;
    frame.classList.add('moving');
    if (frame.setPointerCapture) { try { frame.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic */ } }
    function mv(e) {
      var dx = e.clientX - sx, dy = e.clientY - sy;
      var nx = start[0] - (Math.abs(ox) > 1 ? dx / ox * 100 : dx / W * 100);
      var ny = start[1] - (Math.abs(oy) > 1 ? dy / oy * 100 : dy / H * 100);
      cur.pos = [Math.max(0, Math.min(100, Math.round(nx))), Math.max(0, Math.min(100, Math.round(ny)))];
      moved();
    }
    function up() {
      frame.removeEventListener('pointermove', mv);
      frame.removeEventListener('pointerup', up);
      frame.removeEventListener('pointercancel', up);
      frame.classList.remove('moving');
      done();
    }
    frame.addEventListener('pointermove', mv);
    frame.addEventListener('pointerup', up);
    frame.addEventListener('pointercancel', up);
  });
  // Arrow keys nudge it, for a keyboard (and a fine adjustment).
  frame.tabIndex = 0;
  frame.addEventListener('keydown', function (ev) {
    var step = ev.shiftKey ? 10 : 2, q = (cur.pos || [50, 50]).slice();
    var k = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[ev.key];
    if (!k) { return; }
    ev.preventDefault();
    cur.pos = [Math.max(0, Math.min(100, q[0] + k[0])), Math.max(0, Math.min(100, q[1] + k[1]))];
    moved();
    done();
  });

  var row = document.createElement('div');
  row.className = 'ph-row';
  var zl = document.createElement('label');
  zl.className = 'fs-slider ph-zoom';
  zl.textContent = 'Zoom ';
  var zoom = document.createElement('input');
  zoom.type = 'range'; zoom.min = '100'; zoom.max = '500'; zoom.step = '5';
  zoom.setAttribute('aria-label', 'Zoom');
  var zoomN = document.createElement('span');
  zoom.addEventListener('input', function () { cur.zoom = Number(zoom.value); moved(); });
  zoom.addEventListener('change', done);
  zl.appendChild(zoom); zl.appendChild(zoomN);
  row.appendChild(zl);
  box.appendChild(row);

  var fits = document.createElement('div');
  fits.className = 'fs-pressed ph-fit';
  [['cover', 'Fill', 'Fill the space (the edges may be cut)'],
   ['contain', 'Whole', 'Show the whole picture (it may not fill the space)']].forEach(function (f) {
    var b = document.createElement('button');
    b.type = 'button'; b.dataset.v = f[0]; b.textContent = f[1]; b.title = f[2];
    b.addEventListener('click', function () { cur.fit = f[0]; moved(); done(); });
    fits.appendChild(b);
  });
  var centre = document.createElement('button');
  centre.type = 'button'; centre.className = 'ph-centre'; centre.textContent = 'Centre';
  centre.title = 'Back to the middle, unzoomed';
  centre.addEventListener('click', function () { cur.pos = [50, 50]; cur.zoom = 100; moved(); done(); });
  fits.appendChild(centre);
  box.appendChild(fits);
  paint();
  return { el: box, set: function (np) { cur = Object.assign({}, np); paint(); } };
}

// --- cropping and resizing: a new picture made from one you have ------------------

var CROP_ASPECTS = [['free', 'Free'], ['space', 'This space'], [16 / 9, '16:9'], [4 / 3, '4:3'], [1, '1:1'], [3 / 4, '3:4']];
var CROP_SIZES = [[0, 'As is'], [2400, '2400'], [1600, '1600'], [1200, '1200'], [800, '800']];

/** The crop in the picture's own pixels, and the size it comes out at. */
function cropResult(rect, longest) {
  var w = Math.max(1, Math.round(rect.w)), h = Math.max(1, Math.round(rect.h));
  var k = longest && Math.max(w, h) > longest ? longest / Math.max(w, h) : 1;
  return { sx: Math.round(rect.x), sy: Math.round(rect.y), sw: w, sh: h,
           w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

/** Draw the crop onto a canvas and encode it. Its own function, so a test
 *  (jsdom has no canvas) can stand in for it. */
function cropToBlob(img, r) {
  var c = document.createElement('canvas');
  c.width = r.w; c.height = r.h;
  c.getContext('2d').drawImage(img, r.sx, r.sy, r.sw, r.sh, 0, 0, r.w, r.h);
  return new Promise(function (ok, fail) {
    try {
      c.toBlob(function (b) { if (b) { ok(b); } else { fail(new Error('could not encode the picture')); } },
               'image/jpeg', 0.88);
    } catch (e) {
      // A picture from another site that doesn't allow it taints the canvas.
      fail(new Error('that site does not allow copying its picture -- upload it instead'));
    }
  });
}

/** Crop and resize `url` into a NEW upload; the original stays as it was.
 *  `aspect`: the space it is for (w / h), offered as "This space". Calls
 *  onSaved(newUrl). */
function cropDialog(url, aspect, onSaved) {
  var d = smallDialog('Crop and size');
  d.box.classList.add('crop-dlg');
  var stage = document.createElement('div');
  stage.className = 'crop-stage';
  var img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  if (!/^api\/images\//.test(url)) { img.crossOrigin = 'anonymous'; }
  var rectEl = document.createElement('div');
  rectEl.className = 'crop-rect';
  rectEl.title = 'Drag to move; drag a corner to resize';
  ['nw', 'ne', 'sw', 'se'].forEach(function (c) {
    var h = document.createElement('span');
    h.className = 'crop-h crop-' + c;
    h.dataset.c = c;
    rectEl.appendChild(h);
  });
  stage.appendChild(img);
  stage.appendChild(rectEl);
  d.box.appendChild(stage);

  var nat = [0, 0], shown = [0, 0], scale = 1;
  var rect = null;                       // in the picture's own px
  var ratio = 'free', longest = 0;
  var info = document.createElement('div');
  info.className = 'note crop-info';

  function want() {
    if (ratio === 'free') { return null; }
    if (ratio === 'space') { return aspect && aspect > 0 ? aspect : null; }
    return ratio;
  }
  /** The biggest centred crop at the wanted ratio (or the whole picture). */
  function fullRect() {
    var r = want(), w = nat[0], h = nat[1];
    if (r) { if (w / h > r) { w = h * r; } else { h = w / r; } }
    return { x: (nat[0] - w) / 2, y: (nat[1] - h) / 2, w: w, h: h };
  }
  function draw() {
    if (!rect) { return; }
    rectEl.style.left = rect.x * scale + 'px';
    rectEl.style.top = rect.y * scale + 'px';
    rectEl.style.width = rect.w * scale + 'px';
    rectEl.style.height = rect.h * scale + 'px';
    var res = cropResult(rect, longest);
    info.textContent = nat[0] + ' × ' + nat[1] + ' px → ' + res.w + ' × ' + res.h + ' px';
  }
  function layout() {
    nat = [img.naturalWidth || img.width || 1, img.naturalHeight || img.height || 1];
    var k = Math.min(1, 520 / nat[0], 360 / nat[1]);
    shown = [Math.round(nat[0] * k), Math.round(nat[1] * k)];
    scale = k;
    img.style.width = shown[0] + 'px';
    img.style.height = shown[1] + 'px';
    stage.style.width = shown[0] + 'px';
    stage.style.height = shown[1] + 'px';
    rect = fullRect();
    draw();
  }
  img.addEventListener('load', layout);
  img.addEventListener('error', function () { info.textContent = 'Could not load the picture.'; });
  img.src = url;

  // Move inside the rectangle; resize from a corner, keeping the ratio when
  // one is chosen. Always kept inside the picture.
  rectEl.addEventListener('pointerdown', function (ev) {
    if (!rect) { return; }
    ev.preventDefault();
    var corner = ev.target.dataset && ev.target.dataset.c;
    var sx = ev.clientX, sy = ev.clientY, r0 = Object.assign({}, rect), r = want();
    if (rectEl.setPointerCapture) { try { rectEl.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic */ } }
    function mv(e) {
      var dx = (e.clientX - sx) / scale, dy = (e.clientY - sy) / scale;
      if (!corner) {
        rect.x = Math.max(0, Math.min(nat[0] - r0.w, r0.x + dx));
        rect.y = Math.max(0, Math.min(nat[1] - r0.h, r0.y + dy));
      } else {
        var left = corner[1] === 'w', top = corner[0] === 'n';
        var ax = left ? r0.x + r0.w : r0.x, ay = top ? r0.y + r0.h : r0.y;     // the fixed corner
        var w = Math.max(16, (left ? -1 : 1) * dx + r0.w), h = Math.max(16, (top ? -1 : 1) * dy + r0.h);
        w = Math.min(w, left ? ax : nat[0] - ax);
        h = Math.min(h, top ? ay : nat[1] - ay);
        if (r) { if (w / h > r) { w = h * r; } else { h = w / r; } }
        rect = { x: left ? ax - w : ax, y: top ? ay - h : ay, w: w, h: h };
      }
      draw();
    }
    function up() {
      rectEl.removeEventListener('pointermove', mv);
      rectEl.removeEventListener('pointerup', up);
      rectEl.removeEventListener('pointercancel', up);
    }
    rectEl.addEventListener('pointermove', mv);
    rectEl.addEventListener('pointerup', up);
    rectEl.addEventListener('pointercancel', up);
  });

  function lab(t) { var l = document.createElement('div'); l.className = 'ts-lab'; l.textContent = t; return l; }
  d.box.appendChild(lab('Shape'));
  d.box.appendChild(pressedRow(CROP_ASPECTS.filter(function (x) { return x[0] !== 'space' || aspect; })
    .map(function (x) { return [x[0], x[1], x[0] === 'space' ? 'The shape of the space it is for' : x[1]]; }),
    ratio, function (v) { ratio = v; if (nat[0]) { rect = fullRect(); draw(); } }));
  d.box.appendChild(lab('Longest side, px'));
  d.box.appendChild(pressedRow(CROP_SIZES.map(function (x) { return [x[0], x[1], x[0] ? 'At most ' + x[0] + ' px' : 'Keep its size']; }),
    longest, function (v) { longest = Number(v); draw(); }));
  d.box.appendChild(info);
  var foot = document.createElement('div');
  foot.className = 'smalldlg-foot';
  var cancel = document.createElement('button');
  cancel.type = 'button'; cancel.textContent = 'Cancel';
  cancel.addEventListener('click', d.close);
  var save = document.createElement('button');
  save.type = 'button'; save.id = 'crop-save'; save.textContent = 'Save as a new picture';
  save.title = 'The original is kept; the new one is added to your images';
  save.addEventListener('click', function () {
    if (!rect) { return; }
    save.disabled = true;
    info.textContent = 'Saving…';
    cropToBlob(img, cropResult(rect, longest)).then(uploadBlob).then(function (u) {
      d.close();
      onSaved(u);
    }).catch(function (e) { info.textContent = e.message; save.disabled = false; });
  });
  foot.appendChild(cancel); foot.appendChild(save);
  d.box.appendChild(foot);
  return d;
}
