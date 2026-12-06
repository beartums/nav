// profile.js -- your profile: Menu -> My profile.
//
// One of nav's page scripts (classic, shared globals; see widgets.js). Server
// half: /api/me/profile and /api/me/avatar (api/profiles.py). Name, username
// and email are Authentik's and only shown here. The picture is nav's: a new
// one or Remove is staged, and Save applies it. The avatar URL is the address
// apps are given; it never changes, whatever the picture is.
//
// An admin opens the same dialog for someone else (Access: click their
// avatar): profileDialog(<their email or username>), through
// /api/admin/people/<name>/... -- the upload counts as the admin's.
'use strict';

var AVATAR_SIDE = 512;          // px: an avatar is shown small everywhere

function profileDialog(whose) {
  var mine = !whose;
  var api = mine ? 'api/me/' : 'api/admin/people/' + encodeURIComponent(whose) + '/';
  var label = mine ? 'My profile' : 'Profile: ' + whose;
  var back = document.createElement('div');
  back.className = 'icondlg-back';
  back.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,.45); z-index:60;' +
                       'display:flex; align-items:center; justify-content:center;';
  var box = document.createElement('div');
  box.className = 'smalldlg prof-dlg';
  box.id = 'profile-dlg';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', label);
  var head = document.createElement('div');
  head.className = 'job-dlg-head';
  var title = document.createElement('b');
  title.textContent = label;
  head.appendChild(title);
  box.appendChild(head);
  var body = document.createElement('div');
  body.className = 'prof-body';
  body.textContent = 'Loading…';
  box.appendChild(body);
  var foot = document.createElement('div');
  foot.className = 'smalldlg-foot';
  var note = document.createElement('span');
  note.className = 'note prof-note';
  note.setAttribute('role', 'status');
  var cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Close';
  var save = document.createElement('button');
  save.type = 'button';
  save.id = 'profile-save';
  save.textContent = 'Save';
  save.disabled = true;
  foot.appendChild(note);
  foot.appendChild(cancel);
  foot.appendChild(save);
  box.appendChild(foot);
  back.appendChild(dlgMovable(box));
  document.body.appendChild(back);

  var p = null;            // the server's profile
  var staged = null;       // null: nothing; {blob, url}: a new picture; 'remove'
  var shown = 0;           // bumps the picture's address after a save (it is cached 5 min)

  // Messages stay in the footer until the next one, so nothing said is lost
  // to a timer.
  function say(t) { note.textContent = t; }
  function close() {
    if (staged && staged.url) { URL.revokeObjectURL(staged.url); }
    document.removeEventListener('keydown', onKey);
    back.remove();
  }
  function onKey(e) { if (e.key === 'Escape') { close(); } }
  document.addEventListener('keydown', onKey);
  cancel.addEventListener('click', close);
  back.addEventListener('click', function (e) { if (e.target === back) { close(); } });

  function row(k, v, cls) {
    var r = document.createElement('div');
    r.className = 'prof-row';
    var a = document.createElement('span');
    a.className = 'prof-k';
    a.textContent = k;
    var b = document.createElement('span');
    b.className = 'prof-v ' + (cls || '');
    if (v) { b.textContent = v; } else { b.textContent = 'unknown'; b.classList.add('prof-unknown'); }
    r.appendChild(a); r.appendChild(b);
    return r;
  }

  function draw() {
    body.innerHTML = '';
    var top = document.createElement('div');
    top.className = 'prof-top';
    var img = document.createElement('img');
    img.className = 'prof-avatar';
    img.alt = mine ? 'Your avatar' : (p.name || p.email) + "'s avatar";
    img.src = staged && staged.url ? staged.url : p.avatar_path + (shown ? '?v=' + shown : '');
    top.appendChild(img);

    var side = document.createElement('div');
    side.className = 'prof-side';
    var has = staged === 'remove' ? false : staged ? true : p.has_avatar;
    var ind = document.createElement('span');
    ind.className = 'acc-ind prof-ind ' + (has ? 'acc-ind-user' : 'acc-ind-notyet');
    ind.textContent = has ? '●' : '○';
    ind.title = (has ? (mine ? 'Your picture' : 'Their picture')
      : 'No picture: apps see ' + (mine ? 'your' : 'their') + ' initials') + (staged ? ' (not saved yet)' : '');
    ind.setAttribute('role', 'img');
    ind.setAttribute('aria-label', ind.title);
    side.appendChild(ind);

    var file = document.createElement('input');
    file.type = 'file';
    file.accept = 'image/*';
    file.hidden = true;
    var change = document.createElement('button');
    change.type = 'button';
    change.className = 'job-btn';
    change.id = 'profile-change';
    change.textContent = 'Change picture…';
    change.title = 'Pick a picture; Save makes it ' + (mine ? 'your' : 'their') + ' avatar';
    change.addEventListener('click', function () { file.click(); });
    file.addEventListener('change', function () {
      var f = file.files && file.files[0];
      if (!f) { return; }
      say('Reading the picture…');
      shrinkImage(f, AVATAR_SIDE, { square: true }).then(function (blob) {
        if (staged && staged.url) { URL.revokeObjectURL(staged.url); }
        staged = { blob: blob, url: URL.createObjectURL(blob) };
        say('New picture not saved yet');
        draw();
      }, function (e) { say(e.message); });
    });
    var remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'job-btn';
    remove.id = 'profile-remove';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-pressed', String(staged === 'remove'));
    remove.disabled = !p.has_avatar && !staged;
    remove.title = staged === 'remove' ? 'Removal not saved yet. Click to keep the picture'
      : 'Go back to initials (the picture stays among ' + (mine ? 'your' : 'the') + ' uploads)';
    remove.addEventListener('click', function () {
      if (staged && staged.url) { URL.revokeObjectURL(staged.url); }
      staged = staged === 'remove' || !p.has_avatar ? null : 'remove';
      say(staged ? 'Removal not saved yet' : '');
      draw();
    });
    side.appendChild(change);
    side.appendChild(remove);
    side.appendChild(file);
    top.appendChild(side);
    body.appendChild(top);

    var hover = 'Use this anywhere an app asks for an avatar URL.';
    var urlRow = document.createElement('div');
    urlRow.className = 'prof-url';
    urlRow.title = hover;
    var lab = document.createElement('span');
    lab.className = 'prof-k';
    lab.textContent = 'Avatar URL';
    var url = document.createElement('input');
    url.type = 'text';
    url.readOnly = true;
    url.id = 'profile-url';
    // The page knows its own address better than the server behind a proxy.
    url.value = location.origin + '/' + p.avatar_path;
    url.title = hover;
    url.setAttribute('aria-label', 'Avatar URL');
    url.addEventListener('focus', function () { url.select(); });
    var copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'job-btn';
    copy.id = 'profile-copy';
    copy.textContent = 'Copy';
    copy.title = hover;
    copy.addEventListener('click', function () {
      function fallback() {
        url.focus(); url.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) {}
        say(ok ? 'Avatar URL copied' : 'Select the address and copy it');
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url.value).then(function () { say('Avatar URL copied'); }, fallback);
      } else { fallback(); }
    });
    urlRow.appendChild(lab); urlRow.appendChild(url); urlRow.appendChild(copy);
    body.appendChild(urlRow);

    if (p.pushes && p.pushes.length) { body.appendChild(pushRow(p.pushes)); }

    var facts = document.createElement('div');
    facts.className = 'prof-facts';
    facts.appendChild(row('Name', p.name));
    facts.appendChild(row('Username', p.username));
    facts.appendChild(row('Email', p.email));
    body.appendChild(facts);
    var from = document.createElement('div');
    from.className = 'note';
    from.textContent = p.authentik
      ? 'Name, username and email come from Authentik: change them there.'
      : "Name, username and email come from Authentik, which nav couldn't ask just now.";
    body.appendChild(from);

    save.disabled = !staged;
    save.textContent = staged ? 'Save (1)' : 'Save';
  }

  save.addEventListener('click', function () {
    if (!staged) { return; }
    save.disabled = true;
    say('Saving…');
    var go = staged === 'remove' ? connSend('DELETE', api + 'avatar')
      : fetch(api + 'avatar', { method: 'PUT', headers: { 'Content-Type': staged.blob.type }, body: staged.blob })
        .then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (b) {
            if (!r.ok) { throw new Error((b && typeof b.detail === 'string' && b.detail) || 'upload failed: ' + r.status); }
            return b;
          });
        });
    var was = staged;
    go.then(function (got) {
      if (was.url) { URL.revokeObjectURL(was.url); }
      p = got;
      staged = null;
      shown = Date.now();
      say(was === 'remove' ? 'Picture removed: apps show ' + (mine ? 'your' : 'their') + ' initials'
        : 'Saved: apps show the new picture within 5 minutes');
      // The page's other pictures of this person are cached for 5 minutes:
      // reload them now, so the list behind the dialog shows the change.
      var t = Date.now();
      [p.avatar_path, 'u/' + encodeURIComponent(p.email).replace(/%40/g, '@') + '/avatar'].forEach(function (u) {
        document.querySelectorAll('img[src^="' + u + '"]').forEach(function (im) {
          if (!im.classList.contains('prof-avatar')) { im.src = u + '?v=' + t; }
        });
      });
      draw();
    }, function (e) {
      say(e.message);
      save.disabled = false;
    });
  });

  connSend('GET', api + 'profile').then(function (got) {
    p = got;
    if (!mine) {
      title.textContent = 'Profile: ' + (p.name || p.email);
      box.setAttribute('aria-label', title.textContent);
    }
    draw();
  }, function (e) { body.textContent = 'Could not read ' + (mine ? 'your' : 'their') + ' profile: ' + e.message; });
}

// Where nav last pushed your picture (api/avatars.py): an indicator per app,
// the words in its hover (press and hold on touch, holdtip.js).
var PUSH_IND = { updated: ['user', '\u25cf'], cleared: ['user', '\u25cf'], same: ['user', '\u25cf'],
                 'no-account': ['notyet', '\u25cb'], skipped: ['stale', '\u25d0'], failed: ['missing', '!'] };
var PUSH_WORD = { updated: 'updated', cleared: 'cleared', same: 'up to date', 'no-account': 'no account',
                  skipped: 'skipped', failed: 'failed' };

function pushRow(pushes) {
  var r = document.createElement('div');
  r.className = 'prof-row prof-pushes';
  var k = document.createElement('span');
  k.className = 'prof-k';
  k.textContent = 'In apps';
  r.appendChild(k);
  var v = document.createElement('span');
  v.className = 'prof-v';
  pushes.forEach(function (x) {
    var look = PUSH_IND[x.state] || ['notyet', '?'];
    var at = x.at ? new Date(x.at) : null;
    var when = at && !isNaN(at) ? ' ' + at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    var i = document.createElement('span');
    i.className = 'acc-ind prof-push acc-ind-' + look[0];
    i.dataset.app = x.app;
    i.textContent = look[1];
    i.title = x.label + ': ' + (PUSH_WORD[x.state] || x.state) + (x.state === 'no-account' ? '' : when) +
      (x.detail && x.state !== 'no-account' ? ' \u2014 ' + x.detail : '');
    i.setAttribute('role', 'img');
    i.setAttribute('aria-label', i.title);
    var lab = document.createElement('span');
    lab.className = 'prof-push-app';
    lab.textContent = x.label;
    lab.setAttribute('aria-hidden', 'true');
    var w = document.createElement('span');
    w.className = 'prof-push-w';
    w.appendChild(i); w.appendChild(lab);
    v.appendChild(w);
  });
  r.appendChild(v);
  return r;
}
