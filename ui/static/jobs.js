// jobs.js -- the Jobs tab: the household's scheduled work, grouped by function.
//
// One of nav's page scripts (classic, shared globals; see widgets.js). Server
// half: /api/admin/jobs (api/jobs.py), from a catalog the deployment provides.
//
// Two views (pressed buttons, like the Users page):
//   Jobs     every job with its state as an indicator (hover / press and hold
//            for the words), schedule, last run; a running one shows elapsed
//            time and a bar against its typical run (jobs report no progress
//            of their own). Run now starts a one-off run; schedule and pause
//            edits are STAGED and go out together as one PR on the GitOps repo
//            (the page's button: "Open PR (n)") -- ArgoCD would undo an edit
//            made in the cluster.
//   History  every recorded run, newest first; Details opens a movable dialog
//            with the result and the log (live while the run's pod exists,
//            else the tail kept when it finished).
'use strict';

var JOB_STATE = {
  ok: ['✓', 'job-ok', 'Last run succeeded'],
  failed: ['✕', 'job-failed', 'Last run failed'],
  running: ['◔', 'job-running', 'Running now'],
  pending: ['◌', 'job-running', 'Starting'],
  gone: ['?', 'job-none', 'The run disappeared before it finished'],
  paused: ['⏸', 'job-paused', 'Paused: it will not run on its schedule'],
  never: ['–', 'job-none', 'No run on record yet'],
  host: ['○', 'job-none', 'Runs on its host; nav does not see its result'],
  unknown: ['?', 'job-none', 'State unknown']
};

function jobInd(state, words) {
  var s = JOB_STATE[state] || JOB_STATE.unknown;
  var sp = document.createElement('span');
  sp.className = 'job-ind ' + s[1];
  sp.textContent = s[0];
  sp.title = words || s[2];
  sp.setAttribute('role', 'img');
  sp.setAttribute('aria-label', sp.title);
  return sp;
}

function jobDur(secs) {
  if (secs == null || isNaN(secs)) { return ''; }
  secs = Math.max(0, Math.round(secs));
  if (secs < 60) { return secs + ' s'; }
  var m = Math.floor(secs / 60), s = secs % 60;
  if (m < 60) { return m + ' min' + (s ? ' ' + s + ' s' : ''); }
  var h = Math.floor(m / 60);
  return h + ' h ' + (m % 60) + ' min';
}

function jobAgo(iso) {
  if (!iso) { return ''; }
  var secs = (Date.now() - Date.parse(iso)) / 1000;
  if (secs < 90) { return 'just now'; }
  if (secs < 3600) { return Math.round(secs / 60) + ' min ago'; }
  if (secs < 48 * 3600) { return Math.round(secs / 3600) + ' h ago'; }
  return Math.round(secs / 86400) + ' days ago';
}

function jobWhen(iso) {
  return iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
}

/** "daily at 21:15 (02:15 UTC)" for the common shapes; the cron text otherwise. */
function jobCron(expr, tz) {
  if (!expr) { return ''; }
  var f = expr.trim().split(/\s+/);
  if (f.length !== 5) { return expr; }
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var m = f[0], h = f[1], dom = f[2], mon = f[3], dow = f[4];
  var every = /^\*\/(\d+)$/;
  if (every.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') { return 'every ' + m.match(every)[1] + ' min'; }
  if (/^\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') { return 'hourly at :' + ('0' + m).slice(-2); }
  if (!/^\d+$/.test(m) || !/^\d+$/.test(h) || mon !== '*') { return expr + (tz ? ' (' + tz + ')' : ' (UTC)'); }
  var hm = ('0' + h).slice(-2) + ':' + ('0' + m).slice(-2);
  var at;
  if (!tz || tz === 'UTC' || tz === 'Etc/UTC') {
    var d = new Date(Date.UTC(2026, 0, 5, Number(h), Number(m)));
    at = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' (' + hm + ' UTC)';
  } else {
    at = hm + ' ' + tz.replace(/^.*\//, '').replace(/_/g, ' ');
  }
  var days;
  if (dom === '*' && dow === '*') { days = 'daily'; }
  else if (dom === '*' && /^[\d,\-]+$/.test(dow)) {
    days = dow.split(',').map(function (x) {
      return x.indexOf('-') > 0 ? x.split('-').map(function (y) { return DAYS[Number(y) % 7]; }).join('–') : DAYS[Number(x) % 7];
    }).join(', ');
  } else if (/^\*\/(\d+)$/.test(dom) && dow === '*') { days = 'every ' + dom.slice(2) + ' days'; }
  else { return expr + (tz ? ' (' + tz + ')' : ' (UTC)'); }
  return days + ' at ' + at;
}

function jobsPage(h) {
  var VIEWS = [['jobs', 'Jobs'], ['history', 'History']];
  var view = h.want.view === 'history' ? 'history' : 'jobs';
  var filter = h.want.job || '';
  var data = null, staged = {}, timer = null;
  var note = h.note;
  h.save.textContent = 'Open PR';
  h.save.disabled = true;
  h.save.title = 'Schedule and pause changes go to the GitOps repo as one pull request';

  function alive() { return ADMIN_HOST === h && ADMIN_TAB === 'jobs'; }
  function place() { return { view: view === 'jobs' ? null : view, conn: null }; }
  urlPageSet(place());
  h.onURL = function (w) { view = w.view === 'history' ? 'history' : 'jobs'; urlPageSet(place()); draw(); };

  function el(tag, cls, text) {
    var x = document.createElement(tag);
    if (cls) { x.className = cls; }
    if (text != null) { x.textContent = text; }
    return x;
  }

  function switcher() {
    var sw = el('div', 'acc-switch job-switch');
    VIEWS.forEach(function (v) {
      var b = el('button', null, v[1]);
      b.type = 'button';
      b.dataset.view = v[0];
      b.setAttribute('aria-pressed', String(view === v[0]));
      b.addEventListener('click', function () {
        if (view === v[0]) { return; }
        view = v[0];
        if (view === 'jobs') { filter = ''; }
        urlPage(place(), true);
        draw();
      });
      sw.appendChild(b);
    });
    return sw;
  }

  // --- staged schedule / pause changes -------------------------------------
  function stagedList() {
    return Object.keys(staged).map(function (id) { return Object.assign({ id: id }, staged[id]); });
  }
  function paintSave() {
    var n = stagedList().length;
    h.save.disabled = !n;
    h.save.textContent = n ? 'Open PR (' + n + ')' : 'Open PR';
    h.setDirty(n > 0);
    if (n) { note.textContent = n + ' change' + (n === 1 ? '' : 's') + ' staged — Open PR sends them for review'; }
  }
  function stage(j, field, value) {
    var live = j.live || {};
    var cur = field === 'schedule' ? live.schedule : !!live.suspended;
    var s = staged[j.id] || {};
    if (value === cur) { delete s[field]; } else { s[field] = value; }
    if (Object.keys(s).length) { staged[j.id] = s; } else { delete staged[j.id]; }
    paintSave();
  }
  h.save.onclick = function () {
    var changes = stagedList();
    if (!changes.length) { return; }
    h.save.disabled = true;
    note.textContent = 'Opening a pull request…';
    connSend('POST', 'api/admin/jobs/schedule', { changes: changes }).then(function (got) {
      staged = {};
      paintSave();
      h.setDirty(false);
      note.textContent = '';
      var a = el('a', null, 'Pull request opened');
      a.href = got.pr;
      a.target = '_blank';
      a.rel = 'noopener';
      note.appendChild(a);
      note.appendChild(document.createTextNode(' — the change takes effect when it is merged and ArgoCD syncs.'));
      load(true);   // quiet: keep the link in the note
    }, function (e) { note.textContent = e.message; paintSave(); });
  };

  // --- the Jobs view --------------------------------------------------------
  function stateOf(j) {
    var live = j.live || {};
    if (j.kind === 'host') { return ['host', null]; }
    if (live.error) { return ['unknown', live.error]; }
    if (j.kind === 'cronjob' && live.found === false) { return ['unknown', 'No CronJob ' + j.namespace + '/' + j.cronjob + ' in the cluster']; }
    var last = live.last;
    if (live.running || (last && (last.state === 'running' || last.state === 'pending'))) { return ['running', null]; }
    if (live.suspended) { return ['paused', null]; }
    if (!last) { return ['never', null]; }
    return [last.state, null];
  }

  function progress(j) {
    var last = (j.live || {}).last;
    var started = last && last.started;
    var wrap = el('div', 'job-progress');
    var secs = started ? (Date.now() - Date.parse(started)) / 1000 : null;
    var bar = el('div', 'job-bar');
    var fill = el('div', 'job-bar-fill');
    bar.appendChild(fill);
    var words = 'Running ' + jobDur(secs);
    if (j.typical_seconds && secs != null) {
      var pct = Math.min(99, Math.round(100 * secs / j.typical_seconds));
      fill.style.width = pct + '%';
      words += ' · usually ' + jobDur(j.typical_seconds);
      bar.title = 'About ' + pct + '% by its usual time (an estimate: the job reports no progress itself)';
      if (secs > j.typical_seconds * 1.5) { bar.classList.add('job-bar-late'); }
    } else {
      bar.classList.add('job-bar-unknown');
      bar.title = 'No earlier runs to compare with yet';
    }
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', bar.title);
    wrap.appendChild(bar);
    wrap.appendChild(el('span', 'job-sub', words + (started ? ' · since ' + jobWhen(started) : '')));
    return wrap;
  }

  function jobRow(j) {
    var row = el('div', 'job-row');
    row.dataset.job = j.id;
    var st = stateOf(j);
    var live = j.live || {};
    row.appendChild(jobInd(st[0], st[1]));
    var main = el('div', 'job-main');
    main.appendChild(el('div', 'job-name', j.name));
    if (j.description) { main.appendChild(el('div', 'job-desc', j.description)); }

    var where = [];
    if (j.kind === 'cronjob') {
      where.push(live.schedule ? jobCron(live.schedule, live.tz) : '');
      where.push(j.namespace + '/' + j.cronjob);
    } else if (j.kind === 'github') {
      where.push(j.schedule || '');
      where.push('GitHub Actions · ' + j.workflow);
    } else {
      where.push(j.schedule || '');
      where.push(j.where || '');
    }
    main.appendChild(el('div', 'job-sub', where.filter(Boolean).join(' · ')));

    var last = live.last;
    if (st[0] === 'running') {
      main.appendChild(progress(j));
    } else if (last) {
      var lastText = 'Last run ' + jobAgo(last.started);
      if (last.finished && last.started) { lastText += ', took ' + jobDur((Date.parse(last.finished) - Date.parse(last.started)) / 1000); }
      if (last.manual) { lastText += ' (started by hand)'; }
      var lr = el('div', 'job-sub', lastText);
      if (last.url) {
        var a = el('a', null, ' · open');
        a.href = last.url; a.target = '_blank'; a.rel = 'noopener';
        lr.appendChild(a);
      }
      main.appendChild(lr);
    }
    if (j.kind === 'host' && j.command) {
      var cmd = el('div', 'job-cmd');
      cmd.appendChild(el('code', null, j.command));
      var copy = el('button', 'job-btn', 'Copy');
      copy.type = 'button';
      copy.title = 'Copy the command that runs it by hand';
      copy.addEventListener('click', function () {
        try { navigator.clipboard.writeText(j.command); copy.textContent = 'Copied'; } catch (e) { /* fine */ }
      });
      cmd.appendChild(copy);
      main.appendChild(cmd);
    }
    row.appendChild(main);

    var side = el('div', 'job-side');
    if (j.can_edit) {
      var s = staged[j.id] || {};
      var input = el('input', 'job-cron');
      input.type = 'text';
      input.value = 'schedule' in s ? s.schedule : (live.schedule || '');
      input.title = 'Cron schedule (minute hour day month weekday' + (live.tz ? ', ' + live.tz : ', UTC') + '). Staged until Open PR.';
      input.setAttribute('aria-label', 'Schedule for ' + j.name);
      input.addEventListener('input', function () {
        var v = input.value.trim();
        input.classList.toggle('job-bad', !/^(@\w+|(\S+\s+){4}\S+)$/.test(v));
        stage(j, 'schedule', v);
        row.classList.toggle('job-changed', !!staged[j.id]);
      });
      var pause = el('button', 'job-btn job-pause', 'Paused');
      pause.type = 'button';
      function paintPause() {
        var on = 'suspend' in (staged[j.id] || {}) ? staged[j.id].suspend : !!live.suspended;
        pause.setAttribute('aria-pressed', String(on));
        pause.title = (on ? 'Paused: press to resume' : 'Running on schedule: press to pause') + ' (staged until Open PR)';
      }
      pause.addEventListener('click', function () {
        var on = pause.getAttribute('aria-pressed') !== 'true';
        stage(j, 'suspend', on);
        paintPause();
        row.classList.toggle('job-changed', !!staged[j.id]);
      });
      paintPause();
      side.appendChild(input);
      side.appendChild(pause);
    }
    if (j.can_run) {
      var run = el('button', 'job-btn job-run', 'Run now');
      run.type = 'button';
      run.title = j.kind === 'github' ? 'Start the workflow now' : 'Start a one-off run now, outside its schedule';
      run.disabled = st[0] === 'running';
      run.addEventListener('click', function () {
        if (!confirm('Run ' + j.name + ' now?')) { return; }
        run.disabled = true;
        note.textContent = 'Starting ' + j.name + '…';
        connSend('POST', 'api/admin/jobs/' + encodeURIComponent(j.id) + '/run').then(function (got) {
          note.textContent = 'Started ' + j.name + ' (' + got.started + ').';
          setTimeout(load, 3000);
        }, function (e) { note.textContent = e.message; run.disabled = false; });
      });
      side.appendChild(run);
    }
    if (j.kind === 'cronjob') {
      var hist = el('button', 'job-btn', 'History');
      hist.type = 'button';
      hist.title = 'Every recorded run of this job';
      hist.addEventListener('click', function () {
        view = 'history';
        filter = j.id;
        urlPage(place(), true);
        draw();
      });
      side.appendChild(hist);
    }
    row.appendChild(side);
    if (staged[j.id]) { row.classList.add('job-changed'); }
    return row;
  }

  function drawJobs(box) {
    var running = 0;
    data.groups.forEach(function (g) {
      var list = data.jobs.filter(function (j) { return j.group === g.name; });
      if (!list.length) { return; }
      var sec = el('section', 'job-group');
      sec.appendChild(el('h3', null, g.name));
      if (g.description) { sec.appendChild(el('div', 'note', g.description)); }
      list.forEach(function (j) {
        if (stateOf(j)[0] === 'running') { running++; }
        sec.appendChild(jobRow(j));
      });
      box.appendChild(sec);
    });
    return running;
  }

  // --- the History view -----------------------------------------------------
  function drawHistory(box) {
    var bar = el('div', 'job-hbar');
    var pick = el('select', 'job-filter');
    pick.setAttribute('aria-label', 'Which job');
    pick.appendChild(new Option('All jobs', ''));
    data.jobs.filter(function (j) { return j.kind === 'cronjob'; }).forEach(function (j) {
      pick.appendChild(new Option(j.name, j.id));
    });
    pick.value = filter;
    pick.addEventListener('change', function () { filter = pick.value; drawHistory(clear()); });
    bar.appendChild(pick);
    box.appendChild(bar);
    var list = el('div', 'job-runs');
    list.textContent = 'Loading…';
    box.appendChild(list);
    var names = {};
    data.jobs.forEach(function (j) { names[j.id] = j.name; });
    connSend('GET', 'api/admin/jobs/runs' + (filter ? '?job=' + encodeURIComponent(filter) : '')).then(function (got) {
      list.textContent = '';
      if (!got.runs.length) { list.appendChild(el('div', 'note', 'No runs recorded yet. nav records each run from the moment this page went live.')); return; }
      got.runs.forEach(function (r) {
        var row = el('div', 'job-run-row');
        var words = (JOB_STATE[r.state] || JOB_STATE.unknown)[2].replace('Last run', 'Run');
        row.appendChild(jobInd(r.state, words));
        row.appendChild(el('span', 'job-run-name', names[r.job_id] || r.job_id));
        row.appendChild(el('span', 'job-run-when', jobWhen(r.started_at)));
        var took = r.finished_at && r.started_at ? jobDur((Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000)
          : r.state === 'running' ? 'running ' + jobDur((Date.now() - Date.parse(r.started_at)) / 1000) : '';
        row.appendChild(el('span', 'job-run-took', took));
        row.appendChild(el('span', 'job-run-how', r.manual ? 'by hand' + (r.started_by ? ' (' + r.started_by + ')' : '') : 'scheduled'));
        var det = el('button', 'job-btn', 'Details');
        det.type = 'button';
        det.addEventListener('click', function () { jobRunDialog(r.uid, names[r.job_id] || r.job_id); });
        row.appendChild(det);
        list.appendChild(row);
      });
    }, function (e) { list.textContent = 'Could not read the history: ' + e.message; });
  }

  // --- drawing and refreshing ---------------------------------------------------
  function clear() {
    h.body.innerHTML = '';
    h.body.appendChild(switcher());
    var box = el('div', 'job-box');
    h.body.appendChild(box);
    return box;
  }
  function draw() {
    if (!data) { return; }
    var box = clear();
    var running = view === 'jobs' ? drawJobs(box) : (drawHistory(box), 0);
    clearTimeout(timer);
    // Running jobs: every 10 s, so the bar moves; else every minute.
    timer = setTimeout(function () { if (alive()) { load(true); } }, running ? 10000 : 60000);
  }
  function load(quiet) {
    if (!quiet) { note.textContent = 'Loading…'; }
    return connSend('GET', 'api/admin/jobs').then(function (got) {
      data = got;
      if (!quiet && !stagedList().length) { note.textContent = ''; }
      // Typing in a schedule box: don't redraw under the cursor.
      var typing = document.activeElement && document.activeElement.classList.contains('job-cron');
      if (!(quiet && (typing || view === 'history'))) { draw(); }
      else { clearTimeout(timer); timer = setTimeout(function () { if (alive()) { load(true); } }, 30000); }
    }, function (e) {
      h.body.innerHTML = '';
      h.body.appendChild(el('div', 'note', e.message));
      note.textContent = '';
    });
  }
  load();
}

/** One run: result, timings, and its log (live while its pod exists). */
function jobRunDialog(uid, name) {
  var back = document.createElement('div');
  back.className = 'icondlg-back';
  back.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,.45); z-index:60;' +
                       'display:flex; align-items:center; justify-content:center;';
  var box = document.createElement('div');
  box.className = 'smalldlg job-dlg';
  var head = document.createElement('div');
  head.className = 'job-dlg-head';
  var title = document.createElement('b');
  title.textContent = name;
  var x = document.createElement('button');
  x.type = 'button';
  x.className = 'job-btn';
  x.textContent = 'Close';
  head.appendChild(title);
  head.appendChild(x);
  box.appendChild(head);
  var facts = document.createElement('div');
  facts.className = 'job-facts';
  box.appendChild(facts);
  var pre = document.createElement('pre');
  pre.className = 'job-log';
  pre.textContent = 'Loading…';
  box.appendChild(pre);
  back.appendChild(dlgMovable(box));
  document.body.appendChild(back);
  var timer = null;
  function close() { clearTimeout(timer); back.remove(); document.removeEventListener('keydown', onKey); }
  function onKey(e) { if (e.key === 'Escape') { close(); } }
  document.addEventListener('keydown', onKey);
  x.addEventListener('click', close);
  back.addEventListener('click', function (e) { if (e.target === back) { close(); } });

  function load() {
    connSend('GET', 'api/admin/jobs/runs/' + encodeURIComponent(uid)).then(function (r) {
      facts.innerHTML = '';
      var st = (JOB_STATE[r.state] || JOB_STATE.unknown)[2].replace('Last run', 'Run');
      facts.appendChild(jobInd(r.state, st));
      var t = r.finished_at && r.started_at ? (Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000
        : r.started_at ? (Date.now() - Date.parse(r.started_at)) / 1000 : null;
      var words = [st, 'started ' + jobWhen(r.started_at),
                   r.finished_at ? 'took ' + jobDur(t) : r.state === 'running' ? 'running for ' + jobDur(t) : '',
                   r.manual ? 'started by hand' + (r.started_by ? ' by ' + r.started_by : '') : 'scheduled',
                   r.namespace + '/' + r.name].filter(Boolean);
      facts.appendChild(document.createTextNode(' ' + words.join(' · ')));
      var atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
      pre.textContent = r.log ? r.log : r.log_source === 'none' ? '(no log: the run\'s pod was gone before nav kept it)' : '(empty log)';
      var src = document.createElement('div');
      src.className = 'job-sub';
      src.textContent = r.log_source === 'live' ? 'Log read live from the cluster (last 400 lines).'
        : r.log_source === 'kept' ? 'The end of the log, kept when the run finished.' : '';
      facts.appendChild(src);
      if (atBottom) { pre.scrollTop = pre.scrollHeight; }
      if (r.state === 'running' || r.state === 'pending') {
        timer = setTimeout(function () { if (document.body.contains(back)) { load(); } }, 5000);
      }
    }, function (e) { pre.textContent = e.message; });
  }
  load();
}
