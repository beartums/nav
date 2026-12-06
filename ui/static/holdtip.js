// holdtip.js -- hover text on touchscreens: press and hold.
//
// One of nav's page scripts (classic, shared globals). nav explains its icons
// and indicators with the title attribute, which a mouse shows on hover and a
// finger never can. Holding anything with a title (half a second, without
// moving) shows the same words in a bubble beside it; lifting the finger or
// touching elsewhere hides it. The hold doesn't also click.
//
// Avatars (core.js personAvatar) are small everywhere, so they also get a
// big, legible copy: after a short hover with a mouse, or the same hold on
// touch -- with the words, if the avatar sits in something with a title.
'use strict';

var AVATAR_PEEK_PX = 168;

/** The loaded avatar picture at or inside `el` (a failed one has gone), or null. */
function avatarImgOf(el) {
  if (!el || !el.closest) { return null; }
  var box = el.closest('.av') || (el.querySelector && el.querySelector('.av'));
  var img = box && box.querySelector('img');
  return img && img.complete && img.naturalWidth ? img : null;
}

/** A big round copy of an avatar picture beside `anchor`, with `text` under it. */
function avatarPeek(img, anchor, text) {
  var peek = document.createElement('div');
  peek.className = 'av-peek';
  peek.setAttribute('role', 'tooltip');
  var big = document.createElement('img');
  big.alt = '';
  big.src = img.currentSrc || img.src;
  big.width = big.height = AVATAR_PEEK_PX;
  peek.appendChild(big);
  if (text) {
    var t = document.createElement('div');
    t.className = 'av-peek-t';
    t.textContent = text;
    peek.appendChild(t);
  }
  document.body.appendChild(peek);
  var r = anchor.getBoundingClientRect(), b = peek.getBoundingClientRect();
  var left = Math.max(8, Math.min(innerWidth - b.width - 8, r.left + r.width / 2 - b.width / 2));
  var top = r.bottom + 8;
  if (top + b.height > innerHeight - 8) { top = Math.max(8, r.top - b.height - 8); }
  peek.style.left = left + 'px';
  peek.style.top = top + 'px';
  return peek;
}

// Mouse: hover an avatar a moment for the big one; leaving it hides it.
(function () {
  var timer = null, peek = null, over = null;
  function hide() { clearTimeout(timer); timer = null; if (peek) { peek.remove(); peek = null; } over = null; }
  document.addEventListener('mouseover', function (e) {
    var box = e.target.closest && e.target.closest('.av');
    if (box === over) { return; }
    hide();
    if (!box || !avatarImgOf(box)) { return; }
    over = box;
    timer = setTimeout(function () {
      var img = avatarImgOf(box);
      if (img && box.isConnected) { peek = avatarPeek(img, box, ''); }
    }, 250);
  });
  document.addEventListener('mouseout', function (e) {
    if (over && !(e.relatedTarget && over.contains(e.relatedTarget))) { hide(); }
  });
  window.addEventListener('scroll', hide, { passive: true });
  document.addEventListener('mousedown', hide, true);
})();

(function () {
  var HOLD_MS = 450, MOVE_PX = 10;
  var timer = null, start = null, bubble = null, shownFor = null;

  function hide() {
    if (bubble) { bubble.remove(); bubble = null; }
  }
  function show(el, held) {
    hide();
    var text = el ? el.getAttribute('title') || el.getAttribute('aria-label') : '';
    var img = avatarImgOf(held);
    if (img) {                   // an avatar: the big picture, with the words if any
      bubble = avatarPeek(img, img.closest('.av'), text);
      shownFor = el || held;
      return;
    }
    if (!text) { return; }
    bubble = document.createElement('div');
    bubble.className = 'holdtip';
    bubble.setAttribute('role', 'tooltip');
    bubble.textContent = text;
    document.body.appendChild(bubble);
    var r = el.getBoundingClientRect(), b = bubble.getBoundingClientRect();
    var left = Math.max(8, Math.min(innerWidth - b.width - 8, r.left + r.width / 2 - b.width / 2));
    var top = r.top - b.height - 8;
    if (top < 8) { top = r.bottom + 8; }
    bubble.style.left = left + 'px';
    bubble.style.top = top + 'px';
    shownFor = el;
  }

  document.addEventListener('touchstart', function (e) {
    hide();
    var el = e.target.closest && e.target.closest('[title]');
    var held = e.target;
    if ((!el && !avatarImgOf(held)) || e.touches.length !== 1) { return; }
    start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    clearTimeout(timer);
    timer = setTimeout(function () { show(el, held); }, HOLD_MS);
  }, { passive: true });
  document.addEventListener('touchmove', function (e) {
    if (!start || !timer) { return; }
    var t = e.touches[0];
    if (Math.abs(t.clientX - start.x) > MOVE_PX || Math.abs(t.clientY - start.y) > MOVE_PX) {
      clearTimeout(timer); timer = null;
    }
  }, { passive: true });
  document.addEventListener('touchend', function (e) {
    clearTimeout(timer); timer = null;
    // A hold that showed the bubble is not also a tap on the thing.
    if (bubble && shownFor) { e.preventDefault(); shownFor = null; setTimeout(hide, 2500); }
  });
  document.addEventListener('touchcancel', function () { clearTimeout(timer); timer = null; hide(); });
  // Long-press on a phone also opens the browser's own menu: not over our bubble.
  document.addEventListener('contextmenu', function (e) {
    if (bubble) { e.preventDefault(); }
  });
  window.addEventListener('scroll', hide, { passive: true });
})();
