// Load nav's real page in a DOM and click things.
//
// WHY THIS EXISTS
//   Every nav bug on 2026-09-28/29 got through a check that said "the
//   JavaScript parses". All of them were legal JavaScript:
//
//     * `appendChild` reparents, so a following `removeChild` threw and took
//       every tile click down with it -- the edit dialog simply stopped opening
//     * two `function load()` in one scope; the last won, so `var opts = load()`
//       received a Promise and every view option read undefined
//     * the admin branch returned before the icon and label were appended, so
//       admin tiles rendered as empty boxes
//     * an unscoped `ul { display:grid }` also matched the menu, and an author
//       `display` beats the UA `[hidden] { display:none }` -- so the menu could
//       not be closed
//     * the tile rejected `data:` icons, so every upload silently did nothing
//
//   Parsing finds none of those. Rendering the page and using it finds all of
//   them, which is the difference between a syntax check and a test.
//
//   The page under test is ui/ (index.html + static/): the files the image
//   serves, so testing the source is testing what ships.
//
// Usage:  cd tests && npm ci && npm test
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const PAGE = new URL('../ui/index.html', import.meta.url);

// Integrations and User management are tabs inside the Connections tab (v1.30).
function openConn(doc, sub) {
  doc.getElementById('admin-tab-connections').click();
  doc.getElementById('admin-sub-' + sub).click();
}

// The page loads its CSS and scripts from /static/ (split out 2026-10-10).
// jsdom would fetch those from nav.example.com, so inline them from the
// source tree instead -- same bytes, same order, no network. A tag naming a
// file that does not exist throws here, which is the point: it would 404 live.
const pageHtml = () => readFileSync(PAGE, 'utf8')
  .replace(/<link rel="stylesheet" href="\/static\/([\w.-]+)">/g, (_, f) =>
    `<style>${readFileSync(new URL(`../ui/static/${f}`, import.meta.url), 'utf8')}</style>`)
  .replace(/<script src="\/static\/([\w.-]+)"><\/script>/g, (_, f) =>
    `<script>${readFileSync(new URL(`../ui/static/${f}`, import.meta.url), 'utf8')}</script>`);

const APPS = {
  user: 'evan@example.com',
  admin: true,
  may_impersonate: true,
  apps: [
    {
      slug: 'sonarr', name: 'Sonarr', url: 'https://sonarr.example.com',
      description: 'TV collection manager', category: 'Media',
      icon: '', clicks_mine: 3, clicks_all: 9, order: 0,
      base: { name: 'Sonarr', description: 'TV collection manager', category: 'Media', icon: '' },
      override: {}
    },
    {
      slug: 'books', name: 'Calibre-Web', url: 'https://books.example.com',
      description: 'Ebook library', category: 'Media',
      // A stored upload. The tile used to reject this and fall back to
      // icons/<slug>.svg, which is why uploads appeared to do nothing.
      icon: 'data:image/png;base64,iVBORw0KGgo=', clicks_mine: 1, clicks_all: 2, order: 1,
      base: { name: 'Calibre-Web', description: 'Ebook library', category: 'Media', icon: '' },
      override: { icon: 'data:image/png;base64,iVBORw0KGgo=' }
    }
  ]
};

// Every page booted, closed at the end. Widgets schedule refreshes on their
// ttl (30-60 s, re-armed while on screen), and an open jsdom window keeps those
// timers -- and so the test process -- alive indefinitely.
const WINDOWS = [];
after(() => { WINDOWS.forEach((w) => w.close()); });

const DEFAULT_LAYOUT = { id: 1, kind: 'template', name: 'Default', template_id: null,
                         is_default: true, group_order: [], group_hidden: [] };
const LAYOUT_LIST = { templates: [{ id: 1, name: 'Default', is_default: true },
                                  { id: 2, name: 'Family', is_default: false }], dashboards: [] };

/** Boot the page with every network call stubbed, and wait for first paint. */
async function boot(payload = APPS, fail = null, bodyFor = null, setup = null, url = 'https://nav.example.com/') {
  const seen = [];
  // beforeParse, NOT after construction: the page fetches as soon as its
  // script runs, which is during parsing. Installing the stub afterwards left
  // the real (absent) fetch to handle the only call that matters, and every
  // assertion failed on an empty page for the wrong reason.
  const dom = new JSDOM(pageHtml(), {
    runScripts: 'dangerously',
    url,
    pretendToBeVisual: true,
    beforeParse(window) {
      // `setup` runs before the page does: seed localStorage, stub confirm.
      if (setup) { setup(window); }
      // jsdom has no matchMedia; the page asks on every render and when
      // choosing between the light and dark icon.
      window.matchMedia = () => ({
        matches: false, addEventListener() {}, removeEventListener() {},
        addListener() {}, removeListener() {}
      });
      window.fetch = (url, opts = {}) => {
        seen.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
        const u = String(url);
        const body =
          u.startsWith('api/apps') && /as_user=|as_group=/.test(u) ? (() => {
            const q = new URLSearchParams(u.split('?')[1] || '');
            const user = q.get('as_user');
            const groups = q.getAll('as_group');
            const own = { slug: 'sonarr', name: 'Sonarr', url: 'https://s.example',
                          description: 'TV', category: 'Media', icon: '',
                          clicks_mine: 0, clicks_all: 0, order: 0 };
            const fromGroup = { slug: 'books', name: 'Calibre-Web', url: 'https://b.example',
                                description: 'Ebook library', category: 'Media', icon: '',
                                clicks_mine: 0, clicks_all: 0, order: 1 };
            const apps = [];
            if (user) { apps.push(own); }
            if (groups.length) {
              apps.push(user ? { ...fromGroup, added: true } : fromGroup);
            }
            const label = user && groups.length
              ? user + ' plus ' + groups.map((g) => '\u201c' + g + '\u201d').join(', ')
              : user || ('anyone whose only group' + (groups.length > 1 ? 's are ' : ' is ') +
                         groups.map((g) => '\u201c' + g + '\u201d').join(', '));
            return {
              user: 'evan@example.com', admin: true, may_impersonate: true,
              impersonating: {
                kind: user && groups.length ? 'both' : user ? 'user' : 'group',
                subject: label, user: user || null, groups,
                undetermined: groups.includes('family') ? ['weirdapp'] : [],
                added: user && groups.length ? ['books'] : []
              },
              apps
            };
          })() :
          // Every reply since templates names its layout; fixtures that
          // predate it get the default template.
          u.startsWith('api/apps') ? { layout: DEFAULT_LAYOUT, ...payload } :
          /^api\/layouts(\?|$)/.test(u) ? LAYOUT_LIST :
          u.startsWith('api/admin/principals') ? {
            groups: ['family', 'staff-media', 'nav-admins'],
            users: [{ email: 'evan@example.com', name: 'Evan' },
                    { email: 'mom@example.com', name: 'Mom' }],
            all_groups: ['family', 'staff-media', 'nav-admins', 'noisy-service-group'],
            all_users: [{ email: 'evan@example.com', name: 'Evan' },
                        { email: 'mom@example.com', name: 'Mom' },
                        { email: 'svc@example.com', name: 'Service Account' }],
            curated: true
          } :
          u.startsWith('api/version') ? { version: 'abc1234def', built_at: '2026-09-29T11:22:33Z' } :
          u.startsWith('api/site') ? {} : {};
        // `fail` lets a test make one route error, to check the page degrades
        // rather than wedging.
        // `bodyFor` replaces the body for one route, to test how the page
        // handles a well-formed reply it did not expect.
        const swap = bodyFor && bodyFor(u);
        const bad = fail && fail(u);
        if (bad) {
          return Promise.resolve({
            ok: false, status: bad.status || 500,
            json: () => Promise.resolve({}),
            text: () => Promise.resolve('')
          });
        }
        return Promise.resolve({
          ok: true, status: 200,
          // A COPY per call. A real response is fresh JSON every time; handing
          // back the same object graph let the page's in-place staging edits
          // mutate the fixture, so a re-read after Cancel returned the very
          // values Cancel had just discarded -- a harness artifact that reads
          // exactly like a broken Cancel.
          json: () => Promise.resolve(JSON.parse(JSON.stringify(swap || body))),
          text: () => Promise.resolve('')
        });
      };
    }
  });
  const { window } = dom;
  WINDOWS.push(window);
  // Long enough for a first draw that waited out a slow widget list (WIDGETS_WAIT).
  await settle(window, () => window.document.querySelectorAll('a.app').length > 0, 'tiles', 400);
  return { window, doc: window.document, seen };
}

/** Let promise chains drain until `cond` holds, or give up with a clear message. */
async function settle(window, cond, what = 'condition', turns = 40) {
  for (let i = 0; i < turns; i++) {
    if (cond()) return;
    await new Promise((r) => window.setTimeout(r, 1));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Enter admin mode the way a person does -- the page's functions live in an
 *  IIFE and are deliberately not reachable from outside. */
async function enterAdmin(window, doc) {
  click(doc.getElementById('menu-btn'));
  const item = [...doc.querySelectorAll('#menu-list button')]
    .find((b) => b.textContent.startsWith('Administration'));
  assert.ok(item, 'Administration entry should be in the menu for an admin');
  click(item);
  // Wait for something only the admin RE-RENDER produces. The `admin-mode`
  // class is set synchronously and the old tiles are still on the page, so
  // waiting on either returns immediately and the assertions then run against
  // the pre-admin DOM -- which looked like a page bug and was a race in here.
  await settle(window,
    () => {
      const t = doc.querySelector('a.app');
      return t && !t.hasAttribute('href');
    },
    'tiles to be re-rendered in admin mode');
}

const click = (el) => el.dispatchEvent(new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true }));

/** Drive an HTML5 drag from one tile onto another.
 *
 *  jsdom implements neither DragEvent nor DataTransfer, so this synthesises
 *  both. That means it does NOT prove Chrome will start a drag -- but it does
 *  prove what actually broke three times: that the drop target cancels
 *  dragenter and dragover (Chrome silently refuses to drop on an element that
 *  does not) and that the resulting reorder sends the right payload.
 */
function drag(window, fromAnchor, ontoLi) {
  const dt = {
    effectAllowed: 'none', dropEffect: 'none',
    _d: {},
    setData(t, v) { this._d[t] = String(v); },
    getData(t) { return this._d[t] || ''; },
    setDragImage() {}
  };
  const fire = (el, type) => {
    const ev = new window.Event(type, { bubbles: true, cancelable: true });
    ev.dataTransfer = dt;
    ev.relatedTarget = null;
    el.dispatchEvent(ev);
    return ev;
  };
  fire(fromAnchor, 'dragstart');
  const enter = fire(ontoLi, 'dragenter');
  const over = fire(ontoLi, 'dragover');
  fire(ontoLi, 'drop');
  fire(fromAnchor, 'dragend');
  return { enter, over, dt };
}

test('tiles render with a name and an icon', async () => {
  const { doc } = await boot();
  const tiles = doc.querySelectorAll('a.app');
  assert.equal(tiles.length, 2, 'both apps should render');
  const names = [...doc.querySelectorAll('a.app .name')].map((n) => n.textContent);
  assert.deepEqual(names.sort(), ['Calibre-Web', 'Sonarr']);
  for (const t of tiles) {
    assert.ok(t.querySelector('img.icon'), 'every tile needs an icon element');
  }
});

test('a data: icon is used, not replaced by the bundled fallback', async () => {
  const { doc } = await boot();
  const srcs = [...doc.querySelectorAll('a.app img.icon')].map((i) => i.getAttribute('src'));
  assert.ok(
    srcs.some((s) => s.startsWith('data:image/')),
    `an uploaded data: icon must survive to the img; got ${JSON.stringify(srcs)}`
  );
});

test('the view menu opens and closes', async () => {
  const { doc } = await boot();
  const btn = doc.getElementById('menu-btn');
  const list = doc.getElementById('menu-list');
  assert.equal(list.hidden, true, 'menu starts closed');
  click(btn);
  assert.equal(list.hidden, false, 'menu opens');
  click(btn);
  assert.equal(list.hidden, true, 'menu closes again');
});

test('the menu offers About, and Administration for an admin', async () => {
  const { doc } = await boot();
  click(doc.getElementById('menu-btn'));
  const labels = [...doc.querySelectorAll('#menu-list button')].map((b) => b.textContent);
  assert.ok(labels.some((l) => l.startsWith('About')), `About missing: ${labels}`);
  assert.ok(labels.some((l) => l.startsWith('Administration')), `Administration missing: ${labels}`);
});

test('admin tiles keep their content', async () => {
  // The admin branch once returned before the icon and label were appended.
  const { doc, window } = await boot();
  await enterAdmin(window, doc);
  const tiles = doc.querySelectorAll('a.app');
  assert.ok(tiles.length > 0, 'tiles should still render in admin mode');
  for (const t of tiles) {
    assert.ok(t.querySelector('img.icon, .icon.letter'), 'admin tile lost its icon');
    assert.ok(t.querySelector('.name'), 'admin tile lost its name');
  }
});

test('admin tiles do not navigate', async () => {
  const { doc, window } = await boot();
  await enterAdmin(window, doc);
  for (const t of doc.querySelectorAll('a.app')) {
    assert.equal(t.hasAttribute('href'), false, 'href must be gone so ctrl/middle click cannot navigate');
  }
});

test('clicking a tile in admin mode opens the editor', async () => {
  // This is the removeChild regression: openEditor threw, so the dialog never
  // appeared and the only evidence was in the console.
  const { doc, window } = await boot();
  const errors = [];
  window.addEventListener('error', (e) => errors.push(e.message));
  await enterAdmin(window, doc);

  click(doc.querySelector('a.app'));
  assert.deepEqual(errors, [], 'opening the editor must not throw');
  assert.ok(doc.body.classList.contains('editing'), 'the editor should be visible');
  assert.ok(doc.querySelectorAll('#editor-body input[type=text]').length >= 4,
    'editor should show name, description, category and both icon fields');
});

test('the editor closes from the X and from Cancel', async () => {
  const { doc, window } = await boot();
  await enterAdmin(window, doc);

  click(doc.querySelector('a.app'));
  assert.ok(doc.body.classList.contains('editing'));
  click(doc.getElementById('editor-close'));
  assert.equal(doc.body.classList.contains('editing'), false, 'the X must close it');

  click(doc.querySelector('a.app'));
  click(doc.getElementById('editor-cancel'));
  assert.equal(doc.body.classList.contains('editing'), false, 'Cancel must close it');
});

test('About reports a short sha and a locally formatted time', async () => {
  const { doc, window } = await boot();
  click(doc.getElementById('menu-btn'));
  const about = [...doc.querySelectorAll('#menu-list button')].find((b) => b.textContent.startsWith('About'));
  assert.ok(about, 'About entry should be in the menu');
  click(about);
  await settle(window, () => /abc1234|Could not/.test(doc.getElementById('editor-body').textContent),
               'the About dialog to load');
  const text = doc.getElementById('editor-body').textContent;
  assert.match(text, /abc1234/, 'short sha should be shown');
  assert.doesNotMatch(text, /2026-09-29T11:22:33Z/, 'the raw UTC string should be formatted, not printed');
});


test('dragging a tile onto another reorders within the group', async () => {
  const { window, doc, seen } = await boot();
  await enterAdmin(window, doc);

  const named = (n) => [...doc.querySelectorAll('a.app')]
    .find((a) => a.querySelector('.name').textContent === n);
  const order = () => [...doc.querySelectorAll('a.app .name')].map((n) => n.textContent);

  assert.deepEqual(order(), ['Sonarr', 'Calibre-Web'], 'starting order comes from `order`');

  const books = named('Calibre-Web');
  const sonarr = named('Sonarr');
  const { enter, over, dt } = drag(window, books, sonarr.closest('li'));

  // These three are the bug. Each was absent, and each one alone is enough for
  // Chrome to drop the drag on the floor with no error anywhere.
  assert.ok(enter.defaultPrevented,
    'dragenter must be cancelled or Chrome never makes the li a drop target');
  assert.ok(over.defaultPrevented, 'dragover must be cancelled to allow the drop');
  assert.equal(dt.dropEffect, 'move',
    "dropEffect must match dragstart's effectAllowed='move'; a mismatch resolves to none");

  await settle(window, () => order()[0] === 'Calibre-Web', 'the tiles to swap');
  assert.deepEqual(order(), ['Calibre-Web', 'Sonarr'], 'the dragged tile lands before the target');

  // One write for the whole group (tiles and widgets share one sequence in
  // the group grid), in display order -- the server numbers by position.
  const put = seen.filter((r) => r.method === 'PUT' && r.url === 'api/layouts/1/order').pop();
  assert.ok(put, 'the new order must be persisted');
  assert.deepEqual(JSON.parse(put.body),
    { category: 'Media', items: [{ app: 'books' }, { app: 'sonarr' }] },
    'the whole category is renumbered, not just the moved tile');
});

test('reordering uses the displayed order, not the order the API returned', async () => {
  // The regression this guards: reorder() renumbered APPS.filter(...) directly.
  // APPS is in API order; the grid shows sorted(...). Whenever the two differ
  // -- which is always, once anything has been dragged -- dropping one tile
  // rewrote the position of every other tile in the category. Symptom: "I
  // moved the 12th item to 2nd and the 2nd went somewhere random."
  //
  // So the fixture MUST hand back an API order that disagrees with `order`.
  // Returning them already sorted would pass against the broken code.
  const names = ['A','B','C','D','E','F','G','H','I','J','K','L'];
  const apps = names.map((n, i) => ({
    slug: n.toLowerCase(), name: n, url: `https://${n.toLowerCase()}.example`,
    description: n, category: 'Media', icon: '', clicks_mine: 0, clicks_all: 0,
    order: i, base: { name: n, category: 'Media', icon: '' }, override: {}
  }));
  const shuffled = apps.slice().reverse();   // API order: L..A, display order: A..L

  const { window, doc, seen } = await boot({ user: 'e@x', admin: true, apps: shuffled });
  await enterAdmin(window, doc);

  const order = () => [...doc.querySelectorAll('a.app .name')].map((n) => n.textContent);
  assert.deepEqual(order(), names, 'admin mode shows positional order, not API order');

  const tileFor = (n) => [...doc.querySelectorAll('a.app')]
    .find((a) => a.querySelector('.name').textContent === n);

  // The 12th onto the 2nd.
  drag(window, tileFor('L'), tileFor('B').closest('li'));

  const expected = ['A','L','B','C','D','E','F','G','H','I','J','K'];
  await settle(window, () => order()[1] === 'L', 'L to land in 2nd place');
  assert.deepEqual(order(), expected,
    'L takes 2nd and everything from B down shifts by exactly one');

  const put = seen.filter((r) => r.method === 'PUT' && r.url === 'api/layouts/1/order').pop();
  assert.deepEqual(JSON.parse(put.body).items.map((x) => x.app), expected.map((n) => n.toLowerCase()),
    'the persisted sequence matches the displayed order, every tile in it');
});

/** Open the bulk edit table from admin mode. */
async function enterBulk(window, doc) {
  click(doc.getElementById('admin-bulk-btn'));
  await settle(window, () => !!doc.querySelector('table.bulk'), 'the bulk table to render');
  return doc.querySelector('table.bulk');
}

/** Type into a cell and commit it the way leaving the field does. */
function type(window, input, value) {
  input.value = value;
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function rowFor(doc, name) {
  return [...doc.querySelectorAll('table.bulk tbody tr')]
    .find((r) => r.querySelector('input[type=text]')?.value === name);
}

// jsdom has no layout, so scrollTop/scrollLeft always read 0: remember what is set.
function fakeScroll(window) {
  const pos = new WeakMap();
  for (const k of ['scrollTop', 'scrollLeft']) {
    Object.defineProperty(window.Element.prototype, k, { configurable: true,
      get() { return (pos.get(this) || {})[k] || 0; }, set(v) { pos.set(this, { ...(pos.get(this) || {}), [k]: v }); } });
  }
}

test('bulk edit lists every app with its fields exposed', async () => {
  const { window, doc } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);
  const rows = [...doc.querySelectorAll('table.bulk tbody tr')].filter((r) => !r.classList.contains('grp'));
  assert.equal(rows.length, 2, 'every app gets a row');
  assert.ok(doc.querySelector('table.bulk tr.grp'), 'rows are grouped by category');
  assert.equal(doc.getElementById('bulk-save').disabled, true,
    'Save is inert until something is actually changed');
});

test('bulk edits stage without writing, and Save sends one PUT of only the touched apps', async () => {
  const { window, doc, seen } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  const row = rowFor(doc, 'Sonarr');
  const before = seen.filter((r) => r.method === 'PUT').length;
  type(window, row.querySelectorAll('input[type=text]')[0], 'Sonarr HD');

  assert.equal(seen.filter((r) => r.method === 'PUT').length, before,
    'editing a cell must NOT write -- that is the whole point of Save');
  assert.ok(row.classList.contains('dirty'), 'the changed row is marked');
  assert.equal(doc.getElementById('bulk-save').disabled, false, 'Save becomes available');

  click(doc.getElementById('bulk-save'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the save PUT');

  // A template: the name is site-wide presentation, written apart from layout.
  const put = seen.filter((r) => r.method === 'PUT' && r.url === 'api/admin/presentation').pop();
  const sent = JSON.parse(put.body).tiles;
  assert.deepEqual(Object.keys(sent), ['sonarr'], 'only the app that changed is sent');
  assert.equal(sent.sonarr.name, 'Sonarr HD');
});

test('the list button toggles back to the tiles; with nothing staged Cancel says so', async () => {
  const { window, doc } = await boot();
  await enterAdmin(window, doc);
  const btn = doc.getElementById('admin-bulk-btn');
  await enterBulk(window, doc);
  assert.equal(btn.getAttribute('aria-pressed'), 'true', 'the toolbar shows the list is on');
  assert.equal(doc.getElementById('bulk-cancel').textContent, 'Back to tiles');
  click(btn);
  await settle(window, () => !doc.querySelector('table.bulk'), 'the list to close');
  await settle(window, () => doc.querySelectorAll('a.app').length > 0, 'the tiles to come back');
  assert.equal(btn.getAttribute('aria-pressed'), 'false');

  await enterBulk(window, doc);
  type(window, rowFor(doc, 'Sonarr').querySelectorAll('input[type=text]')[0], 'Changed');
  assert.equal(doc.getElementById('bulk-cancel').textContent, 'Cancel', 'staged edits: it discards');
  window.confirm = () => false;
  click(btn);
  assert.ok(doc.querySelector('table.bulk'), 'declining the prompt keeps the list and its edits');
});

test('Cancel discards staged edits and restores the snapshot', async () => {
  const { window, doc, seen } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  type(window, rowFor(doc, 'Sonarr').querySelectorAll('input[type=text]')[0], 'Wrong');
  type(window, rowFor(doc, 'Wrong').querySelectorAll('input[type=text]')[1], 'also wrong');
  click(doc.getElementById('bulk-cancel'));

  assert.equal(seen.filter((r) => r.method === 'PUT').length, 0,
    'Cancel must not write anything at all');
  await settle(window, () => !doc.querySelector('table.bulk'), 'the table to close');
  await settle(window, () => doc.querySelectorAll('a.app').length > 0, 'the tiles to come back');
  const names = [...doc.querySelectorAll('a.app .name')].map((n) => n.textContent);
  assert.ok(names.includes('Sonarr') && !names.includes('Wrong'),
    `the discarded name must not survive; got ${JSON.stringify(names)}`);
});

test('typing a value and putting it back leaves nothing staged', async () => {
  // Dirty is recomputed against the entry snapshot, not latched. A one-way
  // flag would keep the app in the Save payload and rewrite it for no reason.
  const { window, doc, seen } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  const cell = () => rowFor(doc, 'Sonarr') || rowFor(doc, 'Poked');
  type(window, cell().querySelectorAll('input[type=text]')[0], 'Poked');
  assert.equal(doc.getElementById('bulk-save').disabled, false, 'the edit registers');
  assert.ok(cell().classList.contains('dirty'));

  type(window, cell().querySelectorAll('input[type=text]')[0], 'Sonarr');
  assert.equal(doc.getElementById('bulk-save').disabled, true,
    'putting the original value back leaves nothing to save');
  assert.equal(rowFor(doc, 'Sonarr').classList.contains('dirty'), false, 'the row goes clean again');
  assert.equal(seen.filter((r) => r.method === 'PUT').length, 0);
});

test('clearing a stored override removes the field instead of blanking it', async () => {
  // Writing back a value identical to Authentik's would freeze the app at
  // today's name and quietly stop it tracking upstream renames.
  const withOverride = {
    user: 'e@x', admin: true,
    apps: [{
      slug: 'sonarr', name: 'My Sonarr', url: 'https://s.example',
      description: 'TV', category: 'Media', icon: '', clicks_mine: 0, clicks_all: 0, order: 0,
      base: { name: 'Sonarr', description: 'TV', category: 'Media', icon: '' },
      override: { name: 'My Sonarr', icon: 'data:image/png;base64,iVBORw0KGgo=' }
    }]
  };
  const { window, doc, seen } = await boot(withOverride);
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  type(window, rowFor(doc, 'My Sonarr').querySelectorAll('input[type=text]')[0], '');
  click(doc.getElementById('bulk-save'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the save PUT');

  const sent = JSON.parse(seen.filter((r) => r.url === 'api/admin/presentation').pop().body).tiles;
  assert.equal('name' in sent.sonarr, false, 'the cleared override is removed, not stored as ""');
  assert.equal(sent.sonarr.icon, 'data:image/png;base64,iVBORw0KGgo=',
    'the untouched icon override on the same app must survive the write');
});

test('each app shows a dark and a light icon swatch that opens a picker', async () => {
  const { window, doc } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  const row = rowFor(doc, 'Calibre-Web');
  const dark = row.querySelector('.swatch.dark');
  const light = row.querySelector('.swatch.light');
  assert.ok(dark && light, 'both themes get their own swatch');
  // books has a dark icon and no light one, so the light swatch inherits it.
  assert.equal(dark.querySelector('img').getAttribute('src'), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(light.querySelector('img').getAttribute('src'), 'data:image/png;base64,iVBORw0KGgo=',
    'the light swatch falls back to the dark icon, as the page does at render time');

  click(dark);
  const dlg = doc.querySelector('.icondlg-back');
  assert.ok(dlg, 'clicking a swatch opens the change dialog');
  assert.match(dlg.textContent, /Dark mode icon/);
});

test('applying an icon in the dialog stages it and marks that swatch changed', async () => {
  const { window, doc, seen } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  click(rowFor(doc, 'Sonarr').querySelector('.swatch.dark'));
  const dlg = doc.querySelector('.icondlg-back');
  const url = 'https://cdn.example/sonarr.svg';
  const input = dlg.querySelector('input[type=text]');
  input.value = url;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Apply').click();

  assert.equal(doc.querySelector('.icondlg-back'), null, 'Apply closes the dialog');
  assert.equal(seen.filter((r) => r.method === 'PUT').length, 0,
    'Apply stages only -- Save is still the only thing that writes');

  const row = rowFor(doc, 'Sonarr');
  const dark = row.querySelector('.swatch.dark');
  assert.equal(dark.querySelector('img').getAttribute('src'), url, 'the swatch redraws immediately');
  assert.ok(dark.classList.contains('chg'), 'the changed swatch is outlined');
  assert.equal(row.querySelector('.swatch.light').classList.contains('chg'), false,
    'the untouched light swatch is not');

  click(doc.getElementById('bulk-save'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the save PUT');
  // An icon is presentation: site-wide, not the template's.
  assert.equal(JSON.parse(seen.filter((r) => r.url === 'api/admin/presentation').pop().body).tiles.sonarr.icon, url);
});

test('only the fields that changed are outlined', async () => {
  const { window, doc } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  type(window, rowFor(doc, 'Sonarr').querySelectorAll('input[type=text]')[1], 'New description');
  const row = rowFor(doc, 'Sonarr');
  const inputs = row.querySelectorAll('input[type=text]');
  assert.equal(inputs[1].classList.contains('chg'), true, 'the edited cell is marked');
  assert.equal(inputs[0].classList.contains('chg'), false, 'the name cell is not');
  assert.equal(row.querySelector('td.grip').classList.contains('chg'), false,
    'the grip, which stands in for the group, is not');
  assert.equal(row.querySelectorAll('input[type=checkbox]')[0].classList.contains('chg'), false);
});

test('the View menu is hidden in admin mode', async () => {
  const { window, doc } = await boot();
  assert.ok(doc.querySelector('.menu'), 'viewers get the View menu');
  await enterAdmin(window, doc);
  assert.ok(doc.body.classList.contains('admin-mode'),
    'the View menu is hidden by the body.admin-mode rule');
  assert.equal(window.getComputedStyle(doc.querySelector('.menu')).display, 'none');
});

const bulkRows = (doc) =>
  [...doc.querySelectorAll('table.bulk tbody tr')].filter((r) => !r.classList.contains('grp'));
const bulkNames = (doc) => bulkRows(doc).map((r) => r.querySelector('input[type=text]').value);
const groupRow = (doc, name) =>
  [...doc.querySelectorAll('table.bulk tr.grp')].find((r) => r.dataset.cat === name);
const groupNames = (doc) => [...doc.querySelectorAll('table.bulk tr.grp')].map((r) => r.dataset.cat);

/** Drag a bulk row by its grip onto another row (or a group heading). */
function dragRow(window, fromRow, onto) {
  return drag(window, fromRow.querySelector('td.grip'), onto);
}

test('bulk rows have a drag handle and reorder within their group', async () => {
  const names = ['A','B','C','D'];
  const apps = names.map((n, i) => ({
    slug: n.toLowerCase(), name: n, url: `https://${n.toLowerCase()}.example`,
    description: n, category: 'Media', icon: '', clicks_mine: 0, clicks_all: 0,
    order: i, base: { name: n, description: n, category: 'Media', icon: '' }, override: {}
  }));
  const { window, doc, seen } = await boot({ user: 'e@x', admin: true, apps: apps.slice().reverse() });
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  assert.deepEqual(bulkNames(doc), names, 'the table lists apps in position order');
  assert.ok(bulkRows(doc).every((r) => r.querySelector('td.grip[draggable=true]')),
    'every row gets a grip, and the grip is what is draggable -- not the row, or ' +
    'selecting text in a cell would start a drag');

  const rows = bulkRows(doc);
  dragRow(window, rows[3], rows[1]);            // D onto B
  await settle(window, () => bulkNames(doc)[1] === 'D', 'D to move up');
  assert.deepEqual(bulkNames(doc), ['A','D','B','C']);
  assert.equal(seen.filter((r) => r.method === 'PUT').length, 0,
    'a drop stages like every other edit -- Save is still the only write');

  click(doc.getElementById('bulk-save'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the save PUT');
  const sent = JSON.parse(seen.filter((r) => r.url === 'api/layouts/1/tiles').pop().body).tiles;
  assert.deepEqual(['a','d','b','c'].map((sl) => sent[sl].order), [0,1,2,3],
    'the group is renumbered contiguously from 0');
});

test('dragging a row onto another group moves it and renumbers both', async () => {
  const apps = [
    { slug:'a', name:'A', category:'Media',  order:0 },
    { slug:'b', name:'B', category:'Media',  order:1 },
    { slug:'c', name:'C', category:'Admin',  order:0 }
  ].map((x) => ({
    ...x, url:`https://${x.slug}.example`, description:x.name, icon:'',
    clicks_mine:0, clicks_all:0,
    base:{ name:x.name, description:x.name, category:x.category, icon:'' }, override:{}
  }));
  const { window, doc, seen } = await boot({ user: 'e@x', admin: true, apps });
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  // A (first of Media) onto the Admin heading -- the heading appends to that
  // group, and is the only way into one that is currently empty.
  assert.deepEqual(groupNames(doc), ['Media', 'Admin'], 'headings start in their established order');
  dragRow(window, bulkRows(doc)[0], groupRow(doc, 'Admin'));
  await settle(window, () => bulkNames(doc)[0] === 'B', 'A to leave Media');
  assert.deepEqual(groupNames(doc), ['Media', 'Admin'],
    'dragging an APP must not reshuffle the headings: categoriesOf falls back to first-seen order in ' +
    'APPS, so moving the first app into Admin used to jump that heading to the top');

  const rowOf = (n) => bulkRows(doc).findIndex((r) => r.querySelector('input[type=text]').value === n);
  assert.ok(rowOf('A') > rowOf('C'), 'A now sits inside the Admin group, after C');
  assert.ok(bulkRows(doc)[rowOf('A')].querySelector('td.grip').classList.contains('chg'),
    'the grip marks the staged group change, since there is no Group column to mark');

  click(doc.getElementById('bulk-save'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the save PUT');
  const sent = JSON.parse(seen.filter((r) => r.url === 'api/layouts/1/tiles').pop().body).tiles;
  assert.equal(sent.a.category, 'Admin', 'the move is persisted as a category change');
  assert.equal(sent.a.order, 1, 'appended after C');
  assert.equal(sent.b.order, 0,
    'the group it LEFT is renumbered too -- a hole there makes the next drop land wrong');
});

test('the bulk table has no Group column and shows the effective icon first', async () => {
  const { window, doc } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  const heads = [...doc.querySelectorAll('table.bulk th')].map((h) => h.textContent);
  assert.deepEqual(heads,
    ['', '', 'Name', 'Description', 'Icons', 'Pos', 'Above fold', 'Hidden', '']);
  assert.equal(doc.querySelector('table.bulk input[list=bulk-groups]'), null,
    'the Group text field is gone; membership is the section the row sits in');

  const row = rowFor(doc, 'Calibre-Web');
  const cells = [...row.children];
  assert.ok(cells[0].classList.contains('grip'), 'grip first');
  assert.ok(cells[1].classList.contains('preview'), 'then the read-only current icon');
  assert.ok(cells[4].classList.contains('icons'), 'the clickable swatches come after the description');
  assert.equal(cells[1].querySelector('img').getAttribute('src'),
    'data:image/png;base64,iVBORw0KGgo=', 'the preview shows what the tile actually renders');
});

/** Three groups, so a reorder can be told apart from a swap. */
function threeGroups() {
  const spec = [
    { slug:'a', name:'A', category:'Media' },
    { slug:'b', name:'B', category:'Admin' },
    { slug:'c', name:'C', category:'Tools' }
  ];
  return { user:'e@x', admin:true, apps: spec.map((x, i) => ({
    ...x, url:`https://${x.slug}.example`, description:x.name, icon:'',
    clicks_mine:0, clicks_all:0, order:0,
    base:{ name:x.name, description:x.name, category:x.category, icon:'' }, override:{}
  })) };
}

test('group headings can be dragged to reorder, staged like everything else', async () => {
  const { window, doc, seen } = await boot(threeGroups());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  assert.deepEqual(groupNames(doc), ['Media', 'Admin', 'Tools']);
  assert.ok([...doc.querySelectorAll('table.bulk tr.grp')]
    .every((r) => r.querySelector('td.grip[draggable=true]')),
    'every heading gets its own grip');

  // Tools onto Media -- inserts before it.
  drag(window, groupRow(doc, 'Tools').querySelector('td.grip'), groupRow(doc, 'Media'));
  await settle(window, () => groupNames(doc)[0] === 'Tools', 'Tools to move to the top');
  assert.deepEqual(groupNames(doc), ['Tools', 'Media', 'Admin']);

  assert.equal(seen.filter((r) => r.method === 'PUT').length, 0,
    'reordering groups stages -- Save is still the only write');
  assert.equal(doc.getElementById('bulk-save').disabled, false,
    'a group move alone is enough to enable Save, with no app edited');
  assert.match(doc.querySelector('.bulkbar .pending').textContent, /group order/);

  click(doc.getElementById('bulk-save'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/groups'), 'the groups PUT');
  const put = seen.filter((r) => r.url === 'api/layouts/1/groups').pop();
  assert.equal(put.method, 'PUT');
  assert.deepEqual(JSON.parse(put.body).order, ['Tools', 'Media', 'Admin'],
    'the same value the rail writes -- two editors for one ordering, not two orderings');
});

test('a moved heading is marked, and moving it back clears the mark', async () => {
  const { window, doc } = await boot(threeGroups());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  drag(window, groupRow(doc, 'Tools').querySelector('td.grip'), groupRow(doc, 'Media'));
  await settle(window, () => groupNames(doc)[0] === 'Tools', 'the reorder');
  assert.ok(groupRow(doc, 'Tools').querySelector('td.grip').classList.contains('chg'),
    'the heading that moved is marked');
  assert.equal(groupRow(doc, 'Admin').querySelector('td.grip').classList.contains('chg'), false,
    'a heading that stayed at its index is not');

  // Put it back. Dropping on a heading always inserts BEFORE it, so the only
  // way to reach the last slot is to drop onto a row of the last group.
  const lastRow = bulkRows(doc)[bulkRows(doc).length - 1];
  drag(window, groupRow(doc, 'Tools').querySelector('td.grip'), lastRow);
  await settle(window, () => groupNames(doc)[0] === 'Media', 'Tools to go back to the end');
  assert.deepEqual(groupNames(doc), ['Media', 'Admin', 'Tools']);
  assert.equal(doc.getElementById('bulk-save').disabled, true,
    'restoring the original order leaves nothing staged');
});

test('Cancel discards a staged group reorder', async () => {
  const { window, doc, seen } = await boot(threeGroups());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  drag(window, groupRow(doc, 'Tools').querySelector('td.grip'), groupRow(doc, 'Media'));
  await settle(window, () => groupNames(doc)[0] === 'Tools', 'the reorder');
  click(doc.getElementById('bulk-cancel'));

  assert.equal(seen.filter((r) => r.method === 'PUT').length, 0, 'Cancel writes nothing');
  await settle(window, () => !doc.querySelector('table.bulk'), 'the table to close');
  click(doc.getElementById('admin-bulk-btn'));
  await settle(window, () => !!doc.querySelector('table.bulk'), 'the table to reopen');
  assert.deepEqual(groupNames(doc), ['Media', 'Admin', 'Tools'],
    'reopening shows the server order, not the discarded one');
});

test('dragging an app and dragging a heading do not interfere', async () => {
  const { window, doc } = await boot(threeGroups());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  // An app drag must not be accepted as a heading reorder, and vice versa:
  // both kinds of handler sit on the heading row.
  const before = groupNames(doc);
  dragRow(window, bulkRows(doc)[0], groupRow(doc, 'Tools'));   // app A -> Tools
  await settle(window, () => bulkNames(doc).indexOf('A') === 2, 'A to land in Tools');
  assert.deepEqual(groupNames(doc), before, 'an app drop must not reorder the headings');
});

const railItem = (doc, name) =>
  [...doc.querySelectorAll('#group-list li')].find((li) => li.firstChild.textContent === name);

test('the first column always shows an icon, never a blank cell', async () => {
  // A blank cell reads as "this app has no icon" when the dashboard is in fact
  // rendering the bundled svg or the letter avatar. It must show the same
  // thing the tile does.
  const { window, doc } = await boot();
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  // sonarr has no icon at all; books has an uploaded data: one.
  assert.equal(rowFor(doc, 'Sonarr').querySelector('td.preview img').getAttribute('src'),
    'icons/sonarr.svg', 'no stored icon falls back to the bundled one, not to nothing');
  assert.equal(rowFor(doc, 'Calibre-Web').querySelector('td.preview img').getAttribute('src'),
    'data:image/png;base64,iVBORw0KGgo=');

  // And when even the bundled file 404s, the letter avatar takes its place.
  const img = rowFor(doc, 'Sonarr').querySelector('td.preview img');
  img.dispatchEvent(new window.Event('error'));
  const cell = rowFor(doc, 'Sonarr').querySelector('td.preview');
  assert.equal(cell.querySelector('img'), null);
  assert.equal(cell.querySelector('.icon.letter').textContent, 'S');
});

test('groups collapse in the bulk table and still accept drops', async () => {
  const { window, doc } = await boot(threeGroups());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  assert.equal(bulkNames(doc).length, 3);
  const heading = groupRow(doc, 'Media');
  click(heading.querySelector('td[role=button]'));
  await settle(window, () => bulkNames(doc).length === 2, 'the Media rows to fold away');

  assert.deepEqual(groupNames(doc), ['Media', 'Admin', 'Tools'], 'the heading stays');
  assert.equal(groupRow(doc, 'Media').querySelector('.count').textContent, '1',
    'a collapsed heading says what it is hiding');

  // Collapsed is not a dead end: it is still a drop target.
  dragRow(window, bulkRows(doc)[0], groupRow(doc, 'Media'));
  await settle(window, () => bulkNames(doc).length === 1, 'the dropped row to fold in too');
  assert.equal(groupRow(doc, 'Media').querySelector('.count').textContent, '2');

  click(groupRow(doc, 'Media').querySelector('td[role=button]'));
  await settle(window, () => bulkNames(doc).length === 3, 'the group to reopen');

  // Folding redraws the table; it stays scrolled where it was.
  fakeScroll(window);
  doc.querySelector('.bulkwrap').scrollLeft = 200;
  click(groupRow(doc, 'Media').querySelector('td[role=button]'));
  await settle(window, () => bulkNames(doc).length === 1, 'Media folded again');
  assert.equal(doc.querySelector('.bulkwrap').scrollLeft, 200, 'the sideways scroll is kept');
});

test('dragging a bulk row onto a sidebar group stages the move', async () => {
  const { window, doc, seen } = await boot(threeGroups());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  const target = railItem(doc, 'Tools');
  assert.ok(target, 'the sidebar lists the groups while bulk edit is open');

  drag(window, bulkRows(doc)[0].querySelector('td.grip'), target);
  await settle(window, () => bulkNames(doc).indexOf('A') === 2, 'A to land in Tools');

  assert.equal(seen.filter((r) => r.method === 'PUT').length, 0,
    'a rail drop during bulk edit must stage, not write -- one Save for the session');
  assert.equal(railItem(doc, 'Tools').querySelector('.count').textContent, '2',
    'the rail count follows the staged move');

  click(doc.getElementById('bulk-save'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the save PUT');
  assert.equal(JSON.parse(seen.filter((r) => r.url === 'api/layouts/1/tiles').pop().body).tiles.a.category,
    'Tools');
});

test('dragging a sidebar group during bulk edit stages the reorder', async () => {
  const { window, doc, seen } = await boot(threeGroups());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  drag(window, railItem(doc, 'Tools'), railItem(doc, 'Media'));
  await settle(window, () => groupNames(doc)[0] === 'Tools', 'the table to follow the rail');

  assert.equal(seen.filter((r) => r.url === 'api/layouts/1/groups').length, 0,
    'the rail writes group_order immediately when NOT in bulk edit; during it, it stages');
  assert.deepEqual([...doc.querySelectorAll('#group-list li')].map((li) => li.firstChild.textContent),
    ['Tools', 'Media', 'Admin'],
    'the rail shows the staged order, not the server one -- otherwise the two disagree');
});

function typeSearch(window, doc, text) {
  const box = doc.getElementById('search');
  box.value = text;
  box.dispatchEvent(new window.Event('input', { bubbles: true }));
  return box;
}
const tileNames = (doc) => [...doc.querySelectorAll('a.app .name')].map((n) => n.textContent);

test('search filters tiles by name, description, group and slug', async () => {
  const { window, doc } = await boot();
  assert.deepEqual(tileNames(doc).sort(), ['Calibre-Web', 'Sonarr']);

  typeSearch(window, doc, 'ebook');            // matches books by DESCRIPTION
  assert.deepEqual(tileNames(doc), ['Calibre-Web']);

  typeSearch(window, doc, 'sonarr');
  assert.deepEqual(tileNames(doc), ['Sonarr']);

  typeSearch(window, doc, 'media library');    // two terms, different fields, any order
  assert.deepEqual(tileNames(doc), ['Calibre-Web'],
    'every term must match, but not in order and not in one field');

  typeSearch(window, doc, '');
  assert.equal(tileNames(doc).length, 2, 'clearing restores everything');
});

test('a search with no matches says so instead of showing an empty page', async () => {
  const { window, doc } = await boot();
  typeSearch(window, doc, 'zzzznope');
  assert.equal(tileNames(doc).length, 0);
  assert.match(doc.getElementById('out').textContent, /No tiles match/,
    'an empty page with a filter still applied is what gets reported as "my tiles are gone"');
  assert.equal(doc.querySelectorAll('#out h2').length, 0, 'and no empty group headings');
});

test('Escape clears the search, and / focuses it', async () => {
  const { window, doc } = await boot();
  const box = typeSearch(window, doc, 'sonarr');
  assert.equal(tileNames(doc).length, 1);

  box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(box.value, '', 'Escape clears rather than just blurring');
  assert.equal(tileNames(doc).length, 2);

  doc.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
  assert.equal(doc.activeElement, box, '/ focuses search from anywhere on the page');

  // ...but not while typing into a field.
  const other = doc.createElement('input');
  doc.body.appendChild(other);
  other.focus();
  other.dispatchEvent(new window.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
  assert.equal(doc.activeElement, other, "/ inside an input types a slash, it does not steal focus");
});

/** A payload with one Authentik app and one custom tile. */
function withCustom() {
  return {
    user: 'e@x', admin: true,
    apps: [
      { slug:'sonarr', name:'Sonarr', url:'https://sonarr.example', description:'TV',
        category:'Media', icon:'', clicks_mine:0, clicks_all:0, order:0,
        base:{ name:'Sonarr', description:'TV', category:'Media', icon:'' }, override:{} },
      { slug:'adguard', name:'AdGuard Home', url:'http://192.0.2.8/', description:'DNS',
        category:'Infrastructure', icon:'', clicks_mine:0, clicks_all:0, order:0,
        custom:true, visible_to:[],
        base:{ name:'AdGuard Home', description:'DNS', category:'Infrastructure', icon:'' },
        override:{} }
    ]
  };
}

test('a custom tile is marked, and only it offers edit-link and delete', async () => {
  const { window, doc } = await boot(withCustom());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  const custom = rowFor(doc, 'AdGuard Home');
  const authentik = rowFor(doc, 'Sonarr');
  assert.ok(custom.querySelector('.badge'), 'the custom row is badged as a link');
  assert.equal(authentik.querySelector('.badge'), null, 'an Authentik app is not');
  assert.equal(custom.querySelectorAll('td.act button').length, 2, 'edit-link and delete');
  assert.equal(authentik.querySelectorAll('td.act button').length, 0,
    'an Authentik tile has no URL to edit and cannot be deleted from nav');
});

test('creating a custom tile validates the slug and the URL before writing', async () => {
  const { window, doc, seen } = await boot(withCustom());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  click(doc.getElementById('bulk-add'));
  const dlg = doc.querySelector('.icondlg-back');
  assert.ok(dlg, 'the new-tile dialog opens');
  const [fName, fUrl, fSlug] = dlg.querySelectorAll('input');

  // The slug follows the name until it is touched.
  fName.value = 'Pomerium Session';
  fName.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(fSlug.value, 'pomerium-session', 'the slug is derived from the name');

  const create = doc.getElementById('newtile-create');
  fUrl.value = 'blank://blank';
  create.click();
  assert.equal(seen.filter((r) => r.method === 'PUT').length, 0,
    'a URL the browser cannot navigate to must not be written -- that is the bug ' +
    'that put a dead Pomerium tile on the page');
  assert.match(dlg.textContent, /must start with/);

  fUrl.value = 'https://jotty.example.com/.pomerium';
  create.click();
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the create PUT');
  const put = seen.filter((r) => r.method === 'PUT').pop();
  assert.equal(put.url, 'api/admin/custom-tiles/pomerium-session');
  assert.equal(JSON.parse(put.body).url, 'https://jotty.example.com/.pomerium');
});

test('custom tiles take admin overrides like any other tile', async () => {
  const { window, doc, seen } = await boot(withCustom());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  type(window, rowFor(doc, 'AdGuard Home').querySelectorAll('input[type=text]')[0], 'AdGuard');
  click(doc.getElementById('bulk-save'));
  await settle(window, () => seen.some((r) => r.url === 'api/admin/presentation'), 'the save PUT');
  const sent = JSON.parse(seen.filter((r) => r.url === 'api/admin/presentation').pop().body).tiles;
  assert.equal(sent.adguard.name, 'AdGuard',
    'one override table serves both kinds of tile, so the merge has one implementation');
});

async function openTileDialog(window, doc, opener) {
  click(opener);
  await settle(window, () => !!doc.querySelector('.icondlg-back'), 'the tile dialog');
  return doc.querySelector('.icondlg-back');
}
const audButton = (dlg) => dlg.querySelector('.aud-btn');
async function openAudience(window, dlg) {
  click(audButton(dlg));
  await settle(window, () => dlg.querySelectorAll('.aud-pop label').length > 0,
    'the groups and users to load');
  return dlg.querySelector('.aud-pop');
}
const checkFor = (pop, text) =>
  [...pop.querySelectorAll('label')].find((l) => l.textContent.includes(text))
    .querySelector('input');

test('the audience picker lists groups and users and defaults to everyone', async () => {
  const { window, doc } = await boot(withCustom());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);
  const dlg = await openTileDialog(window, doc, doc.getElementById('bulk-add'));

  assert.match(audButton(dlg).textContent, /Everyone who can open nav/,
    'no audience means everyone -- and it has to say so, not sit blank');

  const pop = await openAudience(window, dlg);
  const heads = [...pop.querySelectorAll('h4')].map((h) => h.textContent);
  assert.deepEqual(heads, ['Groups', 'Users']);
  assert.ok(checkFor(pop, 'family'), 'groups are listed');
  assert.ok(checkFor(pop, 'mom@example.com'), 'users are listed, by email');
});

test('several principals can be selected, and are sent prefixed', async () => {
  const { window, doc, seen } = await boot(withCustom());
  await enterAdmin(window, doc);
  await enterBulk(window, doc);
  const dlg = await openTileDialog(window, doc, doc.getElementById('bulk-add'));
  const pop = await openAudience(window, dlg);

  const family = checkFor(pop, 'family');
  family.checked = true;
  family.dispatchEvent(new window.Event('change', { bubbles: true }));
  const mom = checkFor(pop, 'mom@example.com');
  mom.checked = true;
  mom.dispatchEvent(new window.Event('change', { bubbles: true }));

  assert.match(audButton(dlg).textContent, /family/);
  assert.match(audButton(dlg).textContent, /mom@example\.com/);

  const [fName, fUrl] = dlg.querySelectorAll('input');
  fName.value = 'AdGuard';
  fName.dispatchEvent(new window.Event('input', { bubbles: true }));
  fUrl.value = 'http://192.0.2.8/';
  click(doc.getElementById('newtile-create'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the create PUT');

  const body = JSON.parse(seen.filter((r) => r.method === 'PUT').pop().body);
  assert.deepEqual(body.visible_to.sort(), ['group:family', 'user:mom@example.com'],
    'groups and users are distinguishable in the stored value, not bare names');
});

test('the picker filters, and editing a tile shows what is already selected', async () => {
  const withAudience = withCustom();
  withAudience.apps[1].visible_to = ['group:staff-media'];
  const { window, doc } = await boot(withAudience);
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  const edit = rowFor(doc, 'AdGuard Home').querySelectorAll('td.act button')[0];
  const dlg = await openTileDialog(window, doc, edit);
  assert.match(audButton(dlg).textContent, /staff-media/, 'the existing audience is shown');

  const slug = [...dlg.querySelectorAll('input')][2];
  assert.equal(slug.disabled, true,
    'the slug is the primary key and the icon filename; changing it would orphan ' +
    'the overrides and clicks that hang off it');

  const pop = await openAudience(window, dlg);
  assert.equal(checkFor(pop, 'staff-media').checked, true, 'and ticked in the list');

  const filter = pop.querySelector('input.f');
  filter.value = 'mom';
  filter.dispatchEvent(new window.Event('input', { bubbles: true }));
  const labels = [...pop.querySelectorAll('label')].map((l) => l.textContent);
  assert.equal(labels.length, 1);
  assert.match(labels[0], /mom@example\.com/);
});

test('a directory that will not load does not block creating a tile', async () => {
  // No audience means everyone, which is the default anyway -- so a failed
  // lookup degrades to that and says so rather than refusing.
  const { window, doc, seen } = await boot(withCustom(), (u) =>
    u.startsWith('api/admin/principals') ? { ok: false, status: 503 } : null);
  await enterAdmin(window, doc);
  await enterBulk(window, doc);
  const dlg = await openTileDialog(window, doc, doc.getElementById('bulk-add'));

  click(audButton(dlg));
  await settle(window, () => !!dlg.querySelector('.aud-pop .none'), 'the failure notice');
  assert.match(dlg.querySelector('.aud-pop .none').textContent, /Could not load/);

  const [fName, fUrl] = dlg.querySelectorAll('input');
  fName.value = 'AdGuard';
  fName.dispatchEvent(new window.Event('input', { bubbles: true }));
  fUrl.value = 'http://192.0.2.8/';
  click(doc.getElementById('newtile-create'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the create PUT');
  assert.deepEqual(JSON.parse(seen.filter((r) => r.method === 'PUT').pop().body).visible_to, []);
});

test('a bare group name stored before users existed is still ticked', async () => {
  // Rows written before the picker hold `family`, not `group:family`. The
  // reader treats a bare entry as a group; the picker has to agree, or editing
  // such a tile silently shows nobody selected and saving widens it to
  // everyone.
  const legacy = withCustom();
  legacy.apps[1].visible_to = ['family'];
  const { window, doc } = await boot(legacy);
  await enterAdmin(window, doc);
  await enterBulk(window, doc);

  const edit = rowFor(doc, 'AdGuard Home').querySelectorAll('td.act button')[0];
  const dlg = await openTileDialog(window, doc, edit);
  assert.match(audButton(dlg).textContent, /family/, 'the bare name is shown as chosen');

  const pop = await openAudience(window, dlg);
  assert.equal(checkFor(pop, 'family').checked, true,
    'and matches the `group:family` checkbox, not nothing');
});

test('New tile is reachable from the sidebar, not only from Bulk edit', async () => {
  // It lived only in the bulk table's toolbar, which is not where anyone looks
  // for "add a thing" -- reported as "there is no option to create a new tile".
  const { window, doc } = await boot(withCustom());
  await enterAdmin(window, doc);

  const btn = doc.getElementById('admin-newtile-btn');
  assert.ok(btn, 'the sidebar offers it without entering the table');
  const dlg = await openTileDialog(window, doc, btn);
  assert.match(dlg.querySelector('strong').textContent, /New tile/,
    'and it opens in CREATE mode -- the listener must not pass the click event ' +
    'as the tile being edited');
  assert.equal([...dlg.querySelectorAll('input')][2].disabled, false,
    'so the slug is editable, unlike when editing');
});

test('an admin can create a tile without the bulk table open', async () => {
  const { window, doc, seen } = await boot(withCustom());
  await enterAdmin(window, doc);
  assert.equal(doc.querySelector('table.bulk'), null, 'no bulk table');

  const dlg = await openTileDialog(window, doc, doc.getElementById('admin-newtile-btn'));
  const [fName, fUrl] = dlg.querySelectorAll('input');
  fName.value = 'AdGuard Home';
  fName.dispatchEvent(new window.Event('input', { bubbles: true }));
  fUrl.value = 'http://192.0.2.8/';
  click(doc.getElementById('newtile-create'));

  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the create PUT');
  const put = seen.filter((r) => r.method === 'PUT').pop();
  assert.equal(put.url, 'api/admin/custom-tiles/adguard-home');
});

test('the New tile button is admin-only', async () => {
  const { window, doc } = await boot();   // starts as a viewer
  assert.ok(doc.getElementById('admin-newtile-btn'), 'the button exists in the markup');
  assert.equal(doc.body.classList.contains('admin-mode'), false);
  assert.equal(window.getComputedStyle(doc.getElementById('adminbar')).display, 'none',
    'the template toolbar is hidden outside admin mode, so the button is too');
});

test('the New tile button is actually VISIBLE in both places, not merely present', async () => {
  // getElementById finds a button that is display:none, off-screen, or sitting
  // outside the bar. "I could not find it on the bulk edit page either" is a
  // visibility report, so assert visibility rather than existence.
  const { window, doc } = await boot(withCustom());
  await enterAdmin(window, doc);

  const vis = (el) => {
    const cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  };

  const barBtn = doc.getElementById('admin-newtile-btn');
  assert.ok(vis(barBtn), 'visible on the template toolbar');
  assert.ok(barBtn.closest('#adminbar'), 'which is the Templates tab toolbar');
  assert.ok(vis(doc.getElementById('adminbar')), 'and the toolbar is shown in admin mode');
  click(barBtn);
  const dlg = doc.querySelector('.icondlg-back');
  assert.ok(dlg, 'it opens the New tile dialog');
  dlg.remove();

  await enterBulk(window, doc);
  const tableBtn = doc.getElementById('bulk-add');
  assert.ok(tableBtn, 'the bulk toolbar has one too');
  assert.ok(vis(tableBtn), 'and it is visible');
  assert.ok(tableBtn.closest('.bulkbar'), 'inside the toolbar, next to Save and Cancel');
  assert.deepEqual(
    [...tableBtn.closest('.bulkbar').querySelectorAll('button')].map((b) => b.textContent),
    ['Save', 'Back to tiles', '+ New tile'],
    'the toolbar order is Save, Cancel (Back to tiles while nothing is staged), + New tile');
});

/** Three apps across two groups, for the group picker. */
function twoGroups() {
  const spec = [
    { slug:'a', name:'A', category:'Media' },
    { slug:'b', name:'B', category:'Infrastructure' },
    { slug:'c', name:'C', category:'Media' }
  ];
  return { user:'e@x', admin:true, apps: spec.map((x) => ({
    ...x, url:`https://${x.slug}.example`, description:x.name, icon:'',
    clicks_mine:0, clicks_all:0, order:0,
    base:{ name:x.name, description:x.name, category:x.category, icon:'' }, override:{}
  })) };
}
const gpOptions = (root) =>
  [...root.querySelectorAll('.gp-pop button')].map((b) => b.textContent);
function gpType(window, input, text) {
  input.value = text;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}
const mkRow = (root) => root.querySelector('.gp-pop button.mk');

test('the group box is a dropdown that filters as you type', async () => {
  const { window, doc } = await boot(twoGroups());
  await enterAdmin(window, doc);
  const dlg = await openTileDialog(window, doc, doc.getElementById('admin-newtile-btn'));

  const gp = dlg.querySelector('.gp');
  const input = gp.querySelector('input');
  assert.equal(gp.querySelector('.gp-pop').hidden, true, 'closed until used');

  input.dispatchEvent(new window.Event('focus', { bubbles: true }));
  assert.equal(gp.querySelector('.gp-pop').hidden, false, 'focus opens it');
  assert.deepEqual(gpOptions(gp).slice(0, 2), ['Media', 'Infrastructure'],
    'every existing group is listed');

  gpType(window, input, 'inf');
  assert.deepEqual(gpOptions(gp).filter((t) => !t.startsWith('+')), ['Infrastructure'],
    'typing narrows the list -- progressive, not an exact match');

  gpType(window, input, 'zzz');
  assert.deepEqual(gpOptions(gp).filter((t) => !t.startsWith('+')), [],
    'no existing group matches');
});

test('picking an option fills the box and closes the list', async () => {
  const { window, doc } = await boot(twoGroups());
  await enterAdmin(window, doc);
  const dlg = await openTileDialog(window, doc, doc.getElementById('admin-newtile-btn'));
  const gp = dlg.querySelector('.gp');
  const input = gp.querySelector('input');

  input.dispatchEvent(new window.Event('focus', { bubbles: true }));
  const opt = [...gp.querySelectorAll('.gp-pop button')].find((b) => b.textContent === 'Media');
  // mousedown, not click: the option has to win the race against the input's
  // blur, or the list closes before the value is taken.
  opt.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  assert.equal(input.value, 'Media');
  assert.equal(gp.querySelector('.gp-pop').hidden, true, 'and the list closes');
});

test('New group is offered, and refuses a name that already exists', async () => {
  const { window, doc } = await boot(twoGroups());
  await enterAdmin(window, doc);
  const dlg = await openTileDialog(window, doc, doc.getElementById('admin-newtile-btn'));
  const gp = dlg.querySelector('.gp');
  const input = gp.querySelector('input');

  input.dispatchEvent(new window.Event('focus', { bubbles: true }));
  assert.equal(mkRow(gp).disabled, true, 'nothing typed yet, so nothing to create');

  gpType(window, input, 'Monitoring');
  assert.equal(mkRow(gp).disabled, false);
  assert.match(mkRow(gp).textContent, /Monitoring/);

  gpType(window, input, 'Media');
  assert.equal(mkRow(gp).disabled, true, 'that group already exists');
  assert.match(gp.querySelector('.gp-pop .why').textContent, /already exists/);

  // Case-insensitively, because "Media" and "media" would render as two
  // headings and nobody means that.
  gpType(window, input, 'MEDIA');
  assert.equal(mkRow(gp).disabled, true, 'a case variant is the same group');

  gpType(window, input, 'Monitoring');
  mkRow(gp).dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  assert.equal(input.value, 'Monitoring', 'creating just takes the typed name');
});

test('a new group chosen in the dialog is what gets saved', async () => {
  const { window, doc, seen } = await boot(twoGroups());
  await enterAdmin(window, doc);
  const dlg = await openTileDialog(window, doc, doc.getElementById('admin-newtile-btn'));
  const inputs = [...dlg.querySelectorAll('input')];
  const [fName, fUrl] = inputs;
  const gpInput = dlg.querySelector('.gp input');

  fName.value = 'AdGuard Home';
  fName.dispatchEvent(new window.Event('input', { bubbles: true }));
  fUrl.value = 'http://192.0.2.8/';
  gpType(window, gpInput, 'Monitoring');
  mkRow(dlg.querySelector('.gp')).dispatchEvent(
    new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));

  click(doc.getElementById('newtile-create'));
  await settle(window, () => seen.some((r) => r.method === 'PUT'), 'the create PUT');
  assert.equal(JSON.parse(seen.filter((r) => r.method === 'PUT').pop().body).category,
    'Monitoring');
});

test('the tile editor uses the same picker, seeded with the current group', async () => {
  const { window, doc } = await boot(twoGroups());
  await enterAdmin(window, doc);
  // Admin mode turns tiles into editors; click one.
  click(doc.querySelector('a.app'));
  await settle(window, () => !!doc.querySelector('#editor .gp'), 'the editor to open');

  const gp = doc.querySelector('#editor .gp');
  const input = gp.querySelector('input');
  input.dispatchEvent(new window.Event('focus', { bubbles: true }));
  assert.ok(gpOptions(gp).includes('Media'), 'the existing groups are offered here too');
  assert.ok(mkRow(gp), 'and a new one can still be made from the editor');
});

async function openSite(window, doc) {
  click(doc.getElementById('admin-tab-site'));
  await settle(window, () => doc.getElementById('adminpage-title').textContent === 'Site settings',
    'the Site settings page');
  return doc.getElementById('adminpage-body');
}

test('site settings gives each icon mode its own control', async () => {
  // It used to have ONE drop zone captioned "applies to the icon field you
  // last clicked in" -- the target was focus, which is invisible, so pasting
  // a light icon while the dark field held focus replaced the wrong one.
  const { window, doc } = await boot();
  await enterAdmin(window, doc);
  const body = await openSite(window, doc);

  const labels = [...body.querySelectorAll('label')].map((l) => l.textContent);
  assert.ok(labels.some((t) => /dark mode/.test(t)), 'a dark-mode field');
  assert.ok(labels.some((t) => /light mode/.test(t)), 'a light-mode field');

  // One chooser per icon, not one shared between them.
  const choosers = [...body.querySelectorAll('button')]
    .filter((b) => b.textContent.startsWith('Choose'));
  assert.equal(choosers.length, 2,
    'each mode owns its own Choose button; a shared one cannot say which field it fills');
  assert.equal(body.querySelectorAll('input[type=file]').length, 2, 'and its own file input');

  assert.equal(
    [...body.querySelectorAll('*')].filter((e) => /last clicked in/.test(e.textContent)).length, 0,
    'the shared drop zone is gone');
});

test('the site icon rows are independent of each other', async () => {
  const { window, doc } = await boot();
  await enterAdmin(window, doc);
  const body = await openSite(window, doc);

  const rows = [...body.querySelectorAll('label')]
    .filter((l) => /dark mode|light mode/.test(l.textContent));
  assert.equal(rows.length, 2);

  const dark = rows.find((l) => /dark mode/.test(l.textContent));
  const light = rows.find((l) => /light mode/.test(l.textContent));
  const darkInput = dark.querySelector('input[type=text]');
  const lightInput = light.querySelector('input[type=text]');

  darkInput.value = 'https://example.com/dark.svg';
  darkInput.dispatchEvent(new window.Event('input', { bubbles: true }));

  assert.equal(lightInput.value, '', 'typing in one must not touch the other');
  assert.equal(dark.querySelector('img').getAttribute('src'), 'https://example.com/dark.svg',
    'each row previews its OWN value');
  assert.notEqual(light.querySelector('img'), null, 'and the light row has a preview of its own');
});

test('saving site settings writes both icon keys separately', async () => {
  const { window, doc, seen } = await boot();
  await enterAdmin(window, doc);
  const body = await openSite(window, doc);

  const rows = [...body.querySelectorAll('label')];
  const dark = rows.find((l) => /dark mode/.test(l.textContent)).querySelector('input[type=text]');
  const light = rows.find((l) => /light mode/.test(l.textContent)).querySelector('input[type=text]');
  dark.value = 'https://example.com/d.svg';
  light.value = 'https://example.com/l.svg';

  click(doc.getElementById('adminpage-save'));
  await settle(window, () => seen.filter((r) => r.url.startsWith('api/site/')).length >= 3,
    'the three site PUTs');

  const puts = seen.filter((r) => r.method === 'PUT' && r.url.startsWith('api/site/'));
  const byKey = Object.fromEntries(puts.map((r) => [r.url, JSON.parse(r.body).value]));
  assert.equal(byKey['api/site/icon'], 'https://example.com/d.svg');
  assert.equal(byKey['api/site/icon_light'], 'https://example.com/l.svg',
    'the two icons land in their own keys, not one overwriting the other');
});

async function openImpersonate(window, doc) {
  click(doc.getElementById('menu-btn'));
  const item = doc.getElementById('menu-impersonate');
  assert.ok(item, '"View as…" should be in the menu');
  click(item);
  await settle(window, () => !!doc.querySelector('.icondlg-back .aud-pop h4'),
    'the principal list');
  return doc.querySelector('.icondlg-back');
}
/** Tick a checkbox in the View-as picker by its label text. */
function pickIn(window, dlg, text) {
  const label = [...dlg.querySelectorAll('.aud-pop label')]
    .find((l) => l.textContent.includes(text));
  assert.ok(label, `no option matching ${text}`);
  const cb = label.querySelector('input[type=checkbox]');
  cb.checked = !cb.checked;
  cb.dispatchEvent(new window.Event('change', { bubbles: true }));
  return cb;
}
const viewNow = (doc) => click(doc.getElementById('imp-go'));

test('"View as" is offered only when the server says so', async () => {
  const noImp = JSON.parse(JSON.stringify(APPS));
  noImp.may_impersonate = false;
  const { doc } = await boot(noImp);
  click(doc.getElementById('menu-btn'));
  assert.equal(doc.getElementById('menu-impersonate'), null,
    'hiding it is presentation -- but it must at least be hidden');

  const { doc: d2 } = await boot();      // may_impersonate: true
  click(d2.getElementById('menu-btn'));
  assert.ok(d2.getElementById('menu-impersonate'));
});

test('impersonating a user asks the server for THEIR apps and says whose', async () => {
  const { window, doc, seen } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'mom@example.com');
  viewNow(doc);

  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');
  const req = seen.map((r) => r.url).filter((u) => u.includes('as_user=')).pop();
  assert.ok(req, 'the subject goes to the server; the browser does not filter locally');
  assert.match(req, /as_user=mom%40example\.com/);
  assert.match(doc.getElementById('imp-who').textContent, /Viewing as mom@example\.com/);

  const names = [...doc.querySelectorAll('a.app .name')].map((n) => n.textContent);
  assert.deepEqual(names, ['Sonarr'], "their tile list, not the impersonator's");
});

test('impersonating a group shows a hypothetical single-group user, not a member', async () => {
  // The first version sampled a real member, which answers a different
  // question -- real people belong to several groups at once, so "view as
  // family" rendered everything evan could reach. The server now computes
  // what a user in that group AND NO OTHER could reach.
  const { window, doc, seen } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'family');
  viewNow(doc);

  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');
  assert.match(seen.map((r) => r.url).filter((u) => u.includes('as_group=')).pop(),
    /as_group=family/, 'the group goes to the server; it is not evaluated in the browser');

  const note = doc.getElementById('imp-note').textContent;
  assert.match(note, /hypothetical user/, 'it must not present itself as a real person');
  assert.match(note, /no other group/);
  assert.match(note, /Real members usually belong to more/,
    'and must say the answer is a floor, not an exact match for anyone real');
  assert.doesNotMatch(note, /One member of/, 'the old sampling wording is gone');
});

test('applications that cannot be evaluated are named, not silently dropped', async () => {
  // A policy binding needs Authentik's engine to resolve. Omitting such an
  // app would make an incomplete answer look complete.
  const { window, doc } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'family');
  viewNow(doc);           // the stub marks `weirdapp` undetermined
  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');

  const note = doc.getElementById('imp-note').textContent;
  assert.match(note, /Could not evaluate 1 application/);
  assert.match(note, /weirdapp/, 'name it, so it can be checked by hand');
  assert.match(note, /Neither shown nor ruled out/);
});

test('a group with nothing bound to it says so', async () => {
  const { window, doc } = await boot(APPS, null, (u) =>
    (/as_group=/.test(u)
      ? { user: 'evan@example.com', admin: true, may_impersonate: true, apps: [],
          impersonating: { kind: 'group', groups: ['nav-admins'], user: null,
                           subject: 'anyone whose only group is nav-admins',
                           undetermined: [], added: [], empty: true } }
      : null));
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'nav-admins');
  viewNow(doc);
  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');
  assert.match(doc.getElementById('imp-note').textContent,
    /Nothing is reachable by those groups alone/,
    'an empty result must be explained, not left as a blank page');
});

test('the banner states the limits, including that it grants nothing', async () => {
  const { window, doc } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'mom@example.com');
  viewNow(doc);
  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');

  const note = doc.getElementById('imp-note').textContent;
  assert.match(note, /grants nothing/, 'it is a view, not access');
  assert.match(note, /still goes out as you/);
  assert.match(note, /dashboards and click counts are not read/,
    "their private layout is not read, and the screen should not imply it is");
});

test('stopping impersonation restores the real dashboard', async () => {
  const { window, doc, seen } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'mom@example.com');
  viewNow(doc);
  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');

  click(doc.getElementById('imp-exit'));
  await settle(window, () => !doc.body.classList.contains('impersonating'), 'the banner to go');
  await settle(window, () => doc.querySelectorAll('a.app').length === 2, 'the real tiles');
  const last = seen.map((r) => r.url).filter((u) => u.startsWith('api/apps')).pop();
  assert.equal(/as_user=|as_group=/.test(last), false, 'and the subject is dropped');
});

test('entering admin mode ends impersonation', async () => {
  // Admin writes go out as the real caller. Editing while the screen shows
  // someone else's tiles is how you change the wrong thing confidently.
  const { window, doc } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'mom@example.com');
  viewNow(doc);
  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');

  await enterAdmin(window, doc);
  assert.equal(doc.body.classList.contains('impersonating'), false,
    'the two modes are mutually exclusive');
  assert.ok(doc.body.classList.contains('admin-mode'));
});

test('the server, not the page, decides whether impersonation is in effect', async () => {
  // If the server declines -- subject gone, group emptied, membership revoked
  // -- the banner must come down rather than mislabel a real dashboard as
  // somebody else's. So the flag is read from the RESPONSE, never left as the
  // local guess that sent the request.
  const plain = JSON.parse(JSON.stringify(APPS));   // 2 apps, no impersonating block
  const { window, doc, seen } = await boot(APPS, null,
    (u) => (/as_user=|as_group=/.test(u) ? plain : null));

  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'mom@example.com');
  viewNow(doc);

  // Wait for the request to have actually gone out AND been applied, rather
  // than asserting into the gap before it resolves -- which passes for free.
  await settle(window, () => seen.some((r) => /as_user=/.test(r.url)), 'the request');
  await settle(window, () => doc.getElementById('who').textContent !== '', 'the reply applied');
  assert.equal(doc.body.classList.contains('impersonating'), false,
    'a well-formed reply with no impersonating block must clear the banner');
});

test('several groups can be chosen at once', async () => {
  const { window, doc, seen } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'family');
  pickIn(window, dlg, 'staff-media');
  assert.match(doc.getElementById('imp-summary').textContent, /2 groups/);
  viewNow(doc);

  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');
  const url = seen.map((r) => r.url).filter((u) => u.includes('as_group=')).pop();
  assert.match(url, /as_group=family/);
  assert.match(url, /as_group=staff-media/,
    'both go to the server as repeated params -- one hypothesis, several groups');
});

test('only one person can be chosen; a second replaces the first', async () => {
  // Checkboxes that behave like radios. Silently ignoring the second pick
  // would look like the click missed.
  const { window, doc } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'mom@example.com');
  assert.match(doc.getElementById('imp-summary').textContent, /mom@example\.com/);
  pickIn(window, dlg, 'Evan');
  const summary = doc.getElementById('imp-summary').textContent;
  assert.match(summary, /evan@example\.com/);
  assert.doesNotMatch(summary, /mom@example\.com/, 'the first person is replaced');

  // And unticking clears the choice rather than leaving it stuck selected.
  pickIn(window, dlg, 'Evan');
  assert.match(doc.getElementById('imp-summary').textContent, /Nothing selected/);
  assert.equal(doc.getElementById('imp-go').disabled, true);
});

test('a person plus groups highlights only what the groups would ADD', async () => {
  // The delta is the question. What they already reach is context.
  const { window, doc, seen } = await boot();
  const dlg = await openImpersonate(window, doc);
  pickIn(window, dlg, 'mom@example.com');
  pickIn(window, dlg, 'family');
  viewNow(doc);

  // NOT `a.app` count: the default fixture also renders two tiles, so that
  // condition is already true before the impersonation reply lands and the
  // assertions then run against the pre-impersonation DOM.
  await settle(window, () => doc.body.classList.contains('impersonating'), 'the banner');
  await settle(window, () => doc.querySelector('a.app.added'), 'the added tile');
  const url = seen.map((r) => r.url).filter((u) => u.includes('as_user=')).pop();
  assert.match(url, /as_user=mom%40example\.com/);
  assert.match(url, /as_group=family/, 'one request carries both');

  const added = [...doc.querySelectorAll('a.app.added .name')].map((n) => n.textContent);
  assert.deepEqual(added, ['Calibre-Web'], 'only the tile the group adds is marked');
  const plain = [...doc.querySelectorAll('a.app:not(.added) .name')].map((n) => n.textContent);
  assert.deepEqual(plain, ['Sonarr'], "what they already had is shown but not marked");

  assert.match(doc.getElementById('imp-note').textContent, /would add/);
  assert.match(doc.getElementById('imp-note').textContent, /outlined/);
});

test('View is inert until something is selected', async () => {
  const { window, doc } = await boot();
  const dlg = await openImpersonate(window, doc);
  assert.equal(doc.getElementById('imp-go').disabled, true, 'nothing chosen yet');
  pickIn(window, dlg, 'family');
  assert.equal(doc.getElementById('imp-go').disabled, false);
  pickIn(window, dlg, 'family');      // untick
  assert.equal(doc.getElementById('imp-go').disabled, true, 'and inert again');
});

/** Switch the Grouping view option. */
function setGrouping(window, doc, value) {
  click(doc.getElementById('menu-btn'));
  const item = [...doc.querySelectorAll('#menu-list button')]
    .find((b) => b.textContent.startsWith('Grouping'));
  click(item);
  const choice = [...doc.querySelectorAll('#menu-list button')]
    .find((b) => b.textContent.trim() === value);
  assert.ok(choice, `no Grouping choice "${value}"`);
  click(choice);
}
const tabNames = (doc) =>
  [...doc.querySelectorAll('.tabs button')].map((b) => b.firstChild.textContent);
const activeTab = (doc) =>
  (doc.querySelector('.tabs button[aria-selected="true"]') || {}).firstChild?.textContent;

function swipe(window, el, dx, dy = 0) {
  const t = (x, y) => [{ clientX: x, clientY: y }];
  const start = new window.Event('touchstart', { bubbles: true });
  start.touches = t(200, 200);
  el.dispatchEvent(start);
  const end = new window.Event('touchend', { bubbles: true });
  end.changedTouches = t(200 + dx, 200 + dy);
  el.dispatchEvent(end);
}

test('tabbed grouping puts each group on its own tab', async () => {
  const { window, doc } = await boot(threeGroups());
  setGrouping(window, doc, 'Tabbed');
  await settle(window, () => !!doc.querySelector('.tabs'), 'the tab bar');

  assert.deepEqual(tabNames(doc), ['Media', 'Admin', 'Tools']);
  assert.equal(activeTab(doc), 'Media', 'the first tab is active by default');
  assert.deepEqual([...doc.querySelectorAll('a.app .name')].map((n) => n.textContent), ['A'],
    'only the active tab’s tiles are rendered');

  click([...doc.querySelectorAll('.tabs button')].find((b) => b.textContent.startsWith('Tools')));
  await settle(window, () => activeTab(doc) === 'Tools', 'the tab to change');
  assert.deepEqual([...doc.querySelectorAll('a.app .name')].map((n) => n.textContent), ['C']);
});

test('swiping left and right moves between tabs', async () => {
  const { window, doc } = await boot(threeGroups());
  setGrouping(window, doc, 'Tabbed');
  await settle(window, () => !!doc.querySelector('.tabs'), 'the tab bar');
  const out = doc.getElementById('out');

  swipe(window, out, -80);                     // left = next
  await settle(window, () => activeTab(doc) === 'Admin', 'the next tab');
  swipe(window, out, 80);                      // right = previous
  await settle(window, () => activeTab(doc) === 'Media', 'the previous tab');

  // Past the ends, nothing happens rather than wrapping.
  swipe(window, out, 80);
  assert.equal(activeTab(doc), 'Media', 'no wrap-around at the first tab');
});

test('a mostly-vertical drag does not change tab', async () => {
  // Otherwise scrolling the page sideways-ish jumps tabs under your thumb.
  const { window, doc } = await boot(threeGroups());
  setGrouping(window, doc, 'Tabbed');
  await settle(window, () => !!doc.querySelector('.tabs'), 'the tab bar');
  const out = doc.getElementById('out');

  swipe(window, out, -60, 200);   // long vertical, some horizontal
  assert.equal(activeTab(doc), 'Media', 'treated as a scroll, not a swipe');
  swipe(window, out, -20);        // too short to be deliberate
  assert.equal(activeTab(doc), 'Media', 'a tiny movement is not a swipe');
});

test('searching in tabbed view hides tabs with no matches', async () => {
  const { window, doc } = await boot(threeGroups());
  setGrouping(window, doc, 'Tabbed');
  await settle(window, () => !!doc.querySelector('.tabs'), 'the tab bar');

  typeSearch(window, doc, 'C');
  await settle(window, () => tabNames(doc).length === 1, 'the other tabs to go');
  assert.deepEqual(tabNames(doc), ['Tools'],
    'a tab you can swipe into and find empty is a dead end');
  assert.equal(activeTab(doc), 'Tools', 'and the active tab follows the matches');
});

async function openViewAsList(window, doc) {
  await enterAdmin(window, doc);
  click(doc.getElementById('admin-viewas-btn'));
  await settle(window, () => !!doc.querySelector('#viewas-table tbody tr'), 'the list');
  return doc.querySelector('.icondlg-back');
}

test('the View-as list is its own screen and shows every principal', async () => {
  const { window, doc } = await boot();
  const dlg = await openViewAsList(window, doc);

  const rows = [...doc.querySelectorAll('#viewas-table tbody tr')];
  assert.equal(rows.length, 7, 'all groups and users, not just the curated ones');
  const labels = rows.map((r) => r.children[2].textContent);
  assert.ok(labels.includes('noisy-service-group'),
    'the screen that edits the curation must show what is available to add back');
  assert.ok(labels.some((l) => l.includes('svc@example.com')));

  const kinds = rows.map((r) => r.children[1].textContent);
  assert.ok(kinds.includes('group') && kinds.includes('person'));

  assert.equal(doc.querySelector('table.bulk#viewas-table') !== null, true);
  assert.equal(doc.querySelectorAll('#bulk-save').length, 0,
    'separate from the tile bulk editor -- a list of people is not a list of tiles');
});

test('saving the View-as list writes only the ticked principals', async () => {
  const { window, doc, seen } = await boot();
  await openViewAsList(window, doc);

  const row = [...doc.querySelectorAll('#viewas-table tbody tr')]
    .find((r) => r.children[2].textContent === 'noisy-service-group');
  const cb = row.querySelector('input[type=checkbox]');
  assert.equal(cb.checked, false, 'it is not in the curated list, so it starts unticked');
  cb.checked = true;
  cb.dispatchEvent(new window.Event('change', { bubbles: true }));

  click(doc.getElementById('viewas-save'));
  await settle(window, () => seen.some((r) => r.url === 'api/site/viewas_list'), 'the save');
  const value = JSON.parse(seen.filter((r) => r.url === 'api/site/viewas_list').pop().body).value;
  assert.ok(value.groups.includes('noisy-service-group'));
  assert.ok(value.groups.includes('family'));
  assert.ok(!value.users.includes('svc@example.com'), 'untouched rows keep their state');
});

test('"Offer everything" clears the setting rather than ticking every box', async () => {
  // The two differ the moment a group is added to Authentik later: null keeps
  // offering everything, a full list freezes today's roster.
  const { window, doc, seen } = await boot();
  await openViewAsList(window, doc);
  click(doc.getElementById('viewas-all'));
  await settle(window, () => seen.some((r) => r.url === 'api/site/viewas_list'), 'the save');
  assert.equal(JSON.parse(seen.filter((r) => r.url === 'api/site/viewas_list').pop().body).value,
    null, 'an explicit null, not an enumeration of what exists today');
});

/** Four groups, so a one-tab step is distinguishable from a two-tab jump. */
function fourGroups() {
  const spec = [['a', 'One'], ['b', 'Two'], ['c', 'Three'], ['d', 'Four']];
  return { user: 'e@x', admin: true, apps: spec.map(([slug, cat]) => ({
    slug, name: slug.toUpperCase(), url: `https://${slug}.example`, description: slug,
    category: cat, icon: '', clicks_mine: 0, clicks_all: 0, order: 0,
    base: { name: slug.toUpperCase(), description: slug, category: cat, icon: '' },
    override: {}
  })) };
}

test('each swipe moves exactly one tab, however many times you swipe', async () => {
  // The regression: the swipe listeners were attached inside renderTabs(), and
  // showTab() re-renders -- so every swipe left another listener behind. The
  // first swipe moved one tab, the next moved two, then four, and the stale
  // closures each held the `cats` of the render that created them. Reported as
  // "swiping left gave me the second tab, then the fourth, then only the
  // fourth and the first".
  //
  // Four groups, because with three the clamp at the end hides the doubling.
  const { window, doc } = await boot(fourGroups());
  setGrouping(window, doc, 'Tabbed');
  await settle(window, () => !!doc.querySelector('.tabs'), 'the tab bar');
  assert.deepEqual(tabNames(doc), ['One', 'Two', 'Three', 'Four']);
  const out = doc.getElementById('out');

  for (const expected of ['Two', 'Three', 'Four']) {
    swipe(window, out, -80);
    await settle(window, () => activeTab(doc) === expected,
      `one step per swipe (expected ${expected}, got ${activeTab(doc)})`);
  }
  swipe(window, out, -80);
  assert.equal(activeTab(doc), 'Four', 'and it stops at the last tab');

  for (const expected of ['Three', 'Two', 'One']) {
    swipe(window, out, 80);
    await settle(window, () => activeTab(doc) === expected,
      `one step back per swipe (expected ${expected}, got ${activeTab(doc)})`);
  }
});

test('swiping still works after switching away from tabs and back', async () => {
  // The one-time listener must not depend on renderTabs having run, and must
  // stay inert while another grouping mode is showing.
  const { window, doc } = await boot(fourGroups());
  setGrouping(window, doc, 'Tabbed');
  await settle(window, () => !!doc.querySelector('.tabs'), 'the tab bar');
  const out = doc.getElementById('out');

  setGrouping(window, doc, 'By category');
  await settle(window, () => !doc.querySelector('.tabs'), 'tabs to go away');
  swipe(window, out, -80);           // must do nothing at all here
  assert.equal(doc.querySelector('.tabs'), null, 'a swipe outside tabbed view is inert');

  setGrouping(window, doc, 'Tabbed');
  await settle(window, () => !!doc.querySelector('.tabs'), 'the tab bar again');
  const before = activeTab(doc);
  swipe(window, out, -80);
  await settle(window, () => activeTab(doc) !== before, 'one step');
  assert.equal(tabNames(doc).indexOf(activeTab(doc)), tabNames(doc).indexOf(before) + 1,
    'still exactly one tab, not two');
});

// --- widgets (roadmap #34) ---------------------------------------------------

const TYPES = { types: [
  { type: 'vm.stat', title: 'Metric value', description: 'One number', app: 'grafana',
    shape: 'stat', ttl: 30, config_schema: {
      query: { type: 'string', label: 'PromQL', required: true },
      format: { type: 'enum', choices: ['number', 'percent'], default: 'number' },
      warn: { type: 'number', label: 'Warn at' } } },
  { type: 'vm.timeseries', title: 'Metric chart', app: 'grafana', shape: 'timeseries',
    ttl: 60, config_schema: { query: { type: 'string', required: true },
      unit: { type: 'string', template: true }, legend: { type: 'string', template: true } } }
] };

const STAT = { type: 'vm.stat', shape: 'stat', data: {
  value: 87.25, label: 'NAS used', format: 'percent', decimals: 1, level: 'warn',
  spark: [[1, 80], [2, null], [3, 85], [4, 87.25]] } };

const SERIES = (n) => ({ type: 'vm.timeseries', shape: 'timeseries', data: {
  label: 'CPU', format: 'percent', decimals: 0, range: [0, 300], truncated: 0,
  series: Array.from({ length: n }, (_, k) => ({ name: `wk${k + 1}`,
    points: [[0, 10 + k], [100, 20 + k], [200, null], [300, 30 + k]] })) } });

const ACT = { type: 'arm.status', shape: 'activity', data: {
  label: 'CD ripper', state: 'busy', summary: 'Ripping 5/14',
  now: { title: 'Some Band Some Album (2008)', detail: 'Reading track 7 of 14: Track Seven',
         done: 5, total: 14, started: Date.now() / 1000 - 600 },
  recent: [{ title: 'Other Band Another Album (2005)', ok: true, when: Date.now() / 1000 - 7200, note: '11 min · 17 tracks' },
           { title: 'Unidentified disc', ok: false, when: null, note: 'Received SIGTERM' }],
  link: 'https://arm.example.com' } };

test('an activity widget: a pulsing dot at XS, summary and bar at S, everything in full', async () => {
  const { window, doc } = await boot();
  const xs = doc.createElement('div');
  window.renderWidget(xs, ACT, { size: 'XS' });
  const dot = xs.querySelector('i.w-act-dot');
  assert.ok(dot.classList.contains('act-busy'), 'busy dot (pulses in CSS)');
  assert.match(dot.getAttribute('aria-label'), /CD ripper: Ripping 5\/14 — Some Band/);
  // The headline is there for nav.css to show when the cell has room (container query).
  assert.equal(xs.querySelector('.w-act-xs-label').textContent, 'CD ripper');
  assert.equal(xs.querySelector('.w-act-xs-label').getAttribute('aria-hidden'), 'true', 'the dot already says it');

  const s = doc.createElement('div');
  window.renderWidget(s, ACT, { size: 'S' });
  assert.equal(s.querySelector('.w-act-word').textContent, 'Ripping 5/14');
  assert.equal(s.querySelector('.w-act-bar span').style.width, `${100 * 5 / 14}%`);
  assert.equal(s.querySelector('.w-act-recent'), null, 'history only in the full view');

  const full = doc.createElement('div');
  window.renderWidget(full, ACT);
  assert.match(full.querySelector('.w-act-now').textContent, /Reading track 7 of 14: Track Seven/);
  assert.match(full.querySelector('.w-act-now').textContent, /5 of 14 done · started 10 min ago/);
  assert.deepEqual([...full.querySelectorAll('.w-act-mark')].map((m) => m.textContent), ['✓', '✗']);
  assert.match(full.querySelector('.w-act-recent').textContent, /2 h ago · 11 min · 17 tracks/);
  assert.equal(full.querySelector('a.w-act-link').getAttribute('href'), 'https://arm.example.com');

  const idle = doc.createElement('div');
  window.renderWidget(idle, { type: 'arm.status', shape: 'activity', data: { state: 'idle', recent: [] } }, { size: 'XS' });
  assert.ok(idle.querySelector('i.w-act-dot.act-idle'));
});

test('a stat widget formats its value and says its status in words', async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('div');
  window.renderWidget(el, STAT);
  assert.equal(el.querySelector('.w-label').textContent, 'NAS used');
  assert.match(el.querySelector('.w-value').textContent, /^87\.3%Warning$/);
  // Colour never carries the status alone.
  assert.ok(el.querySelector('.w-level i'), 'status needs its dot');
  // The trend skips the gap rather than drawing through it.
  assert.ok(el.querySelector('svg.w-spark path').getAttribute('d').startsWith('M'));
});

test('a timeseries draws one line per series, a legend only for several, and a table', async () => {
  const { window, doc } = await boot();
  const one = doc.createElement('div');
  window.renderWidget(one, SERIES(1));
  assert.equal(one.querySelectorAll('path.w-line').length, 1);
  assert.equal(one.querySelector('.w-legend'), null, 'a single series is named by its label');
  // The gap at t=200 breaks the line: two Move commands, not one.
  assert.equal((one.querySelector('path.w-line').getAttribute('d').match(/M/g) || []).length, 2);

  const three = doc.createElement('div');
  window.renderWidget(three, SERIES(3));
  assert.equal(three.querySelectorAll('path.w-line').length, 3);
  assert.deepEqual([...three.querySelectorAll('.w-legend span')].map((s) => s.textContent),
                   ['wk1', 'wk2', 'wk3']);
  three.querySelector('.w-table-btn').click();
  const rows = three.querySelectorAll('.w-table tr');
  assert.equal(rows.length, 5, 'header + one row per timestamp');
  assert.equal(rows[0].children.length, 4, 'time + three series');
});

test('the timeseries tooltip lists every series at the focused time', async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, SERIES(2));
  const plot = el.querySelector('.w-plot');
  plot.dispatchEvent(new window.FocusEvent('focus'));
  const tip = el.querySelector('.w-tip');
  assert.equal(tip.hidden, false);
  assert.equal(tip.querySelectorAll('strong').length, 2);
  assert.deepEqual([...tip.querySelectorAll('strong')].map((s) => s.textContent), ['30%', '31%']);
});

test('an error payload is an error tile, and an unknown shape says so', async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('div');
  window.renderWidget(el, { type: 'vm.stat', shape: 'stat', error: 'ValueError: boom' });
  assert.equal(el.querySelector('.w-err').textContent, 'ValueError: boom');
  window.renderWidget(el, { type: 'x', shape: 'pie', data: {} });
  assert.match(el.querySelector('.w-err').textContent, /cannot draw a "pie"/);
});

test('labels are data: a series name is text, never markup', async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('div');
  const p = SERIES(2);
  p.data.series[0].name = '<img src=x onerror=alert(1)>';
  window.renderWidget(el, p);
  assert.equal(el.querySelector('img'), null);
  assert.equal(el.querySelector('.w-legend span').textContent, '<img src=x onerror=alert(1)>');
});

test('the widget designer builds its form from the schema and previews', async () => {
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u.startsWith('api/widgets/types') ? TYPES :
    u.startsWith('api/widgets/preview') ? STAT : null);
  window.widgetDesigner(null);
  await settle(window, () => doc.querySelectorAll('#wd-type option').length === 2, 'types');
  assert.ok(doc.getElementById('editor').classList.contains('wide'));
  const fields = [...doc.querySelectorAll('#wd-form [data-field]')].map((e) => e.dataset.field);
  assert.deepEqual(fields, ['query', 'format', 'warn']);
  assert.equal(doc.querySelector('[data-field=query]').tagName, 'TEXTAREA');

  doc.querySelector('[data-field=query]').value = 'max(disk_used_pct)';
  doc.getElementById('wd-preview-btn').click();
  await settle(window, () => doc.querySelector('#wd-preview .w-value'), 'preview');
  const sent = JSON.parse(seen.find((s) => s.url.startsWith('api/widgets/preview')).body);
  // Unset fields are omitted, not sent as 0: the server owns the defaults.
  assert.deepEqual(sent, { type: 'vm.stat', config: { query: 'max(disk_used_pct)', format: 'number' } });

  // Switching type rebuilds the form; closing un-widens the shared dialog.
  const sel = doc.getElementById('wd-type');
  sel.selectedIndex = 1;
  sel.dispatchEvent(new window.Event('change'));
  assert.deepEqual([...doc.querySelectorAll('#wd-form [data-field]')].map((e) => e.dataset.field),
                   ['query', 'unit', 'legend']);
  doc.getElementById('editor-close').click();
  assert.equal(doc.getElementById('editor').classList.contains('wide'), false);
});

test('presets fill the designer, and a library widget can name an audience', async () => {
  const types = { types: [{ ...TYPES.types[0], presets: [
    { title: 'Busiest node CPU', config: { query: 'topk(1, cpu)', format: 'percent', warn: 80 } }] },
    TYPES.types[1]] };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u.startsWith('api/widgets/types') ? types :
    u.startsWith('api/widgets/preview') ? STAT : widgetRoutes(u));
  await enterAdmin(window, doc);
  window.widgetDesigner(null);
  await settle(window, () => doc.querySelectorAll('#wd-preset option').length === 2, 'presets');
  assert.equal(doc.getElementById('wd-preset').parentNode.hidden, false);
  const pick = doc.getElementById('wd-preset');
  pick.value = '0';
  pick.dispatchEvent(new window.Event('change'));
  assert.equal(doc.querySelector('[data-field=query]').value, 'topk(1, cpu)');
  assert.equal(doc.querySelector('[data-field=format]').value, 'percent');
  assert.equal(doc.getElementById('wd-title').value, 'Busiest node CPU');
  doc.getElementById('wd-audience').value = 'family, staff';
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((s) => s.url === 'api/admin/widgets' && s.method === 'POST'), 'POST');
  const body = JSON.parse(seen.find((s) => s.url === 'api/admin/widgets').body);
  assert.deepEqual(body.audience, ['family', 'staff']);
  assert.equal(body.title, 'Busiest node CPU');
  // A type with no presets hides the picker.
  window.widgetDesigner(null);
  await settle(window, () => doc.querySelectorAll('#wd-type option').length === 2, 'types again');
  const sel = doc.getElementById('wd-type');
  sel.selectedIndex = 1;
  sel.dispatchEvent(new window.Event('change'));
  assert.equal(doc.getElementById('wd-preset').parentNode.hidden, true);
});

test('a list draws sections, links and state words, as text', async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('div');
  window.renderWidget(el, { type: 'seerr.requests', shape: 'list', data: {
    label: 'Requests', note: '1 pending', items: [
      { label: '<b>Film</b>', sub: 'Film · Mom · 2d ago', badge: { text: 'Pending', level: 'warn' },
        url: 'https://seerr.example/movie/1', section: 'Today' },
      { label: 'Soup', value: 'Dinner', section: 'Tomorrow' }, 'plain'] } });
  assert.match(el.querySelector('.w-label').textContent, /Requests.*1 pending/);
  assert.deepEqual([...el.querySelectorAll('.w-section')].map((h) => h.textContent), ['Today', 'Tomorrow']);
  const a = el.querySelector('a.w-item');
  assert.equal(a.href, 'https://seerr.example/movie/1');
  assert.equal(a.querySelector('.w-item-label').textContent, '<b>Film</b>');
  assert.equal(el.querySelector('b'), null);
  assert.equal(el.querySelector('.w-badge').textContent, 'Pending', 'a word, not only a colour');
  assert.equal(el.querySelectorAll('ul.w-list > li:not(.w-section)').length, 3);
  const empty = doc.createElement('div');
  window.renderWidget(empty, { shape: 'list', data: { items: [], empty: 'Nothing planned.' } });
  assert.equal(empty.querySelector('.w-sub').textContent, 'Nothing planned.');
});

test('the calendar: week from Sunday, month, or agenda by choice; small sizes draw dots, never switch view', async () => {
  const { window, doc } = await boot();
  const day = (n) => { const d = new window.Date(); d.setDate(d.getDate() + n);
    return window.calDay(d); };
  const today = day(0), dow = window.calParse(today).getDay();
  const cal = { type: 'arr.calendar', shape: 'calendar', data: { label: 'Coming up', view: 'week',
    warnings: ['Lidarr: HTTP 500'], events: [
      { kind: 'tv', at: new window.Date(Date.now() + 3600e3).toISOString(), title: 'Show', sub: 'S01E01 · Pilot', done: false },
      { kind: 'movie', date: today, title: 'Film (2026)', sub: 'Digital', done: true },
      { kind: 'music', date: day(40), title: 'Far off', sub: 'Band', done: false }] } };
  const narrow = doc.createElement('div');
  window.renderWidget(narrow, cal, { key: 'cal1', size: 'M', span: [4, 4] });
  assert.equal(narrow.querySelector('.cal-agenda'), null, 'small is still a week, not an agenda');
  assert.equal(narrow.querySelectorAll('.cal-week .cal-col').length, 7);
  assert.ok(narrow.querySelector('.cal-week .cal-dot'), 'too narrow for names: dots');
  assert.match(narrow.querySelector('.cal-warn').textContent, /Lidarr/);
  // Agenda is a choice.
  narrow.querySelector('.cal-toggle [data-mode=agenda]').click();
  assert.deepEqual([...narrow.querySelectorAll('.cal-agenda .cal-t')].map((t) => t.textContent).sort(),
                   ['Show', '✓ Film (2026)'].sort(), 'the next 30 days; downloaded marked; 40 days out left off');

  const wide = doc.createElement('div');
  window.renderWidget(wide, cal, { key: 'cal2', size: 'L', span: [8, 4] });
  const cols = [...wide.querySelectorAll('.cal-week .cal-col')];
  assert.equal(cols.length, 7);
  assert.ok(cols[dow].classList.contains('cal-today'), 'the week starts on Sunday by default');
  assert.equal(cols[dow].querySelector('.cal-h').textContent, 'Today');
  assert.deepEqual([...wide.querySelectorAll('.cal-legend span')].map((s) => s.textContent),
                   ['TV', 'Films', 'Music']);

  // A week_start moves the first column.
  const mon = doc.createElement('div');
  window.renderWidget(mon, { ...cal, data: { ...cal.data, week_start: 1 } }, { key: 'cal3', size: 'L', span: [8, 4] });
  assert.ok([...mon.querySelectorAll('.cal-week .cal-col')][(dow + 6) % 7].classList.contains('cal-today'));

  // Month: remembered per widget, and a short cell draws dots, not chips.
  wide.querySelector('.cal-toggle [data-mode=month]').click();
  assert.ok(wide.querySelector('.cal-month'));
  assert.ok(wide.querySelector('.cal-cell.cal-today'));
  assert.ok(wide.querySelector('.cal-dots .cal-dot'), 'L is too short for chips in a month');
  assert.equal(JSON.parse(window.localStorage.getItem('nav.widgetui')).cal2.cal, 'month');
  const big = doc.createElement('div');
  window.renderWidget(big, cal, { key: 'cal2', size: 'XL', span: [12, 8] });
  assert.ok(big.querySelector('.cal-month .cal-chip'), 'XL has room for names');
});
test('choreboard chips: initial, then name, then icon, then chore, as width allows (or icon first, by choice)', async () => {
  const { window, doc } = await boot();
  const d = new window.Date(); d.setDate(d.getDate() + 1);
  const day = window.calDay(d);
  const today = window.calDay(new window.Date());
  const ev = { date: day, title: '🐕 Walk the dog', sub: 'Toby · 4–6 PM', initial: 'T', series: 2,
               icon: '🐕', who: 'Toby', name: 'Walk the dog', detail: '4–6 PM' };
  const parts = (colW) => {
    const box = doc.createElement('div');
    const byDay = {}; byDay[day] = [ev];
    window.calWeek(box, byDay, today, today, { w: 7 * (colW + 6), h: 300 });
    const line = box.querySelector('.cal-pline');
    return [...line.children].map((c) => c.className.split(' ')[0]);
  };
  window.CAL_RENDER = null;      // no definition: the name comes first
  assert.deepEqual(parts(30), ['cal-init']);
  assert.deepEqual(parts(50), ['cal-init', 'cal-who'], 'short of room, the name before the chore');
  assert.deepEqual(parts(90), ['cal-init', 'cal-ic', 'cal-who']);
  assert.deepEqual(parts(160), ['cal-init', 'cal-ic', 'cal-who', 'cal-t']);
  window.CAL_RENDER = { defId: '', d: { look: { first: 'chore' } } };
  assert.deepEqual(parts(50), ['cal-init', 'cal-ic'], '"show first: chore" puts the icon first');
  window.CAL_RENDER = null;
  // The initial is in the person's colour; the full story is in the label.
  const box = doc.createElement('div');
  const byDay = {}; byDay[day] = [ev];
  window.calWeek(box, byDay, today, today, { w: 7 * 36, h: 300 });
  assert.match(box.querySelector('.cal-init').style.background, /series-2/);
  assert.equal(box.querySelector('.cal-pchip').getAttribute('aria-label'), 'Toby — Walk the dog · 4–6 PM');
});

test('choreboard chips stack by height: "+N" when they do not fit, a row of initials when nothing does', async () => {
  const { window, doc } = await boot();
  const d = new window.Date(); d.setDate(d.getDate() + 1);
  const day = window.calDay(d);
  const today = window.calDay(new window.Date());
  const evs = Array.from({ length: 6 }, (_, i) => ({ date: day, title: `C${i}`, initial: 'ABCDEF'[i], series: i + 1,
    icon: '•', who: `P${i}`, name: `Chore ${i}`, detail: '' }));
  const byDay = {}; byDay[day] = evs;
  // Room for three rows: two chips and "+4".
  const box = doc.createElement('div');
  doc.body.appendChild(box);
  window.calWeek(box, byDay, today, today, { w: 7 * 200, h: 44 + 3 * 20 });
  assert.equal(box.querySelectorAll('.cal-pchip').length, 2);
  assert.equal(box.querySelector('.cal-col .cal-more').textContent, '+4');
  box.querySelector('.cal-col.cal-has').click();
  assert.equal(doc.querySelectorAll('.cal-day-pop .cal-pchip').length, 6, 'the popover has them all, in full');
  assert.equal(doc.querySelectorAll('.cal-day-pop .cal-pchip .cal-t').length, 6);
  doc.body.click();
  // No room for a single row: just initials, wrapping.
  const flat = doc.createElement('div');
  window.calWeek(flat, byDay, today, today, { w: 7 * 200, h: 50 });
  assert.equal(flat.querySelectorAll('.cal-pchip').length, 0);
  assert.equal(flat.querySelectorAll('.cal-inits .cal-init').length, window.CAL_MAX_INITIALS);
});

test('choreboard: a legend of people, and the agenda (when chosen) shows everything', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const events = [{ date: day, title: '🗑️ Bins', sub: 'Cara · skipped', initial: 'Ca', series: 3, icon: '🗑️',
                    who: 'Cara', name: 'Bins', detail: 'skipped', struck: true }];
  const wide = doc.createElement('div');
  window.renderWidget(wide, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'Chores', view: 'week',
    events, legend: [{ label: 'Cara', series: 3 }] } }, { key: 'cbL', size: 'XL', span: [12, 8] });
  assert.deepEqual([...wide.querySelectorAll('.cal-legend span')].map((x) => x.textContent), ['Cara']);
  const narrow = doc.createElement('div');
  window.renderWidget(narrow, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'Chores', view: 'agenda',
    events } }, { key: 'cbA', size: 'M', span: [4, 4] });
  const chip = narrow.querySelector('.cal-agenda .cal-pchip');
  assert.ok(chip && chip.classList.contains('cal-struck'));
  assert.deepEqual([...chip.querySelector('.cal-pline').children].map((c) => c.textContent), ['Ca', '🗑️', 'Cara', 'Bins']);
  assert.equal(chip.querySelector('.cal-s').textContent, 'skipped');
});

test('choreboard widget: icons for what the viewer may do, sent through nav-api', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const posts = [];
  window.fetch = async (url, opts) => {
    if (opts && opts.method === 'POST') {
      posts.push([String(url), JSON.parse(opts.body)]);
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const ev = { date: day, title: '🐕 Walk the dog', initial: 'T', series: 2, icon: '🐕', who: 'Toby', name: 'Walk the dog',
               detail: '4–6 PM', key: `7:${day}:rule:1`, person_id: 2,
               can: ['done', 'covered', 'swap', 'give', 'skip', 'failed', 'failed_covered', 'skipped'], cannot: {} };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'Chores', view: 'week',
    events: [ev], actions: true, unread: 3, inbox_url: 'https://cb.example/inbox', people: [{ id: 1, name: 'Evan' }, { id: 2, name: 'Toby' }] } },
    { key: 'def42', size: 'XL', span: [12, 8] });
  const bell = el.querySelector('.cal-bell');
  assert.equal(bell.textContent, '🔔 3');
  assert.equal(bell.getAttribute('href'), 'https://cb.example/inbox');
  el.querySelector('.cal-pchip.cal-act').click();
  const sheet = doc.querySelector('.cal-sheet');
  const icons = [...sheet.querySelectorAll('.cal-icons > .cal-ib')].map((b) => [b.textContent, b.getAttribute('aria-label')]);
  assert.deepEqual(icons, [['✓', 'Mark done'], ['✓⁺', 'Someone else did it'], ['⇄', 'Swap'], ['⇄⁺', 'Give to someone'],
                           ['⏭', 'Skip this day'], ['✗', 'Missed'], ['⋯', 'More']]);
  const more = sheet.querySelector('[aria-label=More]');
  more.click();
  assert.deepEqual([...sheet.querySelectorAll('.cal-menu [role=menuitem]')].map((b) => b.textContent),
                   ['✗⁺ Missed, someone covered', '∅ Not needed']);
  sheet.querySelector('[aria-label="Mark done"]').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(posts[0], ['api/widgets/42/action', { action: 'done', params: { key: `7:${day}:rule:1` } }]);
  assert.equal(doc.querySelector('.cal-sheet'), null, 'closed after');
});

test('choreboard widget: from the day popover, the actions open inside it, under the chore', async () => {
  const { window, doc } = await boot();
  const d = new window.Date(); d.setDate(d.getDate() + 1);
  const day = window.calDay(d);
  const evs = Array.from({ length: 6 }, (_, i) => ({ date: day, title: `C${i}`, initial: 'ABCDEF'[i], series: i + 1,
    who: `P${i}`, name: `Chore ${i}`, key: `k${i}`, can: ['done'], cannot: {} }));
  const box = doc.createElement('div');
  doc.body.appendChild(box);
  window.CAL_RENDER = { defId: '9', d: { actions: true, people: [] } };
  const byDay = {}; byDay[day] = evs;
  const today = window.calDay(new window.Date());
  window.calWeek(box, byDay, today, today, { w: 7 * 200, h: 44 + 3 * 20 });
  box.querySelector('.cal-col.cal-has').click();            // the day popover
  const inPop = doc.querySelector('.cal-day-pop .cal-pchip.cal-act');
  inPop.click();
  const sheet = doc.querySelector('.cal-day-pop .cal-sheet.cal-sheet-inline');
  assert.ok(sheet, 'inside the pop-up');
  assert.equal(sheet.previousElementSibling, inPop, 'under the chore');
  assert.equal(sheet.style.left, '', 'not floating');
  doc.body.click();
  assert.equal(doc.querySelector('.cal-day-pop'), null);
});

test('choreboard widget: swap by person or by chore, then the other, then the day', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const d2 = window.calAdd(day, 3);
  const posts = [];
  window.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    posts.push(body);
    if (body.action === 'candidates') {
      return new Response(JSON.stringify({ ok: true, result: { candidates: [
        { key: 'e1', date: day, who: 'Evan', title: '🐕 Dog', window: 'by 6 PM' },
        { key: 'e2', date: d2, who: 'Evan', title: '🗑️ Bins', window: '' },
        { key: 'm1', date: d2, who: 'Mom', title: '🐕 Dog', window: '' }] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ detail: 'one of these is already in a pending swap request' }), { status: 409 });
  };
  const ev = { date: day, title: 'x', initial: 'T', series: 2, who: 'Toby', name: 'Walk the dog', key: 'mine',
               person_id: 2, can: ['propose_swap'], cannot: { done: 'opens at 4 PM' } };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'Chores', view: 'week',
    events: [ev], actions: true, people: [] } }, { key: 'def7', size: 'XL', span: [12, 8] });
  el.querySelector('.cal-pchip.cal-act').click();
  const sheet = doc.querySelector('.cal-sheet');
  assert.match(sheet.textContent, /Done: opens at 4 PM\./);
  sheet.querySelector('[aria-label="Ask to swap"]').click();
  await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0));
  // Step 1, by person: Evan (2), Mom (1).
  const picks = () => [...sheet.querySelectorAll('.cal-pick')].map((b) => b.textContent);
  assert.deepEqual(picks(), ['Evan (2)', 'Mom (1)']);
  [...sheet.querySelectorAll('.cal-pick')][0].click();
  // Step 2: Evan's chores.
  assert.deepEqual(picks(), ['🐕 Dog (1)', '🗑️ Bins (1)'].sort((x, y) => x.localeCompare(y)));
  // By chore instead: chores, then whose, then the day.
  [...sheet.querySelectorAll('.cal-seg button')].find((b) => b.textContent === 'By chore').click();
  assert.deepEqual(picks(), ['🐕 Dog (2)', '🗑️ Bins (1)'].sort((x, y) => x.localeCompare(y)));
  [...sheet.querySelectorAll('.cal-pick')].find((b) => b.textContent.startsWith('🐕')).click();
  assert.deepEqual(picks(), ['Evan (1)', 'Mom (1)']);
  [...sheet.querySelectorAll('.cal-pick')][1].click();
  assert.deepEqual([...sheet.querySelectorAll('.cal-back')].map((b) => b.textContent), ['‹ 🐕 Dog', '‹ Mom']);
  // The last step is a small calendar: one pickable day, and Agenda lists it.
  assert.equal(sheet.querySelectorAll('.cal-mini input[name=cal-swap]').length + sheet.querySelectorAll('.cal-radios input').length, 1);
  [...sheet.querySelectorAll('.cal-daypick .cal-seg button')].find((b) => b.textContent === 'Agenda').click();
  assert.equal(sheet.querySelectorAll('.cal-radios input[name=cal-swap]').length, 1);
  [...sheet.querySelectorAll('.cal-daypick .cal-seg button')].find((b) => b.textContent === 'Month').click();
  sheet.querySelector('input[type=text]').value = 'practice';
  sheet.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(posts.at(-1), { action: 'propose_swap', params: { key: 'mine', other: 'm1', note: 'practice' } });
  assert.match(doc.querySelector('.cal-sheet .cal-err').textContent, /already in a pending swap/);
  doc.body.click();
});

test('choreboard widget: a covered chore shows who did it, and says whose it was', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const ev = { date: day, title: 'x', initial: 'Ca', series: 3, who: 'Cara', name: 'Dog', key: 'k', detail: 'covered for Toby',
               covered: { for: 'Toby', missed: false }, can: ['undo'], cannot: {} };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'Chores', view: 'week',
    events: [ev], actions: true } }, { key: 'def3', size: 'XL', span: [12, 8] });
  const chip = el.querySelector('.cal-pchip');
  assert.equal(chip.querySelector('.cal-init').textContent, 'Ca');
  chip.click();
  assert.match(doc.querySelector('.cal-sheet').textContent, /Cara did it for Toby\./);
  doc.body.click();
});

test('choreboard widget: undo a swap (admin at once, a member asks), and say why not', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const posts = [];
  window.fetch = async (url, opts) => { posts.push(JSON.parse(opts.body)); return new Response('{"ok":true,"result":{}}', { status: 200 }); };
  const mk = (extra) => ({ date: day, title: 'x', initial: 'T', series: 2, who: 'Toby', name: 'Dog', key: 'k1', group: 'sw_9',
                           person_id: 2, cannot: {}, ...extra });
  const show = (ev, key) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week',
      events: [ev], actions: true } }, { key, size: 'XL', span: [12, 8] });
    el.querySelector('.cal-pchip.cal-act').click();
    return doc.querySelector('.cal-sheet');
  };
  let sheet = show(mk({ can: ['undo_swap'] }), 'def1');
  sheet.querySelector('[aria-label="Undo the swap"]').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(posts.at(-1), { action: 'undo_swap', params: { key: 'k1', group: 'sw_9' } });
  sheet = show(mk({ can: ['request_undo'] }), 'def2');
  sheet.querySelector('[aria-label="Ask to undo the swap"]').click();
  assert.ok(sheet.querySelector('label').textContent.startsWith('Why undo the swap?'));
  doc.body.click();
  sheet = show(mk({ can: [], cannot: { undo_swap: 'a later swap on Sun Oct 25 has to be undone first' } }), 'def3');
  assert.match(sheet.textContent, /Undo swap: a later swap on Sun Oct 25 has to be undone first\./);
  doc.body.click();
  sheet = show(mk({ can: ['approve_swap'], pending: { id: 4, kind: 'undo', from: 'Toby', to: 'Evan', reason: 'plans' } }), 'def4');
  assert.match(sheet.textContent, /Undo pending: Toby asked to undo this swap — plans\. Nothing changes until Evan approves\./);
  doc.body.click();
});

test('choreboard widget: an admin changing a pending day is asked to approve or decline it first', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const posts = [];
  window.fetch = async (url, opts) => { posts.push(JSON.parse(opts.body)); return new Response('{"ok":true,"result":{}}', { status: 200 }); };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week', actions: true,
    events: [{ date: day, title: 'x', initial: 'T', series: 2, who: 'Toby', name: 'Dog', key: 'k1', person_id: 2,
               can: ['skip', 'approve_swap'], cannot: {}, pending: { id: 4, kind: 'swap', from: 'Toby', to: 'Evan', reason: 'plans' } }] } },
    { key: 'def5', size: 'XL', span: [12, 8] });
  el.querySelector('.cal-pchip.cal-act').click();
  const sheet = doc.querySelector('.cal-sheet');
  sheet.querySelector('[aria-label="Skip this day"]').click();
  assert.match(sheet.textContent, /pending swap \(Toby asked Evan — plans\)\. Doing this settles it first/);
  [...sheet.querySelectorAll('.cal-settle button')].find((b) => b.textContent.startsWith('Decline')).click();
  sheet.querySelector('input[type=text]').value = 'sick';
  sheet.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(posts.at(-1), { action: 'skip', params: { key: 'k1', request: 4, pending: 'decline', note: 'sick' } });
  doc.body.click();
});

test('choreboard widget: an admin can act as someone, and every call says so', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const calls = [];
  window.fetch = async (url, opts) => {
    calls.push([String(url), opts && opts.body ? JSON.parse(opts.body) : null]);
    return new Response('{"ok":true,"result":{}}', { status: 200 });
  };
  const ev = { date: day, title: 'x', initial: 'T', series: 2, who: 'Toby', name: 'Dog', key: 'k1', person_id: 2, can: ['done'], cannot: {} };
  const draw = (extra) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week', actions: true,
      events: [ev], people: [{ id: 1, name: 'Evan' }, { id: 2, name: 'Toby' }], ...extra } }, { key: 'def6', size: 'XL', span: [12, 8] });
    return el;
  };
  assert.equal(draw({}).querySelector('.cal-as'), null, 'not an admin: no picker');
  let el = draw({ can_act_as: true });
  el.querySelector('.cal-as-pick').click();
  [...doc.querySelectorAll('.cal-as-menu [role=menuitem]')].find((b) => b.textContent === 'Toby').click();
  assert.equal(window.WIDGET_AS['6'], 2);
  assert.ok(calls.some(([u]) => u === 'api/widgets/6/data?as=2'), 'refetched as Toby');
  el = draw({ can_act_as: true, acting_as: { id: 2, name: 'Toby' } });
  assert.equal(el.querySelector('.cal-as-on').textContent, '👤 as Toby ✕');
  el.querySelector('.cal-pchip.cal-act').click();
  doc.querySelector('.cal-sheet [aria-label="Mark done"]').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.filter(([u]) => u.endsWith('/action')).at(-1)[1].as, 2);
  el.querySelector('.cal-as-on').click();
  assert.equal(window.WIDGET_AS['6'], undefined);
});

test('choreboard act-as: the controls show avatars when there are pictures', async () => {
  const { window, doc } = await boot();
  const draw = (extra) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week', actions: true,
      events: [], people: [{ id: 2, name: 'Toby', avatar: 'u/toby@x/avatar' }], ...extra } }, { key: 'def7', size: 'XL', span: [12, 8] });
    return el;
  };
  let el = draw({ can_act_as: true, me_avatar: 'u/evan@x/avatar' });
  const pick = el.querySelector('.cal-as-pick');
  assert.equal(pick.querySelector('.av img').getAttribute('src'), 'u/evan@x/avatar', 'your face on the picker');
  assert.ok(pick.querySelector('.cal-as-sw'), 'with the switch mark');
  assert.equal(pick.title, 'Act as someone else');
  el = draw({ can_act_as: true, acting_as: { id: 2, name: 'Toby', avatar: 'u/toby@x/avatar' } });
  const on = el.querySelector('.cal-as-on');
  assert.equal(on.querySelector('.av img').getAttribute('src'), 'u/toby@x/avatar', 'their face while acting');
  assert.ok(on.textContent.endsWith(' as Toby ✕'));
  el = draw({ can_act_as: true });
  assert.equal(el.querySelector('.cal-as-pick').textContent, '👤', 'no picture: the old icon');
});

test('choreboard legend: click people to show only theirs, none chosen shows everyone', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const ev = (who_id, who) => ({ date: day, title: who, initial: who[0], series: who_id, who, name: 'Dog', key: 'k' + who_id,
                                  person_id: who_id, who_id, can: [], cannot: {} });
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const draw = () => window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week',
    events: [ev(1, 'Evan'), ev(2, 'Toby'), ev(3, 'Cara')],
    legend: [{ label: 'Evan', series: 1, id: 1 }, { label: 'Toby', series: 2, id: 2 }, { label: 'Cara', series: 3, id: 3 }] } },
    { key: 'def7', size: 'XL', span: [12, 8] });
  draw();
  const chips = () => [...el.querySelectorAll('.cal-pchip')].map((c) => c.textContent).join(' ');
  const who = (n) => [...el.querySelectorAll('.cal-who')].find((b) => b.textContent === n);
  assert.match(chips(), /Evan.*Toby|Toby.*Evan/);
  who('Toby').click();
  assert.doesNotMatch(chips(), /Evan|Cara/);
  assert.match(chips(), /Toby/);
  who('Cara').click();
  assert.match(chips(), /Cara/);
  assert.equal(who('Evan').className, 'cal-who off');
  who('Toby').click(); who('Cara').click();
  assert.match(chips(), /Evan/);
  draw();
  assert.equal(el.querySelectorAll('.cal-who.on').length, 0, 'remembered per widget: none chosen');
});

test('choreboard widget: a member asks someone to take their chore', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const posts = [];
  window.fetch = async (url, opts) => { posts.push(JSON.parse(opts.body)); return new Response('{"ok":true,"result":{}}', { status: 200 }); };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week', actions: true,
    people: [{ id: 2, name: 'Toby' }, { id: 4, name: 'Mom' }],
    events: [{ date: day, title: 'x', initial: 'T', series: 2, who: 'Toby', name: 'Dog', key: 'k1', person_id: 2,
               can: ['propose_swap', 'propose_give'], cannot: {} }] } }, { key: 'def9', size: 'XL', span: [12, 8] });
  el.querySelector('.cal-pchip.cal-act').click();
  const sheet = doc.querySelector('.cal-sheet');
  sheet.querySelector('[aria-label="Ask someone to take it"]').click();
  assert.match(sheet.textContent, /asked to accept it/);
  sheet.querySelector('input[type=text]').value = 'practice';
  sheet.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(posts.at(-1), { action: 'propose_give', params: { key: 'k1', person_id: 4, done_by: 4, note: 'practice' } });
  doc.body.click();
});

test('choreboard widget: the bell is always there, and hovering it shows the latest notifications', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const draw = (extra) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week', actions: true,
      events: [{ date: day, title: 'x', initial: 'T', series: 2, who: 'Toby', name: 'Dog', key: 'k', can: [] }],
      inbox_url: 'https://cb.example/inbox', ...extra } }, { key: 'def10', size: 'XL', span: [12, 8] });
    return el;
  };
  let bell = draw({ unread: 0, notes: [] }).querySelector('.cal-bell');
  assert.equal(bell.textContent, '🔔', 'no unread: still a bell, no count');
  bell = draw({ unread: 1, notes: [
    { title: 'Toby wants to swap with you', body: 'Toby asks: you do their Dog…', at: new window.Date().toISOString(),
      read: false, url: 'https://cb.example/requests/9' },
    { title: 'Skipped: Bins', body: '', at: '2026-10-01T00:00:00Z', read: true, url: 'https://cb.example/calendar?date=2026-10-01' }] })
    .querySelector('.cal-bell');
  assert.equal(bell.textContent, '🔔 1');
  bell.dispatchEvent(new window.Event('mouseenter'));
  const pop = doc.querySelector('.cal-notes');
  assert.ok(pop, 'hover opens the summary');
  const items = [...pop.querySelectorAll('.cal-note-item')];
  assert.equal(items.length, 2);
  assert.ok(items[0].classList.contains('unread') && !items[1].classList.contains('unread'));
  assert.equal(items[0].getAttribute('href'), 'https://cb.example/requests/9');
  assert.match(pop.textContent, /Open the inbox/);
  assert.equal(draw({ unread: 0 }).querySelector('.cal-bell'), null, 'no inbox data (no act_as): no bell');
  window.calNotesClose();
});

test('choreboard swap calendar: only swappable days pick, your day is marked, views switch', async () => {
  const { window } = await boot();
  try { window.localStorage.removeItem('nav.swapView'); } catch (e) { /* fine */ }
  const box = window.calDayPicker([{ key: 'a', date: '2026-10-14', window: '' }, { key: 'b', date: '2026-10-28', window: 'by 6 PM' }],
                                  '2026-10-12');
  assert.match(box.querySelector('.cal-dp-title').textContent, /October 2026/);
  assert.equal(box.querySelectorAll('.cal-mini .cal-dp.ok').length, 2);
  assert.equal(box.querySelector('.cal-mini .cal-dp.own').textContent, '12');
  assert.equal(box.querySelector('input[name=cal-swap]:checked').value, 'a', 'the first day is picked to start');
  box.querySelectorAll('input[name=cal-swap]')[1].click();
  assert.equal(box.querySelector('input[name=cal-swap]:checked').value, 'b');
  [...box.querySelectorAll('.cal-seg button')].find((x) => x.textContent === 'Week').click();
  assert.equal(box.querySelectorAll('.cal-mini .cal-dp').length, 7);
  [...box.querySelectorAll('.cal-seg button')].find((x) => x.textContent === 'Agenda').click();
  assert.equal(box.querySelectorAll('.cal-radios input').length, 2);
  assert.equal(window.localStorage.getItem('nav.swapView'), 'list', 'remembered');
});

test('calendar strip: one week from Sunday, days with something on filled in their kind\'s colour, a key', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const sunday = window.calAdd(today, -window.calParse(today).getDay());
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'ticketmaster.venue', shape: 'calendar', data: { label: 'Barclays Center', view: 'week',
    strip: true, week_start: 0, range: [window.calAdd(sunday, -1), window.calAdd(sunday, 30)],
    legend: [{ label: 'Basketball', series: 1 }, { label: 'Concert', series: 3 }],
    events: [{ date: window.calAdd(sunday, 3), title: '7:30 PM Nets vs Knicks', sub: 'Sports', series: 1 },
             { date: window.calAdd(sunday, 3), title: '10 AM Tour', series: 3 },
             { date: window.calAdd(sunday, 4), title: 'Gone', series: 3, struck: true }] } },
    { key: 'def11', size: 'M', span: [8, 3] });
  const days = [...el.querySelectorAll('.cal-sday')];
  assert.equal(days.length, 7);
  assert.equal(days[0].querySelector('.cal-sn').textContent, String(window.calParse(sunday).getDate()), 'starts on Sunday');
  assert.equal(days.findIndex((d) => d.classList.contains('cal-today')), window.calParse(today).getDay());
  assert.equal(el.querySelectorAll('.cal-dot').length, 0, 'filled, not dotted');
  assert.ok(days[3].classList.contains('cal-on') && !days[2].classList.contains('cal-on'));
  assert.equal(days[3].style.getPropertyValue('--ev'), 'var(--series-1)');
  assert.equal(days[3].style.getPropertyValue('--ev2'), 'var(--series-3)', 'two kinds: both colours');
  assert.ok(!days[4].classList.contains('cal-on'), 'a cancelled event does not light its day');
  assert.deepEqual([...el.querySelectorAll('.cal-skey span')].map((x) => x.textContent), ['Basketball', 'Concert']);
  assert.match(days[3].getAttribute('aria-label'), /Nets vs Knicks/);
  el.querySelector('[aria-label="Next week"]').click();
  assert.equal(el.querySelector('.cal-sday .cal-sn').textContent, String(window.calParse(window.calAdd(sunday, 7)).getDate()));
  assert.ok(el.querySelector('[aria-label="Next week"]').disabled === false);
});

test('combined week: weather, a mark, rows of dots and initials; the day popover has it all', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const sunday = window.calAdd(today, -window.calParse(today).getDay());
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'This week', week_start: 0,
    units: { temp: '°F' }, weather: { [today]: { icon: 'clear', hi: 64.4, lo: 51, text: 'Clear', pop: 10 } },
    marks: [{ label: 'Barclays Center', icon: '🏟', events: [{ date: today, title: '7:30 PM Nets vs Knicks' }] }],
    rows: [{ label: 'Coming up', events: [{ date: today, title: 'Show', kind: 'tv' }, { date: today, title: 'Film', kind: 'movie' }] },
           { label: 'Chores', day_url: 'https://cb.example/calendar?date=',
             events: [{ date: today, title: '🐕 Walk the dog', initial: 'T', series: 2, who: 'Toby', name: 'Walk the dog' }] }],
    range: [window.calAdd(sunday, -7), window.calAdd(sunday, 20)] } }, { key: 'def12', size: 'L', span: [8, 4] });
  // A card a day: the day and date with the mark beside it, the weather, then the rows.
  const cards = [...el.querySelectorAll('.wk-card')];
  assert.equal(cards.length, 7);
  const t = cards[window.calParse(today).getDay()];
  assert.ok(t.classList.contains('cal-today'));
  assert.equal(t.querySelector('.wk-card-h .wk-card-mark').textContent, '🏟', 'the mark beside the date, not a row');
  assert.equal(t.querySelector('.wk-card-wx .wk-t').textContent, '64/51');
  assert.equal(t.querySelector('.wk-row').querySelectorAll('.cal-dot').length, 2, 'releases as dots');
  assert.equal(t.querySelector('.wk-cline .cal-init').textContent, 'T', 'room for it: a line per chore');
  assert.ok(t.classList.contains('wk-has-mark'), 'a day with something on at the venue stands out');
  t.dispatchEvent(new window.Event('focus'));
  const pop = doc.querySelector('.cal-day-pop');
  assert.match(pop.textContent, /Clear · 64°F \/ 51°F · 10% rain/);
  assert.match(pop.textContent, /Barclays Center/);
  assert.match(pop.textContent, /Nets vs Knicks/);
  assert.equal(pop.querySelector('.wk-pop-link').getAttribute('href'), 'https://cb.example/calendar?date=' + today);
  window.calDayClose();
  el.querySelector('[aria-label="Next week"]').click();
  assert.equal(el.querySelector('.wk-card .wk-n').textContent, String(window.calParse(window.calAdd(sunday, 7)).getDate()));
});

test('combined week: a chore in the week opens its actions there, through the widget it came from', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const calls = [];
  window.fetch = async (url, opts) => {
    calls.push([String(url), opts && opts.body ? JSON.parse(opts.body) : null]);
    return new Response('{"ok":true,"result":{}}', { status: 200 });
  };
  const chore = { date: today, title: 'Dog', initial: 'T', series: 2, who: 'Toby', name: 'Walk the dog', key: 'k1',
                  person_id: 2, can: ['done', 'give'], cannot: {}, def: 9 };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: 0,
    rows: [{ label: 'Chores', def: 9, actions: true, people: [{ id: 1, name: 'Evan' }, { id: 2, name: 'Toby' }], events: [chore] },
           { label: 'Theirs', def: 10, events: [{ ...chore, key: 'k2', def: 10, initial: 'E' }] }] } },
    { key: 'def12', size: 'L', span: [8, 4] });
  const lines = [...el.querySelectorAll('.wk-cline')];
  assert.ok(lines[0].classList.contains('cal-act'), 'a chore line is a button');
  assert.match(lines[0].title, /click for actions/);
  assert.ok(!lines[1].classList.contains('cal-act'), 'a source without actions: not a button');
  // Clicking the line opens the same sheet as the choreboard widget, at the line; no day pop-up.
  lines[0].click();
  const sheet = doc.querySelector('.cal-sheet');
  assert.ok(sheet && !sheet.classList.contains('cal-sheet-inline'), 'the sheet, floating at the chore');
  assert.equal(doc.querySelector('.cal-day-pop'), null, 'the day pop-up does not open over it');
  sheet.querySelector('[aria-label="Give to someone"]').click();
  assert.deepEqual([...sheet.querySelectorAll('select option')].map((o) => o.textContent), ['Evan'],
                   'the people come from the source');
  doc.body.click();
  lines[0].click();
  doc.querySelector('.cal-sheet [aria-label="Mark done"]').click();
  await new Promise((r) => setTimeout(r, 0));
  const act = calls.find(([u]) => u.endsWith('/action'));
  assert.equal(act[0], 'api/widgets/9/action', 'through the source widget, not the week');
  assert.equal(act[1].params.key, 'k1');
  assert.ok(calls.some(([u]) => u.includes('widgets/12/data')), 'the week redraws too');
  assert.equal(doc.querySelector('.cal-sheet'), null, 'done: the sheet closes');
});

test('combined week: an admin acts as someone in its chore source; the sheet acts as them through the source', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const calls = [];
  window.fetch = async (url, opts) => {
    calls.push([String(url), opts && opts.body ? JSON.parse(opts.body) : null]);
    return new Response('{"ok":true,"result":{}}', { status: 200 });
  };
  const people = [{ id: 1, name: 'Evan' }, { id: 2, name: 'Toby' }];
  const chore = { date: today, title: 'Dog', initial: 'T', series: 2, who: 'Toby', name: 'Walk the dog', key: 'k1',
                  person_id: 2, can: ['done'], cannot: {}, def: 9 };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const draw = (row, extra = []) => {
    el.innerHTML = '';
    window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: 0,
      rows: [{ label: 'Chores', def: 9, actions: true, people, events: [chore], ...row }, ...extra] } },
      { key: 'def12', size: 'L', span: [8, 4] });
  };
  // Not an admin there (or the key lacks act_as): no control, and nothing breaks.
  draw({ can_act_as: false, acting_as: null });
  assert.equal(el.querySelector('.cal-as'), null);
  draw({ can_act_as: true, acting_as: null });
  el.querySelector('.cal-as-pick').click();
  [...doc.querySelectorAll('.cal-as-menu [role=menuitem]')].find((b) => b.textContent === 'Toby').click();
  assert.equal(window.WIDGET_AS['12'], '9:2', 'the week remembers which source and who');
  assert.equal(window.WIDGET_AS['9'], undefined, 'the source widget itself is untouched');
  assert.ok(calls.some(([u]) => u === 'api/widgets/12/data?as=9%3A2'), 'the week refetched as Toby in source 9');
  draw({ can_act_as: true, acting_as: { id: 2, name: 'Toby' } });
  assert.equal(el.querySelector('.cal-as-on').textContent, '👤 as Toby ✕');
  el.querySelector('.wk-cline.cal-act').click();
  doc.querySelector('.cal-sheet [aria-label="Mark done"]').click();
  await new Promise((r) => setTimeout(r, 0));
  const act = calls.filter(([u]) => u.endsWith('/action')).at(-1);
  assert.equal(act[0], 'api/widgets/9/action', 'through the source widget');
  assert.equal(act[1].as, 2, 'as the person the week was fetched as');
  el.querySelector('.cal-as-on').click();
  assert.equal(window.WIDGET_AS['12'], undefined, 'stop: back to yourself');
  // Two sources that allow it: one control each, named; acting in one shows only its chip.
  draw({ can_act_as: true }, [{ label: 'Garden', def: 10, actions: true, can_act_as: true, people, events: [] }]);
  assert.deepEqual([...el.querySelectorAll('.cal-as-pick')].map((b) => b.title),
                   ['Act as someone else in Chores', 'Act as someone else in Garden']);
  window.WIDGET_AS['12'] = '10:2';
  draw({ can_act_as: true }, [{ label: 'Garden', def: 10, actions: true, can_act_as: true, people, events: [],
                                acting_as: { id: 2, name: 'Toby' } }]);
  assert.equal(el.querySelectorAll('.cal-as > *').length, 1);
  // Asked as someone but the week came back as yourself (refused): the page forgets it.
  draw({ can_act_as: true });
  assert.equal(window.WIDGET_AS['12'], undefined);
  doc.body.click();
});

test('a second click on the same chore closes its floating actions, in the week and the choreboard widget', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  window.fetch = async () => new Response('{"ok":true,"result":{}}', { status: 200 });
  const chore = (key, who, def) => ({ date: today, title: 'Dog', initial: who[0], series: 2, who, name: 'Walk ' + key,
                                      key, person_id: 2, can: ['done'], cannot: {}, def });
  const people = [{ id: 1, name: 'Evan' }, { id: 2, name: 'Toby' }];
  const wk = doc.createElement('div');
  doc.body.appendChild(wk);
  window.renderWidget(wk, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: 0,
    rows: [{ label: 'Chores', def: 9, actions: true, people, events: [chore('k1', 'Toby', 9), chore('k2', 'Evan', 9)] }] } },
    { key: 'def12', size: 'L', span: [8, 4] });
  const cb = doc.createElement('div');
  doc.body.appendChild(cb);
  window.renderWidget(cb, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week', actions: true,
    events: [chore('k3', 'Toby')], people } }, { key: 'def6', size: 'XL', span: [12, 8] });
  for (const [a, b] of [wk.querySelectorAll('.wk-cline.cal-act'), [cb.querySelector('.cal-pchip.cal-act')]]) {
    a.click();
    assert.equal(doc.querySelectorAll('.cal-sheet').length, 1, 'opens');
    a.click();
    assert.equal(doc.querySelector('.cal-sheet'), null, 'the same chore again: closed');
    a.click();
    assert.ok(doc.querySelector('.cal-sheet'), 'and opens again');
    if (b) {
      b.click();
      assert.equal(doc.querySelectorAll('.cal-sheet').length, 1);
      assert.match(doc.querySelector('.cal-sheet-h').textContent, /Walk k2/, 'another chore switches to its own');
    }
    doc.body.click();
  }
});

test('combined week: a chore in the day pop-up acts inside it, and the pop-up comes back with the new state', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const calls = [];
  window.fetch = async (url, opts) => {
    calls.push([String(url), opts && opts.body ? JSON.parse(opts.body) : null]);
    return new Response('{"ok":true,"result":{}}', { status: 200 });
  };
  const chore = { date: today, title: 'Dog', initial: 'T', series: 2, who: 'Toby', name: 'Walk the dog', key: 'k1',
                  person_id: 2, can: ['done'], cannot: {}, def: 9 };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const draw = (c) => window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: 0,
    rows: [{ label: 'Chores', def: 9, actions: true, people: [], events: [c] }] } },
    { key: 'def12', size: 'L', span: [8, 4] });
  draw(chore);
  // Clicking the day (not a chore) opens it pinned.
  el.querySelector('.wk-card.cal-today .wk-card-h').click();
  let pop = doc.querySelector('.cal-day-pop');
  assert.ok(pop && pop.classList.contains('cal-pinned'), 'pinned');
  const chip = pop.querySelector('.cal-pchip.cal-act');
  chip.click();
  const sheet = pop.querySelector('.cal-sheet.cal-sheet-inline');
  assert.ok(sheet, 'the actions are inside the pop-up');
  assert.equal(sheet.previousElementSibling.dataset.key, 'k1', 'under their chore');
  pop.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: doc.body }));
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(doc.querySelector('.cal-day-pop'), 'a pinned pop-up stays when the pointer leaves');
  chip.click();
  assert.equal(pop.querySelector('.cal-sheet'), null, 'the chip again folds them away');
  chip.click();
  pop.querySelector('.cal-sheet [aria-label="Mark done"]').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.find(([u]) => u.endsWith('/action'))[0], 'api/widgets/9/action');
  // The page redraws the week from its new data: the day's pop-up is back, pinned, with the chore done.
  el.innerHTML = '';
  draw({ ...chore, done: true, can: ['undo'] });
  await new Promise((r) => setTimeout(r, 0));
  pop = doc.querySelector('.cal-day-pop');
  assert.ok(pop && pop.classList.contains('cal-pinned'), 'back, pinned');
  assert.ok(pop.querySelector('.cal-pchip.cal-done'), 'showing it done');
  // Only once: the next redraw leaves it alone.
  doc.body.click();
  el.innerHTML = '';
  draw(chore);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(doc.querySelector('.cal-day-pop'), null);
});

test('combined week: an admin adds a chore from a day, existing or new; others see no add', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const calls = [];
  window.fetch = async (url, opts) => {
    calls.push([String(url), opts && opts.body ? JSON.parse(opts.body) : null]);
    return new Response('{"ok":true,"result":{}}', { status: 200 });
  };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const draw = (row) => window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: 0,
    rows: [{ label: 'Chores', def: 9, actions: true, people: [{ id: 2, name: 'Toby' }], events: [], ...row }] } },
    { key: 'def12', size: 'L', span: [8, 4] });
  draw({});
  el.querySelector('.wk-card.cal-today .wk-card-h').click();
  assert.equal(doc.querySelector('.cal-day-pop .wk-add'), null, 'not an admin: no add');
  doc.body.click();
  el.innerHTML = '';
  draw({ can_add: true, chores: [{ id: 3, title: 'Dishes', icon: '🍽' }] });
  el.querySelector('.wk-card.cal-today .wk-card-h').click();
  const pop = doc.querySelector('.cal-day-pop');
  assert.ok(![...pop.querySelectorAll('.w-sub')].some((x) => x.textContent === 'Nothing on.'), 'not "nothing on" when you can add');
  pop.querySelector('.wk-add').click();
  const form = pop.querySelector('.wk-add-form');
  assert.ok(form, 'the form opens in the pop-up');
  const [chore, title] = [form.querySelector('select'), form.querySelector('input[type=text]')];
  assert.ok(title.parentNode.hidden, 'a new chore\'s name only when asked for');
  const sels = form.querySelectorAll('select');
  sels[1].value = '2';
  sels[2].value = 'weekly';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  let [url, body] = calls.find(([u]) => u.endsWith('/action'));
  assert.equal(url, 'api/widgets/9/action');
  assert.deepEqual(body.params, { date: today, repeat: 'weekly', person_id: 2, chore_id: 3 });
  assert.equal(body.action, 'add');
  // A new chore, for anyone, that day only.
  calls.length = 0;
  doc.body.click();
  el.innerHTML = '';
  draw({ can_add: true, chores: [] });
  el.querySelector('.wk-card.cal-today .wk-card-h').click();
  doc.querySelector('.cal-day-pop .wk-add').click();
  const f2 = doc.querySelector('.wk-add-form');
  assert.equal(f2.querySelector('select').value, 'new', 'no chores yet: a new one');
  const [t2, i2] = f2.querySelectorAll('input[type=text]');
  f2.dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(calls.length, 0, 'not without a name');
  t2.value = 'Bins'; i2.value = '🗑';
  f2.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  [url, body] = calls.find(([u]) => u.endsWith('/action'));
  assert.deepEqual(body.params, { date: today, repeat: 'once', person_id: null, title: 'Bins', icon: '🗑' });
});

test('combined week: a hover pop-up opens beside its day and waits for the pointer to cross to it', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: 0,
    rows: [{ label: 'Chores', def: 9, actions: true, people: [], events: [{ date: today, title: 'Dog', initial: 'T', series: 2,
      who: 'Toby', name: 'Walk the dog', key: 'k1', person_id: 2, can: ['done'], cannot: {}, def: 9 }] }] } },
    { key: 'def12', size: 'L', span: [8, 4] });
  const card = el.querySelector('.wk-card.cal-today');
  assert.equal(card.dataset.peek, 'beside');
  card.dispatchEvent(new window.Event('focus'));
  const pop = doc.querySelector('.cal-day-pop');
  card.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: doc.body }));
  assert.ok(doc.querySelector('.cal-day-pop'), 'still there while the pointer crosses the gap');
  pop.dispatchEvent(new window.MouseEvent('mouseenter'));
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(doc.querySelector('.cal-day-pop'), 'the pointer reached it: it stays');
  pop.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: doc.body }));
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(doc.querySelector('.cal-day-pop'), null, 'left both: it closes');
});

test('a day pop-up opened by hover pins when a chore in it is clicked; a click outside closes it', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  window.fetch = async () => new Response('{"ok":true,"result":{}}', { status: 200 });
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: 0,
    rows: [{ label: 'Chores', def: 9, actions: true, people: [], events: [{ date: today, title: 'Dog', initial: 'T', series: 2,
      who: 'Toby', name: 'Walk the dog', key: 'k1', person_id: 2, can: ['done'], cannot: {}, def: 9 }] }] } },
    { key: 'def12', size: 'L', span: [8, 4] });
  el.querySelector('.wk-card.cal-today').dispatchEvent(new window.Event('focus'));
  const pop = doc.querySelector('.cal-day-pop');
  assert.ok(!pop.classList.contains('cal-pinned'), 'hover or focus: not pinned');
  pop.querySelector('.cal-pchip.cal-act').click();
  assert.ok(pop.classList.contains('cal-pinned'), 'a chore clicked: pinned');
  assert.ok(pop.querySelector('.cal-sheet-inline'));
  doc.body.click();
  assert.equal(doc.querySelector('.cal-day-pop'), null, 'a click outside closes it');
});

test('choreboard widget without actions: chips are not buttons', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const el = doc.createElement('div');
  window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'Chores', view: 'week',
    events: [{ date: day, title: 'x', initial: 'T', series: 2, who: 'T', name: 'n', key: 'k', can: ['done'] }], actions: false } },
    { key: 'def8', size: 'XL', span: [12, 8] });
  assert.equal(el.querySelector('.cal-act'), null);
  assert.equal(el.querySelector('.cal-bell'), null, 'no unread, no bell');
});

test('too small to read: one dot per kind, names in the day popover', async () => {
  const { window, doc } = await boot();
  const d = new window.Date(); d.setDate(d.getDate() + 1);
  const day = window.calDay(d);
  const events = [{ kind: 'tv', date: day, title: 'A', sub: 'S1', done: false },
                  { kind: 'tv', date: day, title: 'B', sub: 'S2', done: false },
                  { kind: 'movie', date: day, title: 'C', sub: 'Digital', done: false }];
  const cal = { type: 'arr.calendar', shape: 'calendar', data: { label: 'Coming up', view: 'week', events } };
  // A week whose columns are under CAL_CHIP_MIN_W: room for dots, not titles.
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const room = { w: 7 * (window.CAL_CHIP_MIN_W - 4), h: 200 };
  const box = doc.createElement('div');
  const byDay = {}; byDay[day] = events;
  window.calWeek(box, byDay, window.calDay(new window.Date()), window.calDay(new window.Date()), room);
  assert.equal(box.querySelectorAll('.cal-chip').length, 0, 'no unreadable slivers');
  const col = box.querySelector('.cal-col.cal-has');
  assert.equal(col.querySelectorAll('.cal-dot').length, 2, 'one dot per kind, not per release');
  el.appendChild(box);
  col.click();
  assert.deepEqual([...doc.querySelectorAll('.cal-day-pop .cal-t')].map((t) => t.textContent), ['A', 'B', 'C']);
  doc.body.click();
  // Wide enough: chips as before.
  const wide = doc.createElement('div');
  window.calWeek(wide, byDay, window.calDay(new window.Date()), window.calDay(new window.Date()), { w: 900, h: 300 });
  assert.equal(wide.querySelectorAll('.cal-chip').length, 3);
});

test('a month day opens enlarged, with everything the cell could not fit', async () => {
  const { window, doc } = await boot();
  const d = new window.Date(); d.setDate(15);
  const day = window.calDay(d);
  const events = ['A', 'B', 'C', 'D', 'E'].map((t) => ({ kind: 'tv', date: day, title: t, sub: 'S01E0' + t.length, done: false }));
  const cal = { type: 'arr.calendar', shape: 'calendar', data: { label: 'Coming up', view: 'month', events } };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, cal, { key: 'calpop', size: 'L', span: [8, 4] });
  const cell = el.querySelector('.cal-cell.cal-has');
  assert.ok(cell, 'a day with events is marked');
  assert.equal(cell.getAttribute('title'), null, 'no native tooltip under the popover');
  cell.click();
  const pop = doc.querySelector('.cal-day-pop');
  assert.ok(pop, 'a tap opens it');
  assert.deepEqual([...pop.querySelectorAll('.cal-t')].map((t) => t.textContent), ['A', 'B', 'C', 'D', 'E']);
  assert.equal(pop.querySelectorAll('.cal-s').length, 5, 'with subs');
  cell.click();
  assert.equal(doc.querySelector('.cal-day-pop'), null, 'a second tap closes it');
  cell.click();
  doc.body.click();
  assert.equal(doc.querySelector('.cal-day-pop'), null, 'a tap elsewhere closes it');
});

test('a signed-out session says so, instead of blaming nav-api', async () => {
  // Pomerium redirects an expired session's api/ calls to authenticate; with
  // redirect:'manual' that arrives as an opaque response, not a network error.
  let expired = false;
  const { window, doc, seen } = await boot(APPS, null, null, (w) => {
    Object.defineProperty(w, 'fetch', {
      configurable: true,
      get() { return this._f; },
      set(f) {
        // The harness installs its stub first; the page wraps whatever is there.
        this._f = this._f ? f : (url, o) => expired && String(url).startsWith('api/')
          ? Promise.resolve({ type: 'opaqueredirect', status: 0, ok: false, json: () => Promise.reject(new Error('opaque')) })
          : f(url, o);
      }
    });
  });
  assert.equal(doc.getElementById('signedout').hidden, true, 'signed in: no banner');
  assert.equal(seen.find((r) => r.url.startsWith('api/apps')).url.startsWith('api/apps'), true);
  expired = true;
  let err = null;
  await window.fetch('api/apps').catch((e) => { err = e; });
  assert.ok(err && err.signedOut, 'the redirect is a sign-out, not an outage');
  assert.equal(window.apiFailure(err), 'Signed out — reload to sign in again');
  assert.equal(doc.getElementById('signedout').hidden, false, 'and the banner offers a reload');
  assert.match(window.apiFailure(new Error('Failed to fetch')), /^Could not reach nav-api/);
});

test('the calendar steps a week or a month, only as far as its range', async () => {
  const { window, doc } = await boot();
  const day = (n) => { const d = new window.Date(); d.setDate(d.getDate() + n); return window.calDay(d); };
  // The range is whole months -- the start of last month to the end of next --
  // so "two months on is past it" holds on any date. A fixed +-69 days reached
  // into the month after next whenever today was late in a month (2026-10-24).
  const now = new window.Date();
  const range = [window.calDay(new window.Date(now.getFullYear(), now.getMonth() - 1, 1)),
                 window.calDay(new window.Date(now.getFullYear(), now.getMonth() + 2, 0))];
  // Next week's Monday, not today + 8: on a Saturday that is two weeks on (2026-11-14).
  const sunday = window.calWeekOf(day(0));
  const cal = { type: 'arr.calendar', shape: 'calendar', data: { label: 'Coming up', view: 'week',
    range, warnings: [], events: [
      { kind: 'movie', date: window.calAdd(sunday, 8), title: 'Next week', sub: 'Digital', done: false }] } };
  const el = doc.createElement('div');
  window.renderWidget(el, cal, { key: 'nav1', size: 'L', span: [8, 4] });
  const nav = () => [...el.querySelectorAll('.cal-nav button')];
  const first = () => el.querySelector('.cal-col .cal-h').textContent;
  assert.equal(first(), window.calName(sunday, day(0), false), 'the week from its Sunday');
  assert.equal(nav().length, 2, 'no Today button at today');
  nav()[1].click();
  assert.equal(first(), window.calName(window.calAdd(sunday, 7), day(0), false), 'next: the week after');
  assert.ok([...el.querySelectorAll('.cal-t')].some((t) => t.textContent === 'Next week'));
  assert.equal(nav()[2].textContent, 'Today');
  nav()[2].click();
  assert.equal(first(), window.calName(sunday, day(0), false), 'Today goes back');

  // Month: one back and one on are always covered; two on never are.
  el.querySelector('.cal-toggle [data-mode=month]').click();
  nav()[1].click();
  assert.equal(nav()[1].disabled, true, 'the month after next is past the range');
  assert.equal(nav()[0].disabled, false);
  const t = new window.Date(), nm = new window.Date(t.getFullYear(), t.getMonth() + 1, 1);
  assert.equal(el.querySelector('.cal-month-name').textContent,
    nm.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }));
  // Today can still be on the grid: next month's first row starts on the Sunday on
  // or before the 1st, which is today when today is that Sunday (2026-11-29). It is
  // never one of next month's own days.
  const todayCell = el.querySelector('.cal-today');
  assert.ok(!todayCell || todayCell.classList.contains('cal-out'), 'today is not one of next month\'s days');

  // An agenda (chosen, never forced by size) marks itself.
  const narrow = doc.createElement('div');
  window.renderWidget(narrow, cal, { key: 'nav2', size: 'M', span: [4, 4] });
  assert.equal(narrow.classList.contains('cal-is-agenda'), false);
  narrow.querySelector('.cal-toggle [data-mode=agenda]').click();
  assert.ok(narrow.classList.contains('cal-is-agenda'));
});

test('connections: keys are write-only, and Save sends only what changed', async () => {
  const CONNS = { can_store: true, connections: [
    { slug: 'sonarr', label: 'Sonarr', url: 'http://sonarr:8989', public_url: 'https://sonarr.x',
      url_set: false, public_set: false, default_url: 'http://sonarr:8989', key: 'stored', hint: '…abcd' },
    { slug: 'mealie', label: 'Mealie', url: 'http://mealie:9000', public_url: 'https://mealie.x',
      url_set: false, public_set: false, default_url: 'http://mealie:9000', key: 'none', hint: null }] };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u.startsWith('api/admin/connections') && !u.endsWith('/test') ? CONNS :
    u.endsWith('/test') ? { ok: false, detail: 'HTTP 401: the key was refused' } : null);
  await enterAdmin(window, doc);
  openConn(doc, 'integrations');
  await settle(window, () => doc.querySelectorAll('fieldset.conn').length === 2, 'connections');
  const [son, mea] = doc.querySelectorAll('fieldset.conn');
  assert.equal(son.querySelector('.conn-state').textContent, '\u2713 Key stored …abcd');
  const keyBox = son.querySelector('input[type=password]');
  assert.equal(keyBox.value, '', 'a stored key is never put back in the page');
  assert.equal(mea.querySelector('.conn-state').textContent, 'No key');

  mea.querySelector('input[type=password]').value = 'tok123';
  mea.querySelectorAll('input')[0].value = 'http://elsewhere:9000';
  [...son.querySelectorAll('button')].find((b) => b.textContent === 'Remove key').click();
  doc.getElementById('adminpage-save').click();
  await settle(window, () => seen.filter((r) => r.method === 'PUT').length === 2, 'two PUTs');
  const puts = seen.filter((r) => r.method === 'PUT');
  assert.deepEqual(puts.map((r) => [r.url, JSON.parse(r.body)]), [
    ['api/admin/connections/sonarr', { key: '' }],
    ['api/admin/connections/mealie', { url: 'http://elsewhere:9000', key: 'tok123' }]]);

  [...[...doc.querySelectorAll('fieldset.conn')][0].querySelectorAll('button')].find((b) => b.textContent === 'Test').click();
  await settle(window, () => /refused/.test(doc.querySelector('.conn-test').textContent), 'test result');
  assert.ok(doc.querySelector('.conn-test').classList.contains('conn-bad'));
});

test('connections: a custom one is added for remote widgets, and can be deleted', async () => {
  const CONNS = { can_store: true, connections: [
    { slug: 'printer', label: 'Printer', custom: true, auth: 'header:X-Token', url: 'https://ink.lan/api',
      public_url: 'https://ink.lan/api', url_set: true, public_set: false, default_url: '', key: 'none' }] };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u.startsWith('api/admin/connections') ? CONNS : null, (w) => { w.confirm = () => true; });
  await enterAdmin(window, doc);
  openConn(doc, 'integrations');
  await settle(window, () => doc.querySelector('fieldset.conn legend'), 'connections');
  assert.equal(doc.querySelector('fieldset.conn legend').textContent, 'Printer (printer)');
  doc.querySelector('.conn-item[data-slug="_new"]').click();
  const form = doc.querySelector('fieldset.conn-add');
  assert.equal(form.hidden, false, 'the sidebar\'s Add item shows the form');
  assert.equal(doc.querySelector('fieldset.conn').hidden, true, 'in place of the connection');
  assert.equal(new window.URL(window.location.href).searchParams.get('conn'), '_new');
  const inputs = form.querySelectorAll('input');
  inputs[0].value = 'nas'; inputs[2].value = 'https://nas.lan'; inputs[4].value = 'k1';
  doc.getElementById('conn-add-btn').click();
  await settle(window, () => seen.some((r) => r.method === 'POST' && r.url === 'api/admin/connections'), 'POST');
  assert.deepEqual(JSON.parse(seen.find((r) => r.method === 'POST').body),
                   { slug: 'nas', url: 'https://nas.lan', auth: 'bearer', key: 'k1' });
  await settle(window, () => doc.querySelector('fieldset.conn'), 'reloaded');
  [...doc.querySelectorAll('fieldset.conn button')].find((b) => b.textContent === 'Delete connection').click();
  await settle(window, () => seen.some((r) => r.method === 'DELETE'), 'DELETE');
  assert.equal(seen.find((r) => r.method === 'DELETE').url, 'api/admin/connections/printer');
});

test('a list item links only to http(s): remote JSON is not trusted', async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('div');
  window.renderWidget(el, { shape: 'list', data: { items: [
    { label: 'bad', url: 'javascript:alert(1)' }, { label: 'good', url: 'https://x.example/' }] } });
  assert.deepEqual([...el.querySelectorAll('a')].map((a) => a.textContent), ['good']);
});

test('a refused preview shows a message instead of a stale chart', async () => {
  const { window, doc } = await boot(APPS,
    (u) => u.startsWith('api/widgets/preview') ? { status: 403 } : null,
    (u) => u.startsWith('api/widgets/types') ? TYPES : null);
  window.widgetDesigner(null);
  await settle(window, () => doc.querySelectorAll('#wd-type option').length === 2, 'types');
  doc.querySelector('[data-field=query]').value = 'up';
  doc.getElementById('wd-preview-btn').click();
  await settle(window, () => /403/.test(doc.getElementById('editor-note').textContent), 'error note');
  assert.equal(doc.querySelector('#wd-preview .widget'), null);
});

// --- saved and placed widgets --------------------------------------------------

const SAVED = {
  defs: [
    { id: 1, type: 'vm.stat', title: 'NAS used', shape: 'stat', missing: false,
      config: { query: 'max(nas_used_pct)', format: 'percent', warn: 80 } },
    { id: 2, type: 'vm.timeseries', title: 'CPU', shape: 'timeseries', missing: false,
      config: { query: 'node_cpu_pct' } }
  ],
  placements: [
    { id: 10, def_id: 1, category: 'Media', ord: 0, size: null },
    { id: 11, def_id: 1, category: 'Monitoring', ord: 0, size: null },
    { id: 12, def_id: 2, category: 'Monitoring', ord: 1, size: null }
  ]
};

const widgetRoutes = (u) =>
  u === 'api/widgets' ? SAVED :
  u === 'api/widgets/types' ? TYPES :
  u.startsWith('api/widgets/1/data') ? STAT :
  u.startsWith('api/widgets/2/data') ? SERIES(2) :
  u.startsWith('api/widgets/preview') ? STAT : null;

const headings = (doc) => [...doc.querySelectorAll('h2.cat')].map((h) => h.textContent.replace('▾', ''));

test('placed widgets lead their group, and a widgets-only group still renders', async () => {
  const { window, doc, seen } = await boot(APPS, null, widgetRoutes);
  await settle(window, () => doc.querySelectorAll('.widget-cell .w-value').length === 2, 'stat data');
  assert.deepEqual(headings(doc), ['Media', 'Monitoring']);
  // In Media, the widget comes first in the group's one shared grid.
  const media = doc.querySelectorAll('h2.cat')[0];
  const g = media.nextElementSibling;
  assert.ok(g.classList.contains('ugrid'));
  assert.deepEqual([...g.children].map((c) => c.dataset.key), ['w:10', 'app:books', 'app:sonarr']);
  // One definition placed twice is ONE fetch, drawn in both places.
  assert.equal(seen.filter((x) => x.url.startsWith('api/widgets/1/data')).length, 1);
  await settle(window, () => doc.querySelector('.widget-cell[data-def="2"] path.w-line'), 'chart');
  assert.equal(doc.querySelectorAll('.widget-cell .w-remove').length, 0, 'no admin controls outside admin mode');
});

test('a slow widget list does not hold up the tiles: they draw first, the widgets join', async () => {
  // The widget list answers 400ms late; everything else at once.
  const slow = (w) => {
    // The harness's stub is set first; the page then wraps whatever fetch is (core.js).
    let inner, outer;
    const slowed = (u, o) => (String(u) === 'api/widgets'
      ? new Promise((ok) => w.setTimeout(() => ok(inner(u, o)), 400)) : inner(u, o));
    Object.defineProperty(w, 'fetch', {
      configurable: true,
      set(f) { if (inner) { outer = f; } else { inner = f; } },
      get() { return outer || slowed; }
    });
  };
  const { window, doc } = await boot(APPS, null, widgetRoutes, slow);
  assert.ok(doc.querySelectorAll('a.app').length > 0, 'tiles are up');
  assert.equal(doc.querySelector('.widget-cell'), null, 'widgets not yet');
  await settle(window, () => doc.querySelectorAll('.widget-cell').length === 3, 'widgets joined', 1000);
  assert.ok(doc.querySelectorAll('a.app').length > 0, 'tiles still there');
});

test('widgets step aside for a search and fold away with a collapsed group', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes);
  await settle(window, () => doc.querySelector('.widget-cell'), 'widgets');
  const search = doc.getElementById('search');
  search.value = 'son';
  search.dispatchEvent(new window.Event('input'));
  await settle(window, () => !doc.querySelector('.widget-cell'), 'widgets hidden while searching');
  assert.deepEqual(headings(doc), ['Media'], 'a widgets-only group is not a search match');
  search.value = '';
  search.dispatchEvent(new window.Event('input'));
  await settle(window, () => doc.querySelector('.widget-cell'), 'widgets back');
  click(doc.querySelectorAll('h2.cat')[0]);
  await settle(window, () => !doc.querySelector('.widget-cell[data-placement="10"]'), 'Media folded');
  assert.ok(doc.querySelector('.widget-cell[data-placement="11"]'), 'Monitoring still open');
});

test('a hidden widget is off the page; an above-the-fold one survives its group collapsing', async () => {
  const saved = JSON.parse(JSON.stringify(SAVED));
  saved.placements[0].above_fold = true;           // Media's stat stays when Media folds
  saved.placements[2].hidden = true;               // Monitoring's chart is hidden
  const routes = (u) => (u === 'api/widgets' ? saved : widgetRoutes(u));
  const { window, doc } = await boot(APPS, null, routes);
  await settle(window, () => doc.querySelector('.widget-cell[data-placement="10"]'), 'widgets');
  assert.equal(doc.querySelector('.widget-cell[data-placement="12"]'), null, 'hidden: not drawn');
  click(doc.querySelectorAll('h2.cat')[0]);
  await settle(window, () => doc.querySelector('h2.cat.closed'), 'Media folded');
  assert.ok(doc.querySelector('.widget-cell[data-placement="10"]'), 'above the fold: still shown');
  assert.equal(doc.querySelector('h2.cat .count').textContent, '1 of 3', 'counted with the tiles');
});

test('a group holding only widgets is in the rail, counted', async () => {
  const saved = JSON.parse(JSON.stringify(SAVED));
  saved.placements.push({ id: 13, def_id: 2, category: 'Charts only', ord: 0, size: null });
  const routes = (u) => (u === 'api/widgets' ? saved : widgetRoutes(u));
  const { window, doc } = await boot(APPS, null, routes);
  await enterAdmin(window, doc);
  await settle(window, () => [...doc.querySelectorAll('#group-list li')].some((li) => li.textContent.includes('Charts only')),
               'the widget-only group in the rail');
  const li = [...doc.querySelectorAll('#group-list li')].find((x) => x.textContent.includes('Charts only'));
  assert.equal(li.querySelector('.count').textContent, '1');
});

test('while impersonating, widgets show their layout but never the data', async () => {
  const { window, doc, seen } = await boot(APPS, null, widgetRoutes);
  await settle(window, () => doc.querySelector('.widget-cell'), 'widgets');
  const before = seen.filter((x) => /api\/widgets\/\d+\/data/.test(x.url)).length;
  // Re-render as if the server answered for someone else.
  const { window: w2, doc: d2, seen: s2 } = await boot(
    { ...APPS, impersonating: { kind: 'user', subject: 'mom@example.com', user: 'mom@example.com',
                                groups: [], undetermined: [], added: [] } },
    null, widgetRoutes);
  await settle(w2, () => d2.querySelector('.widget-cell'), 'widgets');
  assert.equal(s2.filter((x) => /api\/widgets\/\d+\/data/.test(x.url)).length, 0);
  assert.match(d2.querySelector('.widget-cell .w-sub').textContent, /not shown while viewing as someone else/);
  assert.ok(before > 0);
});

test('tabs: a widget-only group gets a tab, and widgets sit above its tiles', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes,
    (w) => w.localStorage.setItem('nav.view', JSON.stringify({ group: 'tabs' })));
  await settle(window, () => doc.querySelectorAll('.tabs button').length === 2, 'tabs');
  const tabs = [...doc.querySelectorAll('.tabs button')].map((b) => b.firstChild.textContent);
  assert.deepEqual(tabs, ['Media', 'Monitoring']);
  const g = doc.querySelector('.tabs').nextElementSibling;
  assert.ok(g.classList.contains('ugrid'));
  assert.equal(g.firstElementChild.dataset.key, 'w:10', 'the widget leads the tab');
});

test('the widget palette: one list, the type as a tag, no filter on a packed layout', async () => {
  const { window, doc, seen } = await boot(APPS, null, widgetRoutes);
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelectorAll('#widget-lib .wl-list li').length === 2, 'library');
  assert.equal(doc.querySelectorAll('#widget-lib .wl-chip').length, 0, 'packed: only widgets to place, nothing to filter');
  assert.deepEqual([...doc.querySelectorAll('#widget-lib .wl-tag')].map((x) => x.textContent).sort(),
                   ['Metric chart', 'Metric value']);
  // The palette opens from the bar's widgets icon.
  assert.ok(doc.getElementById('widget-palette').hidden);
  click(doc.getElementById('admin-widgets-btn'));
  assert.equal(doc.getElementById('widget-palette').hidden, false);
  assert.equal(doc.getElementById('admin-widgets-btn').getAttribute('aria-expanded'), 'true');
  // Adding is by dragging (tested separately); no select clutters the list.
  assert.equal(doc.querySelector('#widget-lib select'), null);
  const nas = [...doc.querySelectorAll('#widget-lib li')].find((li) => li.querySelector('.wl-name').textContent === 'NAS used');
  assert.equal(nas.querySelector('.wl-where').textContent, 'in 2 groups');

  // On the admin page a placed widget can be edited: the library's own.
  assert.ok(doc.querySelector('.widget-cell[data-placement="10"] .w-edit'), 'admin mode: ✎ on each placed widget');
  // Remove from a group is per placement, from the widget itself.
  const x = doc.querySelector('.widget-cell[data-placement="10"] .w-remove');
  assert.ok(x, 'admin mode puts a remove control on each placed widget');
  click(x);
  await settle(window, () => seen.some((s) => s.url === 'api/layouts/1/placements/10'), 'DELETE');
  assert.equal(seen.find((s) => s.url === 'api/layouts/1/placements/10').method, 'DELETE');
});

test('the sidebar folds away from the bar, remembered per device', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes);
  await enterAdmin(window, doc);
  const t = doc.querySelector('#adminbar .side-toggle');
  assert.equal(t.title, 'Show or hide the sidebar', 'an icon, described on hover');
  click(t);
  assert.ok(doc.body.classList.contains('side-collapsed'));
  assert.equal(window.localStorage.getItem('nav.side'), 'collapsed');
  click(t);
  assert.ok(!doc.body.classList.contains('side-collapsed'));
});

test('"New widget" dragged onto the page designs one and places it where it was dropped', async () => {
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/admin/widgets' ? { ok: true, id: 1 } : widgetRoutes(u));
  await enterAdmin(window, doc);
  await settle(window, () => doc.getElementById('widget-new'), 'palette');
  const g = doc.querySelector('.ugrid[data-cat="Media"]');
  const target = g.querySelector('[data-key="app:sonarr"]');
  drag(window, doc.getElementById('widget-new'), target);
  await settle(window, () => doc.querySelectorAll('#wd-type option').length === 2, 'the designer opens');
  doc.querySelector('[data-field=query]').value = 'up';
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((s) => s.url === 'api/layouts/1/placements' && s.method === 'POST'),
               'placed after saving');
  assert.equal(JSON.parse(seen.find((s) => s.url === 'api/layouts/1/placements').body).category, 'Media');
});

test('saving a new widget writes a definition; editing one PUTs it, type fixed', async () => {
  const { window, doc, seen } = await boot(APPS, null, widgetRoutes,
    (w) => { w.confirm = () => true; });
  await enterAdmin(window, doc);
  window.widgetDesigner(null);
  await settle(window, () => doc.querySelectorAll('#wd-type option').length === 2, 'types');
  doc.querySelector('[data-field=query]').value = 'up';
  doc.getElementById('wd-title').value = 'Up';
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((s) => s.url === 'api/admin/widgets' && s.method === 'POST'), 'POST');
  assert.deepEqual(JSON.parse(seen.find((s) => s.url === 'api/admin/widgets').body),
                   { type: 'vm.stat', title: 'Up', config: { query: 'up', format: 'number' }, audience: [] });
  await settle(window, () => !doc.body.classList.contains('editing'), 'dialog closes');

  // Edit from the library: prefilled, type locked, previewed on open.
  click([...doc.querySelectorAll('#widget-lib .wl-name')].find((x) => x.textContent === 'NAS used'));
  await settle(window, () => doc.querySelector('[data-field=query]'), 'edit form');
  assert.equal(doc.getElementById('wd-type').disabled, true);
  assert.equal(doc.getElementById('wd-title').value, 'NAS used');
  assert.equal(doc.querySelector('[data-field=query]').value, 'max(nas_used_pct)');
  assert.equal(doc.querySelector('[data-field=warn]').value, '80');
  await settle(window, () => doc.querySelector('#wd-preview .w-value'), 'preview on open');
  doc.querySelector('[data-field=warn]').value = '85';
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((s) => s.url === 'api/admin/widgets/1' && s.method === 'PUT'), 'PUT');
  assert.equal(JSON.parse(seen.find((s) => s.url === 'api/admin/widgets/1').body).config.warn, 85);

  // Delete, from the same dialog.
  click([...doc.querySelectorAll('#widget-lib .wl-name')].find((x) => x.textContent === 'NAS used'));
  await settle(window, () => doc.getElementById('wd-delete'), 'delete button');
  click(doc.getElementById('wd-delete'));
  await settle(window, () => seen.some((s) => s.url === 'api/admin/widgets/1' && s.method === 'DELETE'), 'DELETE');
});

test('a widgets outage costs the widgets, never the tiles', async () => {
  const { window, doc } = await boot(APPS, (u) => u === 'api/widgets' ? { status: 500 } : null);
  assert.ok(doc.querySelectorAll('a.app').length > 0);
  assert.equal(doc.querySelector('.widget-row'), null);
});

// --- legend folding, per-line identifiers, the label picker -----------------------

test('the legend folds away, and a saved widget remembers it per device', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes);
  await settle(window, () => doc.querySelector('.widget-cell[data-def="2"] .w-legend'), 'chart legend');
  const cell = () => doc.querySelector('.widget-cell[data-def="2"]');
  click(cell().querySelector('.w-legend-btn'));
  assert.equal(cell().querySelector('.w-legend').hidden, true);
  assert.equal(cell().querySelector('.w-legend-btn').textContent, 'Show legend');
  assert.equal(JSON.parse(window.localStorage.getItem('nav.widgetui')).def2.legend, false);
  // Still identifiable without it: the table names every line.
  click(cell().querySelector('.w-table-btn'));
  assert.equal(cell().querySelectorAll('.w-table th').length, 3);
});

test('a folded legend stays folded on the next load', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes,
    (w) => w.localStorage.setItem('nav.widgetui', JSON.stringify({ def2: { legend: false } })));
  await settle(window, () => doc.querySelector('.widget-cell[data-def="2"] .w-legend'), 'chart');
  assert.equal(doc.querySelector('.widget-cell[data-def="2"] .w-legend').hidden, true);
});

test("each line's own identifier shows in the tooltip", async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const p = SERIES(2);
  p.data.series[0].unit = 'grifPool';
  p.data.series[1].unit = 'backup';
  p.data.format = 'number';
  window.renderWidget(el, p);
  el.querySelector('.w-plot').dispatchEvent(new window.FocusEvent('focus'));
  assert.deepEqual([...el.querySelectorAll('.w-tip strong')].map((x) => x.textContent),
                   ['30 grifPool', '31 backup']);
});

test('the designer offers the query labels and inserts one where you were typing', async () => {
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u.startsWith('api/widgets/types') ? TYPES :
    u.startsWith('api/widgets/labels') ? { labels: {
      instance: { values: ['wk1', 'wk2'], count: 5 }, job: { values: ['node'], count: 1 } } } :
    u.startsWith('api/widgets/preview') ? SERIES(2) : null);
  window.widgetDesigner(null);
  await settle(window, () => doc.querySelectorAll('#wd-type option').length === 2, 'types');
  const sel = doc.getElementById('wd-type');
  sel.selectedIndex = 1;
  sel.dispatchEvent(new window.Event('change'));
  doc.querySelector('[data-field=query]').value = 'node_cpu_pct';
  doc.getElementById('wd-preview-btn').click();
  await settle(window, () => doc.querySelectorAll('#wd-labels .wd-label').length === 2, 'label chips');
  assert.ok(seen.some((x) => x.url === 'api/widgets/labels'));
  assert.match(doc.querySelector('.wd-label[data-label=instance]').textContent, /wk1, wk2, \+3/);

  // Focus the unit field, then click a label: it lands there, not in legend.
  const unit = doc.querySelector('[data-field=unit]');
  unit.dispatchEvent(new window.FocusEvent('focus'));
  unit.value = 'on ';
  unit.setSelectionRange(3, 3);
  click(doc.querySelector('.wd-label[data-label=instance]'));
  assert.equal(unit.value, 'on {{instance}}');
  assert.equal(doc.querySelector('[data-field=legend]').value, '');
});

// --- the shared group grid: order, drag, sizes ---------------------------------

/** Fire a synthetic drag (see drag()) from `from` onto `onto`. */
function dragTo(window, from, onto) { return drag(window, from, onto); }

test('admin mode interleaves tiles and widgets by their shared position', async () => {
  const apps = { ...APPS, apps: APPS.apps.map((a) => ({ ...a, order: a.slug === 'sonarr' ? 0 : 2 })) };
  const saved = { ...SAVED, placements: [{ id: 10, def_id: 1, category: 'Media', ord: 1, size: null }] };
  const { window, doc } = await boot(apps, null, (u) => u === 'api/widgets' ? saved : widgetRoutes(u));
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelector('.ugrid .widget-cell'), 'grid');
  assert.deepEqual([...doc.querySelector('.ugrid').children].map((c) => c.dataset.key),
                   ['app:sonarr', 'w:10', 'app:books']);
});

test('dragging a widget before a tile writes one layout for the group', async () => {
  const { window, doc, seen } = await boot(APPS, null, widgetRoutes);
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelector('.widget-cell[data-placement="10"]'), 'grid');
  const w = doc.querySelector('.widget-cell[data-placement="10"]');
  const sonarr = doc.querySelector('[data-key="app:sonarr"]');
  const { enter, over } = dragTo(window, w, sonarr);
  assert.ok(enter.defaultPrevented && over.defaultPrevented, 'the grid must accept the drop');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/order'), 'layout PUT');
  const body = JSON.parse(seen.find((r) => r.url === 'api/layouts/1/order').body);
  assert.equal(body.category, 'Media');
  // sonarr has order 0, books 1 in the fixture; the widget lands before sonarr.
  assert.deepEqual(body.items, [{ widget: 10 }, { app: 'sonarr' }, { app: 'books' }]);
});

test('dropping on empty grid space appends; a tile can move into a widget group', async () => {
  const { window, doc, seen } = await boot(APPS, null, widgetRoutes);
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelector('.ugrid[data-cat="Monitoring"]'), 'grid');
  const books = doc.querySelector('[data-key="app:books"] a.app');
  dragTo(window, books, doc.querySelector('.ugrid[data-cat="Monitoring"]'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/order'), 'layout PUT');
  const body = JSON.parse(seen.find((r) => r.url === 'api/layouts/1/order').body);
  assert.equal(body.category, 'Monitoring');
  assert.deepEqual(body.items, [{ widget: 11 }, { widget: 12 }, { app: 'books' }]);
});

test('a library widget dragged into a group is placed, then positioned', async () => {
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/layouts/1/placements' ? { ok: true, id: 99 } : widgetRoutes(u));
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelectorAll('#widget-lib li.wl-drag').length === 2, 'library');
  const cpu = [...doc.querySelectorAll('#widget-lib li.wl-drag')]
    .find((li) => li.querySelector('.wl-name').textContent === 'CPU');
  dragTo(window, cpu, doc.querySelector('[data-key="app:sonarr"]'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/placements'), 'placement POST');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/1/placements').body),
                   { def_id: 2, category: 'Media', ord: -1 });
});

test('sizes map to spans, and the arrow keys resize a tile and a widget', async () => {
  const { window, doc, seen } = await boot(APPS, null, widgetRoutes);
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelector('.widget-cell[data-placement="12"]'), 'grid');
  const sonarr = doc.querySelector('[data-key="app:sonarr"]');
  // Columns are half a tile wide (group-grid.js), so an M tile spans 4.
  assert.equal(sonarr.dataset.size, 'M');
  assert.equal(sonarr.style.gridColumn, 'span 4');
  const chart = doc.querySelector('.widget-cell[data-placement="12"]');
  assert.equal(chart.dataset.size, 'M');
  assert.equal(chart.style.gridColumn, 'span 8');
  assert.equal(chart.style.gridRow, 'span 6');

  const key = (el, k) => el.querySelector('.resize-handle')
    .dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true }));
  key(sonarr, 'ArrowLeft');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/tiles' && r.method === 'PUT'), 'tile size');
  assert.equal(JSON.parse(seen.find((r) => r.url === 'api/layouts/1/tiles').body).tiles.sonarr.size, 'S');
  await settle(window, () => doc.querySelector('[data-key="app:sonarr"]').dataset.size === 'S', 'redrawn small');
  assert.equal(doc.querySelector('[data-key="app:sonarr"]').style.gridColumn, 'span 2');

  key(doc.querySelector('.widget-cell[data-placement="12"]'), 'ArrowRight');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/placements/12'), 'widget size');
  // A widget moves by cells, not named sizes: M (8x6) one column wider.
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/1/placements/12').body), { size: '9x6' });

  // Back to the default -- the span is M's, so it is M again -- stores NO size, so a later default change reaches it.
  key(doc.querySelector('.widget-cell[data-placement="12"]'), 'ArrowLeft');
  await settle(window, () => seen.filter((r) => r.url === 'api/layouts/1/placements/12').length === 2, 'reset');
  assert.deepEqual(JSON.parse(seen.filter((r) => r.url === 'api/layouts/1/placements/12')[1].body), { size: null });
});

test('a widget takes any span, by cells, drawn as the largest size inside it', async () => {
  const big = { ...SAVED, placements: SAVED.placements.map((p) => p.id === 12 ? { ...p, size: 'XL' }
    : p.id === 11 ? { ...p, size: '16x10' } : p) };
  const { window, doc, seen } = await boot(APPS, null, (u) => u === 'api/widgets' ? big : widgetRoutes(u));
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelector('.widget-cell[data-placement="11"]'), 'grid');
  const custom = doc.querySelector('.widget-cell[data-placement="11"]');
  assert.equal(custom.style.gridColumn, 'span 16');
  assert.equal(custom.style.gridRow, 'span 10');
  assert.equal(custom.dataset.base, 'L', 'a stat at 16x10 is drawn as its L');
  assert.ok(custom.classList.contains('size-L') && custom.classList.contains('size-custom'));
  const key = (el, k) => el.querySelector('.resize-handle')
    .dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true }));
  key(doc.querySelector('.widget-cell[data-placement="12"]'), 'ArrowRight');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/placements/12'), 'grow');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/1/placements/12').body), { size: '13x8' });
  key(custom, 'ArrowUp');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/placements/11'), 'shrink a row');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/1/placements/11').body), { size: '16x9' });
  // Between the presets too: a 6x2 weather is a strip, a 2x8 clock lists its zones.
  assert.equal(window.sizeBase('stat', '5x3'), 'S');
  assert.equal(window.sizeBase('list', '2x2'), 'S', 'nothing fits: the smallest');
  assert.equal(window.sizeForSpan('weather', 24, 2, 24), 'W', 'the full row at W height is W');
  assert.equal(window.sizeForSpan('clock', 4, 4, 24), 'M');
  const wx = doc.createElement('div');
  window.renderWidget(wx, WEATHER, { size: 'S', span: [6, 2] });
  assert.ok(wx.querySelector('.wx-wide .wx-strip'), 'now beside a strip');
  const tall = doc.createElement('div');
  window.renderWidget(tall, WEATHER, { size: 'M', span: [4, 8] });
  assert.equal(tall.querySelectorAll('.wx-days li').length, 7, 'room for the week');
});

test('the tile editor offers Size and keeps it on save', async () => {
  const apps = { ...APPS, apps: APPS.apps.map((a) => a.slug === 'sonarr'
    ? { ...a, size: 'L', override: { size: 'L' } } : a) };
  const { window, doc, seen } = await boot(apps);
  await enterAdmin(window, doc);
  assert.equal(doc.querySelector('[data-key="app:sonarr"]').dataset.size, 'L');
  click(doc.querySelector('[data-key="app:sonarr"] a.app'));
  await settle(window, () => doc.getElementById('editor-size'), 'editor');
  assert.equal(doc.getElementById('editor-size').value, 'L');
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/1/tiles'), 'save');
  assert.equal(JSON.parse(seen.find((r) => r.url === 'api/layouts/1/tiles').body).tiles.sonarr.size, 'L');
});

test('icons-only view keeps its own layout, widgets in a row above', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes,
    (w) => w.localStorage.setItem('nav.view', JSON.stringify({ collapse: 'on' })));
  await settle(window, () => doc.querySelector('.widget-row'), 'widget row');
  assert.equal(doc.querySelector('.ugrid'), null);
  assert.ok(doc.querySelector('ul.tiles.collapsed'));
});

test('column-first fill uses the same grid, handles and all', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes,
    (w) => w.localStorage.setItem('nav.view', JSON.stringify({ flow: 'col', sort: 'defined' })));
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelector('.ugrid[data-cat="Media"]'), 'grid');
  const g = doc.querySelector('.ugrid[data-cat="Media"]');
  assert.ok(g.classList.contains('colfirst'));
  // Half-size cells: two M tiles (4x2) + one M stat (4x4) on 24 columns is
  // area 32 -> 2 rows, but the stat is 4 tall, so 4 rows.
  assert.equal(g.dataset.rows, '4');
  // Placed at explicit cells, never left to spill into implicit columns.
  for (const li of g.children) { assert.match(li.style.gridColumn, /^\d+ \/ span \d+$/); }
  assert.ok(g.querySelectorAll('.resize-handle').length >= 3, 'resizing works here too');
});

test('a drop renumbers from the order on screen, not the stored sequence', async () => {
  // The packer backfills: the item SHOWN second can be seventh in the stored
  // sequence. Renumbering by the sequence then moved items nobody touched
  // ("moved Calibre to 2nd, Navidrome went to 7th"). onScreenOrder() reads the
  // placed cells, so the sequence becomes what the person saw.
  const { window, doc } = await boot(APPS);
  const ul = doc.createElement('ul');
  ul.className = 'ugrid colfirst';
  ul.dataset.cat = 'Shown';
  // Sequence a, b, c -- but on screen c sits above b in the first column.
  [['a', '1 / span 4', '1 / span 2'], ['b', '1 / span 4', '5 / span 2'], ['c', '1 / span 4', '3 / span 2']]
    .forEach(([k, col, row]) => {
      const li = doc.createElement('li');
      li.dataset.key = k; li.style.gridColumn = col; li.style.gridRow = row;
      ul.appendChild(li);
    });
  doc.body.appendChild(ul);
  const items = [{ key: 'a' }, { key: 'b' }, { key: 'c' }, { key: 'offscreen' }];
  const got = window.onScreenOrder('Shown', items).map((x) => x.key);
  assert.deepEqual(got, ['a', 'c', 'b', 'offscreen'], 'column-first reads down the placed cells; unplaced keep their place after');
  assert.deepEqual(window.onScreenOrder('Absent', items).map((x) => x.key), ['a', 'b', 'c', 'offscreen'],
    'no grid on screen: the stored sequence stands');
  ul.remove();
});

test('column-first packing adds rows rather than spilling past the columns', async () => {
  const { window } = await boot(APPS);
  // Area 40 on 8 columns says 5 rows, but after two 4x4 blocks side by side
  // the 4x2 has nowhere to go in 5: it takes a 6th row, not a 9th column.
  const sp = [[4, 4], [4, 4], [4, 2]];
  const p = JSON.parse(JSON.stringify(window.packColumns(sp, 8)));
  assert.deepEqual(p, { rows: 6, at: [[0, 0], [4, 0], [0, 4]] });
  const q = JSON.parse(JSON.stringify(window.packColumns([[4, 2], [4, 2], [4, 4]], 24)));
  assert.deepEqual(q, { rows: 4, at: [[0, 0], [0, 2], [4, 0]] });
});

// --- compact widgets and the full view over them --------------------------------

const COMPACT = { ...SAVED, placements: [
  { id: 10, def_id: 1, category: 'Media', ord: 0, size: 'XS' },
  { id: 12, def_id: 2, category: 'Media', ord: 1, size: 'XS' },
  { id: 13, def_id: 2, category: 'Media', ord: 2, size: 'S' }
] };
const compactRoutes = (u) => u === 'api/widgets' ? COMPACT : widgetRoutes(u);

test('XS widgets are the smallest spans, and draw compactly', async () => {
  const { window, doc } = await boot(APPS, null, compactRoutes);
  await settle(window, () => doc.querySelector('[data-placement="12"] path.w-line'), 'chart');
  const stat = doc.querySelector('[data-placement="10"]');
  assert.equal(stat.style.gridColumn, 'span 2');
  assert.equal(stat.style.gridRow, 'span 2');
  // The status word moves into the dot's label; no trend line at XS.
  const lv = stat.querySelector('.w-level');
  assert.equal(lv.textContent, '');
  assert.equal(lv.getAttribute('aria-label'), 'Warning');
  assert.equal(stat.querySelector('.w-spark'), null);

  const spark = doc.querySelector('[data-placement="12"]');
  assert.equal(spark.style.gridColumn, 'span 4');
  assert.equal(spark.style.gridRow, 'span 2');
  assert.equal(spark.querySelectorAll('svg text').length, 0, 'XS has no axes');
  assert.equal(spark.querySelector('.w-legend'), null);
  assert.equal(spark.querySelector('.w-tools'), null);

  const small = doc.querySelector('[data-placement="13"]');
  assert.equal(small.style.gridColumn, 'span 4');
  assert.equal(small.style.gridRow, 'span 4');
  assert.ok(small.querySelectorAll('svg text').length > 0, 'S keeps a minimal frame');
  assert.equal(small.querySelector('.w-legend'), null);
});

test('focusing a compact widget opens the full widget, Escape closes it', async () => {
  const { window, doc } = await boot(APPS, null, compactRoutes);
  await settle(window, () => doc.querySelector('[data-placement="12"] path.w-line'), 'chart');
  const cell = doc.querySelector('[data-placement="12"]');
  assert.equal(cell.tabIndex, 0, 'compact widgets are keyboard-focusable');
  cell.dispatchEvent(new window.FocusEvent('focus'));
  const peek = doc.querySelector('.w-peek');
  assert.ok(peek, 'the full view opens');
  // FULL: legend, table and tooltip are all back.
  assert.equal(peek.querySelectorAll('.w-legend span').length, 2);
  assert.ok(peek.querySelector('.w-table-btn'));
  assert.ok(peek.querySelectorAll('svg text').length > 4, 'full axes');
  cell.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(doc.querySelector('.w-peek'), null);
});

test('hovering opens the full view after a pause, and leaving closes it', async () => {
  const { window, doc } = await boot(APPS, null, compactRoutes);
  await settle(window, () => doc.querySelector('[data-placement="10"] .w-value'), 'stat');
  const cell = doc.querySelector('[data-placement="10"]');
  cell.dispatchEvent(new window.MouseEvent('mouseenter'));
  assert.equal(doc.querySelector('.w-peek'), null, 'not instantly -- passing over must not flash');
  await new Promise((r) => window.setTimeout(r, 350));
  const peek = doc.querySelector('.w-peek');
  assert.ok(peek);
  assert.match(peek.querySelector('.w-value').textContent, /Warning$/, 'the word is back in full view');
  cell.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: doc.body }));
  await new Promise((r) => window.setTimeout(r, 250));
  assert.equal(doc.querySelector('.w-peek'), null);
});

test('the pop-up stays open while the pointer crosses to it, and closes once it leaves both', async () => {
  const actDefs = { defs: [...SAVED.defs, { id: 3, type: 'arm.status', title: 'CD ripper', shape: 'activity', missing: false, config: {} }],
                    placements: [{ id: 20, def_id: 3, category: 'Media', ord: 0, size: 'XS' }] };
  const { window, doc } = await boot(APPS, null, (u) =>
    u === 'api/widgets' ? actDefs : u.startsWith('api/widgets/3/data') ? ACT : widgetRoutes(u));
  await settle(window, () => doc.querySelector('[data-placement="20"] .w-act-dot'), 'activity');
  const cell = doc.querySelector('[data-placement="20"]');
  const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
  cell.dispatchEvent(new window.MouseEvent('mouseenter'));
  await wait(350);
  const peek = doc.querySelector('.w-peek');
  assert.ok(peek.querySelector('a.w-act-link'), 'the link is in the pop-up');
  // Out of the cell into the gap, then into the pop-up: it stays.
  cell.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: doc.body }));
  await wait(100);
  peek.dispatchEvent(new window.MouseEvent('mouseenter'));
  await wait(250);
  assert.ok(peek.isConnected, 'still open over the pop-up');
  // Clicking its link blurs the cell with nowhere to go (Safari): still open.
  cell.dispatchEvent(new window.FocusEvent('blur', { relatedTarget: null }));
  assert.ok(peek.isConnected, 'a blur while the pointer is on it does not close it');
  // Back to the cell and out again the other way: it closes after the pause.
  peek.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: cell }));
  cell.dispatchEvent(new window.MouseEvent('mouseenter'));
  await wait(250);
  assert.ok(peek.isConnected, 'back on the cell');
  cell.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: doc.body }));
  assert.ok(peek.isConnected, 'not at once');
  await wait(250);
  assert.equal(doc.querySelector('.w-peek'), null, 'closed once it left both');
  // Touch: a tap opens it at once; a tap elsewhere closes it; a tap in it does not.
  cell.dispatchEvent(new window.PointerEvent('pointerup', { pointerType: 'touch', bubbles: true }));
  const tapped = doc.querySelector('.w-peek');
  assert.ok(tapped, 'a tap opens it');
  tapped.querySelector('a.w-act-link').dispatchEvent(new window.PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
  assert.ok(tapped.isConnected, 'tapping its link keeps it');
  doc.body.dispatchEvent(new window.PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
  assert.equal(doc.querySelector('.w-peek'), null, 'a tap outside closes it');
  // Keyboard: Tab from the cell lands on the link, and it stays open.
  cell.focus();
  const kp = doc.querySelector('.w-peek');
  const tab = new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  cell.dispatchEvent(tab);
  assert.ok(tab.defaultPrevented);
  assert.equal(doc.activeElement, kp.querySelector('a.w-act-link'));
  assert.ok(kp.isConnected, 'focus in the link keeps it open');
  kp.querySelector('a.w-act-link').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(doc.querySelector('.w-peek'), null);
  assert.equal(doc.activeElement, cell, 'Escape hands focus back to the cell');
});

test('full-size widgets have no hover panel', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes);
  await settle(window, () => doc.querySelector('[data-placement="12"] path.w-line'), 'chart');
  const cell = doc.querySelector('[data-placement="12"]');
  cell.dispatchEvent(new window.FocusEvent('focus'));
  assert.equal(doc.querySelector('.w-peek'), null);
});

test('a tile can be XS: icon alone in one narrow column, name kept for readers', async () => {
  const apps = { ...APPS, apps: APPS.apps.map((a) => a.slug === 'sonarr'
    ? { ...a, size: 'XS', override: { size: 'XS' } } : a) };
  const { window, doc, seen } = await boot(apps);
  await enterAdmin(window, doc);
  const t = doc.querySelector('[data-key="app:sonarr"]');
  assert.equal(t.dataset.size, 'XS');
  assert.equal(t.style.gridColumn, 'span 1');
  assert.equal(t.querySelector('.name').textContent, 'Sonarr', 'still in the DOM, shown on hover');
  assert.equal(window.getComputedStyle(t.querySelector('.text')).display, 'none');
  // Smallest size: the arrow keys cannot go below it.
  t.querySelector('.resize-handle').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.equal(seen.filter((r) => r.url === 'api/layouts/1/tiles' && r.method === 'PUT').length, 0);
  // The editor offers it.
  click(t.querySelector('a.app'));
  await settle(window, () => doc.getElementById('editor-size'), 'editor');
  assert.equal(doc.getElementById('editor-size').value, 'XS');
  assert.ok([...doc.getElementById('editor-size').options].some((o) => o.value === 'XS'));
});

// --- chart thresholds, and resize robustness -----------------------------------

const THRESH = (lv, size) => ({ type: 'vm.timeseries', shape: 'timeseries', data: {
  label: 'Disk', format: 'percent', decimals: 0, range: [0, 300], truncated: 0,
  warn: 80, crit: 90, higher_is: 'bad', level: lv,
  series: [{ name: 'wk1', points: [[0, 60], [100, 70], [300, 85]] },
           { name: 'wk2', points: [[0, 40], [100, 45], [300, 50]] }] } });

test('a chart draws its thresholds and says its status', async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('div');
  window.renderWidget(el, THRESH('warn'));
  // 85 is the top of the data; 90 (critical) sits just above and is pulled
  // into view rather than drawn off the chart.
  assert.equal(el.querySelectorAll('line.w-threshold').length, 2);
  assert.deepEqual([...el.querySelectorAll('text.w-threshold-label')].map((t) => t.textContent),
                   ['warn 80%', 'critical 90%']);
  const lv = el.querySelector('.w-label .w-level');
  assert.equal(lv.textContent, 'Warning', 'full size: dot and word');

  const small = doc.createElement('div');
  window.renderWidget(small, THRESH('crit'), { size: 'XS' });
  const dot = small.querySelector('.w-label .w-level');
  assert.equal(dot.textContent, '');
  assert.equal(dot.getAttribute('aria-label'), 'Critical', 'compact: the dot carries the word');
  assert.equal(small.querySelectorAll('text.w-threshold-label').length, 0, 'no labels when compact');
});

test('grabbing a widget resize corner never starts a drag of the widget', async () => {
  const { window, doc } = await boot(APPS, null, widgetRoutes);
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelector('[data-placement="12"] .resize-handle'), 'handle');
  const h = doc.querySelector('[data-placement="12"] .resize-handle');
  assert.equal(h.draggable, false);
  const md = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
  h.dispatchEvent(md);
  assert.ok(md.defaultPrevented, 'mousedown on the corner must not begin a native drag');
  const ds = new window.Event('dragstart', { bubbles: true, cancelable: true });
  h.dispatchEvent(ds);
  assert.ok(ds.defaultPrevented, 'and a dragstart from it is cancelled outright');
});

test('a refused resize says so and re-reads, rather than looking saved', async () => {
  const alerts = [];
  const { window, doc, seen } = await boot(APPS,
    (u) => u === 'api/layouts/1/tiles' ? { status: 422 } : null, null,
    (w) => { w.alert = (m) => alerts.push(m); });
  await enterAdmin(window, doc);
  const before = seen.filter((r) => r.url.startsWith('api/apps')).length;
  doc.querySelector('[data-key="app:sonarr"] .resize-handle')
    .dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  await settle(window, () => alerts.length > 0, 'an alert');
  assert.match(alerts[0], /Resize failed/);
  await settle(window, () => seen.filter((r) => r.url.startsWith('api/apps')).length > before, 're-read');
});

test('hovering a library widget peeks at it, fetching it if it is placed nowhere', async () => {
  const unplaced = { defs: [...SAVED.defs, { id: 7, type: 'vm.timeseries', title: 'Loose', shape: 'timeseries' }],
                     placements: SAVED.placements };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/widgets' ? unplaced : u.startsWith('api/widgets/7/data') ? SERIES(2) : widgetRoutes(u));
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelectorAll('#widget-lib li').length === 3, 'library');
  const loose = [...doc.querySelectorAll('#widget-lib li')].find((li) => li.querySelector('.wl-name').textContent === 'Loose');
  assert.equal(seen.filter((r) => r.url.startsWith('api/widgets/7/data')).length, 0, 'not fetched until wanted');
  loose.dispatchEvent(new window.MouseEvent('mouseenter'));
  await new Promise((r) => window.setTimeout(r, 350));
  await settle(window, () => doc.querySelector('.w-peek .w-legend'), 'peek');
  assert.equal(seen.filter((r) => r.url.startsWith('api/widgets/7/data')).length, 1);
  loose.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: doc.body }));
  await new Promise((r) => window.setTimeout(r, 250));
  assert.equal(doc.querySelector('.w-peek'), null);
  // Leaving before it arrives must not leave a panel behind.
  const nas = [...doc.querySelectorAll('#widget-lib li')].find((li) => li.querySelector('.wl-name').textContent === 'NAS used');
  nas.dispatchEvent(new window.MouseEvent('mouseenter'));
  nas.dispatchEvent(new window.MouseEvent('mouseleave', { relatedTarget: doc.body }));
  await new Promise((r) => window.setTimeout(r, 350));
  assert.equal(doc.querySelector('.w-peek'), null);
});

test('a resize drag commits even when its pointerup never arrives', async () => {
  const mk = (s, i) => ({ slug: s, name: s, url: 'https://' + s + '.x', description: 'd', category: 'Media',
    icon: '', clicks_mine: 0, clicks_all: 0, order: i, size: 'S', base: {}, override: { size: 'S', order: i } });
  const { window, doc, seen } = await boot({ ...APPS, apps: ['plex', 'seer'].map(mk) }, null, null,
    (w) => w.localStorage.setItem('nav.view', JSON.stringify({ flow: 'col', sort: 'defined' })));
  await enterAdmin(window, doc);
  const drag = (slug, end) => {
    const t = doc.querySelector(`[data-key="app:${slug}"]`);
    const h = t.querySelector('.resize-handle');
    // jsdom has no layout: a 24-column grid of 53px cells, an S tile (2x2).
    Object.defineProperty(t.parentNode, 'clientWidth', { value: 24 * 53 + 23 * 10 });
    t.getBoundingClientRect = () => ({ width: 116, height: 76 });
    const ev = (type, x, y) => h.dispatchEvent(new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true }));
    ev('pointerdown', 200, 200);
    ev('pointermove', 200 - 63, 200 - 43);           // to one cell: XS
    assert.equal(t.dataset.size, 'XS', 'drawn XS while dragging');
    ev(end, 137, 157);
  };
  const puts = () => seen.filter((r) => r.method === 'PUT' && r.url === 'api/layouts/1/tiles').map((r) => r.body);
  drag('plex', 'lostpointercapture');             // the release went missing
  assert.deepEqual(puts(), ['{"tiles":{"plex":{"size":"XS","order":0}}}']);
  drag('seer', 'pointerup');
  // ...and the next resize's render does not grow the first one back.
  assert.equal(doc.querySelector('[data-key="app:plex"]').dataset.size, 'XS');
  assert.equal(doc.querySelector('[data-key="app:seer"]').dataset.size, 'XS');
  assert.equal(puts().length, 2, 'once each: pointerup after lostpointercapture is not a second save');
});

// --- templates (roadmap #34 step 6) -------------------------------------------

const FAMILY = { id: 2, kind: 'template', name: 'Family', template_id: null,
                 is_default: false, group_order: ['Media'], group_hidden: [] };
const familyRoutes = (u) => u.startsWith('api/apps') && /layout=2/.test(u) ? { ...APPS, layout: FAMILY } : null;
const pick = (window, doc, v) => {
  const sel = doc.getElementById('admin-tpl');
  sel.value = v;
  sel.dispatchEvent(new window.Event('change', { bubbles: true }));
};

test('the admin picks which template to edit; reads and writes follow it', async () => {
  const { window, doc, seen } = await boot(APPS, null, familyRoutes);
  await enterAdmin(window, doc);
  await settle(window, () => doc.querySelectorAll('#admin-tpl option').length > 2, 'picker');
  const opts = [...doc.querySelectorAll('#admin-tpl option')].map((o) => o.textContent);
  assert.deepEqual(opts.slice(0, 2), ['Default (default)', 'Family']);
  assert.ok(!opts.includes('Delete…'), 'the default cannot be deleted');
  assert.match(doc.getElementById('admin-tpl-note').textContent, /everyone without a dashboard/);

  pick(window, doc, 't:2');
  await settle(window, () => doc.getElementById('admin-tpl').value === 't:2', 'Family shown');
  assert.ok(seen.some((r) => /^api\/apps\?include_hidden=true&layout=2$/.test(r.url)));
  assert.ok(seen.some((r) => r.url === 'api/widgets?layout=2'));
  assert.equal(window.localStorage.getItem('nav.admintpl'), '2', 'remembered on this device');
  assert.match(doc.getElementById('admin-tpl-note').textContent, /nobody sees it/);
  assert.ok([...doc.querySelectorAll('#admin-tpl option')].some((o) => o.value === 'delete'));

  // A tile edit splits: the name site-wide, the size into THIS template.
  const t = doc.querySelector('[data-key="app:sonarr"]');
  t.querySelector('.resize-handle').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/2/tiles'), 'template write');
  assert.equal(JSON.parse(seen.find((r) => r.url === 'api/layouts/2/tiles').body).tiles.sonarr.size, 'S');
  // Leaving admin mode shows the default again, whatever was being edited.
  click(doc.getElementById('admin-done'));
  await settle(window, () => seen.filter((r) => r.url === 'api/apps').length > 0, 'plain reload');
});

test('the picker makes, renames and deletes templates', async () => {
  const answers = ['Kids', 'Family room'];
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/layouts' ? null : familyRoutes(u), (w) => {
      w.prompt = () => answers.shift();
      w.confirm = () => true;
      w.localStorage.setItem('nav.admintpl', '2');
    });
  await enterAdmin(window, doc);
  await settle(window, () => doc.getElementById('admin-tpl').value === 't:2', 'Family');
  pick(window, doc, 'dup');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/2/duplicate' && r.method === 'POST'), 'POST');
  assert.deepEqual(JSON.parse(seen.find((r) => r.method === 'POST').body), { name: 'Kids' },
                   'Duplicate copies the whole template (the duplicate route), named as asked');
  assert.equal(doc.getElementById('admin-tpl').value, 't:2', 'the select shows a template, never an action');
  pick(window, doc, 'rename');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/2' && r.method === 'PUT'), 'rename');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/2').body), { name: 'Family room' });
  pick(window, doc, 'delete');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/2' && r.method === 'DELETE'), 'delete');
  await settle(window, () => window.localStorage.getItem('nav.admintpl') === 'null', 'back to the default');
});

test('a template deleted elsewhere falls back to the default', async () => {
  const { window, doc, seen } = await boot(APPS, (u) => /layout=7/.test(u) ? { status: 404 } : null, null,
    (w) => w.localStorage.setItem('nav.admintpl', '7'));
  await enterAdmin(window, doc);
  await settle(window, () => seen.some((r) => r.url === 'api/apps?include_hidden=true'), 'retry without it');
  assert.equal(window.localStorage.getItem('nav.admintpl'), 'null');
  assert.equal(doc.getElementById('out').className.includes('err'), false);
});

// --- personal dashboards (roadmap #34 step 7) ----------------------------------

const DASH = { id: 5, kind: 'dashboard', name: 'My dashboard', template_id: 1,
               is_default: false, group_order: [], group_hidden: [] };
const USER = { ...APPS, admin: false, may_impersonate: false };
function dashRoutes(state) {
  return (u) => {
    if (u.startsWith('api/apps') && /layout=5/.test(u)) { return { ...USER, layout: DASH }; }
    if (u === 'api/layouts') {
      return state.created
        ? { ...LAYOUT_LIST, dashboards: [{ id: 5, name: 'My dashboard', template_id: 1 }] }
        : LAYOUT_LIST;
    }
    return widgetRoutes(u);
  };
}
const menuItem = (doc, text) => [...doc.querySelectorAll('#menu-list button')]
  .find((b) => b.textContent.replace('✓ ', '') === text);

test('a user makes the shared page their own, then arranges it', async () => {
  // The stub answers by URL alone, so the list doubles as the POST's reply.
  const { window, doc, seen } = await boot(USER, null, (u) =>
    u === 'api/layouts' ? { ...LAYOUT_LIST, ok: true, id: 5 } : dashRoutes({ created: false })(u));
  click(doc.getElementById('menu-btn'));
  const shared = menuItem(doc, 'Default (shared)');
  assert.ok(shared, 'the shared default is listed');
  assert.equal(shared.getAttribute('aria-checked'), 'true');
  assert.ok(!menuItem(doc, 'Administration…'), 'not an admin');
  click(menuItem(doc, 'Make it mine…'));
  await settle(window, () => doc.getElementById('dash-name'), 'dialog');
  assert.equal(doc.getElementById('dash-name').value, 'My dashboard');
  assert.equal(doc.getElementById('dash-from').value, '1', 'starts as the page on screen');
  click(doc.getElementById('dash-create'));
  await settle(window, () => doc.body.classList.contains('edit-mode'), 'edit mode');
  assert.deepEqual(JSON.parse(seen.find((r) => r.method === 'POST' && r.url === 'api/layouts').body),
                   { kind: 'dashboard', name: 'My dashboard', from_id: 1 });
  assert.equal(window.localStorage.getItem('nav.layout'), '5', 'this device shows it from now on');
  assert.ok(seen.some((r) => r.method === 'PUT' && /^api\/device\//.test(r.url)), 'on record');
  assert.ok(seen.some((r) => r.url === 'api/apps?include_hidden=true&layout=5'));
  assert.equal(doc.getElementById('edit-name').textContent, '“My dashboard”');

  // Arranging writes to the dashboard, all of a tile's fields in one place.
  const t = doc.querySelector('[data-key="app:sonarr"]');
  t.querySelector('.resize-handle').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/5/tiles'), 'dashboard write');
  assert.equal(seen.filter((r) => r.url === 'api/admin/presentation').length, 0,
               'a dashboard never writes the site-wide half');
  // A palette to drag from, not the admin's library to edit.
  assert.equal(doc.getElementById('widget-new'), null);
  assert.equal(doc.getElementById('admin-bulk-btn').offsetParent, null);

  click(doc.getElementById('edit-done'));
  await settle(window, () => !doc.body.classList.contains('edit-mode'), 'done');
  await settle(window, () => doc.querySelector('a.app[href]'), 'tiles are links again');
});

test('in edit mode a user makes, edits and deletes widgets of their own', async () => {
  const MINE = { id: 9, type: 'vm.stat', title: 'My up', shape: 'stat', missing: false, mine: true,
                 config: { query: 'up' } };
  const lib = { ...SAVED, defs: [...SAVED.defs, MINE], layout_id: 5, placements: [] };
  const { window, doc, seen } = await boot(USER, null, (u) =>
    u.startsWith('api/widgets?') ? lib :
    u === 'api/widgets' ? { ok: true, id: 9 } :
    u.startsWith('api/widgets/9') ? { ok: true, id: 9 } :
    dashRoutes({ created: true })(u), (w) => {
    w.localStorage.setItem('nav.layout', '5');
    w.confirm = () => true;
  });
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.getElementById('widget-new-mine'), 'my widgets');
  const mine = doc.querySelector('#widget-lib .wl-mine');
  assert.deepEqual([...mine.querySelectorAll('.wl-name')].map((e) => e.textContent), ['My up']);

  click(doc.getElementById('widget-new-mine'));
  await settle(window, () => doc.querySelectorAll('#wd-type option').length === 2, 'types');
  assert.equal(doc.getElementById('editor-title').textContent, 'New personal widget');
  doc.querySelector('[data-field=query]').value = 'up';
  doc.getElementById('wd-title').value = 'Up';
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((s) => s.url === 'api/widgets' && s.method === 'POST'), 'POST');
  assert.equal(seen.filter((s) => /^api\/admin\/widgets/.test(s.url)).length, 0);

  click(doc.querySelector('#widget-lib .wl-mine button.wl-name'));
  await settle(window, () => doc.querySelector('[data-field=query]'), 'edit form');
  assert.equal(doc.getElementById('editor-title').textContent, 'Edit personal widget');
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((s) => s.url === 'api/widgets/9' && s.method === 'PUT'), 'PUT');
  click(doc.querySelector('#widget-lib .wl-mine button.wl-name'));
  await settle(window, () => doc.getElementById('wd-delete'), 'delete button');
  click(doc.getElementById('wd-delete'));
  await settle(window, () => seen.some((s) => s.url === 'api/widgets/9' && s.method === 'DELETE'), 'DELETE');
});

test('in edit mode a placed widget is edited in place, the library is a palette', async () => {
  const lib = { ...SAVED, layout_id: 5 };
  const { window, doc, seen } = await boot(USER, null, (u) =>
    u.startsWith('api/widgets?') ? lib :
    u.startsWith('api/layouts/5/placements/') ? { ok: true, id: 11, def_id: 9, copied: true } :
    dashRoutes({ created: true })(u), (w) => w.localStorage.setItem('nav.layout', '5'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('#widget-lib .wl-list .wl-name'), 'library');
  assert.equal(doc.querySelector('#widget-lib .wl-list li:not(.wl-mine) button.wl-name'), null,
               'library widgets: a palette to drag from, not edited here');
  const cell = doc.querySelector('.widget-cell[data-placement="11"]');
  click(cell.querySelector('.w-edit'));
  await settle(window, () => doc.querySelector('[data-field=warn]'), 'form');
  assert.equal(doc.getElementById('editor-title').textContent, 'Edit this widget');
  assert.match(doc.getElementById('wd-in-place').textContent, /this one only/);
  assert.equal(doc.getElementById('wd-delete'), null, 'removing is the ×');
  assert.equal(doc.querySelector('[data-field=warn]').value, '80', 'starts from what it shows');
  doc.querySelector('[data-field=warn]').value = '90';
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((s) => s.url === 'api/layouts/5/placements/11/widget'), 'PUT');
  const put = seen.find((s) => s.url === 'api/layouts/5/placements/11/widget');
  assert.equal(put.method, 'PUT');
  assert.deepEqual(JSON.parse(put.body), { title: 'NAS used', config: { query: 'max(nas_used_pct)',
    format: 'percent', warn: 90 } });
  assert.equal(seen.filter((s) => /^api\/(admin\/)?widgets\/\d/.test(s.url) && s.method !== 'GET').length, 0,
               'no definition is written directly');
});

test('admin mode does not offer personal widgets to a template', async () => {
  const lib = { ...SAVED, defs: [...SAVED.defs, { id: 9, type: 'vm.stat', title: 'My up',
                shape: 'stat', mine: true, config: {} }] };
  const { window, doc } = await boot(APPS, null, (u) => u.startsWith('api/widgets?') || u === 'api/widgets'
    ? lib : widgetRoutes(u));
  await enterAdmin(window, doc);
  await settle(window, () => doc.getElementById('widget-new'), 'library');
  assert.equal(doc.querySelector('#widget-lib .wl-mine'), null);
  assert.ok(![...doc.querySelectorAll('#widget-lib .wl-name')].some((e) => e.textContent === 'My up'));
});

test('a device opens on its dashboard, and falls back if it is gone', async () => {
  const state = { created: true };
  const one = await boot(USER, null, dashRoutes(state), (w) => w.localStorage.setItem('nav.layout', '5'));
  assert.ok(one.seen.some((r) => r.url === 'api/apps?layout=5'));
  click(one.doc.getElementById('menu-btn'));
  assert.equal(menuItem(one.doc, 'My dashboard').getAttribute('aria-checked'), 'true');
  assert.ok(menuItem(one.doc, 'Revert to template…'));
  assert.ok(menuItem(one.doc, 'Edit layout'));

  const two = await boot(USER, (u) => /layout=5/.test(u) ? { status: 404 } : null, null,
    (w) => w.localStorage.setItem('nav.layout', '5'));
  await settle(two.window, () => two.seen.some((r) => r.url === 'api/apps'), 'retry on the default');
  assert.equal(two.window.localStorage.getItem('nav.layout'), 'null');
});

test('revert and delete act on the dashboard shown', async () => {
  const state = { created: true };
  const { window, doc, seen } = await boot(USER, null, dashRoutes(state), (w) => {
    w.localStorage.setItem('nav.layout', '5');
    w.confirm = () => true;
  });
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Revert to template…'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/5/revert' && r.method === 'POST'), 'revert');
  await settle(window, () => doc.querySelector('#menu-list button'), 'menu rebuilt');
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Delete…'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/5' && r.method === 'DELETE'), 'delete');
  await settle(window, () => window.localStorage.getItem('nav.layout') === 'null', 'back to shared');
});

// --- clock and weather renderers ------------------------------------------------

const CLOCK = (data) => ({ type: 'clock', shape: 'clock', data: {
  zones: [{ label: 'Home', tz: null }, { label: 'Tokyo', tz: 'Asia/Tokyo' }],
  style: 'digital', seconds: false, date: true, hours: '24', ...data } });

test('a digital clock shows each zone, its date and its offset', async () => {
  const { window, doc } = await boot(APPS);
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, CLOCK({}), {});
  const times = [...el.querySelectorAll('.c-time')].map((x) => x.textContent);
  assert.equal(times.length, 2);
  assert.match(times[0], /^\d{2}:\d{2}$/, '24-hour, no seconds');
  assert.deepEqual([...el.querySelectorAll('.c-label')].map((x) => x.textContent), ['Home', 'Tokyo']);
  assert.ok(el.querySelectorAll('.c-date')[0].textContent.length > 3, 'the date is shown');
  // XS: one zone, no seconds; the date under it only because it fits there.
  const xs = doc.createElement('div');
  doc.body.appendChild(xs);
  window.renderWidget(xs, CLOCK({ seconds: true }), { size: 'XS' });
  assert.equal(xs.querySelectorAll('.c-time').length, 1);
  assert.doesNotMatch(xs.querySelector('.c-time').textContent, /:\d\d:\d\d/, 'no seconds when tiny');
  assert.equal(xs.querySelector('.w-sub'), null, 'no room to say so: the hover view has the rest');
});

test('one clock puts its date beside the time when it is too short to stack them, left or right', async () => {
  const { window, doc } = await boot(APPS);
  const one = (extra, opts) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, CLOCK({ zones: [{ label: '', tz: 'UTC' }], ...extra }), opts);
    return el;
  };
  // One row high: no room for a line under the time, so the date goes beside it.
  const thin = one({}, { size: 'S', span: [6, 1] });
  assert.ok(thin.querySelector('.c-wrap.c-side.c-date-right'), 'beside the time');
  assert.equal(thin.querySelectorAll('.c-dside > div').length, 2, 'weekday over day and month');
  assert.match(thin.querySelector('.c-d1').textContent, /\w/);
  assert.equal(thin.querySelector('.c-date'), null, 'not under as well');
  const tPx = parseFloat(thin.querySelector('.c-time').style.fontSize);
  const dPx = parseFloat(thin.querySelector('.c-dside').style.fontSize);
  assert.ok(dPx < tPx && tPx * 1.2 <= 27 + 1, 'the time fills the row; the date is smaller');
  // Asked for the left: it goes left.
  assert.ok(one({ date_pos: 'left' }, { size: 'S', span: [6, 1] }).querySelector('.c-wrap.c-date-left'));
  // Tall enough: under, as before.
  const tall = one({}, { size: 'M', span: [4, 4] });
  assert.equal(tall.querySelector('.c-side'), null);
  assert.ok(tall.querySelector('.c-date'));
  // "Below" where it cannot fit below still shows the date, beside.
  assert.ok(one({ date_pos: 'below' }, { size: 'S', span: [6, 1] }).querySelector('.c-side'));
  // No date asked for: none, anywhere.
  const none = one({ date: false }, { size: 'S', span: [6, 1] });
  assert.equal(none.querySelector('.c-dside, .c-date'), null);
});

test('an analog clock turns its hands to the time', async () => {
  const { window, doc } = await boot(APPS);
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, CLOCK({ style: 'analog', seconds: true,
                                  zones: [{ label: 'UTC', tz: 'UTC' }] }), {});
  const m = el.querySelector('.c-m').getAttribute('transform');
  const now = new Date();
  const deg = Number(/rotate\(([\d.]+)\)/.exec(m)[1]);
  assert.ok(Math.abs(deg - (now.getUTCMinutes() * 6 + now.getUTCSeconds() / 10)) < 7, 'minute hand');
  assert.ok(el.querySelector('.c-s'), 'a second hand when asked for');
  assert.match(el.querySelector('svg.c-face').getAttribute('aria-label'), /^UTC /);
});

test('a big clock shows every zone; analog captions go under the face', async () => {
  const { window, doc } = await boot(APPS);
  const zones = ['A', 'B', 'C', 'D', 'E'].map((l, i) => ({ label: l, tz: i ? 'Asia/Tokyo' : null }));
  const at = (data, size, span) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, CLOCK({ zones, ...data }), { size, span });
    return el;
  };
  const wide = at({ style: 'analog' }, 'L', [20, 5]);
  assert.equal(wide.querySelectorAll('svg.c-face').length, 5);
  assert.equal(wide.querySelector('.w-sub'), null);
  const item = wide.querySelector('.c-item');
  assert.equal(item.firstChild.tagName.toLowerCase(), 'svg', 'face first');
  assert.equal(item.querySelector('.c-cap').firstChild.className, 'c-label', 'then the label, under it');
  const dig = at({}, 'L', [8, 6]);
  assert.equal(dig.querySelectorAll('.c-time').length, 5);
  assert.ok(dig.querySelector('.c-item.c-sep'), 'zones ruled apart');
  // Too small for every zone: all of them anyway -- the widget scrolls.
  const small = at({}, 'S', [4, 2]);
  assert.equal(small.querySelectorAll('.c-time').length, 5, 'no zone dropped');
  assert.equal(small.querySelectorAll('.c-date').length, 5, 'dates kept');
  const smallFaces = at({ style: 'analog' }, 'S', [4, 2]);
  assert.equal(smallFaces.querySelectorAll('svg.c-face').length, 5);
});

const WEATHER = { type: 'weather', shape: 'weather', data: {
  place: 'Seattle, Washington', units: { temp: '°F', wind: 'mph' },
  current: { time: '2026-10-11T08:15', temp: 43.2, feels: 39, humidity: 90, wind: 4, is_day: true,
             text: 'Clear', icon: 'clear' },
  hourly: Array.from({ length: 24 }, (_, i) => ({ t: `2026-10-11T${String((8 + i) % 24).padStart(2, '0')}:00`,
    temp: 43 + i % 10, pop: i * 3, is_day: true, text: 'Rain', icon: 'rain' })),
  daily: Array.from({ length: 7 }, (_, i) => ({ date: `2026-10-${11 + i}`, hi: 56 + i, lo: 42 + (i % 3),
    pop: 10 * i, sunrise: '2026-10-11T07:22', sunset: '2026-10-11T18:28', text: 'Fog', icon: 'fog' })) } };

test('wide weather toggles hourly and a compact week, remembered per widget', async () => {
  const { window, doc } = await boot(APPS);
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, WEATHER, { size: 'W', key: 'def3' });
  const btn = (m) => el.querySelector(`.wx-toggle [data-mode=${m}]`);
  assert.equal(btn('hourly').getAttribute('aria-pressed'), 'true', 'hourly first');
  assert.equal(el.querySelector('.wx-strip .wx-h-t').textContent, 'Now');
  click(btn('daily'));
  const days = el.querySelectorAll('.wx-strip .wx-h');
  assert.equal(days.length, 7);
  assert.equal(days[1].querySelector('.wx-h-t').textContent.length > 0, true);
  assert.equal(days[1].querySelector('.wx-h-v').firstChild.textContent, '57°/43°', 'high / low');
  assert.equal(days[1].querySelector('.wx-h-p').textContent, '10%');
  assert.equal(el.querySelector('.wx-days'), null, 'not the long week list');
  assert.equal(window.localStorage.getItem('nav.wx.def3'), 'daily');
  const again = doc.createElement('div');
  doc.body.appendChild(again);
  window.renderWidget(again, WEATHER, { size: 'W', key: 'def3' });
  assert.equal(again.querySelector('.wx-toggle [data-mode=daily]').getAttribute('aria-pressed'), 'true');
});

test('W spans the whole row', async () => {
  const { window } = await boot(APPS);
  const el = window.document.createElement('li');
  assert.equal(String(window.applySpan(el, 'weather', 'W', 24)), '24,2');
  assert.equal(String(window.applySpan(el, 'weather', 'W', 8)), '8,2');
});

test('weather draws more as it grows', async () => {
  const { window, doc } = await boot(APPS);
  const at = (size) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, WEATHER, size ? { size } : {});
    return el;
  };
  const xs = at('XS');
  assert.equal(xs.querySelector('.wx-temp').textContent, '43°');
  assert.equal(xs.querySelector('.wx-card .wx-cond').textContent, '56° / 42°', 'the range under the reading');
  assert.equal(xs.querySelector('.wx-hours'), null);
  const card = doc.createElement('div');
  window.renderWidget(card, WEATHER, { size: 'XS', span: [3, 2] });
  assert.equal(card.querySelector('.wx-cond').textContent, 'Seattle, Washington \u00b7 Clear', 'a column more: the place');
  const s = at('S');
  assert.ok(s.querySelector('.wx-card .wx-temp'), 'S (short and narrow): the reading, not a strip without it');
  const sw = doc.createElement('div');
  window.renderWidget(sw, WEATHER, { size: 'S', span: [8, 2], key: 'sw' });
  assert.ok(sw.querySelector('.wx-wide .wx-w-now .wx-temp'), 'wider: now, then the strip');
  assert.equal(sw.querySelector('.wx-strip .wx-h-t').textContent, 'Now', 'its first hour is now');
  assert.ok([...sw.querySelectorAll('.wx-strip .wx-h')].every((h) => /%$/.test(h.querySelector('.wx-h-p').textContent)),
    'every column shows its rain chance, 0% included');
  assert.match(sw.querySelector('.wx-wide').title, /^Seattle, Washington: 43°/);
  const wide = doc.createElement('div');
  window.renderWidget(wide, WEATHER, { size: 'S', span: [20, 2], key: 'wide' });
  assert.equal(wide.querySelectorAll('.wx-strip .wx-h').length, 24, 'room for hourly');
  const m = at('M');
  assert.ok(m.querySelector('.wx-card'), 'M (tall and narrow): a big card');
  const mt = doc.createElement('div');
  window.renderWidget(mt, WEATHER, { size: 'M', span: [7, 4], key: 'mt' });
  assert.ok(mt.querySelector('.wx-tall .wx-toggle'), 'wider: now, then the strip, toggled');
  assert.ok(window.wantsPeek('weather', 'M') && window.wantsPeek('weather', 'W'), 'the full view on hover');
  assert.ok(!window.wantsPeek('weather', 'L') && !window.wantsPeek('stat', 'M'));
  const full = at(null);
  assert.equal(full.querySelectorAll('.wx-days li').length, 7, 'the week');
  assert.equal(full.querySelector('.wx-days li .wx-d-n').textContent, 'Today');
  assert.ok(full.querySelector('svg.wx-chart path.wx-line'), 'the hours as a line');
  assert.equal(full.querySelector('.wx-h-t').textContent, 'Now');
  // The place's hours, not the viewer's: 08:00 there is "8 AM" (or "08") anywhere.
  assert.match(full.querySelectorAll('.wx-h-t')[1].textContent, /9/);
});

test('the pop-up: a day\'s hours, all 24, today from now; a day picked shows its own; temp or wind', async () => {
  const { window, doc } = await boot(APPS);
  const hoursOf = (date, base) => Array.from({ length: 24 }, (_, h) => ({ t: `${date}T${String(h).padStart(2, '0')}:00`,
    temp: base + h, pop: 20, is_day: h > 6 && h < 19, text: 'Rain', icon: 'rain', wind: h, dir: 90 }));
  const wx = { ...WEATHER, data: { ...WEATHER.data,
    daily: WEATHER.data.daily.map((x, i) => ({ ...x, hours: hoursOf(x.date, i * 100) })) } };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, wx, { key: 'def9' });
  const cells = () => [...el.querySelectorAll('.wx-dh .wx-h')];
  assert.equal(cells().length, 24, 'the whole day');
  assert.equal(el.querySelector('.wx-dh-day').textContent, 'Today');
  assert.equal(cells()[8].querySelector('.wx-h-t').textContent, 'Now', 'the current hour (08:15)');
  assert.ok(cells()[7].classList.contains('wx-h-past') && !cells()[9].classList.contains('wx-h-past'));
  assert.equal(cells()[8].querySelector('.wx-h-v').textContent, '43°', 'now is the current reading');
  assert.match(cells()[9].title, /wind 9 mph from E/);
  // A day in the week: its hours, from midnight.
  const days = el.querySelectorAll('.wx-days li.wx-d-pick');
  assert.equal(days.length, 7);
  assert.equal(days[0].getAttribute('aria-pressed'), 'true');
  click(days[2]);
  assert.equal(days[2].getAttribute('aria-pressed'), 'true');
  assert.equal(days[0].getAttribute('aria-pressed'), 'false');
  assert.notEqual(el.querySelector('.wx-dh-day').textContent, 'Today');
  assert.equal(cells()[0].querySelector('.wx-h-v').textContent, '200°');
  assert.equal(el.querySelector('.wx-dh .wx-h-past'), null, 'no past hours on a later day');
  // Wind: an arrow turned to the bearing, the speed and the compass point.
  const picked = el.querySelector('.wx-dh-day').textContent;
  const btn = (m) => el.querySelector(`.wx-dh [data-mode=${m}]`);
  assert.equal(btn('temp').getAttribute('aria-pressed'), 'true');
  assert.ok(btn('wind').title.includes('mph'));
  click(btn('wind'));
  assert.equal(btn('wind').getAttribute('aria-pressed'), 'true');
  assert.equal(cells()[5].querySelector('.wx-h-v').textContent, '5');
  assert.equal(cells()[5].querySelector('.wx-h-p').textContent, 'E');
  assert.equal(cells()[5].querySelector('svg.wx-arrow g').getAttribute('transform'), 'rotate(90 8 8)');
  assert.equal(el.querySelector('.wx-dh-day').textContent, picked + ' \u00b7 wind, mph', 'still the picked day, with the unit');
  assert.equal(window.localStorage.getItem('nav.wx.hm.def9'), 'wind');
  // Without per-day hours (an older payload): the hours as before.
  const old = doc.createElement('div');
  doc.body.appendChild(old);
  window.renderWidget(old, WEATHER, {});
  assert.equal(old.querySelector('.wx-dh'), null);
  assert.ok(old.querySelector('.wx-hourly'));
  assert.equal(old.querySelector('.wx-d-pick'), null);
});

// --- tile health -----------------------------------------------------------------

test('a down tile fades with a red dot and says why; up shows nothing', async () => {
  const health = { hosts: {
    'sonarr.example.com': { state: 'down', detail: 'timed out', at: 1 },
    'books.example.com': { state: 'up', detail: 'HTTP 200', at: Math.floor(Date.now() / 1000) } } };
  const { window, doc, seen } = await boot(APPS, null, (u) => u.startsWith('api/health') ? health : undefined);
  await settle(window, () => doc.querySelector('a.app.health-down'), 'painted');
  const q = seen.find((r) => r.url.startsWith('api/health')).url;
  assert.match(q, /host=sonarr\.example\.com/);
  assert.match(q, /host=books\.example\.com/, 'only the page\'s own tiles\' hosts');
  const down = doc.querySelector('a.app.health-down');
  assert.equal(down.dataset.host, 'sonarr.example.com');
  assert.equal(down.querySelector('.h-dot').getAttribute('aria-label'), 'Down: timed out');
  const up = doc.querySelector('a.app[data-host="books.example.com"]');
  assert.equal(up.querySelector('.h-dot'), null, 'up: no dot');
  assert.match(up.dataset.health, /^Up \(checked \d+s ago\)$/);
});

test('the page knows its own version and nav-api\'s, separately', async () => {
  const { window } = await boot(APPS, null, (u) => u.startsWith('/static/version.json') ? { page: 'abcd1234' }
    : u.startsWith('api/version') ? { version: 'f00dfeed99', built_at: '2026-10-11T00:00:00Z' } : undefined);
  await settle(window, () => window.eval('PAGE_VERSION') === 'abcd1234', 'page version');
  assert.equal(window.eval('API_VERSION'), 'f00dfeed99');
  window.eval("versionNote('page')");
  assert.equal(window.document.getElementById('new-version').textContent, 'New page — reload');
});

// --- free layout and dashboard tabs (2026-10-25) ----------------------------------

const FREE = { id: 7, kind: 'dashboard', name: 'Free one', template_id: null, mode: 'free',
               is_default: false, group_order: [], group_hidden: [] };
function freeRoutes(apps, list) {
  return (u) => {
    if (u.startsWith('api/apps') && /layout=7/.test(u)) { return { ...USER, apps, layout: FREE }; }
    if (u === 'api/layouts') {
      return list || { ...LAYOUT_LIST, dashboards: [{ id: 5, name: 'My dashboard', mode: 'packed' },
                                                    { id: 7, name: 'Free one', mode: 'free' }] };
    }
    if (u.startsWith('api/widgets?') || u === 'api/widgets') { return { defs: SAVED.defs, placements: [], layout_id: 7 }; }
    return dashRoutes({ created: true })(u);
  };
}
const placed = (over) => USER.apps.map((a) => ({ ...a, x: null, y: null, ...(over[a.slug] || {}) }));

test('dashboards are a dropdown in the header: the shared one, yours, and New (free by default)', async () => {
  const { window, doc, seen } = await boot(USER, null, freeRoutes(placed({})));
  const sel = doc.getElementById('dashsel');
  await settle(window, () => sel.options.length === 4, 'the dropdown');
  assert.equal(sel.closest('header') !== null, true, 'in the header');
  assert.deepEqual([...sel.options].map((o) => o.textContent), ['Default', 'My dashboard', 'Free one', 'New dashboard\u2026']);
  assert.equal(sel.value, 'shared');
  assert.equal(doc.getElementById('dashtabs'), null, 'no tab row');
  sel.value = '7'; sel.dispatchEvent(new window.Event('change'));
  await settle(window, () => seen.some((r) => /api\/apps\?layout=7/.test(r.url)), 'switched');
  assert.equal(window.localStorage.getItem('nav.layout'), '7');
  // An empty free dashboard says so, rather than showing nothing.
  await settle(window, () => /This dashboard is empty/.test(doc.getElementById('out').textContent), 'empty');
  await settle(window, () => doc.getElementById('dashsel').value === '7', 'shows the one chosen');
  const s2 = doc.getElementById('dashsel');
  s2.value = 'new'; s2.dispatchEvent(new window.Event('change'));
  assert.equal(s2.value, '7', 'New opens the dialog; the dropdown still shows the dashboard on screen');
  await settle(window, () => doc.getElementById('dash-name'), 'dialog');
  assert.ok(doc.getElementById('dash-mode-free').checked, 'free by default from +');
  doc.getElementById('dash-name').value = 'Another';
  click(doc.getElementById('dash-create'));
  await settle(window, () => seen.some((r) => r.method === 'POST' && r.url === 'api/layouts'), 'created');
  assert.deepEqual(JSON.parse(seen.find((r) => r.method === 'POST' && r.url === 'api/layouts').body),
                   { kind: 'dashboard', name: 'Another', mode: 'free' }, 'free copies nothing');
});

test('a free dashboard draws placed things at their cells, and only those', async () => {
  const { window, doc } = await boot(USER, null, freeRoutes(placed({ sonarr: { x: 4, y: 2 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('ul.ugrid.free'), 'free grid');
  const g = doc.querySelector('ul.ugrid.free');
  assert.equal(g.style.gridTemplateColumns, 'repeat(24, minmax(0, 1fr))');
  const keys = [...g.querySelectorAll('[data-key]')].map((li) => li.dataset.key);
  assert.deepEqual(keys, ['app:sonarr'], 'Calibre-Web has no cell: not on the page');
  const li = g.querySelector('[data-key="app:sonarr"]');
  assert.equal(li.style.gridColumn, '5 / span 4');
  assert.equal(li.style.gridRow, '3 / span 2');
  assert.equal(g.style.getPropertyValue('--free-cols'), '24', 'the cell lines follow the columns');
});

test('a 48-column free dashboard draws 48 columns and 48 columns of cell lines', async () => {
  const routes = freeRoutes(placed({ sonarr: { x: 8, y: 2 } }));
  const { window, doc } = await boot(USER, null,
    (u) => (u.startsWith('api/apps') && /layout=7/.test(u)) ? { ...routes(u), layout: { ...FREE, free_cols: 48 } } : routes(u),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('ul.ugrid.free'), 'free grid');
  const g = doc.querySelector('ul.ugrid.free');
  assert.equal(g.style.gridTemplateColumns, 'repeat(48, minmax(0, 1fr))');
  assert.equal(g.style.getPropertyValue('--free-cols'), '48');
  // Twice the columns, twice the rows: 43px pitch halved, minus the 10px gap.
  assert.match(g.style.gridTemplateRows, /, 11\.5px\)$/);
  assert.equal(g.style.getPropertyValue('--fg-title-h'), '33px', 'a title bar is two rows: still 33px');
});

test('on a 48-column grid a tile draws by its size on screen, not its cell count', async () => {
  const routes = freeRoutes(placed({ sonarr: { x: 8, y: 2, size: '6x4' } }));
  const { window, doc } = await boot(USER, null,
    (u) => (u.startsWith('api/apps') && /layout=7/.test(u)) ? { ...routes(u), layout: { ...FREE, free_cols: 48 } } : routes(u),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('ul.ugrid.free [data-key="app:sonarr"]'), 'tile');
  const li = doc.querySelector('[data-key="app:sonarr"]');
  assert.equal(li.style.gridColumn, '9 / span 6', 'it covers 6x4 cells');
  // ...and looks like the 3x2 it is on screen.
  assert.equal(li.dataset.base, window.eval("(function(){ var r = FREE_COLS; FREE_COLS = 24; var b = sizeBase('tile', '3x2'); FREE_COLS = r; return b; })()"));
});

test('changing the grid scales every placed thing both ways', async () => {
  const { window, doc, seen } = await boot(USER, null, freeRoutes(placed({ sonarr: { x: 4, y: 2 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('ul.ugrid.free'), 'free grid');
  window.eval('rescaleGrid(48)');
  await settle(window, () => seen.some((r) => r.method === 'PUT' && /\/grid$/.test(r.url)), 'saved');
  const body = JSON.parse(seen.find((r) => r.method === 'PUT' && /\/grid$/.test(r.url)).body);
  assert.equal(body.cols, 48);
  assert.deepEqual(body.tiles.sonarr, { x: 8, y: 4, size: '8x4' }, 'cell and size doubled both ways');
});

test('arranging a free dashboard: drag an app from the panel to a cell; overlaps are refused', async () => {
  const { window, doc, seen } = await boot(USER, null, freeRoutes(placed({ sonarr: { x: 0, y: 0 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('#widget-lib .wl-app'), 'the panel lists unplaced apps');
  assert.deepEqual([...doc.querySelectorAll('#widget-lib .wl-app .wl-name')].map((x) => x.textContent), ['Calibre-Web']);
  const g = doc.querySelector('ul.ugrid.free');
  // jsdom has no layout: every pointer is cell 0,0 -- where Sonarr already sits.
  drag(window, doc.querySelector('#widget-lib .wl-app'), g);
  assert.equal(seen.filter((r) => r.url === 'api/layouts/7/tiles').length, 0, 'refused: the cells are taken');
  // Move Sonarr off 0,0 by hand, then the drop lands.
  window.eval("APPS.filter(function (a) { return a.slug === 'sonarr'; })[0].x = 10; render();");
  drag(window, doc.querySelector('#widget-lib .wl-app'), doc.querySelector('ul.ugrid.free'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/tiles'), 'placed');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/7/tiles').body).tiles.books,
                   { ...(USER.apps.find((a) => a.slug === 'books').override), x: 0, y: 0 });
  await settle(window, () => doc.querySelector('ul.ugrid.free [data-key="app:books"]'), 'drawn at once');
});

test('on a free dashboard the panel shows All / Apps / Widgets, apps with their icons', async () => {
  const { window, doc } = await boot(USER, null, freeRoutes(placed({ sonarr: { x: 0, y: 0 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('#widget-lib .wl-chip'), 'chips');
  assert.deepEqual([...doc.querySelectorAll('#widget-lib .wl-chip')].map((x) => x.textContent), ['All', 'Apps', 'Widgets']);
  assert.ok(doc.querySelector('#widget-lib .wl-app .icon'), 'an app shows its icon');
  click(doc.querySelector('#widget-lib .wl-chip[data-filter="widgets"]'));
  assert.equal(doc.querySelectorAll('#widget-lib .wl-app').length, 0);
  assert.ok(doc.querySelectorAll('#widget-lib .wl-list li').length > 0, 'widgets only');
  click(doc.querySelector('#widget-lib .wl-chip[data-filter="apps"]'));
  assert.equal(doc.getElementById('widget-new-mine'), null, 'no New widget among the apps');
  assert.equal(JSON.parse(window.localStorage.getItem('nav.widgetlib')).filter, 'apps');
});

test('on a free dashboard a tile resizes by cells, down to one cell', async () => {
  const { window, doc, seen } = await boot(USER, null, freeRoutes(placed({ sonarr: { x: 0, y: 0 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('ul.ugrid.free [data-key="app:sonarr"] .resize-handle'), 'handle');
  const h = () => doc.querySelector('ul.ugrid.free [data-key="app:sonarr"] .resize-handle');
  h().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/tiles'), 'saved');
  assert.equal(JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/tiles').pop().body).tiles.sonarr.size, '5x2',
               'a span, not the next named size');
  assert.equal(window.minSpan('tile').join('x'), '1x1');
  assert.equal(window.minSpan('clock').join('x'), '2x1', 'a clock can be one row');
  assert.equal(window.minSpan('calendar').join('x'), '4x1', 'so can a venue strip');
});

test('a one-row venue strip is just the seven days, the name on hover', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'ticketmaster.venue', shape: 'calendar', data: { label: 'Barclays Center', view: 'week',
    strip: true, week_start: 0, legend: [{ label: 'Concert', series: 3 }],
    range: [window.calAdd(today, -10), window.calAdd(today, 30)],
    events: [{ date: today, title: '8 PM Show', series: 3 }] } }, { key: 'thin1', span: [8, 1] });
  assert.equal(el.querySelectorAll('.cal-sday').length, 7);
  assert.equal(el.querySelector('.cal-head'), null, 'no header');
  assert.equal(el.querySelector('.cal-skey'), null, 'no key');
  assert.match(el.title, /Barclays Center — Concert/);
});

// --- groups on a free page ------------------------------------------------------------

function freeWith(groups, apps) {
  const lay = { ...FREE, free_groups: groups };
  return (u) => {
    if (u.startsWith('api/apps') && /layout=7/.test(u)) { return { ...USER, apps, layout: lay }; }
    return freeRoutes(apps)(u);
  };
}

test('a growing group packs its members and grows; a frame is drawn behind what sits in it', async () => {
  const apps = placed({ sonarr: { category: 'fg:g1' }, books: { x: 13, y: 1 } });
  const groups = [{ id: 'g1', name: 'Media', kind: 'dynamic', x: 0, y: 0, w: 8, h: 2 },
                  { id: 'f1', name: 'Books', kind: 'static', x: 12, y: 0, w: 8, h: 4 }];
  const { window, doc } = await boot(USER, null, freeWith(groups, apps), (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('li.fgroup[data-key="g:g1"] ul.fg-body [data-key="app:sonarr"]'), 'member');
  const dyn = doc.querySelector('li.fgroup[data-key="g:g1"]');
  assert.equal(dyn.querySelector('.fg-name').textContent, 'Media');
  assert.equal(dyn.style.gridRow, '1 / span 3', 'title row + the member (M = 2 rows)');
  assert.equal(dyn.querySelector('ul.fg-body').style.gridTemplateColumns, 'repeat(8, minmax(0, 1fr))', 'its own width');
  const frame = doc.querySelector('li.fgroup[data-key="g:f1"]');
  assert.equal(frame.style.gridColumn, '13 / span 8');
  // The framed tile is a page item at its own cell, not inside the frame element.
  assert.equal(frame.querySelector('[data-key="app:books"]'), null);
  assert.equal(doc.querySelector('ul.ugrid.free > [data-key="app:books"]').style.gridColumn, '14 / span 4');
});

test('what may go where: items avoid items and growing groups; frames may hold items', async () => {
  const apps = placed({ books: { x: 13, y: 1 } });
  const groups = [{ id: 'g1', name: 'G', kind: 'dynamic', x: 0, y: 0, w: 8, h: 2 },
                  { id: 'f1', name: 'F', kind: 'static', x: 12, y: 0, w: 8, h: 4 }];
  const { window, doc } = await boot(USER, null, freeWith(groups, apps), (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('li.fgroup'), 'groups');
  const fits = (r, what, skip) => window.freeFits(r, what, skip || '');
  assert.equal(fits({ x: 2, y: 0, w: 4, h: 2 }, 'item'), false, 'not over a growing group');
  assert.equal(fits({ x: 17, y: 2, w: 2, h: 2 }, 'item'), true, 'inside a frame is fine');
  assert.equal(fits({ x: 13, y: 1, w: 4, h: 2 }, 'item'), false, 'not over another item');
  assert.equal(fits({ x: 13, y: 1, w: 4, h: 2 }, 'item', 'app:books'), true, 'except itself');
  assert.equal(fits({ x: 6, y: 0, w: 8, h: 2 }, 'static'), false, 'groups never overlap');
  assert.equal(fits({ x: 0, y: 10, w: 8, h: 2 }, 'dynamic'), true);
  assert.equal(fits({ x: 20, y: 0, w: 6, h: 2 }, 'item'), false, 'not past the last column');
});

test('arranging: drag "+ Group" onto the page; drop an app into a growing group', async () => {
  const apps = placed({ books: { x: 12, y: 0 } });      // something on the page, so it paints
  const groups = [{ id: 'g1', name: 'G', kind: 'dynamic', x: 0, y: 6, w: 8, h: 2 }];
  const { window, doc, seen } = await boot(USER, null, freeWith(groups, apps), (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.getElementById('group-new'), 'the + Group button');
  // jsdom: every pointer is cell 0,0 -- free, since the group sits at row 6.
  const g = drag(window, doc.getElementById('group-new'), doc.querySelector('ul.ugrid.free'));
  // The v1.10.0 bug: the drag allowed 'copy', the page answered 'move', and
  // Chrome refused the drop. jsdom doesn't enforce that -- so assert it.
  assert.equal(g.dt.effectAllowed, 'copy');
  assert.equal(g.dt.dropEffect, 'copy', 'the drop effect must be one the drag allowed');
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/free-groups'), 'groups saved');
  const sent = JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/free-groups').pop().body).groups;
  assert.equal(sent.length, 2);
  assert.deepEqual({ ...sent[1], id: 'x' }, { id: 'x', name: 'New group', kind: 'static', x: 0, y: 0, w: 8, h: 4 });
  // An app from the panel onto the growing group's own grid: it joins, in order.
  const body = doc.querySelector('li.fgroup[data-key="g:g1"] ul.fg-body');
  const app = [...doc.querySelectorAll('#widget-lib .wl-app')].find((li) => li.textContent.includes('Sonarr'));
  drag(window, app, body);
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/order'), 'order saved');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/7/order').body),
                   { category: 'fg:g1', items: [{ app: 'sonarr' }] });
  await settle(window, () => doc.querySelector('li.fgroup[data-key="g:g1"] [data-key="app:sonarr"]'), 'drawn inside');
  assert.ok(![...doc.querySelectorAll('#widget-lib .wl-app')].some((li) => li.textContent.includes('Sonarr')),
            'no longer offered in the panel');
});

// --- shapes -------------------------------------------------------------------------

const SHAPES = [
  { id: 'g1', name: 'G', kind: 'static', x: 0, y: 6, w: 8, h: 4 },
  { id: 's1', name: '', kind: 'shape', x: 0, y: 0, w: 6, h: 3, z: -1,
    look: { form: 'ellipse', fill: 'blue', fill_a: 20, line: 'ink', line_w: 3, line_s: 'dashed' } },
  { id: 's2', name: '', kind: 'shape', x: 2, y: 1, w: 6, h: 1, z: 1,
    look: { form: 'hline', fill_a: 100, line: 'red', line_w: 2, line_s: 'solid' } }
];

test('shapes draw on their layers, in order, and stay off a phone', async () => {
  const apps = placed({ books: { x: 1, y: 1 } });      // under both shapes: overlapping is allowed
  const { window, doc } = await boot(USER, null, freeWith(SHAPES, apps), (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('li.fshape'), 'shapes');
  const back = doc.querySelector('li.fshape[data-key="g:s1"]'), front = doc.querySelector('li.fshape[data-key="g:s2"]');
  assert.ok(back.classList.contains('fs-back') && front.classList.contains('fs-front'));
  assert.ok(back.querySelector('.fs-art.fs-ellipse') && front.querySelector('.fs-art.fs-hline'));
  assert.match(back.querySelector('.fs-art').style.background, /series-1.*20%/, 'fill at its opacity');
  assert.equal(back.querySelector('.fs-tools'), null, 'no controls outside arranging');
  const order = [...doc.querySelectorAll('ul.ugrid.free > li[data-key]')].map((li) => li.dataset.key);
  assert.ok(order.indexOf('g:g1') < order.indexOf('g:s1') && order.indexOf('g:s1') < order.indexOf('g:s2'),
            'frames, then shapes bottom to top');
  assert.ok(doc.querySelector('[data-key="app:books"] a.app'), 'the tile under them is drawn');
  // A phone: reading order, no cells -- and no shapes.
  Object.defineProperty(doc.getElementById('out'), 'clientWidth', { configurable: true, get: () => 400 });
  window.dispatchEvent(new window.Event('resize'));
  await settle(window, () => !doc.querySelector('ul.ugrid.free-cells'), 'narrow');
  assert.equal(doc.querySelector('li.fshape'), null);
});

test('arranging shapes: + Shape draws one behind the tiles; ↑ steps it past them; a shape overlaps anything', async () => {
  const apps = placed({ books: { x: 0, y: 0 } });
  const { window, doc, seen } = await boot(USER, null, freeWith(SHAPES.slice(0, 2), apps),
    (w) => { w.localStorage.setItem('nav.layout', '7'); w.confirm = () => true; });
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.getElementById('shape-new') && doc.querySelector('li.fshape .fs-tools'), 'arranging');
  assert.equal(window.freeFits({ x: 0, y: 0, w: 4, h: 2 }, 'shape', 'newshape'), true, 'over a tile is fine');
  const saves = () => seen.filter((r) => r.url === 'api/layouts/7/free-groups');
  const last = () => JSON.parse(saves().pop().body).groups;
  // jsdom: every pointer is cell 0,0 -- on top of the tile, which a shape may be.
  const d = drag(window, doc.getElementById('shape-new'), doc.querySelector('ul.ugrid.free'));
  assert.equal(d.dt.dropEffect, 'copy', 'the drop effect must be one the drag allowed');
  await settle(window, () => saves().length === 1, 'saved');
  let got = last();
  assert.equal(got.length, 3);
  const made = got[2];
  assert.equal(made.kind, 'shape');
  assert.equal(made.z, -1, 'on top of the layer behind the tiles');
  assert.equal(got[1].z, -2, 'the older shape is now below it');
  assert.deepEqual([made.x, made.y], [0, 0]);
  // ↑ once: past the tiles, into the front layer.
  await settle(window, () => doc.querySelector(`li.fshape[data-key="g:${made.id}"] .fs-up`), 'drawn');
  click(doc.querySelector(`li.fshape[data-key="g:${made.id}"] .fs-up`));
  await settle(window, () => saves().length === 2, 'restacked');
  got = last();
  assert.deepEqual(got.map((g) => g.z), [undefined, -1, 1]);
  assert.ok(doc.querySelector(`li.fshape[data-key="g:${made.id}"]`).classList.contains('fs-front'));
  // ↓ on the bottom one: it is already at the bottom, nothing to save.
  click(doc.querySelector('li.fshape[data-key="g:s1"] .fs-down'));
  assert.equal(saves().length, 2);
  // The picker: form, fill none (transparent), line style -- each saved.
  click(doc.querySelector('li.fshape[data-key="g:s1"] .fs-style'));
  const pk = doc.getElementById('bg-picker');
  assert.ok(pk.classList.contains('shape-picker'));
  click(pk.querySelector('.fs-pressed button[data-v="rect"]'));
  click(pk.querySelectorAll('.bg-swatches')[0].querySelector('.bg-sw[data-c=""]'));
  click(pk.querySelector('.fs-pressed button[data-v="dotted"]'));
  await settle(window, () => saves().length === 5, 'each choice saved');
  const s1 = last().find((g) => g.id === 's1');
  assert.equal(s1.look.form, 'rect');
  assert.equal(s1.look.fill, undefined, 'no fill: transparent');
  assert.equal(s1.look.line_s, 'dotted');
  click(pk.querySelector('.fs-pressed button[data-v="hline"]'));
  assert.ok(pk.querySelector('.fs-slider').hidden, 'a line has no fill to set');
  // Delete.
  click(doc.querySelector('li.fshape[data-key="g:s1"] .fs-del'));
  await settle(window, () => !last().some((g) => g.id === 's1'), 'deleted');
});

// --- backgrounds --------------------------------------------------------------------

test('page background: the bar\'s 🎨 picks a theme colour, saved on the layout and painted', async () => {
  const { window, doc, seen } = await boot(USER, null, freeRoutes(placed({ sonarr: { x: 0, y: 0 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.body.classList.contains('edit-mode'), 'edit mode');
  click(doc.getElementById('edit-bg-btn'));
  const sw = doc.querySelector('#bg-picker .bg-sw[data-c="green"]');
  assert.ok(sw, 'the picker offers the theme colours');
  click(sw);
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/style'), 'saved');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/7/style').body), { bg: { c: 'green' } });
  assert.match(doc.body.style.background, /series-3/, 'mixed from the palette, so it follows the theme');
  click(doc.querySelector('#bg-picker .bg-sw[data-c=""]'));
  await settle(window, () => JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/style').pop().body).bg === null, 'cleared');
});

test('a tile is drawn in its colour; editing a tile on a free page keeps its place and colour', async () => {
  const { window, doc, seen } = await boot(USER, null,
    freeRoutes(placed({ sonarr: { x: 3, y: 1, colour: 'violet', override: { x: 3, y: 1, colour: 'violet' } } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('[data-key="app:sonarr"] a.app'), 'tile');
  assert.match(doc.querySelector('[data-key="app:sonarr"] a.app').style.background, /series-7/);
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  // Edit mode's own redraw (after its fetches) replaces the tiles: click the
  // one drawn for editing, once the panel says that redraw is done.
  await settle(window, () => doc.body.classList.contains('edit-mode') &&
                             doc.querySelector('#widget-lib .wl-chip') &&
                             doc.querySelector('ul.ugrid.free [data-key="app:sonarr"] .resize-handle'), 'edit');
  click(doc.querySelector('ul.ugrid.free [data-key="app:sonarr"] a.app'));
  await settle(window, () => doc.getElementById('editor-colour'), 'editor');
  assert.equal(doc.getElementById('editor-colour').textContent, 'violet');
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/tiles'), 'saved');
  const f = JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/tiles').pop().body).tiles.sonarr;
  assert.equal(f.x, 3); assert.equal(f.y, 1, 'still on the page');
  assert.equal(f.colour, 'violet');
});

test('a group takes a background from its title\'s 🎨', async () => {
  const apps = placed({ books: { x: 12, y: 0 } });
  const groups = [{ id: 'g1', name: 'G', kind: 'static', x: 0, y: 4, w: 8, h: 3 }];
  const { window, doc, seen } = await boot(USER, null, freeWith(groups, apps), (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('li.fgroup .fg-btn[title="Background"]'), 'button');
  click(doc.querySelector('li.fgroup .fg-btn[title="Background"]'));
  click(doc.querySelector('#bg-picker .bg-sw[data-c="amber"]'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/free-groups'), 'saved');
  assert.deepEqual(JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/free-groups').pop().body).groups[0].bg, { c: 'amber' });
  assert.match(doc.querySelector('li.fgroup').style.background, /series-4/);
});

test('page background: upload a picture -- shrunk, sent, and used as the image', async () => {
  const sha = 'ab'.repeat(32);
  const base = freeRoutes(placed({ sonarr: { x: 0, y: 0 } }));
  const { window, doc, seen } = await boot(USER, null,
    (u) => (u === 'api/images' ? { ok: true, url: 'api/images/' + sha } : base(u)),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.body.classList.contains('edit-mode') && doc.querySelector('#widget-lib .wl-chip'), 'edit mode');
  click(doc.getElementById('edit-bg-btn'));
  // jsdom has no canvas: stand in for the shrinking, keep everything after it real.
  window.shrinkImage = () => Promise.resolve(new window.Blob(['jpegbytes'], { type: 'image/jpeg' }));
  const input = doc.querySelector('#bg-picker input[type=file]');
  Object.defineProperty(input, 'files', { value: [new window.File(['x'], 'beach.heic')] });
  input.dispatchEvent(new window.Event('change'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/style'), 'background saved');
  assert.ok(seen.some((r) => r.url === 'api/images' && r.method === 'GET'), 'your uploads are listed');
  assert.ok(seen.some((r) => r.url === 'api/images' && r.method === 'POST'), 'the picture is sent');
  assert.deepEqual(JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/style').pop().body),
                   { bg: { img: 'api/images/' + sha } });
  assert.match(doc.body.style.background, new RegExp('api/images/' + sha));
});

test('the picker lists your uploads: click one to use it, x to delete it; a tile can take a picture', async () => {
  const sha = 'cd'.repeat(32);
  const base = freeRoutes(placed({ sonarr: { x: 0, y: 0, override: { x: 0, y: 0 } } }));
  const { window, doc, seen } = await boot(USER, null,
    (u) => (u === 'api/images' ? { images: [{ url: 'api/images/' + sha, bytes: 1000, used: 0 }] }
          : u === 'api/images/' + sha ? { ok: true, gone: true } : base(u)),
    (w) => { w.localStorage.setItem('nav.layout', '7'); w.confirm = () => true; });
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.body.classList.contains('edit-mode') && doc.querySelector('#widget-lib .wl-chip') &&
                             doc.querySelector('ul.ugrid.free [data-key="app:sonarr"] .resize-handle'), 'edit');
  // A tile's Background takes a picture from your uploads.
  click(doc.querySelector('ul.ugrid.free [data-key="app:sonarr"] a.app'));
  await settle(window, () => doc.getElementById('editor-colour'), 'editor');
  click(doc.getElementById('editor-colour'));
  await settle(window, () => doc.querySelector('#bg-picker .bg-thumb-use'), 'your images');
  click(doc.querySelector('#bg-picker .bg-thumb-use'));
  assert.equal(doc.getElementById('editor-colour').textContent, 'picture');
  doc.getElementById('editor-save').click();
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/tiles'), 'saved');
  assert.equal(JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/tiles').pop().body).tiles.sonarr.image,
               'api/images/' + sha);
  // Deleting goes to the server, which decides.
  click(doc.getElementById('edit-bg-btn'));
  await settle(window, () => doc.querySelector('#bg-picker .bg-thumb-del'), 'thumb');
  click(doc.querySelector('#bg-picker .bg-thumb-del'));
  await settle(window, () => seen.some((r) => r.method === 'DELETE' && r.url === 'api/images/' + sha), 'DELETE');
});

test('access: a click stages a change, and Open PR sends them', async () => {
  let pending = [];
  const view = () => ({
    enabled: true, repo: 'o/lab', base: 'main', last_pr: null,
    groups: [{ name: 'family', managed: true, path: 'tf/a.tf' }, { name: 'nav-admins', managed: false, path: 'tf/a.tf' }],
    users: [{ pk: 9, username: 'carol', name: 'Carol', email: 'c@example.com', groups: [], live: [], drift: [],
              apps: [{ slug: 'books', name: 'Calibre-Web' }],
              gains: pending.length ? ['Jotty'] : [], losses: [], unknown: [] }],
    pending });
  const { window, doc, seen } = await boot(APPS, null, (u, o) => {
    if (u === 'api/admin/access') { return view(); }
    if (u === 'api/admin/access/changes') { pending = [{ id: 1, pk: 9, name: 'carol', group: 'family', action: 'add' }]; return { pending }; }
    if (u === 'api/admin/access/pr') { pending = []; return { url: 'https://github.com/o/lab/pull/7' }; }
    return null;
  });
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelectorAll('.acc-cell').length === 2, 'matrix');
  const [fam, admins] = doc.querySelectorAll('.acc-cell');
  assert.ok(admins.disabled, 'a group whose membership is not in Terraform is read-only');
  assert.equal(doc.getElementById('adminpage-save').hidden, true, 'no Open PR until something is staged');
  fam.click();
  await settle(window, () => doc.querySelector('.acc-staged'), 'staged cell');
  const post = seen.find((r) => r.url === 'api/admin/access/changes' && r.method === 'POST');
  assert.deepEqual(JSON.parse(post.body), { pk: 9, group: 'family', add: true, name: 'carol' });
  assert.equal(doc.querySelector('.acc-gain').textContent, ' +1');
  assert.match(doc.querySelector('.acc-gain').title, /Jotty/, 'the names are in the hover');
  assert.equal(doc.getElementById('adminpage-save').textContent, 'Open PR (1)');
  doc.getElementById('adminpage-save').click();
  await settle(window, () => /Pull request opened/.test(doc.getElementById('adminpage-note').textContent), 'pr link');
  assert.ok(seen.some((r) => r.url === 'api/admin/access/pr' && r.method === 'POST'));
});

test('access: + Add person checks the name, creates, stages groups and outside access, and shows the result', async () => {
  let pending = [], emails = [];
  const view = () => ({
    enabled: true, repo: 'o/lab', base: 'main', last_pr: null,
    groups: [{ name: 'family', managed: true, path: 'tf/a.tf' }, { name: 'staff', managed: true, path: 'tf/a.tf' },
             { name: 'legacy', managed: false, path: 'tf/a.tf' }],
    users: [{ pk: 9, username: 'carol', name: 'Carol', email: 'c@example.com', groups: [], live: [], drift: [],
              apps: [], gains: [], losses: [], unknown: [] }],
    pending, pending_emails: emails,
    add_person: { groups: ['family'], home_domain: 'home.test', outside_access: true, outside_file: 'cf/imported.tf' } });
  const { window, doc, seen } = await boot(APPS, null, (u) => {
    if (u.startsWith('api/admin/access/people/check')) {
      const last = JSON.parse(seen[seen.length - 1].body);
      return { taken: last.username === 'carol' ? ['username'] : [], outside: last.email ? !last.email.endsWith('@home.test') : null };
    }
    if (u === 'api/admin/access/people') {
      pending = [{ id: 2, pk: 12, name: 'alex', group: 'family', action: 'add' }];
      emails = [{ email: 'alex@mail.test', pk: 12, name: 'alex' }];
      return { pk: 12, username: 'alex', name: 'Alex Doe', email: 'alex@mail.test', groups: ['family'],
               signin: { way: 'password', password: 'Start1Pass2Word3' }, edge: { outside: true, status: 'staged', file: 'cf/imported.tf' } };
    }
    if (u.startsWith('api/admin/access')) { return view(); }
    return null;
  });
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.getElementById('acc-add-person'), 'add person button');
  doc.getElementById('acc-add-person').click();
  const dlg = doc.getElementById('person-dlg');
  assert.ok(dlg, 'the dialog opens');
  const create = doc.getElementById('person-create');
  assert.ok(create.disabled, 'Create is greyed until the form is valid');
  const groupBtns = [...dlg.querySelectorAll('.person-groups .person-choice')];
  assert.deepEqual(groupBtns.map((b) => [b.textContent, b.getAttribute('aria-pressed')]),
                   [['family', 'true'], ['staff', 'false']], 'managed groups only, the default pressed');
  assert.equal(doc.getElementById('person-password').value, '', 'no password typed: nav makes one');
  const type = (id, v) => { const i = doc.getElementById(id); i.value = v; i.dispatchEvent(new window.Event('input')); };
  type('person-username', 'carol');
  type('person-name', 'Alex Doe');
  type('person-email', 'alex@mail.test');
  await settle(window, () => dlg.querySelector('.person-ind-bad'), 'taken username flagged', 1000);
  assert.match(dlg.querySelector('.person-ind-bad').title, /Already in Authentik/);
  assert.ok(create.disabled, 'a taken username keeps Create greyed');
  type('person-username', 'alex');
  await settle(window, () => !create.disabled, 'Create enabled once the check clears', 1000);
  assert.match(dlg.querySelector('.person-edge').textContent, /Outside access: staged/);
  type('person-password', 'short');
  assert.ok(create.disabled, 'a typed password must be 8+ characters');
  type('person-password', '');
  await settle(window, () => !create.disabled, 'empty is fine: nav makes one', 1000);
  create.click();
  await settle(window, () => doc.getElementById('person-done'), 'result');
  const post = seen.find((r) => r.url === 'api/admin/access/people' && r.method === 'POST');
  assert.deepEqual(JSON.parse(post.body), { username: 'alex', name: 'Alex Doe', email: 'alex@mail.test',
                                            password: '', groups: ['family'] });
  assert.equal(doc.getElementById('person-secret').textContent, 'Start1Pass2Word3', 'the starting password, shown once');
  assert.match(dlg.textContent, /Authentik user alex \(12\)/);
  assert.match(dlg.textContent, /Groups staged: family/);
  assert.match(dlg.textContent, /Outside access staged/);
  assert.match(dlg.textContent, /Open PR, then merge it and run terraform apply/);
  doc.getElementById('person-done').click();
  await settle(window, () => doc.getElementById('adminpage-save').textContent === 'Open PR (2)', 'two staged: a group and an address');
  assert.ok(!doc.getElementById('person-dlg'), 'closed');
  assert.match(doc.querySelector('.acc-edge-staged').textContent, /alex@mail.test/);
});

test('admin mode: tabs across the top; only Templates keeps the sidebar and tiles', async () => {
  const { window, doc } = await boot(APPS, null, (u) => u.startsWith('api/admin/connections') ? { can_store: false, connections: [] } : null);
  await enterAdmin(window, doc);
  const sel = () => doc.querySelector('#admintabs [aria-selected="true"]').dataset.tab;
  assert.equal(sel(), 'templates', 'admin mode opens on Templates');
  assert.equal(doc.body.classList.contains('admin-page'), false);
  assert.equal(doc.getElementById('adminpage').hidden, true);
  openConn(doc, 'integrations');
  assert.equal(sel(), 'connections');
  assert.equal(doc.getElementById('admin-sub-integrations').getAttribute('aria-pressed'), 'true');
  assert.ok(doc.body.classList.contains('admin-page'), 'a page tab hides the tiles and sidebar (CSS on body.admin-page)');
  assert.equal(doc.getElementById('adminpage').hidden, false);
  assert.equal(doc.getElementById('adminpage-title').textContent, 'Connections');
  assert.equal(doc.getElementById('admin-tab-access').textContent, 'Users', 'Access is called Users');
  click(doc.getElementById('admin-tab-templates'));
  assert.equal(doc.body.classList.contains('admin-page'), false);
  click(doc.getElementById('admin-tab-site'));
  click(doc.getElementById('admin-done'));
  assert.equal(doc.body.classList.contains('admin-mode'), false, 'Done leaves admin mode');
  assert.equal(doc.body.classList.contains('admin-page'), false, 'and drops the page');
});

test('a subgroup is drawn inside its parent, and group and tile text styles apply', async () => {
  const payload = {
    ...APPS,
    layout: { ...DEFAULT_LAYOUT, group_parents: { Photos: 'Media' },
              group_style: { Media: { heading: { font: 'serif', colour: '#c0392b' }, name: { weight: 700 } } } },
    apps: [
      { ...APPS.apps[0], text_style: { name: { italic: true } } },
      { slug: 'immich', name: 'Immich', url: 'https://i.example.com', description: 'Photos', category: 'Photos',
        icon: '', clicks_mine: 0, clicks_all: 0, order: 0, base: { name: 'Immich', category: 'Photos' }, override: {} }
    ]
  };
  const { doc } = await boot(payload);
  const media = doc.querySelector('#out > section.grp[data-cat="Media"]');
  assert.ok(media, 'Media is a top-level group');
  assert.ok(media.querySelector('.subgroups section.grp-sub[data-cat="Photos"]'), 'Photos is drawn inside it');
  assert.equal(doc.querySelectorAll('#out > section.grp[data-cat="Photos"]').length, 0, 'and not on its own');
  assert.equal(media.querySelector('h2.cat span:not(.chev)').style.color, 'rgb(192, 57, 43)', 'heading colour');
  const sonarr = [...doc.querySelectorAll('a.app')].find((a) => /Sonarr/.test(a.textContent)).querySelector('.name');
  assert.equal(sonarr.style.fontWeight, '700', "the group's tile-name weight");
  assert.equal(sonarr.style.fontStyle, 'italic', "and the tile's own italic over it");
});

test('text blocks: the page cleans formatting again before drawing it', async () => {
  const { window } = await boot();
  const out = window.cleanRich('<h2 style="text-align:center" onclick="x()">Hi</h2><script>bad()</script>' +
    '<a href="javascript:alert(1)">l</a><img src="http://x/i.png"><p><b>ok</b><font>kept text</font></p>');
  assert.ok(!/script|onclick|javascript|<img|<font/.test(out), out);
  assert.ok(/<h2 style="text-align: center;">Hi<\/h2>/.test(out), 'formatting stays');
  assert.ok(/<b>ok<\/b>kept text/.test(out), "an unknown wrapper's text stays");
});

test('a tile whose address is /?dashboard=<id> switches dashboards in place', async () => {
  const payload = { ...APPS, apps: [...APPS.apps, { slug: 'kids', name: 'Kids page', url: '/?dashboard=7', description: '',
    category: 'Media', icon: '', clicks_mine: 0, clicks_all: 0, order: 2, base: { name: 'Kids page' }, override: {} }] };
  const { window, doc, seen } = await boot(payload);
  assert.equal(window.dashboardLinkId('/?dashboard=7'), '7');
  assert.equal(window.dashboardLinkId('/?dashboard=default'), 'default');
  assert.equal(window.dashboardLinkId('https://x/?dashboard=7'), null);
  const t = [...doc.querySelectorAll('a.app')].find((a) => /Kids page/.test(a.textContent));
  assert.notEqual(t.target, '_blank', 'never a new tab');
  click(t);
  await settle(window, () => seen.some((r) => /api\/apps\?.*layout=7/.test(r.url)), 'reload with layout 7');
  assert.equal(window.localStorage.getItem('nav.layout'), '7', 'this device now shows dashboard 7');
});

// --- where you are, in the URL (urlstate.js) ---------------------------------

const qOf = (window) => new window.URL(window.location.href).searchParams;
const URL_CONNS = { can_store: true, connections: [
  { slug: 'sonarr', label: 'Sonarr', url: 'http://s', public_url: 'https://s', default_url: 'http://s', key: 'stored', hint: '…1',
    uses: ['widgets'], health: { tries: 3, errors: 0, last_error: null, last_ok: 1 } },
  { slug: 'mealie', label: 'Mealie', url: 'http://m', public_url: 'https://m', default_url: 'http://m', key: 'none', hint: null,
    uses: ['widgets', 'accounts'], note: 'an admin token',
    health: { tries: 4, errors: 1, last_error: { at: 1700000000, ok: false, detail: 'HTTP 401' }, last_ok: 1 } },
  { slug: 'immich', label: 'Immich', url: 'http://i', public_url: 'https://i', default_url: 'http://i', key: 'unreadable', hint: null,
    uses: ['accounts'], note: 'an admin key' }] };
const urlBodies = (u) => u === 'api/admin/connections' ? URL_CONNS
  : u === 'api/admin/access' ? { enabled: false }
  : u.startsWith('api/admin/access/apps') ? { apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', error: null, count: 0 }], people: [], orphans: {} }
  : null;

test('a link to an admin page opens it: tab, connection, and the sidebar shows each one\'s state', async () => {
  const { window, doc } = await boot(APPS, null, urlBodies, null, 'https://nav.example.com/?admin=users&conn=mealie');
  await settle(window, () => doc.querySelector('.conn-item[aria-current="true"]'), 'connection chosen');
  assert.ok(doc.body.classList.contains('admin-mode'), 'admin mode from the link');
  assert.equal(doc.getElementById('adminpage-title').textContent, 'Connections', 'an old ?admin=users link opens Connections');
  assert.equal(doc.getElementById('admin-sub-users').getAttribute('aria-pressed'), 'true', '…on User management');
  assert.deepEqual([...doc.querySelectorAll('.conn-item')].map((b) => b.dataset.slug), ['mealie', 'immich'], 'only this page\'s');
  assert.equal(doc.querySelector('.conn-item[aria-current="true"]').dataset.slug, 'mealie');
  const cards = [...doc.querySelectorAll('fieldset.conn')];
  assert.deepEqual(cards.map((c) => [c.dataset.slug, c.hidden]), [['mealie', false], ['immich', true]], 'its card alone');
  // State as indicators with words on hover (and press-and-hold).
  const mealie = doc.querySelector('.conn-item[data-slug="mealie"]');
  assert.ok(mealie.querySelector('.conn-ind').classList.contains('conn-key-none'));
  assert.equal(mealie.querySelector('.conn-ind').title, 'No key');
  assert.equal(mealie.querySelector('.conn-dot').hidden, false, 'a recent failure: red dot');
  assert.match(mealie.querySelector('.conn-dot').title, /1 of the last 4 tries failed/);
  const immich = doc.querySelector('.conn-item[data-slug="immich"]');
  assert.ok(immich.querySelector('.conn-ind').classList.contains('conn-key-unreadable'));
  assert.equal(qOf(window).get('conn'), 'mealie', 'the URL keeps saying so');
  assert.equal(qOf(window).get('admin'), 'connections', 'the URL says where it is now');
  assert.equal(qOf(window).get('sub'), 'users');
});

test('a link to App accounts, pivoted, wins over what the browser remembers', async () => {
  const { window, doc } = await boot(APPS, null, urlBodies,
    (w) => { w.localStorage.setItem('nav.accessView', JSON.stringify({ mode: 'groups', pivot: false })); },
    'https://nav.example.com/?admin=access&view=apps&pivot=1');
  await settle(window, () => doc.querySelector('.acc-apps-table'), 'app accounts');
  assert.ok(doc.querySelector('.acc-apps-table').classList.contains('acc-pivoted'));
  assert.equal(qOf(window).get('view'), 'apps');
  doc.querySelector('.acc-switch [data-view="groups"]').click();
  assert.equal(qOf(window).get('view'), 'groups', 'a move writes the URL');
  assert.equal(qOf(window).get('pivot'), null, 'pivot only means something for App accounts');
});

test('Back and Forward move between admin pages and connections; a URL for an admin is ignored for others', async () => {
  const { window, doc } = await boot(APPS, null, urlBodies);
  await enterAdmin(window, doc);
  assert.equal(qOf(window).get('admin'), 'templates');
  openConn(doc, 'integrations');
  await settle(window, () => doc.querySelector('.conn-item[aria-current="true"]'), 'integrations');
  assert.equal(qOf(window).get('conn'), 'sonarr', 'the first connection, shown');
  doc.querySelector('.conn-item[data-slug="mealie"]').click();
  assert.equal(qOf(window).get('conn'), 'mealie');
  window.history.back();
  await settle(window, () => qOf(window).get('conn') === 'sonarr' &&
    doc.querySelector('.conn-item[aria-current="true"]').dataset.slug === 'sonarr', 'back to Sonarr');
  window.history.back();
  await settle(window, () => doc.getElementById('adminpage').hidden, 'back to Templates');
  assert.equal(qOf(window).get('admin'), 'templates');
  window.history.forward();
  await settle(window, () => doc.getElementById('adminpage-title').textContent === 'Connections' &&
    !doc.getElementById('adminpage').hidden, 'forward to Integrations');

  const other = await boot({ ...APPS, admin: false }, null, urlBodies, null, 'https://nav.example.com/?admin=users&conn=mealie');
  await settle(other.window, () => other.window.location.search === '', 'URL tidied');
  assert.ok(!other.doc.body.classList.contains('admin-mode'), 'no admin UI for a non-admin');
});

test('Back from a page with unsaved changes asks; staying keeps the page and its URL', async () => {
  let asked = 0;
  const { window, doc } = await boot(APPS, null, urlBodies, (w) => { w.confirm = () => { asked++; return false; }; });
  await enterAdmin(window, doc);
  openConn(doc, 'integrations');
  await settle(window, () => doc.querySelector('.conn-item[aria-current="true"]'), 'integrations');
  const card = doc.querySelector('fieldset.conn[data-slug="sonarr"]');
  const typeIn = (el, v) => { el.value = v; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
  typeIn(card.querySelectorAll('input')[0], 'http://elsewhere');
  assert.equal(doc.querySelector('.conn-item[data-slug="sonarr"] .conn-dirty').hidden, false, 'marked unsaved');
  // Looking at another connection keeps the edit.
  doc.querySelector('.conn-item[data-slug="mealie"]').click();
  assert.equal(card.hidden, true);
  assert.equal(card.querySelectorAll('input')[0].value, 'http://elsewhere', 'the edit survives');
  assert.equal(doc.getElementById('adminpage-save').disabled, false);
  window.history.back();   // to sonarr: same page, no question
  await settle(window, () => qOf(window).get('conn') === 'sonarr', 'back within the page');
  assert.equal(asked, 0);
  window.history.back();   // to Templates: leaving the page
  await settle(window, () => asked === 1, 'asked');
  await settle(window, () => qOf(window).get('admin') === 'connections', 'URL put back');
  assert.equal(doc.getElementById('adminpage-title').textContent, 'Connections', 'stayed');
  assert.equal(card.querySelectorAll('input')[0].value, 'http://elsewhere');
});

test('a dashboard stays in the URL, and leaving admin returns to it', async () => {
  const { window, doc } = await boot(APPS, null, urlBodies, null, 'https://nav.example.com/?dashboard=7');
  await settle(window, () => doc.querySelector('a.app'), 'tiles');
  assert.equal(qOf(window).get('dashboard'), '7', 'kept, so a refresh shows the same one');
  await enterAdmin(window, doc);
  assert.equal(qOf(window).get('dashboard'), null);
  assert.equal(qOf(window).get('admin'), 'templates');
  doc.getElementById('admin-done').click();
  await settle(window, () => qOf(window).get('dashboard') === '7', 'back to the dashboard URL');
});

test('access: + beside a person makes accounts: a way per app, one password, an existing one by hand', async () => {
  const APPV = {
    apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', signin: 'own', error: null, count: 1,
             create: [{ id: 'create', label: 'Create', needs: 'password', login: 'username', hint: '' }] },
           { key: 'plex', label: 'Plex', apps: ['plex'], provision: 'manual', signin: 'plex', error: null, count: 1,
             create: [{ id: 'invite', label: 'Invite', needs: 'none', login: 'email', hint: '' },
                      { id: 'managed', label: 'Managed profile', needs: 'none', login: 'name', hint: '' }] },
           { key: 'choreboard', label: 'Choreboard', apps: ['choreboard'], provision: 'first', signin: 'header', error: null, count: 2, create: null },
           { key: 'jellyseerr', label: 'Jellyseerr', apps: ['jellyseerr'], provision: 'first', signin: 'jellyfin', error: null, count: 0, create: null }],
    people: [{ pk: 9, name: 'Liz', email: 'liz@x', username: 'liz',
               cells: { jellyfin: { status: 'missing', provision: 'manual' }, plex: { status: 'missing', provision: 'manual' },
                        choreboard: { status: 'missing', provision: 'first' }, jellyseerr: { status: 'missing', provision: 'first' } } }],
    orphans: { choreboard: [{ login: 'Lizzie', key: 'lizzie', role: 'user' }] }
  };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/admin/access' ? { enabled: false } : u.startsWith('api/admin/access/apps/create')
      ? { results: { jellyfin: { ok: true, detail: 'create: liz' }, plex: { ok: false, detail: 'the key can\'t create users' } } }
      : u.startsWith('api/admin/access/apps/links') ? { ok: true, detail: 'gave the choreboard member liz@x' }
      : u.startsWith('api/admin/access/apps') ? APPV : null);
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-switch [data-view="apps"]'), 'switch');
  doc.querySelector('.acc-switch [data-view="apps"]').click();
  await settle(window, () => doc.querySelector('.acc-make'), '+ beside the person');
  assert.match(doc.querySelector('.acc-make').title, /Jellyfin, Plex, Choreboard$/, 'Jellyseerr: nothing to make, nobody to match');
  doc.querySelector('.acc-make').click();
  const dlg = doc.getElementById('make-dlg');
  const row = (k) => dlg.querySelector('.make-app[data-app="' + k + '"]');
  const pressed = (k) => [...row(k).querySelectorAll('.person-choice')].map((b) => b.textContent + ':' + b.getAttribute('aria-pressed'));
  assert.deepEqual(pressed('plex'), ['Invite:true', 'Managed profile:false'], 'the first way, pressed');
  row('plex').querySelectorAll('.person-choice')[1].click();
  assert.deepEqual(pressed('plex'), ['Invite:false', 'Managed profile:true'], 'one way per app');
  assert.equal(row('plex').classList.contains('make-ignored'), false);
  row('plex').querySelectorAll('.person-choice')[1].click();
  assert.equal(row('plex').classList.contains('make-ignored'), true, 'clicked off: greyed, "ignored"');
  row('plex').querySelectorAll('.person-choice')[1].click();
  const ex = row('choreboard').querySelector('.make-existing');
  ex.value = 'lizzie'; ex.dispatchEvent(new window.Event('change'));
  const go = doc.getElementById('make-create');
  assert.equal(go.disabled, true, 'Jellyfin needs the password first');
  const pw = doc.getElementById('make-password');
  pw.value = 'correct horse'; pw.dispatchEvent(new window.Event('input'));
  go.click();
  await settle(window, () => dlg.querySelectorAll('.make-result').length === 3, 'results');
  assert.deepEqual(JSON.parse(seen.find((r) => r.method === 'PUT' && r.url === 'api/admin/access/apps/links').body),
                   { app: 'choreboard', account: 'lizzie', pk: 9 });
  assert.deepEqual(JSON.parse(seen.find((r) => r.method === 'POST' && r.url === 'api/admin/access/apps/create').body),
                   { pk: 9, apps: { jellyfin: 'create', plex: 'managed' }, password: 'correct horse', admins: [], authentik: false });
  assert.match(dlg.querySelector('.make-results').textContent, /Choreboard: matched to lizzie; gave the choreboard member/);
  assert.equal(pw.value, '', 'the password is cleared once sent');
});

test('access: Admins page — toggle cells, Apply makes every change at once; group apps stage the group', async () => {
  const APPV = {
    apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', signin: 'own', error: null, count: 2,
             admin: { how: 'app', grant: 'As an admin: signs in from home only' },
             create: [{ id: 'create', label: 'Create', needs: 'password', login: 'username', hint: '' }] },
           { key: 'memos', label: 'Memos', apps: ['memos'], provision: 'first', signin: 'oidc', error: null, count: 2,
             admin: { how: 'app' }, create: null },
           { key: 'immich', label: 'Immich', apps: ['immich'], provision: 'manual', signin: 'oidc', error: null, count: 1,
             admin: { how: 'group', group: 'fam-admins', also: ['Audiobookshelf', 'nav'] }, create: null },
           { key: 'plex', label: 'Plex', apps: ['plex'], provision: 'manual', signin: 'plex', error: null, count: 1, admin: null,
             create: [{ id: 'invite', label: 'Invite', needs: 'none', login: 'email', hint: '' }] }],
    people: [{ pk: 5, name: 'Bear', email: 'b@x', username: 'bear',
               cells: { jellyfin: { status: 'account', role: 'admin', disabled: false, login: 'bear', key: 'bear' },
                        memos: { status: 'account', role: 'user', disabled: false, login: 'bear', key: 'bear' },
                        immich: { status: 'account', role: 'user', disabled: false, login: 'b@x', key: 'b@x' },
                        plex: { status: 'account', role: 'user', disabled: false, login: 'bear', key: 'bear' } } },
             { pk: 9, name: 'Liz', email: 'liz@x', username: 'liz',
               cells: { jellyfin: { status: 'account', role: 'user', disabled: false, login: 'liz', key: 'liz' },
                        memos: { status: 'account', role: 'user', disabled: false, login: 'liz', key: 'liz' },
                        plex: { status: 'missing', provision: 'manual' } } }],
    orphans: {}
  };
  const VIEW = { enabled: true, repo: 'o/lab', base: 'main', last_pr: null, pending: [],
    groups: [{ name: 'fam-admins', managed: true, path: 'tf/a.tf' }],
    users: [{ pk: 5, username: 'bear', name: 'Bear', email: 'b@x', groups: [], live: [], drift: [], apps: [], gains: [], losses: [], unknown: [] },
            { pk: 9, username: 'liz', name: 'Liz', email: 'liz@x', groups: [], live: [], drift: [], apps: [], gains: [], losses: [], unknown: [] }] };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u.startsWith('api/admin/access/apps/admins')
      ? { results: [{ app: 'jellyfin', account: 'liz', admin: true, ok: true, detail: 'made admin' },
                    { app: 'memos', account: 'liz', admin: true, ok: false, detail: 'HTTP 400: nope' }] }
      : u.startsWith('api/admin/access/apps/create') ? { results: { jellyfin: { ok: true, detail: 'create: liz · made admin' } } }
      : u.startsWith('api/admin/access/changes') ? { pending: [] }
      : u.startsWith('api/admin/access/apps') ? APPV
      : u.startsWith('api/admin/access') ? VIEW : null);
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-switch [data-view="admins"]'), 'switch');
  doc.querySelector('.acc-switch [data-view="admins"]').click();
  await settle(window, () => doc.querySelector('.acc-admins-table'), 'admins table');
  const heads = [...doc.querySelectorAll('.acc-admins-table thead th')].map((t) => t.firstChild.textContent);
  assert.deepEqual(heads, ['Person', 'Jellyfin', 'Memos', 'Immich'], 'only apps where admin can change');
  const btn = (r, c) => doc.querySelector(`.acc-admins-table tbody tr:nth-child(${r}) td:nth-child(${c + 1}) button`);
  assert.equal(btn(1, 1).getAttribute('aria-pressed'), 'true', 'Bear is a Jellyfin admin');
  assert.equal(btn(2, 3).getAttribute('aria-pressed'), 'false', 'Liz: the group toggles even before her Immich account exists');
  assert.equal(doc.getElementById('adm-apply').disabled, true, 'nothing staged yet');

  // A toggle redraws, but the grid stays where it was scrolled and the focus stays put.
  fakeScroll(window);
  const grid = () => doc.querySelector('.acc-scroll');
  grid().scrollTop = 120; grid().scrollLeft = 340;
  btn(2, 1).focus();
  btn(2, 1).click();                       // Liz: Jellyfin admin
  assert.deepEqual([grid().scrollTop, grid().scrollLeft], [120, 340], 'the toggle keeps the scroll position');
  assert.equal(doc.activeElement, btn(2, 1), 'and the focus');
  btn(2, 2).click();                       // Liz: Memos admin
  btn(1, 3).click();                       // Bear: Immich, via the group
  assert.equal(btn(2, 1).textContent, '+★');
  assert.ok(btn(2, 1).classList.contains('acc-staged'));
  assert.match(btn(2, 1).title, /home only/, 'what else changes, before Apply');
  assert.match(btn(1, 3).title, /fam-admins.*Audiobookshelf, nav/);
  assert.equal(doc.getElementById('adm-apply').textContent, 'Apply (3)');
  assert.equal(seen.filter((r) => r.method === 'POST').length, 0, 'nothing sent before Apply');

  doc.getElementById('adm-apply').click();
  await settle(window, () => /applied/.test(doc.getElementById('adminpage-note').textContent), 'applied');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/admin/access/apps/admins').body),
                   { changes: [{ app: 'jellyfin', account: 'liz', admin: true }, { app: 'memos', account: 'liz', admin: true }] });
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/admin/access/changes').body),
                   { pk: 5, group: 'fam-admins', add: true, name: 'Bear' });
  assert.match(doc.getElementById('adminpage-note').textContent, /1 applied.*1 group change.*1 not done/);
  await settle(window, () => doc.querySelector('.adm-fail'), 'the failure marked');
  assert.match(doc.querySelector('.adm-fail').title, /HTTP 400: nope/);
  assert.equal(doc.getElementById('adm-apply').textContent, 'Apply (1)', 'the failed one stays staged to retry');
  doc.getElementById('adm-discard').click();
  assert.equal(doc.getElementById('adm-apply').disabled, true);

  // Admin at creation is still on the + beside a person (App accounts).
  doc.querySelector('.acc-switch [data-view="apps"]').click();
  await settle(window, () => doc.querySelectorAll('.acc-make').length, '+ beside Liz');
  [...doc.querySelectorAll('.acc-make')].pop().click();
  const make = doc.getElementById('make-dlg');
  const adm = make.querySelector('.make-app[data-app="jellyfin"] .make-admin');
  assert.ok(!adm, 'Liz already has Jellyfin: not offered');
  assert.ok(!make.querySelector('.make-app[data-app="plex"] .make-admin'), 'Plex: no admin to set');
});

test('access: + Jellyfin-only makes an account outside Authentik; they list on their own and can be removed', async () => {
  const APPV = {
    apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', signin: 'own', error: null, count: 2,
             admin: { how: 'app' }, create: [{ id: 'create', label: 'Create', needs: 'password', login: 'username', hint: '' }] }],
    people: [{ pk: 5, name: 'Bear', email: 'b@x', username: 'bear',
               cells: { jellyfin: { status: 'account', role: 'admin', disabled: false, login: 'bear', key: 'bear' } } }],
    orphans: {}, jellyfin_only: true,
    app_only: { jellyfin: [{ account: 'gran', login: 'gran', note: 'Grandma', by: 'admin@x', at: '2026-11-24T20:00:00+00:00',
                             gone: false, disabled: false, last_seen: null }] }
  };
  const { window, doc, seen } = await boot(APPS, null, (u, o) =>
    u === 'api/admin/access' ? { enabled: false }
      : u.startsWith('api/admin/access/apps/jellyfin-only/libraries') ? { libraries: [{ id: 'm', name: 'Movies' }, { id: 'k', name: 'Kids' }] }
      : u.startsWith('api/admin/access/apps/jellyfin-only') ? { ok: true, detail: 'made it' }
      : u.startsWith('api/admin/access/apps') ? APPV : null);
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-switch [data-view="apps"]'), 'switch');
  doc.querySelector('.acc-switch [data-view="apps"]').click();
  await settle(window, () => doc.getElementById('acc-jf-only'), 'the button');
  assert.match(doc.querySelector('.acc-app-only').textContent, /gran — Grandma/, 'listed apart from strays');

  doc.getElementById('acc-jf-only').click();
  await settle(window, () => doc.querySelectorAll('.jfo-lib').length === 2, 'libraries');
  const dlg = doc.getElementById('jfo-dlg');
  assert.ok(dlg.classList.contains('dlg'), 'a dialog stands off the page');
  const ev = (type, x, y) => new window.MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
  dlg.querySelector('h3').dispatchEvent(ev('pointerdown', 10, 10));
  dlg.dispatchEvent(ev('pointermove', 60, 40));
  dlg.dispatchEvent(ev('pointerup', 60, 40));
  assert.deepEqual([dlg.style.position, dlg.style.left, dlg.style.top], ['fixed', '50px', '30px'], 'dragged by its title');
  const go = doc.getElementById('jfo-create');
  const set = (id, v) => { const i = doc.getElementById(id); i.value = v; i.dispatchEvent(new window.Event('input')); };
  set('jfo-user', 'bad name');
  set('jfo-pw', 'correct horse');
  const eye = doc.getElementById('jfo-pw').parentNode.querySelector('.pw-show');
  assert.equal(eye.getAttribute('aria-pressed'), 'false');
  eye.click();
  assert.equal(doc.getElementById('jfo-pw').type, 'text', 'the eye shows the password');
  assert.equal(eye.getAttribute('aria-pressed'), 'true');
  eye.click();
  assert.equal(doc.getElementById('jfo-pw').type, 'password', 'and hides it again');
  assert.equal(go.disabled, true, 'a username with a space is refused');
  set('jfo-user', 'pops');
  doc.getElementById('jfo-note').value = 'Grandpa';
  assert.equal(go.disabled, false);
  const all = doc.querySelector('.jfo-libs > .person-choice');
  all.click();                                          // choose libraries instead of all
  doc.querySelectorAll('.jfo-lib')[1].click();          // Kids off
  go.click();
  await settle(window, () => doc.querySelector('#jfo-dlg .make-result'), 'made');
  assert.deepEqual(JSON.parse(seen.find((r) => r.method === 'POST' && r.url === 'api/admin/access/apps/jellyfin-only').body),
                   { username: 'pops', password: 'correct horse', note: 'Grandpa', libraries: ['m'] });
  assert.equal(doc.getElementById('jfo-pw').value, '', 'the password is cleared once sent');
  doc.querySelector('#jfo-dlg .smalldlg-foot button').click();   // Close

  window.confirm = () => true;
  await settle(window, () => doc.querySelector('.acc-jf-remove'), 'the list again');
  doc.querySelector('.acc-jf-remove').click();
  await settle(window, () => seen.some((r) => r.method === 'DELETE'), 'removed');
  assert.equal(seen.find((r) => r.method === 'DELETE').url, 'api/admin/access/apps/jellyfin-only?account=gran');
});

test('access: every view filters people and columns, pivots (remembered per view), and scrolls inside the page', async () => {
  const VIEW = { enabled: true, repo: 'o/lab', base: 'main', last_pr: null, pending: [],
    groups: [{ name: 'family', managed: true, path: 'tf/a.tf' }, { name: 'staff-media', managed: true, path: 'tf/a.tf' }],
    users: [{ pk: 5, username: 'bear', name: 'Bear', email: 'b@x', groups: ['family'], live: [], drift: [], apps: [], gains: [], losses: [], unknown: [] },
            { pk: 9, username: 'liz', name: 'Liz', email: 'liz@x', groups: [], live: [], drift: [], apps: [], gains: [], losses: [], unknown: [] }] };
  const APPV = {
    apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', signin: 'own', error: null, count: 2, admin: { how: 'app' } },
           { key: 'memos', label: 'Memos', apps: ['memos'], provision: 'first', signin: 'oidc', error: null, count: 2, admin: { how: 'app' } }],
    people: [{ pk: 5, name: 'Bear', email: 'b@x', username: 'bear',
               cells: { jellyfin: { status: 'account', role: 'admin', login: 'bear', key: 'bear' }, memos: { status: 'account', role: 'user', login: 'bear', key: 'bear' } } },
             { pk: 9, name: 'Liz', email: 'liz@x', username: 'liz',
               cells: { jellyfin: { status: 'account', role: 'user', login: 'liz', key: 'liz' }, memos: { status: 'account', role: 'user', login: 'liz', key: 'liz' } } }],
    orphans: {} };
  const { window, doc } = await boot(APPS, null, (u) =>
    u.startsWith('api/admin/access/apps') ? APPV : u.startsWith('api/admin/access') ? VIEW : null);
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-scroll .acc-table'), 'groups table');
  const rows = () => [...doc.querySelectorAll('.acc-scroll tbody tr')].map((r) => [...r.firstChild.childNodes].find((n) => n.nodeType === 3).textContent);
  const heads = () => [...doc.querySelectorAll('.acc-scroll thead th')].map((t) => {
    const lead = t.firstChild && t.firstChild.classList;
    const c = lead && (lead.contains('av') || lead.contains('acc-av-btn')) ? t.firstChild.nextSibling : t.firstChild;
    return c ? c.textContent : '';
  });
  assert.deepEqual(rows(), ['Bear', 'Liz']);

  const people = doc.getElementById('acc-filter-people');
  people.focus();
  people.value = 'liz'; people.dispatchEvent(new window.Event('input'));
  assert.deepEqual(rows(), ['Liz'], 'people filter (matches username too)');
  assert.equal(doc.activeElement, people, 'typing keeps the focus: only the table redraws');
  const cols = doc.getElementById('acc-filter-cols');
  cols.value = 'staff, nothing'; cols.dispatchEvent(new window.Event('input'));
  assert.deepEqual(heads(), ['Person', 'staff-media', 'Apps'], 'column filter, any of several words');

  doc.getElementById('acc-pivot').click();
  await settle(window, () => doc.querySelector('.acc-pivoted'), 'pivoted');
  assert.deepEqual(rows(), ['staff-media', 'Apps'], 'groups down the side, the Apps summary as a last row');
  assert.equal(doc.getElementById('acc-filter-people').value, 'liz', 'filters survive the pivot');

  doc.querySelector('.acc-switch [data-view="admins"]').click();
  await settle(window, () => doc.querySelector('.acc-admins-table'), 'admins');
  assert.equal(doc.querySelector('.acc-admins-table').classList.contains('acc-pivoted'), false, 'pivot is per view');
  assert.equal(doc.getElementById('acc-filter-people').value, '', 'and so are the filters');
  const c2 = doc.getElementById('acc-filter-cols');
  c2.value = 'memo'; c2.dispatchEvent(new window.Event('input'));
  assert.deepEqual(heads(), ['Person', 'Memos']);
  c2.value = 'zzz'; c2.dispatchEvent(new window.Event('input'));
  assert.match(doc.querySelector('.acc-none').textContent, /Nothing matches/);
  const saved = JSON.parse(window.localStorage.getItem('nav.accessView'));
  assert.equal(saved.pivots.groups, true);
  assert.equal(saved.filters.groups.people, 'liz');
});

test('access: headings hide, drag to reorder and resize; Layout shows hidden ones and resets', async () => {
  const VIEW = { enabled: true, repo: 'o/lab', base: 'main', last_pr: null, pending: [],
    groups: [{ name: 'family', managed: true, path: 'tf/a.tf' }, { name: 'staff-media', managed: true, path: 'tf/a.tf' }],
    users: [{ pk: 5, username: 'bear', name: 'Bear', email: 'b@x', groups: ['family'], live: [], drift: [], apps: [], gains: [], losses: [], unknown: [] },
            { pk: 9, username: 'liz', name: 'Liz', email: 'liz@x', groups: [], live: [], drift: [], apps: [], gains: [], losses: [], unknown: [] }] };
  const { window, doc } = await boot(APPS, null, (u) => (u.startsWith('api/admin/access') ? VIEW : null));
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-scroll .acc-table'), 'groups table');
  const rows = () => [...doc.querySelectorAll('.acc-scroll tbody tr')].map((r) => [...r.firstChild.childNodes].find((n) => n.nodeType === 3).textContent);
  const heads = () => [...doc.querySelectorAll('.acc-scroll thead th')].map((t) => {
    const lead = t.firstChild && t.firstChild.classList;
    const c = lead && (lead.contains('av') || lead.contains('acc-av-btn')) ? t.firstChild.nextSibling : t.firstChild;
    return c ? c.textContent : '';
  });
  const head = (id) => doc.querySelector('.acc-scroll [data-lay="' + id + '"]');
  const fire = (el, type, init) => el.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, ...(init || {}) }));
  assert.deepEqual(heads(), ['Person', 'family', 'staff-media', 'Apps']);

  head('cfamily').querySelector('.acc-hide').click();
  assert.deepEqual(heads(), ['Person', 'staff-media', 'Apps'], 'x hides a column');
  assert.equal(doc.getElementById('acc-layout').textContent, 'Hidden (1)');

  // Drag Liz onto Bear: Liz goes first.
  ['dragstart'].forEach((t) => fire(head('p9'), t));
  fire(head('p5'), 'dragover'); fire(head('p5'), 'drop');
  assert.deepEqual(rows(), ['Liz', 'Bear'], 'a row dragged onto another goes before it');

  // The right edge of a heading resizes the whole column.
  const grip = head('cstaff-media').querySelector('.acc-resize');
  fire(grip, 'pointerdown', { clientX: 10 }); fire(grip, 'pointermove', { clientX: 130 }); fire(grip, 'pointerup', { clientX: 130 });
  const idx = head('cstaff-media').cellIndex;
  assert.equal(doc.querySelector('.acc-scroll tbody tr').cells[idx].style.width, '120px', 'cells follow the heading');

  let saved = JSON.parse(window.localStorage.getItem('nav.accessView')).layouts.groups;
  assert.deepEqual(saved.order.people, ['p9', 'p5']);
  assert.equal(saved.width['cstaff-media'], 120);
  assert.deepEqual(saved.hidden, { cfamily: 'family' });

  doc.getElementById('acc-pivot').click();
  await settle(window, () => doc.querySelector('.acc-pivoted'), 'pivoted');
  assert.deepEqual(heads().slice(0, 3), ['Group', 'Liz', 'Bear'], 'order holds when pivoted');

  doc.getElementById('acc-layout').click();
  doc.querySelector('.acc-layout-pop .acc-unhide[data-lay="cfamily"]').click();
  assert.ok(head('cfamily'), 'shown again from Layout');
  assert.ok(doc.querySelector('.acc-layout-pop'), 'Layout stays open for the next one');
  doc.getElementById('acc-layout-reset').click();
  assert.deepEqual(heads().slice(0, 3), ['Group', 'Bear', 'Liz'], 'reset: the usual order');
  saved = JSON.parse(window.localStorage.getItem('nav.accessView')).layouts.groups;
  assert.deepEqual(saved.order, {}); assert.deepEqual(saved.width, {});
  click(doc.querySelector('.acc-switch'));
  assert.equal(doc.querySelector('.acc-layout-pop'), null, 'a click elsewhere closes Layout');
});

test('access: App accounts shows each app’s accounts against people, errors and orphans', async () => {
  const APPV = {
    apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', signin: 'own', error: null, count: 2 },
           { key: 'grafana', label: 'Grafana', apps: ['grafana'], provision: 'first', signin: 'oidc', error: 'no key -- add one in Connections → Grafana', count: 0 }],
    people: [{ pk: 5, name: 'Bear', email: 'b@x', cells: { jellyfin: { status: 'account', role: 'admin', disabled: false, last_seen: null, login: 'bear' } } },
             { pk: 8, name: 'Mum', email: 'm@x', cells: { jellyfin: { status: 'stale', role: 'user', disabled: true, login: 'mum' } } },
             { pk: 9, name: 'Kid', email: 'k@x', cells: { jellyfin: { status: 'missing', provision: 'manual' } } }],
    orphans: { jellyfin: [{ login: 'ghost', role: 'user', key: 'ghost' }] }
  };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/admin/access' ? { enabled: false } : u.startsWith('api/admin/access/apps') ? APPV : null);
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-switch [data-view="apps"]'), 'switch');
  doc.querySelector('.acc-switch [data-view="apps"]').click();
  await settle(window, () => doc.querySelector('.acc-apps-table'), 'app accounts table');
  const cells = [...doc.querySelectorAll('.acc-apps-table tbody tr')].map((r) =>
    [...r.querySelectorAll('td')].slice(1).map((c) => { const i = c.querySelector('.acc-ind'); return i ? i.className.replace('acc-ind acc-ind-', '') : ''; }));
  assert.deepEqual(cells, [['admin', ''], ['stale', ''], ['missing', '']], 'indicators, not words');
  assert.match(doc.querySelector('.acc-apps-table tbody tr:nth-child(2) .acc-ind').title, /Leftover account.*mum.*user, disabled/);
  assert.match(doc.querySelector('.acc-app-err .acc-head-warn').title, /no key/, 'an unread app: a warning icon with the reason');
  const tags = [...doc.querySelectorAll('.acc-apps-table thead .acc-signin')].map((t) => t.textContent);
  assert.deepEqual(tags, ['pw', 'SSO'], 'each heading says how people sign in');
  assert.match(doc.querySelector('.acc-signin-own').title, /second login/);
  doc.getElementById('acc-pivot').click();
  assert.equal(doc.querySelectorAll('.acc-apps-table tbody tr').length, 2, 'pivoted: one row per app');
  assert.equal(JSON.parse(window.localStorage.getItem('nav.accessView')).pivots.apps, true, 'remembered, for this view');
  assert.match(doc.querySelector('.acc-orphans').textContent, /Jellyfin: ghost/);
  const who = doc.querySelector('.acc-orphan-who');
  assert.deepEqual([...who.options].map((o) => o.textContent), ['is…', 'Kid'], 'only people with no account there');
  who.value = '9';
  who.dispatchEvent(new window.Event('change'));
  await settle(window, () => seen.some((r) => r.method === 'PUT' && r.url === 'api/admin/access/apps/links'), 'linked');
  assert.deepEqual(JSON.parse(seen.find((r) => r.method === 'PUT' && r.url === 'api/admin/access/apps/links').body),
                   { app: 'jellyfin', account: 'ghost', pk: 9 });
  assert.equal(doc.getElementById('adminpage-save').hidden, true, 'nothing to open a PR for here');
});

test('access: opening straight onto App accounts (remembered) reads the apps instead of failing', async () => {
  const APPV = { apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', error: null, count: 1 }],
                 people: [{ pk: 5, name: 'Bear', email: 'b@x', cells: { jellyfin: { status: 'account', role: 'user', disabled: false, login: 'bear' } } }],
                 orphans: {} };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u.startsWith('api/admin/access/apps') ? APPV : u.startsWith('api/admin/access') ? { enabled: false } : null);
  window.localStorage.setItem('nav.accessView', JSON.stringify({ mode: 'apps', pivot: false }));
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-apps-table'), 'app accounts table');
  assert.doesNotMatch(doc.getElementById('adminpage-note').textContent, /Could not/);
  assert.equal(seen.filter((r) => r.url.startsWith('api/admin/access/apps')).length, 1, 'read once');
});

test('connections: Save waits for a change, Test checks what is typed and saves that connection on success, leaving asks', async () => {
  const CONNS = { can_store: true, connections: [
    { slug: 'jellyfin', label: 'Jellyfin', url: '', public_url: 'https://j.x', url_set: false, public_set: false,
      default_url: '', key: 'none', hint: null, note: 'an API key' },
    { slug: 'mealie', label: 'Mealie', url: 'http://mealie:9000', public_url: 'https://m.x', url_set: false,
      public_set: false, default_url: 'http://mealie:9000', key: 'stored', hint: '…abcd' }] };
  let asked = 0;
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/admin/connections' ? CONNS : /\/test$/.test(u) ? { ok: true, detail: 'connected: 3 account(s) listed' }
      : /^api\/admin\/connections\//.test(u) ? { ok: true } : null,
    (w) => { w.confirm = () => { asked++; return false; }; });
  await enterAdmin(window, doc);
  openConn(doc, 'integrations');
  await settle(window, () => doc.querySelectorAll('fieldset.conn').length === 2, 'connections');
  const save = doc.getElementById('adminpage-save');
  assert.equal(save.disabled, true, 'nothing to save yet');
  const [jf, me] = doc.querySelectorAll('fieldset.conn');
  assert.match(jf.querySelector('.conn-default').textContent, /No default address/);
  assert.match(me.querySelector('.conn-default').textContent, /Using the default: http:\/\/mealie:9000/);

  const typeIn = (el, v) => { el.value = v; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
  typeIn(me.querySelectorAll('input')[0], 'http://elsewhere:9000');
  assert.equal(save.disabled, false, 'an edit enables Save');
  doc.getElementById('admin-tab-site').click();
  assert.equal(asked, 1, 'leaving with an unsaved change asks');
  assert.equal(doc.getElementById('adminpage-title').textContent, 'Connections', 'and stays when told to');
  doc.getElementById('admin-sub-users').click();
  assert.equal(asked, 2, 'switching to the other connections page asks too');
  assert.equal(doc.getElementById('admin-sub-integrations').getAttribute('aria-pressed'), 'true', 'and stays');

  typeIn(jf.querySelectorAll('input')[0], 'http://mediabox:8096');
  typeIn(jf.querySelector('input[type=password]'), 'KEY123');
  [...jf.querySelectorAll('button')].find((b) => b.textContent === 'Test').click();
  await settle(window, () => /saved/.test(jf.querySelector('.conn-test').textContent), 'tested and saved');
  const t = seen.find((r) => r.url === 'api/admin/connections/jellyfin/test');
  assert.deepEqual(JSON.parse(t.body), { url: 'http://mediabox:8096', key: 'KEY123' }, 'tests what is typed');
  const puts = seen.filter((r) => r.method === 'PUT');
  assert.deepEqual(puts.map((r) => [r.url, JSON.parse(r.body)]),
    [['api/admin/connections/jellyfin', { url: 'http://mediabox:8096', key: 'KEY123' }]], 'saves only that connection');
  assert.equal(save.disabled, false, "Mealie's edit is still unsaved");
});

test('connections: an app with no API keys asks for a login and a password, sent and saved as login:password', async () => {
  const CONNS = { can_store: true, connections: [
    { slug: 'navidrome', label: 'Navidrome', url: '', public_url: 'https://n.x', url_set: false, public_set: false,
      default_url: 'http://nd:4533', key: 'none', hint: null, uses: ['accounts'], login: 'username',
      note: "an admin's username:password" }] };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/admin/connections' ? CONNS : /\/test$/.test(u) ? { ok: true, detail: '2 account(s) listed' }
      : /^api\/admin\/connections\//.test(u) ? { ok: true } : null);
  await enterAdmin(window, doc);
  openConn(doc, 'users');
  await settle(window, () => doc.querySelector('fieldset.conn'), 'connection');
  const box = doc.querySelector('fieldset.conn');
  assert.match(box.textContent, /Admin username/);
  assert.match(box.textContent, /Password/);
  assert.doesNotMatch(box.textContent, /API key/, 'no API key field');
  const typeIn = (el, v) => { el.value = v; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
  const [, , who, pw] = box.querySelectorAll('input');
  typeIn(who, 'admin');
  const testBtn = [...box.querySelectorAll('button')].find((b) => b.textContent === 'Test');
  testBtn.click();
  assert.match(box.querySelector('.conn-test').textContent, /both the login and the password/, 'half a login is refused');
  typeIn(pw, 'pa:ss');
  testBtn.click();
  await settle(window, () => /saved/.test(box.querySelector('.conn-test').textContent), 'tested and saved');
  const t = seen.find((r) => r.url === 'api/admin/connections/navidrome/test');
  assert.deepEqual(JSON.parse(t.body), { key: 'admin:pa:ss' });
  assert.match(box.querySelector('.conn-state').textContent, /as admin/, 'the badge names the login, none of the password');
  assert.equal(who.value, '', 'cleared after saving');
});

test('Integrations and User management split the connections; a shared one is on both', async () => {
  const CONNS = { can_store: true, connections: [
    { slug: 'sonarr', label: 'Sonarr', url: 'http://s', public_url: 'https://s', default_url: 'http://s', key: 'stored', hint: '…1', uses: ['widgets'] },
    { slug: 'mealie', label: 'Mealie', url: 'http://m', public_url: 'https://m', default_url: 'http://m', key: 'stored', hint: '…2', uses: ['widgets', 'accounts'], note: 'an admin token' },
    { slug: 'immich', label: 'Immich', url: 'http://i', public_url: 'https://i', default_url: 'http://i', key: 'none', hint: null, uses: ['accounts'], note: 'an admin key' }] };
  const { window, doc } = await boot(APPS, null, (u) => u === 'api/admin/connections' ? CONNS : null);
  await enterAdmin(window, doc);
  const shown = () => [...doc.querySelectorAll('fieldset.conn')].map((f) => f.dataset.slug);
  openConn(doc, 'integrations');
  await settle(window, () => shown().length === 2, 'integrations');
  assert.deepEqual(shown(), ['sonarr', 'mealie']);
  assert.ok(doc.querySelector('.conn-add'), 'custom connections are added on Integrations');
  openConn(doc, 'users');
  await settle(window, () => shown().join() === 'mealie,immich', 'user management');
  assert.equal(doc.querySelector('.conn-add'), null);
  assert.match(doc.querySelector('fieldset.conn[data-slug="mealie"] legend').textContent, /also used by widgets/);
});

test('connections: a set key is a green badge; recent tries show as a green border or a red dot', async () => {
  const CONNS = { can_store: true, connections: [
    { slug: 'sonarr', label: 'Sonarr', url: 'http://s', public_url: 'https://s', default_url: 'http://s', key: 'stored', hint: '…1',
      uses: ['widgets'], health: { tries: 4, errors: 0, last_error: null, last_ok: 1 } },
    { slug: 'radarr', label: 'Radarr', url: 'http://r', public_url: 'https://r', default_url: 'http://r', key: 'stored', hint: '…2',
      uses: ['widgets'], health: { tries: 5, errors: 2, last_error: { at: 1700000000, ok: false, detail: 'HTTP 500' }, last_ok: 1 } },
    { slug: 'lidarr', label: 'Lidarr', url: 'http://l', public_url: 'https://l', default_url: 'http://l', key: 'none', hint: null,
      uses: ['widgets'], health: { tries: 0, errors: 0, last_error: null, last_ok: null } }] };
  const { window, doc } = await boot(APPS, null, (u) => u === 'api/admin/connections' ? CONNS : null);
  await enterAdmin(window, doc);
  openConn(doc, 'integrations');
  await settle(window, () => doc.querySelectorAll('fieldset.conn').length === 3, 'connections');
  const [son, rad, lid] = doc.querySelectorAll('fieldset.conn');
  assert.ok(son.querySelector('.conn-state').classList.contains('conn-key-stored'), 'green key badge');
  assert.ok(lid.querySelector('.conn-state').classList.contains('conn-key-none'));
  assert.ok(son.classList.contains('conn-healthy') && son.querySelector('.conn-dot').hidden, 'all good: green border, no dot');
  assert.ok(!rad.classList.contains('conn-healthy') && !rad.querySelector('.conn-dot').hidden, 'a recent failure: red dot');
  assert.match(rad.querySelector('.conn-dot').title, /2 of the last 5 tries failed\. Latest: HTTP 500/);
  assert.ok(!lid.classList.contains('conn-healthy') && lid.querySelector('.conn-dot').hidden, 'never tried: neither');
});

test('press and hold shows hover text in a bubble (touchscreens)', async () => {
  const { window, doc } = await boot();
  const el = doc.createElement('span');
  el.title = 'What this does';
  doc.body.appendChild(el);
  const touch = (type) => { const e = new window.Event(type, { bubbles: true, cancelable: true }); e.touches = [{ clientX: 5, clientY: 5 }]; el.dispatchEvent(e); };
  touch('touchstart');
  await new Promise((r) => setTimeout(r, 600));
  const tip = doc.querySelector('.holdtip');
  assert.ok(tip, 'a bubble after the hold');
  assert.equal(tip.textContent, 'What this does');
});

// --- music libraries (music.js; Access -> Music) ------------------------------------
const MUSIC_ME = {
  enabled: true, person: 5,
  libraries: [{ folder: 'Celtic', blocked: false, hidden: false },
              { folder: 'Kids', blocked: false, hidden: true },
              { folder: 'Jazz', blocked: true, hidden: false }],
  apps: [{ key: 'jellyfin', label: 'Jellyfin', folders: ['Celtic', 'Kids', 'Jazz'], state: 'ok', detail: 'sees 1 of 3 music libraries' },
         { key: 'plex', label: 'Plex', folders: ['Celtic', 'Kids'], state: 'fixed', detail: 'the Plex server owner sees every library' },
         { key: 'navidrome', label: 'Navidrome', folders: ['Celtic'], state: 'drift', detail: 'missing Celtic' },
         { key: 'music-assistant', label: 'Music Assistant', folders: [], state: 'none', detail: 'no account' }]
};

test('music: the menu offers My music libraries only when the server does', async () => {
  const off = await boot();
  click(off.doc.getElementById('menu-btn'));
  assert.equal(off.doc.getElementById('menu-music'), null, 'no flag, no entry');
  const { window, doc, seen } = await boot({ ...APPS, music: true }, null, (u) =>
    u.startsWith('api/music') ? MUSIC_ME : null);
  click(doc.getElementById('menu-btn'));
  click(doc.getElementById('menu-music'));
  await settle(window, () => doc.querySelectorAll('.mus-lib').length, 'library buttons');
  const libs = [...doc.querySelectorAll('.mus-lib')];
  assert.deepEqual(libs.map((b) => [b.textContent, b.getAttribute('aria-pressed')]),
                   [['Celtic', 'true'], ['Kids', 'false']], 'a blocked library is not offered');
  assert.match(doc.querySelector('.mus-box').textContent, /1 more library is off for you/);
  const inds = [...doc.querySelectorAll('.mus-apps .mus-ind')];
  assert.deepEqual(inds.map((i) => i.className.match(/mus-ind-(\w+)/)[1]), ['ok', 'fixed', 'drift', 'none']);
  assert.match(inds[2].title, /^Navidrome: differs — missing Celtic$/, 'the words are the hover text');
  const apply = doc.getElementById('editor-save');
  assert.equal(apply.disabled, true, 'nothing to apply yet');
  click(libs[1]);                                   // show Kids: staged
  assert.equal(libs[1].getAttribute('aria-pressed'), 'true');
  assert.ok(libs[1].classList.contains('mus-changed'), 'outlined until applied');
  click(libs[1]);                                   // ...and back: nothing staged
  assert.equal(apply.disabled, true);
  click(libs[0]);                                   // hide Celtic too
  assert.equal(seen.some((r) => r.method === 'PUT'), false, 'a click only stages');
  assert.equal(apply.textContent, 'Apply (1)');
  click(apply);
  await settle(window, () => seen.some((r) => r.method === 'PUT' && r.url === 'api/music'), 'PUT');
  const put = seen.find((r) => r.method === 'PUT' && r.url === 'api/music');
  assert.deepEqual(JSON.parse(put.body), { hidden: ['Celtic', 'Kids'] });
});

test('music: Access -> Music blocks a library for someone, and Fix re-applies', async () => {
  const ADM = { folders: ['Celtic', 'Kids'], as_of: 1,
    apps: [{ key: 'jellyfin', label: 'Jellyfin', error: null }],
    people: [{ pk: 5, name: 'Bear', email: 'b@x',
               libraries: [{ folder: 'Celtic', blocked: false, hidden: false }, { folder: 'Kids', blocked: false, hidden: true }],
               apps: [{ key: 'jellyfin', label: 'Jellyfin', folders: ['Celtic', 'Kids'], state: 'drift', detail: 'also sees Kids' }] },
             { pk: 9, name: 'Liz', email: 'liz@x',
               libraries: [{ folder: 'Celtic', blocked: true, hidden: false }, { folder: 'Kids', blocked: false, hidden: false }],
               apps: [{ key: 'jellyfin', label: 'Jellyfin', folders: ['Celtic', 'Kids'], state: 'ok', detail: '' }] }] };
  const VIEW = { enabled: true, repo: 'o/lab', base: 'main', last_pr: null, pending: [], groups: [], users: [] };
  const { window, doc, seen } = await boot({ ...APPS, music: true }, null, (u) =>
    u.startsWith('api/admin/music/') ? { results: [{ app: 'jellyfin', ok: true, detail: 'updated' }] }
      : u.startsWith('api/admin/music') ? ADM
      : u.startsWith('api/admin/access') ? VIEW : null);
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-switch [data-view="music"]'), 'Music in the switcher');
  doc.querySelector('.acc-switch [data-view="music"]').click();
  await settle(window, () => doc.querySelector('.acc-music-table'), 'music table');
  const cell = (pk, f) => doc.querySelector(`.mus-cell[data-pk="${pk}"][data-folder="${f}"]`);
  assert.equal(cell(5, 'Celtic').textContent, '●');
  assert.equal(cell(5, 'Kids').textContent, '○', 'allowed, but they hid it');
  assert.equal(cell(9, 'Celtic').getAttribute('aria-pressed'), 'false', 'blocked');
  assert.ok(doc.querySelector('.mus-fix[data-pk="5"]'), 'Fix where an app differs');
  assert.equal(doc.querySelector('.mus-fix[data-pk="9"]'), null, 'and nowhere else');
  click(cell(9, 'Celtic'));                         // allow Celtic for Liz: staged
  assert.equal(seen.some((r) => r.method === 'PUT'), false, 'a click only stages');
  assert.ok(cell(9, 'Celtic').classList.contains('mus-changed'));
  click(cell(5, 'Kids'));                           // block Kids for Bear
  click(cell(5, 'Kids'));                           // ...no, undo
  assert.equal(doc.getElementById('adminpage-save').textContent, 'Apply (1)');
  click(doc.getElementById('adminpage-save'));
  await settle(window, () => seen.some((r) => r.method === 'PUT' && r.url === 'api/admin/music/9'), 'PUT');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/admin/music/9').body), { blocked: [] });
  await settle(window, () => doc.querySelector('.mus-fix[data-pk="5"]'), 'redrawn');
  click(doc.querySelector('.mus-fix[data-pk="5"]'));
  await settle(window, () => seen.some((r) => r.method === 'POST' && r.url === 'api/admin/music/5/apply'), 'POST apply');
});

// --- Jobs (jobs.js) -----------------------------------------------------------
const JOBS = {
  can_pr: true,
  groups: [{ name: 'Backups', description: 'Copies of what matters' }, { name: 'Books' }],
  jobs: [
    { id: 'immich-db', name: 'Immich database', group: 'Backups', description: 'Nightly dump', kind: 'cronjob',
      namespace: 'immich', cronjob: 'immich-db-backup', manifest: 'x.yaml', run: true, can_run: true, can_edit: true,
      typical_seconds: 100,
      live: { found: true, schedule: '15 2 * * *', tz: null, suspended: false, running: 1,
              last: { name: 'immich-db-backup-1', state: 'running', started: new Date(Date.now() - 50000).toISOString() } } },
    { id: 'epub', name: 'EPUB repair', group: 'Books', kind: 'cronjob', namespace: 'tools', cronjob: 'epub3-rebuild',
      run: true, can_run: true, can_edit: false,
      live: { found: true, schedule: '0 5 * * *', tz: 'America/New_York', suspended: false, running: 0,
              last: { state: 'failed', started: '2026-11-29T10:00:00Z', finished: '2026-11-29T10:02:00Z', manual: false } } },
    { id: 'nas-pull', name: 'Backup NAS pull', group: 'Backups', kind: 'host', where: 'backup Pi',
      schedule: 'daily 03:30', command: 'systemctl start griflab-backup', live: {}, can_run: false }
  ]
};
const RUNS = { runs: [{ uid: 'u1', job_id: 'epub', namespace: 'tools', name: 'epub3-rebuild-1', state: 'failed',
  started_at: '2026-11-29T10:00:00Z', finished_at: '2026-11-29T10:02:00Z', manual: true, started_by: 'evan@example.com' }] };
// The running job started 50 s before each read (a fixed time drifts while the suite runs).
const freshJobs = () => ({ ...JOBS, jobs: JOBS.jobs.map((j) => j.id !== 'immich-db' ? j
  : { ...j, live: { ...j.live, last: { ...j.live.last, started: new Date(Date.now() - 50000).toISOString() } } }) });
const jobBodies = (u) => u === 'api/admin/jobs' ? freshJobs()
  : u.startsWith('api/admin/jobs/runs/u1') ? { ...RUNS.runs[0], log: 'line one\nTraceback: boom', log_source: 'kept' }
  : u.startsWith('api/admin/jobs/runs') ? RUNS
  : u === 'api/admin/jobs/schedule' ? { pr: 'https://github.example/pr/9' }
  : u.startsWith('api/admin/jobs/') ? { started: 'immich-db-backup-nav-1' }
  : null;

test('jobs: grouped by function, state as indicators, a running job shows a bar against its usual time', async () => {
  const { window, doc } = await boot(APPS, null, jobBodies);
  await enterAdmin(window, doc);
  click(doc.getElementById('admin-tab-jobs'));
  await settle(window, () => doc.querySelector('.job-row'), 'jobs drawn');
  assert.equal(doc.getElementById('adminpage-title').textContent, 'Jobs');
  assert.deepEqual([...doc.querySelectorAll('.job-group h3')].map((h) => h.textContent), ['Backups', 'Books']);
  const row = (id) => doc.querySelector(`.job-row[data-job="${id}"]`);
  assert.ok(row('immich-db').querySelector('.job-ind').classList.contains('job-running'));
  const fill = row('immich-db').querySelector('.job-bar-fill');
  assert.match(fill.style.width, /^(49|50|51)%$/, 'about half its usual 100 s');
  assert.match(row('immich-db').querySelector('.job-bar').title, /estimate/);
  assert.ok(row('epub').querySelector('.job-ind').classList.contains('job-failed'));
  assert.equal(row('epub').querySelector('.job-ind').title, 'Last run failed');
  assert.match(row('epub').textContent, /daily at 05:00 New York/);
  assert.ok(!row('epub').querySelector('.job-cron'), 'no manifest: schedule not editable here');
  assert.ok(row('nas-pull').querySelector('.job-cmd code'), 'a host job shows its command');
  assert.ok(!row('nas-pull').querySelector('.job-run'), 'and no Run now');
  assert.equal(row('immich-db').querySelector('.job-run').disabled, true, 'running: no second run');
});

test('jobs: schedule and pause edits are staged and go out as one PR; Run now starts a run', async () => {
  const { window, doc, seen } = await boot(APPS, null, jobBodies, (w) => { w.confirm = () => true; });
  await enterAdmin(window, doc);
  click(doc.getElementById('admin-tab-jobs'));
  await settle(window, () => doc.querySelector('.job-cron'), 'editable job');
  const row = doc.querySelector('.job-row[data-job="immich-db"]');
  const cron = row.querySelector('.job-cron');
  cron.value = '30 3 * * *';
  cron.dispatchEvent(new window.Event('input', { bubbles: true }));
  click(row.querySelector('.job-pause'));
  const save = doc.getElementById('adminpage-save');
  assert.equal(save.textContent, 'Open PR (1)', 'one job, two changes, one PR');
  assert.ok(row.classList.contains('job-changed'));
  click(save);
  await settle(window, () => seen.some((r) => r.url === 'api/admin/jobs/schedule'), 'PR requested');
  const body = JSON.parse(seen.find((r) => r.url === 'api/admin/jobs/schedule').body);
  assert.deepEqual(body, { changes: [{ id: 'immich-db', schedule: '30 3 * * *', suspend: true }] });
  await settle(window, () => doc.querySelector('#adminpage-note a'), 'PR link');
  assert.equal(doc.querySelector('#adminpage-note a').href, 'https://github.example/pr/9');

  click(doc.querySelector('.job-row[data-job="epub"] .job-run'));
  await settle(window, () => seen.some((r) => r.url === 'api/admin/jobs/epub/run' && r.method === 'POST'), 'run started');
});

test('jobs: History lists runs; Details shows the result and the log', async () => {
  const { window, doc } = await boot(APPS, null, jobBodies);
  await enterAdmin(window, doc);
  click(doc.getElementById('admin-tab-jobs'));
  await settle(window, () => doc.querySelector('.job-row'), 'jobs drawn');
  click(doc.querySelector('.job-switch [data-view="history"]'));
  await settle(window, () => doc.querySelector('.job-run-row'), 'history');
  const r = doc.querySelector('.job-run-row');
  assert.match(r.textContent, /EPUB repair/);
  assert.match(r.textContent, /2 min/);
  assert.match(r.textContent, /by hand \(evan@example.com\)/);
  assert.equal(new URLSearchParams(window.location.search).get('view'), 'history');
  click([...r.querySelectorAll('button')].find((b) => b.textContent === 'Details'));
  await settle(window, () => /boom/.test((doc.querySelector('.job-log') || {}).textContent || ''), 'log shown');
  assert.match(doc.querySelector('.job-facts').textContent, /Run failed/);
  assert.match(doc.querySelector('.job-facts').textContent, /kept when the run finished/);
  assert.ok(doc.querySelector('.job-dlg').classList.contains('dlg'), 'a movable dialog');
});

test('access: the key beside a person sets one password in Authentik and their app accounts', async () => {
  const APPV = {
    apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', signin: 'own', error: null, count: 1,
             password: true, create: null, admin: null },
           { key: 'mealie', label: 'Mealie', apps: ['mealie'], provision: 'first', signin: 'header', error: null, count: 1,
             password: false, create: null, admin: null },
           { key: 'immich', label: 'Immich', apps: ['immich'], provision: 'manual', signin: 'oidc', error: null, count: 0,
             password: true, create: null, admin: null }],
    people: [{ pk: 9, name: 'Liz', email: 'liz@x.test', username: 'liz',
               cells: { jellyfin: { status: 'account', role: 'user', disabled: false, login: 'Liz', key: 'liz' },
                        mealie: { status: 'account', role: 'user', disabled: false, login: 'liz', key: 'liz' },
                        immich: { status: 'missing', provision: 'manual' } } }],
    orphans: {}
  };
  const { window, doc, seen } = await boot(APPS, null, (u) =>
    u === 'api/admin/access' ? { enabled: false }
      : u === 'api/admin/access/apps/password' ? { results: { authentik: { ok: true, detail: 'Authentik password set' },
                                                              jellyfin: { ok: false, detail: 'HTTP 400: too short' } } }
      : u.startsWith('api/admin/access/apps') ? APPV : null);
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-switch [data-view="apps"]'), 'switch');
  doc.querySelector('.acc-switch [data-view="apps"]').click();
  await settle(window, () => doc.querySelector('.acc-pw'), 'the key');
  doc.querySelector('.acc-pw').click();
  const dlg = doc.getElementById('pw-dlg');
  const btn = (k) => dlg.querySelector(`.pw-target[data-app="${k}"] button`);
  assert.equal(btn('authentik').getAttribute('aria-pressed'), 'true', 'Authentik pressed by default');
  assert.equal(btn('jellyfin').getAttribute('aria-pressed'), 'true', 'an account with its own password: pressed');
  assert.ok(btn('mealie').disabled, 'no password nav can set: listed, not pressable');
  assert.ok(!btn('immich'), 'no account there: not listed');
  const go = doc.getElementById('pw-set');
  assert.ok(go.disabled, 'no password yet');
  const i = doc.getElementById('pw-password'); i.value = 'correct horse'; i.dispatchEvent(new window.Event('input'));
  assert.equal(go.textContent, 'Set (2)');
  go.click();
  await settle(window, () => dlg.querySelectorAll('.make-result').length === 2, 'results');
  const post = seen.find((r) => r.url === 'api/admin/access/apps/password');
  assert.deepEqual(JSON.parse(post.body), { pk: 9, password: 'correct horse', authentik: true, apps: { jellyfin: 'liz' } });
  assert.match(dlg.textContent, /Jellyfin: HTTP 400: too short/);
  assert.equal(btn('authentik').getAttribute('aria-pressed'), 'false', 'done: unpressed');
  assert.equal(btn('jellyfin').getAttribute('aria-pressed'), 'true', 'failed: still pressed to retry');
});

// --- layout polish (photos, title styles, shapes, text, small widgets) -----------

test('a group picture can be dragged into place, zoomed and fitted; saved when it settles', async () => {
  const img = 'api/images/' + 'ef'.repeat(32);
  const groups = [{ id: 'g1', name: 'G', kind: 'static', x: 0, y: 4, w: 8, h: 3, bg: { img } }];
  const { window, doc, seen } = await boot(USER, null, freeWith(groups, placed({ books: { x: 12, y: 0 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('li.fgroup .fg-btn[title="Background"]'), 'button');
  click(doc.querySelector('li.fgroup .fg-btn[title="Background"]'));
  const frame = doc.querySelector('#bg-picker .ph-frame');
  assert.ok(frame, 'a picture gets a Position preview to drag in');
  const saves = () => seen.filter((r) => r.url === 'api/layouts/7/free-groups');
  const ev = (type, x, y) => frame.dispatchEvent(new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true }));
  ev('pointerdown', 100, 50); ev('pointermove', 60, 30);
  assert.equal(saves().length, 0, 'nothing saved while it moves');
  assert.match(doc.querySelector('li.fgroup').style.background, /api\/images/, 'drawn live on the group');
  ev('pointerup', 60, 30);
  await settle(window, () => saves().length === 1, 'saved on release');
  const pos = JSON.parse(saves().pop().body).groups[0].bg.pos;
  assert.ok(pos[0] > 50 && pos[1] > 50, 'dragged left and up shows more of the right and bottom: ' + pos);
  // Zoom and fit.
  const zoom = doc.querySelector('#bg-picker .ph-zoom input');
  zoom.value = '200'; zoom.dispatchEvent(new window.Event('input')); zoom.dispatchEvent(new window.Event('change'));
  click(doc.querySelector('#bg-picker .ph-fit button[data-v="contain"]'));
  await settle(window, () => saves().length === 3, 'each change saved');
  const bg = JSON.parse(saves().pop().body).groups[0].bg;
  assert.equal(bg.zoom, 200);
  assert.equal(bg.fit, 'contain');
  click(doc.querySelector('#bg-picker .ph-centre'));
  await settle(window, () => saves().length === 4, 'centred');
  assert.deepEqual(JSON.parse(saves().pop().body).groups[0].bg, { img, fit: 'contain' }, 'centre: no pos, no zoom');
});

test('crop and size: a new picture is made from one, and used', async () => {
  const sha = 'aa'.repeat(32), made = 'bb'.repeat(32);
  const base = freeRoutes(placed({ sonarr: { x: 0, y: 0 } }));
  const { window, doc, seen } = await boot(USER, null,
    (u) => (u === 'api/images' ? { ok: true, url: 'api/images/' + made, images: [{ url: 'api/images/' + sha, used: 0 }] } : base(u)),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.body.classList.contains('edit-mode') && doc.querySelector('#widget-lib .wl-chip'), 'edit');
  click(doc.getElementById('edit-bg-btn'));
  await settle(window, () => doc.querySelector('#bg-picker .bg-thumb-crop'), 'your images, with ✂');
  // jsdom: no canvas and no image decoding -- stand in for both.
  let asked = null;
  window.cropToBlob = (im, r) => { asked = r; return Promise.resolve(new window.Blob(['j'], { type: 'image/jpeg' })); };
  click(doc.querySelector('#bg-picker .bg-thumb-crop'));
  const dlg = doc.querySelector('.crop-dlg');
  assert.ok(dlg, 'the crop dialog opens');
  const im = dlg.querySelector('.crop-stage img');
  Object.defineProperty(im, 'naturalWidth', { value: 2000 });
  Object.defineProperty(im, 'naturalHeight', { value: 1000 });
  im.dispatchEvent(new window.Event('load'));
  click([...dlg.querySelectorAll('.fs-pressed button')].find((b) => b.textContent === '1:1'));
  click([...dlg.querySelectorAll('.fs-pressed button')].find((b) => b.textContent === '800'));
  assert.match(dlg.querySelector('.crop-info').textContent, /2000 × 1000 px → 800 × 800 px/);
  click(doc.getElementById('crop-save'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/style'), 'the new picture is the background');
  assert.equal(JSON.stringify(asked), JSON.stringify({ sx: 500, sy: 0, sw: 1000, sh: 1000, w: 800, h: 800 }),
               'the centred square, made 800px');
  assert.deepEqual(JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/style').pop().body), { bg: { img: 'api/images/' + made } });
  assert.equal(doc.querySelector('.crop-dlg'), null, 'closed');
});

test('a group title takes a text style -- font, size, colour, shadow -- from Aa', async () => {
  const groups = [{ id: 'g1', name: 'Kitchen', kind: 'static', x: 0, y: 4, w: 8, h: 3,
                    style: { size: 24, shadow: 'glow' } }];
  const { window, doc, seen } = await boot(USER, null, freeWith(groups, placed({ books: { x: 12, y: 0 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('li.fgroup .fg-name'), 'drawn');
  const name = doc.querySelector('li.fgroup .fg-name');
  assert.equal(name.style.fontSize, '24px');
  assert.match(name.style.textShadow, /var\(--bg\)/, 'a glow in the page colour');
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('li.fgroup .fg-style'), 'Aa');
  click(doc.querySelector('li.fgroup .fg-style'));
  const sel = (t) => [...doc.querySelectorAll('.smalldlg select')].find((s) => s.title === t);
  sel('Font').value = 'serif'; sel('Font').dispatchEvent(new window.Event('change'));
  sel('Shadow').value = 'strong'; sel('Shadow').dispatchEvent(new window.Event('change'));
  click(doc.getElementById('fgstyle-save'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/free-groups'), 'saved');
  assert.deepEqual(JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/free-groups').pop().body).groups[0].style,
                   { size: 24, shadow: 'strong', font: 'serif' });
});

test('shapes: drawn from points with an outline, and filled with a photo', async () => {
  const img = 'api/images/' + 'cc'.repeat(32);
  const shapes = [{ id: 's1', name: '', kind: 'shape', x: 0, y: 0, w: 6, h: 4, z: -1,
                    look: { form: 'hexagon', fill: 'blue', fill_a: 20, line: 'ink', line_w: 3, line_s: 'dashed',
                            img: { img, pos: [10, 90] } } },
                  { id: 's2', name: '', kind: 'shape', x: 8, y: 0, w: 6, h: 4, z: -2,
                    look: { form: 'round', fill_a: 100, line_w: 0, line_s: 'solid', img: { img } } }];
  const { window, doc, seen } = await boot(USER, null, freeWith(shapes, placed({ books: { x: 20, y: 0 } })),
    (w) => w.localStorage.setItem('nav.layout', '7'));
  await settle(window, () => doc.querySelector('li.fshape .fs-art'), 'drawn');
  const hex = doc.querySelector('li.fshape[data-key="g:s1"] .fs-art');
  assert.ok(hex.classList.contains('fs-poly'));
  assert.match(hex.querySelector('.fs-fill').style.clipPath, /^polygon\(25% 0%, 75% 0%/);
  assert.match(hex.querySelector('.fs-fill').style.background, /series-1.*api\/images\/c+.*10% 90%/, 'a tint over the photo, placed');
  const pg = hex.querySelector('svg.fs-line polygon');
  assert.equal(pg.getAttribute('vector-effect'), 'non-scaling-stroke', 'the line keeps its width when stretched');
  assert.equal(pg.getAttribute('stroke-dasharray'), '9 6');
  assert.match(doc.querySelector('li.fshape[data-key="g:s2"] .fs-art').style.background, /api\/images/, 'a box shape takes a photo too');
  // The picker offers the new forms and a photo.
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('li.fshape[data-key="g:s1"] .fs-style'), 'tools');
  click(doc.querySelector('li.fshape[data-key="g:s1"] .fs-style'));
  const pk = doc.getElementById('bg-picker');
  for (const f of ['star', 'heart', 'arrow', 'bubble']) { assert.ok(pk.querySelector(`.fs-pressed button[data-v="${f}"]`), f); }
  click(pk.querySelector('.fs-pressed button[data-v="star"]'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/free-groups'), 'saved');
  assert.equal(JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/free-groups').pop().body).groups[0].look.form, 'star');
  click(pk.querySelector('.fs-photo-rm'));
  await settle(window, () => !JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/free-groups').pop().body).groups[0].look.img, 'photo out');
});

test('+ Text writes text on the page itself: no widget; typed in place; styled as a whole; moves like a tile', async () => {
  const apps = placed({ sonarr: { x: 12, y: 0 } });
  const groups = [{ id: 't1', name: '', kind: 'text', x: 0, y: 6, w: 8, h: 2, text: 'Bins out\nMonday', style: { size: 22, shadow: 'glow' } }];
  const { window, doc, seen } = await boot(USER, null, freeWith(groups, apps), (w) => w.localStorage.setItem('nav.layout', '7'));
  // Shown on the page as plain text with its style; nothing is fetched for it.
  await settle(window, () => doc.querySelector('li.ftext .ft-text'), 'drawn');
  const t = doc.querySelector('li.ftext .ft-text');
  assert.equal(t.textContent, 'Bins out\nMonday');
  assert.equal(t.style.fontSize, '22px');
  assert.match(t.style.textShadow, /var\(--bg\)/);
  assert.equal(t.getAttribute('contenteditable'), null, 'not editable outside Edit layout');
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.getElementById('text-new') && doc.querySelector('li.ftext .ft-tools'), 'arranging');
  const saves = () => seen.filter((r) => r.url === 'api/layouts/7/free-groups');
  // Typed in place, saved on leaving it, as plain text.
  const ed = doc.querySelector('li.ftext .ft-text');
  assert.ok(ed.isContentEditable || ed.getAttribute('contenteditable'), 'editable where it is');
  ed.textContent = 'Recycling out';
  ed.dispatchEvent(new window.Event('blur'));
  await settle(window, () => saves().length === 1, 'saved');
  assert.equal(JSON.parse(saves()[0].body).groups[0].text, 'Recycling out');
  // A new one: dropped from + Text onto the page -- a free group, never a widget.
  const d = drag(window, doc.getElementById('text-new'), doc.querySelector('ul.ugrid.free'));
  assert.equal(d.dt.dropEffect, 'copy');
  await settle(window, () => saves().length === 2, 'added');
  const made = JSON.parse(saves()[1].body).groups.filter((g) => g.kind === 'text');
  assert.equal(made.length, 2);
  assert.equal(made[1].text, '');
  assert.ok(!seen.some((r) => r.method === 'POST' && /widgets|placements/.test(r.url)), 'no widget, no placement');
  // Placed like a tile: not over another text block or a tile.
  assert.equal(window.freeFits({ x: 1, y: 6, w: 4, h: 1 }, 'text', 'newtext'), false, 'on the first block');
  assert.equal(window.freeFits({ x: 12, y: 0, w: 4, h: 1 }, 'text', 'newtext'), false, 'on the tile');
  assert.equal(window.freeFits({ x: 0, y: 12, w: 4, h: 1 }, 'text', 'newtext'), true);
});

test('a short calendar: days as pills (hover for what), tighter padding; a title beside; no key; chores keep initials', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const cal = (look, events) => ({ type: 'arr.calendar', shape: 'calendar', data: { label: 'Coming up', view: 'week',
    events: events || [{ kind: 'tv', date: today, title: 'Show', sub: 'S1E1', done: false }], look } });
  const short = doc.createElement('div');
  window.renderWidget(short, cal({}), { key: 'cs1', size: 'L', span: [8, 2] });
  assert.ok(short.classList.contains('w-tight'), 'small: less padding');
  assert.equal(short.querySelectorAll('.cal-pills .cal-sday').length, 7, 'seven pills');
  assert.equal(short.querySelector('.cal-week'), null, 'no columns');
  assert.ok(short.querySelector('.cal-sday.cal-on'), 'today is filled: something is on');
  // Title and controls in a column, and no key.
  const side = doc.createElement('div');
  window.renderWidget(side, cal({ title_pos: 'right', legend: false }), { key: 'cs2', size: 'XL', span: [12, 8] });
  assert.ok(side.classList.contains('cal-side') && side.classList.contains('cal-side-right'));
  assert.ok(side.querySelector('.cal-frame > .cal-head .cal-toggle'), 'controls under the title, beside the days');
  assert.equal(side.querySelector('.cal-legend'), null, 'the key is off');
  // Chores in a short week: still who, as initials.
  const chores = doc.createElement('div');
  window.renderWidget(chores, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'Chores', view: 'week',
    events: [{ date: today, title: 'Bins', initial: 'C', series: 3, who: 'Cara', name: 'Bins' }] } },
    { key: 'cs3', size: 'L', span: [8, 2] });
  assert.equal(chores.querySelector('.cal-pills'), null, 'not pills: who has it is the point');
  assert.ok(chores.querySelector('.cal-col .cal-init'), 'the person shows');
});

test('resting on another view\'s button opens it after the delay; leaving closes it', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'arr.calendar', shape: 'calendar', data: { label: 'Coming up', view: 'week',
    events: [{ kind: 'tv', date: today, title: 'Show', sub: '', done: false }], look: { view_hover: '1' } } },
    { key: 'vh1', size: 'XL', span: [12, 8] });
  const month = el.querySelector('.cal-toggle [data-mode=month]');
  month.dispatchEvent(new window.MouseEvent('mouseenter'));
  assert.equal(doc.querySelector('.cal-vpeek'), null, 'not at once');
  await new Promise((r) => setTimeout(r, 1100));
  const pop = doc.querySelector('.cal-vpeek');
  assert.ok(pop && pop.querySelector('.cal-month'), 'the month opens over the widget');
  assert.equal(el.querySelector('.cal-month'), null, 'a look, not a switch');
  month.dispatchEvent(new window.MouseEvent('mouseleave'));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(doc.querySelector('.cal-vpeek'), null, 'closed');
  // Off: nothing opens.
  const off = doc.createElement('div');
  doc.body.appendChild(off);
  window.renderWidget(off, { type: 'arr.calendar', shape: 'calendar', data: { label: 'C', view: 'week', events: [],
    look: { view_hover: 'off' } } }, { key: 'vh2', size: 'XL', span: [12, 8] });
  off.querySelector('.cal-toggle [data-mode=agenda]').dispatchEvent(new window.MouseEvent('mouseenter'));
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(doc.querySelector('.cal-vpeek'), null);
});

test('weather: one row is one line; a small card scales its reading; Layout keeps to one thing', async () => {
  const { window, doc } = await boot();
  const wx = (extra) => ({ type: 'weather', shape: 'weather', data: { place: 'Brooklyn', units: { temp: '°F' },
    current: { temp: 41, text: 'Partly cloudy', icon: 'partly', is_day: true },
    hourly: [{ t: '2026-12-01T10:00', temp: 41, icon: 'partly', is_day: true, text: 'Partly cloudy', pop: 10 }],
    daily: [{ date: '2026-12-01', hi: 45, lo: 33, icon: 'partly', text: 'Partly cloudy', pop: 10 }], ...extra } });
  const line = doc.createElement('div');
  window.renderWidget(line, wx({}), { key: 'w1', size: 'W', span: [7, 1] });
  assert.ok(line.querySelector('.wx-line'), 'one row: one line');
  assert.deepEqual([...line.querySelectorAll('.wx-line > .wx-cond')].map((x) => x.textContent),
                   ['Partly cloudy', '45° / 33°', 'Brooklyn'], 'as much as the width allows');
  const narrow = doc.createElement('div');
  window.renderWidget(narrow, wx({}), { key: 'w2', size: 'S', span: [2, 1] });
  assert.equal(narrow.querySelectorAll('.wx-line .wx-cond').length, 0, 'narrow: just the reading');
  const card = doc.createElement('div');
  window.renderWidget(card, wx({}), { key: 'w3', size: 'XS', span: [3, 3] });
  assert.ok(parseFloat(card.querySelector('.wx-card .wx-temp').style.fontSize) > 20, 'the reading grows with the card');
  const reading = doc.createElement('div');
  window.renderWidget(reading, wx({ layout: 'card' }), { key: 'w4', size: 'L', span: [8, 6] });
  assert.ok(reading.querySelector('.wx-card'), 'Layout pinned to card, even when big');
  const week = doc.createElement('div');
  window.renderWidget(week, wx({ layout: 'week' }), { key: 'w5', size: 'M', span: [6, 3] });
  assert.ok(week.querySelector('.wx-days-strip'), 'Layout: week starts on the week');
});

test('the venue strip has a layout for each of short / medium / long width by short / medium / tall height', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const sunday = window.calAdd(today, -window.calParse(today).getDay());
  const data = { label: 'Barclays Center', view: 'week', strip: true, week_start: 0,
    range: [window.calAdd(sunday, -1), window.calAdd(sunday, 30)], legend: [{ label: 'Basketball', series: 1 }],
    events: [{ date: window.calAdd(sunday, 3), title: '7:30 PM Nets vs Knicks', sub: 'Sports', series: 1 },
             { date: window.calAdd(sunday, 3), title: '10 AM Tour', series: 1 },
             { date: window.calAdd(sunday, 5), title: '8 PM Concert', series: 1 }] };
  const at = (span) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, { type: 'ticketmaster.venue', shape: 'calendar', data }, { key: 'v' + span.join('x'), span });
    return el;
  };
  // span -> room (jsdom estimates): w = 63c - 38, h = 43r - 34; one row is short.
  const want = { 'ss': [3, 1], 'ms': [6, 1], 'ls': [12, 1], 'sm': [3, 3], 'mm': [6, 3], 'lm': [12, 3],
                 'st': [3, 6], 'mt': [6, 6], 'lt': [12, 6] };
  for (const [lay, span] of Object.entries(want)) {
    assert.ok(at(span).classList.contains('cal-strip-' + lay), lay + ' at ' + span);
  }
  // Short height: the days, arrows round them from medium width, the name too when long.
  assert.equal(at([3, 1]).querySelector('button'), null, 'short x short: just the days');
  assert.equal(at([6, 1]).querySelectorAll('.cal-sline > button').length, 2);
  assert.ok(at([12, 1]).querySelector('.cal-sline > .w-label'));
  // Medium: a short width keeps the arrows and drops the range.
  assert.equal(at([3, 3]).querySelector('.cal-month-name'), null, 'no room for the range: arrows only');
  assert.ok(at([6, 3]).querySelector('.cal-month-name'));
  assert.match(at([12, 3]).querySelectorAll('.cal-stime')[3].textContent, /^7:30PM \+1$/, 'long: the first time, and how many more');
  // Tall: a row per day / the week's list / seven columns of events.
  assert.equal(at([3, 6]).querySelectorAll('.cal-sdrow').length, 7);
  assert.deepEqual([...at([6, 6]).querySelectorAll('.cal-slist .cal-t')].map((t) => t.textContent),
                   ['7:30 PM Nets vs Knicks', '10 AM Tour', '8 PM Concert']);
  assert.equal(at([12, 6]).querySelectorAll('.cal-sweek .cal-col').length, 7);
  assert.ok(at([12, 6]).querySelector('.cal-head .cal-skey'), 'long: the key in the header');
});

test('the venue strip can be pinned to one layout; auto follows the size', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const data = { label: 'Barclays Center', view: 'week', strip: true, week_start: 0, layout: 'a row per day',
    range: [window.calAdd(today, -10), window.calAdd(today, 30)], events: [{ date: today, title: '8 PM Show', series: 3 }] };
  window.renderWidget(el, { type: 'ticketmaster.venue', shape: 'calendar', data }, { key: 'pin1', span: [12, 1] });
  assert.ok(el.classList.contains('cal-strip-st'), 'pinned: a row per day, even one row high');
  const auto = doc.createElement('div');
  doc.body.appendChild(auto);
  window.renderWidget(auto, { type: 'ticketmaster.venue', shape: 'calendar', data: { ...data, layout: 'auto' } }, { key: 'pin2', span: [12, 1] });
  assert.ok(auto.classList.contains('cal-strip-ls'), 'auto: one row long is name and days');
});

test('chores have nine layouts by size: today on one line, a week of initials, a row per day; pinnable', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const evs = ['Toby', 'Cara', 'Sam'].map((n, i) => ({ date: today, title: 'x', initial: n[0], series: i + 1,
    icon: '🐕', who: n, name: 'Chore ' + i }));
  const at = (span, look) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'Chores', view: 'week',
      events: evs, legend: [{ label: 'Toby', series: 1, id: 1 }], look: look || {} } },
      { key: 'ch' + span.join('x') + JSON.stringify(look || {}), size: 'L', span });
    return el;
  };
  const ss = at([3, 1]);
  assert.equal(ss.dataset.calLayout, 'ss');
  assert.equal(ss.querySelectorAll('.cal-cline .cal-pchip').length, 3, 'today\'s chores on one line');
  assert.ok(at([6, 1]).querySelector('.cal-cline-h'), 'medium width says Today');
  assert.equal(at([12, 1]).querySelectorAll('.cal-cdays .cal-cday').length, 7, 'long: the week of initials');
  assert.equal(at([3, 6]).querySelectorAll('.cal-sdrow').length, 7, 'tall and narrow: a row per day');
  assert.equal(at([3, 2]).querySelector('.cal-legend'), null, 'narrow: no key crushed into the header');
  assert.ok(at([12, 2]).querySelector('.cal-week'), 'medium and long: the week');
  assert.equal(at([12, 6], { layout: 'a row per day' }).dataset.calLayout, 'st', 'pinned');
});

test('the pop-up is the most detailed version unless pinned; the designer previews a pinned layout at once', async () => {
  const { window } = await boot();
  assert.equal(window.peekLayout({ data: { strip: true } }), 'columns', 'the venue strip pops up as columns');
  assert.equal(window.peekLayout({ data: { strip: true, peek_layout: 'days and a list' } }), 'days and a list');
  assert.equal(window.peekLayout({ data: { place: 'x' } }), null, 'weather: no size, so the full view');
  assert.deepEqual(JSON.parse(JSON.stringify(window.peekOpts({ data: { peek_layout: 'card' } }, 3))),
                   { key: 'def3', size: 'L', span: [10, 6] });
  assert.equal(window.peekPayload({ data: { peek_layout: 'card' } }).data.layout, 'card');
});

test('changing a choice in the designer re-runs the preview', async () => {
  const types = { types: [{ type: 'weather', title: 'Weather', app: '*', shape: 'weather', config_schema: {
    location: { type: 'string', label: 'Place', required: true },
    layout: { type: 'enum', label: 'Layout', default: 'auto', choices: ['auto', 'card', 'full'] } } }] };
  let previews = 0;
  const { window, doc } = await boot(APPS, null, (u) =>
    u.startsWith('api/widgets/types') ? types :
    u.startsWith('api/widgets/preview') ? (previews++, { type: 'weather', shape: 'weather', data: {
      place: 'X', units: { temp: '°' }, current: { temp: 1, text: 'Clear', icon: 'clear', is_day: true },
      hourly: [], daily: [{ date: '2026-12-01', hi: 2, lo: 0 }], layout: 'card' } }) : null);
  window.widgetDesigner(null);
  await settle(window, () => doc.querySelector('#wd-form [data-field=layout]'), 'form');
  const sel = doc.querySelector('#wd-form [data-field=layout]');
  sel.value = 'card';
  sel.dispatchEvent(new window.Event('change'));
  await settle(window, () => doc.querySelector('#wd-preview .wx-card'), 'previewed as the pinned layout');
  assert.equal(previews, 1, 'one preview, no click needed');
});

test('a widget drawn before its cell is on the page redraws once from the room it really has', async () => {
  const { window, doc } = await boot();
  const src = window.fillWidget.toString();
  assert.match(src, /_measured = /, 'a draw records whether it could measure');
  // jsdom has no layout or ResizeObserver: check the decision itself.
  const body = doc.createElement('div');
  window.WIDGET_DATA[77] = { payload: { type: 'clock', shape: 'clock', data: { zones: [{ label: '', tz: null }], style: 'digital', date: true } } };
  window.fillWidget(body, 77);
  assert.equal(body._measured, false, 'off the page: a guess, to be redrawn when laid out');
});

test('the combined week has nine layouts by size, its height bands from what it shows; pinnable; pops up as the big week', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date());
  const data = { label: 'This week', week_start: 0, units: { temp: '°F' },
    weather: { [today]: { icon: 'clear', hi: 64, lo: 51, text: 'Clear' } },
    marks: [{ label: 'Barclays Center', icon: '🏟', events: [{ date: today, title: '7:30 PM Nets vs Knicks' }] }],
    rows: [{ label: 'Chores', events: [{ date: today, title: 'Bins', initial: 'C', series: 3, who: 'Cara', name: 'Bins' }] }] };
  const at = (span, layout) => {
    const el = doc.createElement('div');
    doc.body.appendChild(el);
    window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { ...data, layout } }, { key: 'wk' + span + layout, size: 'L', span });
    return el;
  };
  assert.equal(at([3, 1]).dataset.wkLayout, 'ss');
  assert.match(at([3, 1]).querySelector('.wk-line').textContent, /64\/51.*🏟/, 'today: weather, the mark, who');
  assert.ok(at([6, 1]).querySelector('.cal-cline-h'), 'medium: says Today, and names things');
  assert.equal(at([12, 1]).querySelectorAll('.wk-sday').length, 7, 'long: the week as a strip');
  assert.equal(at([3, 6]).querySelectorAll('.wk-drow').length, 7, 'tall and narrow: a row per day');
  assert.ok(at([6, 6]).querySelector('.wk-card .cal-pchip'), 'tall: a card a day, a line per chore');
  assert.equal(at([12, 6]).querySelector('.wk-card .wk-cline .cal-t').textContent, 'Bins', 'tall and long: a line per chore, by its name');
  assert.equal(at([12, 1], 'big week').dataset.wkLayout, 'lt', 'pinned');
  assert.equal(window.peekLayout({ shape: 'week', data: {} }), 'big week');
});

test('a chore\'s initial says whether it is done, to do, missed or skipped -- no room needed for a tick', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date()), past = window.calAdd(today, -2), next = window.calAdd(today, 2);
  const st = (e) => { const el = doc.createElement('i'); window.choreMark(el, { initial: 'T', who: 'Toby', name: 'Bins', series: 1, ...e }); return el; };
  assert.ok(st({ date: past, done: true }).classList.contains('cs-done'));
  assert.ok(st({ date: past }).classList.contains('cs-missed'), 'a day gone by, not done: missed');
  assert.ok(st({ date: next }).classList.contains('cs-todo'));
  assert.ok(st({ date: today }).classList.contains('cs-todo'), 'today, not done yet: to do');
  assert.ok(st({ date: past, struck: true }).classList.contains('cs-struck'), 'skipped');
  assert.match(st({ date: past }).title, /Toby — Bins: missed/);
  // The combined week's chore lines carry it, and a name only wraps between words.
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: 0, layout: 'big week',
    rows: [{ label: 'Chores', events: [{ date: today, title: 'x', initial: 'T', series: 1, who: 'Toby', name: 'Supercalifragilistic', done: true }] }] } },
    { key: 'cs1', size: 'L', span: [8, 6] });
  const line = el.querySelector('.wk-cline');
  assert.ok(line.querySelector('.cal-init.cs-done'));
  assert.ok(!line.classList.contains('wk-cline-2'), 'a word too long for the line: one line and an ellipsis, not a broken word');
  assert.equal(line.querySelector('.cal-t').textContent, 'Supercalifragilistic', 'no ✓ in the name: the initial has it');
});

test('the combined week: the mark and the weather each pop up their own details; past days say the rain that fell', async () => {
  const { window, doc } = await boot();
  const today = window.calDay(new window.Date()), past = window.calAdd(today, -1);
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: window.calParse(past).getDay(),
    units: { temp: '°F', rain: 'in' }, layout: 'week',
    weather: { [past]: { icon: 'rain', hi: 50, lo: 40, text: 'Rain', rain: 0.42 }, [today]: { icon: 'clear', hi: 60, lo: 45, text: 'Clear', pop: 20 } },
    marks: [{ label: 'Barclays Center', icon: '🏟', events: [{ date: today, title: '7:30 PM Nets vs Knicks' }] }],
    rows: [] } }, { key: 'ip1', size: 'L', span: [12, 4] });
  const card = [...el.querySelectorAll('.wk-card')].find((c) => c.classList.contains('cal-today'));
  card.querySelector('.wk-card-mark').dispatchEvent(new window.Event('focus'));
  let pop = doc.querySelector('.cal-day-pop');
  assert.match(pop.textContent, /Barclays Center/);
  assert.match(pop.textContent, /Nets vs Knicks/);
  assert.doesNotMatch(pop.textContent, /Clear/, 'the mark\'s own pop-up: just its events');
  window.calDayClose();
  card.querySelector('.wk-card-wx').dispatchEvent(new window.Event('focus'));
  pop = doc.querySelector('.cal-day-pop');
  assert.match(pop.textContent, /Clear · 60°F \/ 45°F · 20% rain/);
  window.calDayClose();
  const pastCard = el.querySelector('.wk-card');
  pastCard.querySelector('.wk-card-wx').dispatchEvent(new window.Event('focus'));
  assert.match(doc.querySelector('.cal-day-pop').textContent, /Rain · 50°F \/ 40°F · 0\.4 in of rain/, 'what fell, not a chance');
  window.calDayClose();
});

test('free page: a drag box selects what it touches; dragging one moves them all; Remove takes them off', async () => {
  const apps = placed({ sonarr: { x: 3, y: 1, override: { x: 3, y: 1 } }, books: { x: 6, y: 1, override: { x: 6, y: 1 } } });
  const groups = [{ id: 'd1', name: 'D', kind: 'dynamic', x: 20, y: 0, w: 4, h: 2 }];
  const { window, doc, seen } = await boot(USER, null, freeWith(groups, apps),
    (w) => { w.localStorage.setItem('nav.layout', '7'); w.confirm = () => true; });
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.body.classList.contains('edit-mode') && doc.querySelector('#widget-lib .wl-chip') &&
                             doc.querySelector('ul.ugrid.free [data-key="app:sonarr"] .resize-handle'), 'edit');
  const ul = doc.querySelector('ul.ugrid.free');
  // jsdom has no layout: sonarr and books side by side, the growing group far right.
  const at = (key, l) => { doc.querySelector(`[data-key="${key}"]`).getBoundingClientRect = () => ({ left: l, right: l + 50, top: 50, bottom: 90, width: 50, height: 40 }); };
  at('app:sonarr', 100); at('app:books', 200); at('g:d1', 900);
  const ev = (type, x, y, target) => (target || window).dispatchEvent(new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, button: 0 }));
  ev('pointerdown', 120, 20, ul); ev('pointermove', 220, 70); ev('pointerup', 220, 70);
  assert.deepEqual([...window.FREE_SEL].sort(), ['app:books', 'app:sonarr'], 'the box touched two; the group is outside it');
  assert.ok(doc.querySelector('[data-key="app:sonarr"]').classList.contains('sel'));
  assert.match(doc.getElementById('sel-bar').textContent, /2 selected/);
  // A move of the selection: sonarr to (2,1) carries books to (5,1).
  assert.equal(window.selCheck({ key: 'app:sonarr' }, { x: 2, y: 1 }).ok, true);
  assert.equal(window.selCheck({ key: 'app:sonarr' }, { x: 17, y: 0 }).ok, false, 'books would land in the growing group: refused');
  assert.equal(window.selCheck({ key: 'g:d1' }, { x: 0, y: 0 }), null, 'not selected: an ordinary move');
  const tilePuts = () => seen.filter((r) => r.url === 'api/layouts/7/tiles').map((r) => JSON.parse(r.body).tiles);
  window.selMove({ key: 'app:sonarr' }, { x: 2, y: 1 });
  await settle(window, () => tilePuts().length >= 2, 'both saved');
  const moved = Object.assign({}, ...tilePuts());
  assert.deepEqual([moved.sonarr.x, moved.sonarr.y, moved.books.x, moved.books.y], [2, 1, 5, 1]);
  // Still selected after the redraw; Remove takes both back to the panel.
  await settle(window, () => doc.getElementById('sel-remove'), 'the bar is still there');
  const before = tilePuts().length;
  click(doc.getElementById('sel-remove'));
  await settle(window, () => tilePuts().length >= before + 2, 'removed');
  const gone = Object.assign({}, ...tilePuts().slice(before));
  assert.equal(gone.sonarr.x, null); assert.equal(gone.books.x, null);
  assert.equal(window.FREE_SEL.size, 0);
  assert.equal(doc.getElementById('sel-bar'), null, 'nothing selected: no bar');
});

test('a collapsible group folds to its title; what is below comes up as far as nothing blocks it', async () => {
  // Frame g1 (cols 0-7, rows 0-5) is collapsible and folded; sonarr sits in it.
  // books (cols 7-8) is under g1 AND under the growing group d1 (cols 8-15,
  // rows 4-5), which stays put: books comes up only until it meets d1.
  const apps = placed({ sonarr: { x: 1, y: 2 }, books: { x: 7, y: 7 } });
  const groups = [{ id: 'g1', name: 'Fold me', kind: 'static', x: 0, y: 0, w: 8, h: 6, collapsible: true },
                  { id: 'd1', name: 'D', kind: 'dynamic', x: 8, y: 4, w: 8, h: 2 }];
  const { window, doc } = await boot(USER, null, freeWith(groups, apps), (w) => {
    w.localStorage.setItem('nav.layout', '7');
    w.localStorage.setItem('nav.fold.7', JSON.stringify({ g1: 1 }));
  });
  await settle(window, () => doc.querySelector('li.fgroup[data-key="g:g1"] .fg-fold'), 'drawn');
  const g1 = doc.querySelector('li.fgroup[data-key="g:g1"]');
  assert.ok(g1.classList.contains('fg-folded'));
  assert.equal(g1.querySelector('.fg-fold').textContent, '▸');
  const tr = window.titleRows();
  assert.equal(g1.style.gridRow, `1 / span ${tr}`, 'folded: its title alone');
  assert.equal(doc.querySelector('[data-key="app:sonarr"]'), null, 'what is in the frame is hidden with it');
  const d1Bottom = 4 + window.groupHeight(window.freeGroup('d1'));
  assert.equal(doc.querySelector('[data-key="app:books"]').style.gridRow.split(' /')[0], String(d1Bottom + 1),
               'books comes up only until it meets the growing group above part of it');
  // Open it: everything back where it is stored.
  click(g1.querySelector('.fg-fold'));
  await settle(window, () => doc.querySelector('[data-key="app:sonarr"]'), 'open');
  assert.equal(doc.querySelector('[data-key="app:books"]').style.gridRow.split(' /')[0], '8');
  assert.deepEqual(JSON.parse(window.localStorage.getItem('nav.fold.7')), {}, 'remembered per device');
  // Folded again with books free of d1: it comes up by all the rows the frame gave back.
  window.LAYOUT.free_groups = window.LAYOUT.free_groups.filter((g) => g.id !== 'd1');
  click(doc.querySelector('li.fgroup[data-key="g:g1"] .fg-fold'));
  await settle(window, () => !doc.querySelector('[data-key="app:sonarr"]'), 'folded');
  assert.equal(doc.querySelector('[data-key="app:books"]').style.gridRow.split(' /')[0], String(7 - (6 - tr) + 1));
});

test('arranging: a group is made collapsible from its title, and is drawn open', async () => {
  const groups = [{ id: 'g1', name: 'G', kind: 'static', x: 0, y: 0, w: 8, h: 6 }];
  const { window, doc, seen } = await boot(USER, null, freeWith(groups, placed({ books: { x: 12, y: 0 } })), (w) => {
    w.localStorage.setItem('nav.layout', '7');
    w.localStorage.setItem('nav.fold.7', JSON.stringify({ g1: 1 }));
  });
  click(doc.getElementById('menu-btn'));
  click(menuItem(doc, 'Edit layout'));
  await settle(window, () => doc.querySelector('li.fgroup .fg-collapsible'), 'the toggle');
  click(doc.querySelector('li.fgroup .fg-collapsible'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/free-groups'), 'saved');
  assert.equal(JSON.parse(seen.filter((r) => r.url === 'api/layouts/7/free-groups').pop().body).groups[0].collapsible, true);
  assert.ok(!doc.querySelector('li.fgroup').classList.contains('fg-folded'), 'arranging: drawn open, where it is stored');
});

test('an admin saves their own widget to the defaults: replacing a shared one (audience kept) or as a new one', async () => {
  const types = { types: [{ type: 'clock', title: 'Clock', app: '*', shape: 'clock', config_schema: {
    zones: { type: 'string', label: 'Clocks', default: '' } } }] };
  const { window, doc, seen } = await boot(APPS, null, (u) => (u.startsWith('api/widgets/types') ? types :
    /^api\/admin\/widgets/.test(u) ? { ok: true, id: 9 } : null));
  window.IS_ADMIN = true;
  window.WIDGETS.defs[3] = { id: 3, title: 'World clocks', type: 'clock', mine: false, audience: ['family'], config: {} };
  window.WIDGETS.defs[8] = { id: 8, title: 'My clock', type: 'clock', mine: true, config: { zones: 'Tokyo' } };
  window.widgetDesigner(window.WIDGETS.defs[8]);
  await settle(window, () => doc.getElementById('wd-promote-target'), 'the defaults part');
  const target = doc.getElementById('wd-promote-target');
  assert.deepEqual([...target.options].map((o) => o.textContent), ['As a new shared widget', 'Replace \u201cWorld clocks\u201d']);
  // Replace: the shared one keeps its audience; renamed here.
  window.confirm = () => true;
  target.value = '3'; target.dispatchEvent(new window.Event('change'));
  assert.equal(doc.getElementById('wd-promote-name').value, 'World clocks');
  doc.getElementById('wd-promote-name').value = 'Clocks';
  click(doc.getElementById('wd-promote-go'));
  await settle(window, () => seen.some((r) => r.method === 'PUT' && r.url === 'api/admin/widgets/3'), 'replaced');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/admin/widgets/3').body),
                   { type: 'clock', title: 'Clocks', config: { zones: 'Tokyo' }, audience: ['family'] });
  // New: a POST by the name given.
  target.value = ''; target.dispatchEvent(new window.Event('change'));
  doc.getElementById('wd-promote-name').value = 'Tokyo time';
  click(doc.getElementById('wd-promote-go'));
  await settle(window, () => seen.some((r) => r.method === 'POST' && r.url === 'api/admin/widgets'), 'added');
  assert.equal(JSON.parse(seen.find((r) => r.method === 'POST' && r.url === 'api/admin/widgets').body).title, 'Tokyo time');
});

test('the combined week: the mark pops up each event in full with its page; the weather pops up the full weather widget', async () => {
  const { window, doc } = await boot(APPS, null, (u) => (/^api\/widgets\/6\/data/.test(u) ? { type: 'weather', shape: 'weather', data: {
    place: 'Brooklyn', units: { temp: '°F', wind: 'mph' }, current: { temp: 41, text: 'Clear', icon: 'clear', is_day: true, feels: 38 },
    hourly: [{ t: '2026-12-01T10:00', temp: 41, icon: 'clear', is_day: true, text: 'Clear', pop: 0 }],
    daily: [{ date: '2026-12-01', hi: 45, lo: 33, icon: 'clear', text: 'Clear', pop: 0 }] } } : null));
  const day = window.calDay(new window.Date());
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: window.calParse(day).getDay(),
    units: { temp: '°F' }, layout: 'week', weather_def: 6,
    weather: { [day]: { icon: 'clear', hi: 45, lo: 33, text: 'Clear', pop: 0 } },
    marks: [{ label: 'Barclays Center', icon: '🏟', events: [{ date: day, title: '7:30 PM Nets vs Knicks', sub: 'Sports · Basketball',
                                                             url: 'https://www.ticketmaster.com/event/1' }] }], rows: [] } },
    { key: 'wp1', size: 'L', span: [12, 4] });
  const card = el.querySelector('.wk-card.cal-today');
  card.querySelector('.wk-card-mark').dispatchEvent(new window.Event('focus'));
  let pop = doc.querySelector('.cal-day-pop');
  assert.match(pop.textContent, /7:30 PM Nets vs Knicks.*Sports · Basketball/);
  assert.equal(pop.querySelector('a.wk-pop-link').getAttribute('href'), 'https://www.ticketmaster.com/event/1');
  window.calDayClose();
  card.querySelector('.wk-card-wx').dispatchEvent(new window.Event('focus'));
  pop = doc.querySelector('.cal-day-pop');
  assert.ok(pop.classList.contains('wk-wx-pop'));
  await settle(window, () => pop.querySelector('.wk-wx-full .wx-temp'), 'the weather widget, drawn in full');
  assert.match(pop.querySelector('.wk-wx-full').textContent, /Brooklyn/);
  window.calDayClose();
});

test('Save to a template: a new one or over one of the same kind, and what becomes of your widget changes', async () => {
  const { window, doc, seen } = await boot({ ...USER, admin: true }, null, (u) =>
    (/to-template$/.test(u) ? { ok: true, id: 3, name: 'Free shared', replaced: true, skipped_widgets: 0 } : freeRoutes(placed({ sonarr: { x: 0, y: 0 } }))(u)),
    (w) => { w.localStorage.setItem('nav.layout', '7'); w.confirm = () => true; w.alert = () => {}; });
  await settle(window, () => window.LAYOUT && window.LAYOUT.id === 7, 'own free dashboard');
  window.LAYOUTS.templates = [{ id: 1, name: 'Default', is_default: true, mode: 'packed' },
                              { id: 3, name: 'Free shared', is_default: false, mode: 'free' }];
  window.WIDGETS.defs[50] = { id: 50, title: 'Mine', type: 'clock', mine: true };
  window.WIDGETS.placements.push({ id: 900, def_id: 50, category: 'Page', x: 0, y: 0 });
  window.dashboardToTemplate();
  const sel = doc.getElementById('savetpl-target');
  assert.deepEqual([...sel.options].map((o) => o.textContent), ['A new template', 'Write over “Free shared”'],
                   'only templates of the same kind (free)');
  sel.value = '3'; sel.dispatchEvent(new window.Event('change'));
  assert.equal(doc.getElementById('savetpl-name').value, 'Free shared');
  click([...doc.querySelectorAll('.savetpl .fs-pressed button')].find((b) => b.dataset.v === 'update'));
  click(doc.getElementById('savetpl-go'));
  await settle(window, () => seen.some((r) => r.url === 'api/layouts/7/to-template'), 'sent');
  assert.deepEqual(JSON.parse(seen.find((r) => r.url === 'api/layouts/7/to-template').body),
                   { name: 'Free shared', widgets: 'update', target: 3 });
});

test('folding: empty space above part of a thing does not hold it; only something it would meet does', async () => {
  // A wide header (cols 0-37, rows 0-6), then two folded groups side by side
  // with a one-column gap (cols 3-12 and 14-21, rows 8-22), then a group under
  // both and the gap (cols 4-19, row 23), and a widget under that (row 30).
  const apps = placed({ books: { x: 1, y: 30 } });
  const groups = [{ id: 'hd', name: 'Header', kind: 'static', x: 0, y: 0, w: 38, h: 7 },
                  { id: 'me', name: 'Media', kind: 'static', x: 3, y: 8, w: 10, h: 15, collapsible: true },
                  { id: 'rq', name: 'Requests', kind: 'static', x: 14, y: 8, w: 8, h: 15, collapsible: true },
                  { id: 'ph', name: 'Photos', kind: 'static', x: 4, y: 23, w: 16, h: 7 }];
  const { window, doc } = await boot(USER, null, freeWith(groups, apps), (w) => {
    w.localStorage.setItem('nav.layout', '7');
    w.localStorage.setItem('nav.fold.7', JSON.stringify({ me: 1, rq: 1 }));
  });
  await settle(window, () => doc.querySelector('li.fgroup[data-key="g:ph"]'), 'drawn');
  const tr = window.titleRows(), freed = 15 - tr;
  assert.equal(doc.querySelector('li.fgroup[data-key="g:ph"]').style.gridRow.split(' /')[0], String(23 - freed + 1),
               'Photos comes up under the folded titles, though the header is above the gap between them');
  assert.equal(doc.querySelector('[data-key="app:books"]').style.gridRow.split(' /')[0], String(30 - freed + 1),
               'and what is below it follows');
});

test('the combined week: the day pop-up shows the mark\'s picture, and its weather and mark open their own pop-ups beside it', async () => {
  const pic = 'api/images/' + 'ab'.repeat(32);
  const { window, doc } = await boot(APPS, null, (u) => (/^api\/widgets\/6\/data/.test(u) ? { type: 'weather', shape: 'weather', data: {
    place: 'Brooklyn', units: { temp: '°F', wind: 'mph' }, current: { temp: 41, text: 'Clear', icon: 'clear', is_day: true },
    hourly: [], daily: [{ date: '2026-12-01', hi: 45, lo: 33, icon: 'clear', text: 'Clear', pop: 0 }] } } : null));
  const day = window.calDay(new window.Date());
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'combined.week', shape: 'week', data: { label: 'W', week_start: window.calParse(day).getDay(),
    units: { temp: '°F' }, layout: 'week', weather_def: 6,
    weather: { [day]: { icon: 'clear', hi: 45, lo: 33, text: 'Clear', pop: 0 } },
    marks: [{ label: 'Barclays Center', icon: pic, events: [{ date: day, title: '7:30 PM Nets vs Knicks', url: 'https://www.ticketmaster.com/e/1' }] }],
    rows: [] } }, { key: 'sp1', size: 'L', span: [12, 4] });
  el.querySelector('.wk-card.cal-today').dispatchEvent(new window.Event('focus'));
  const dayPop = doc.querySelector('.cal-day-pop');
  const h = [...dayPop.querySelectorAll('.wk-pop-h')].find((x) => /Barclays Center/.test(x.textContent));
  assert.equal(h.querySelector('img.wk-mimg').getAttribute('src'), pic, 'the picture, not its address');
  assert.doesNotMatch(h.textContent, /api\/images/);
  // The mark: its own pop-up beside the day's, which stays open.
  h.dispatchEvent(new window.Event('focus'));
  let sub = doc.querySelector('.cal-sub-pop');
  assert.ok(sub && doc.body.contains(dayPop), 'both open');
  assert.equal(sub.querySelector('a.wk-pop-link').getAttribute('href'), 'https://www.ticketmaster.com/e/1');
  // The weather: the full weather widget, beside it.
  dayPop.querySelector('.wk-pop-wx').dispatchEvent(new window.Event('focus'));
  sub = doc.querySelector('.cal-sub-pop');
  assert.equal(doc.querySelectorAll('.cal-sub-pop').length, 1, 'one at a time');
  await settle(window, () => sub.querySelector('.wk-wx-full .wx-temp'), 'the weather widget');
  window.calDayClose();
  assert.equal(doc.querySelector('.cal-sub-pop'), null, 'closes with the day\'s');
});

// --- My profile (profile.js; api/profiles.py) ------------------------------------
const PROFILE = { email: 'ada@example.com', username: 'ada', name: 'Ada Lovelace', authentik: true,
                  avatar_path: 'u/ada/avatar', avatar_url: 'https://nav.example.com/u/ada/avatar', has_avatar: false };

async function openProfile(start) {
  let seenRef = null;
  let state = { ...start };
  const { window, doc, seen } = await boot(APPS, null, (u) => {
    if (!u.startsWith('api/me/')) { return null; }
    const last = seenRef && seenRef[seenRef.length - 1];
    if (last && last.url === 'api/me/avatar') { state = { ...state, has_avatar: last.method === 'PUT' }; }
    return state;
  }, (w) => {
    Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: (t) => { w.copied = t; return Promise.resolve(); } } });
  });
  seenRef = seen;
  click(doc.getElementById('menu-btn'));
  click(doc.getElementById('menu-profile'));
  await settle(window, () => doc.getElementById('profile-url'), 'the profile');
  return { window, doc, seen, dlg: doc.getElementById('profile-dlg') };
}

test('profile: shows who Authentik says you are and the avatar URL to give apps', async () => {
  const { window, doc, seen, dlg } = await openProfile(PROFILE);
  assert.ok(seen.some((r) => r.url === 'api/me/profile'));
  assert.ok(dlg.classList.contains('dlg'), 'a movable dialog');
  const url = doc.getElementById('profile-url');
  assert.equal(url.value, 'https://nav.example.com/u/ada/avatar');
  assert.equal(url.readOnly, true);
  const hover = 'Use this anywhere an app asks for an avatar URL.';
  assert.equal(url.title, hover);
  assert.equal(doc.getElementById('profile-copy').title, hover);
  click(doc.getElementById('profile-copy'));
  await settle(window, () => window.copied, 'copied');
  assert.equal(window.copied, 'https://nav.example.com/u/ada/avatar');
  assert.match(dlg.querySelector('.prof-note').textContent, /copied/);
  const facts = [...dlg.querySelectorAll('.prof-row')].map((r) => r.textContent);
  assert.deepEqual(facts, ['NameAda Lovelace', 'Usernameada', 'Emailada@example.com']);
  assert.equal(dlg.querySelectorAll('.prof-facts input').length, 0, 'read-only text, not fields');
  assert.match(dlg.textContent, /come from Authentik: change them there/);
  assert.equal(dlg.querySelector('.prof-avatar').getAttribute('src'), 'u/ada/avatar');
  assert.match(dlg.querySelector('.prof-ind').title, /apps see your initials/);
  assert.equal(doc.getElementById('profile-remove').disabled, true, 'nothing to remove');
  assert.equal(doc.getElementById('profile-save').disabled, true);
});

test('profile: a new picture is staged, and Save sends it', async () => {
  const { window, doc, seen, dlg } = await openProfile(PROFILE);
  const blob = new window.Blob(['x'], { type: 'image/jpeg' });
  let asked = null;
  window.shrinkImage = (f, side) => { asked = side; return Promise.resolve(blob); };
  window.URL.createObjectURL = () => 'blob:preview';
  window.URL.revokeObjectURL = () => {};
  const file = dlg.querySelector('input[type=file]');
  Object.defineProperty(file, 'files', { value: [new window.File(['raw'], 'me.png', { type: 'image/png' })] });
  file.dispatchEvent(new window.Event('change'));
  await settle(window, () => dlg.querySelector('.prof-avatar').getAttribute('src') === 'blob:preview', 'preview');
  assert.equal(asked, 512, 'shrunk to avatar size first');
  assert.equal(seen.some((r) => r.url === 'api/me/avatar'), false, 'picking only stages');
  assert.match(dlg.querySelector('.prof-ind').title, /not saved yet/);
  const save = doc.getElementById('profile-save');
  assert.equal(save.textContent, 'Save (1)');
  click(save);
  await settle(window, () => /Saved/.test(dlg.querySelector('.prof-note').textContent), 'saved');
  const put = seen.find((r) => r.url === 'api/me/avatar');
  assert.equal(put.method, 'PUT');
  assert.equal(put.body, blob, 'the shrunk picture, as the body');
  assert.match(dlg.querySelector('.prof-avatar').getAttribute('src'), /^u\/ada\/avatar\?v=\d+$/, 'past the 5-minute cache');
  assert.equal(dlg.querySelector('.prof-ind').title, 'Your picture');
  assert.equal(save.disabled, true);
});

test('profile: Remove is a pressed button until Save', async () => {
  const { window, doc, seen, dlg } = await openProfile({ ...PROFILE, has_avatar: true });
  const remove = doc.getElementById('profile-remove');
  assert.equal(remove.disabled, false);
  click(remove);
  assert.equal(doc.getElementById('profile-remove').getAttribute('aria-pressed'), 'true');
  click(doc.getElementById('profile-remove'));
  assert.equal(doc.getElementById('profile-remove').getAttribute('aria-pressed'), 'false', 'clicked again: kept');
  assert.equal(doc.getElementById('profile-save').disabled, true);
  click(doc.getElementById('profile-remove'));
  click(doc.getElementById('profile-save'));
  await settle(window, () => /removed/.test(dlg.querySelector('.prof-note').textContent), 'removed');
  assert.equal(seen.find((r) => r.url === 'api/me/avatar').method, 'DELETE');
  assert.match(dlg.querySelector('.prof-ind').title, /initials/);
});

test("profile: an admin opens someone's profile from their avatar and sets their picture", async () => {
  const BOB = { ...PROFILE, email: 'bob@example.com', username: 'bob', name: 'Bob Smith', avatar_path: 'u/bob/avatar',
                avatar_url: 'https://nav.example.com/u/bob/avatar' };
  const { window, doc, seen } = await boot(APPS, null,
    (u) => (u.startsWith('api/admin/people/bob/') ? { ...BOB, has_avatar: true } : null));
  const td = doc.createElement('td');
  doc.body.appendChild(td);
  window.whoName(td, { name: 'Bob Smith', username: 'bob', email: 'bob@example.com' });
  const b = td.querySelector('button.acc-av-btn');
  assert.equal(b.title, "Set Bob Smith's picture");
  assert.equal(b.querySelector('.av img').getAttribute('src'), 'u/bob/avatar');
  click(b);
  await settle(window, () => doc.getElementById('profile-url'), 'their profile');
  const dlg = doc.getElementById('profile-dlg');
  assert.ok(seen.some((r) => r.url === 'api/admin/people/bob/profile'), "read through the admin's route");
  assert.equal(dlg.querySelector('.job-dlg-head b').textContent, 'Profile: Bob Smith');
  assert.equal(dlg.getAttribute('aria-label'), 'Profile: Bob Smith');
  const blob = new window.Blob(['x'], { type: 'image/jpeg' });
  window.shrinkImage = () => Promise.resolve(blob);
  window.URL.createObjectURL = () => 'blob:preview';
  window.URL.revokeObjectURL = () => {};
  const file = dlg.querySelector('input[type=file]');
  Object.defineProperty(file, 'files', { value: [new window.File(['raw'], 'bob.png', { type: 'image/png' })] });
  file.dispatchEvent(new window.Event('change'));
  await settle(window, () => dlg.querySelector('.prof-avatar').getAttribute('src') === 'blob:preview', 'preview');
  assert.match(dlg.querySelector('.prof-ind').title, /^Their picture/);
  click(doc.getElementById('profile-save'));
  await settle(window, () => /Saved/.test(dlg.querySelector('.prof-note').textContent), 'saved');
  const put = seen.find((r) => r.url === 'api/admin/people/bob/avatar');
  assert.equal(put && put.method, 'PUT');
  assert.equal(seen.some((r) => r.url === 'api/me/avatar'), false, 'not the admin\'s own');
  assert.match(b.querySelector('.av img').getAttribute('src'), /^u\/bob\/avatar\?v=\d+$/, 'their row reloads');
});

// --- people's avatars (core.js personAvatar; api/profiles.py /u/<name>/avatar) -------

test('shrinking a picture keeps transparency: any see-through pixel means PNG, not a black JPEG', async () => {
  const { window } = await boot();
  const ctx = (alphas) => ({ getImageData: () => ({ data: Uint8ClampedArray.from(alphas.flatMap((a) => [9, 9, 9, a])) }) });
  assert.equal(window.hasTransparency(ctx([255, 255, 255]), 3, 1), false, 'solid: JPEG is fine');
  assert.equal(window.hasTransparency(ctx([255, 0, 255]), 3, 1), true, 'a clear pixel');
  assert.equal(window.hasTransparency(ctx([255, 254]), 2, 1), true, 'even a slightly see-through one');
  assert.equal(window.hasTransparency({ getImageData: () => { throw new Error('tainted'); } }, 1, 1), false,
               'unreadable: as before');
});

test('an avatar is trimmed to what you can see: faint glow and empty margins go', async () => {
  const { window } = await boot();
  // 6x4, alpha per pixel: a faint (32) glow round a solid 2x2 block at (2,1).
  const A = [0, 0, 0, 0, 0, 0,
             0, 32, 255, 255, 32, 0,
             0, 32, 255, 200, 32, 0,
             0, 0, 0, 0, 0, 0];
  const ctx = { getImageData: () => ({ data: Uint8ClampedArray.from(A.flatMap((a) => [1, 1, 1, a])) }) };
  assert.deepEqual([...window.visibleBox(ctx, 6, 4)], [2, 1, 2, 2]);
  const none = { getImageData: () => ({ data: new Uint8ClampedArray(4 * 4) }) };
  assert.equal(window.visibleBox(none, 2, 2), null, 'nothing visible: keep it all');
});

test('avatar peek: hovering an avatar shows a big copy; leaving hides it; no picture, no peek', async () => {
  const { window, doc } = await boot();
  const box = window.personAvatar('u/ada/avatar', 'Ada', 22);
  doc.body.appendChild(box);
  const img = box.querySelector('img');
  Object.defineProperty(img, 'naturalWidth', { value: 512 });
  Object.defineProperty(img, 'complete', { value: true });
  img.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  const peek = doc.querySelector('.av-peek');
  assert.ok(peek, 'shown after a moment');
  assert.match(peek.querySelector('img').getAttribute('src'), /u\/ada\/avatar$/);
  assert.equal(peek.querySelector('img').width, 168);
  img.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: doc.body }));
  assert.equal(doc.querySelector('.av-peek'), null, 'gone on leaving');
  const none = window.personAvatar(null, '', 22);
  doc.body.appendChild(none);
  none.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(doc.querySelector('.av-peek'), null, 'nothing to enlarge');
});

test('avatar helper: lazy, round, sized, alt, and a failed picture leaves its box and fallback', async () => {
  const { window, doc } = await boot();
  assert.equal(window.avatarPath('ada'), 'u/ada/avatar');
  assert.equal(window.avatarPath('Ada@Example.com'), 'u/Ada@Example.com/avatar', 'the @ kept readable');
  assert.equal(window.avatarPath('a/b c'), 'u/a%2Fb%20c/avatar');
  const dot = doc.createElement('i');
  const box = window.personAvatar('u/ada/avatar', 'Ada', 24, dot);
  doc.body.appendChild(box);
  const img = box.querySelector('img');
  assert.equal(box.className, 'av');
  assert.equal(box.style.width, '24px');
  assert.equal(box.style.height, '24px');
  assert.equal(img.getAttribute('loading'), 'lazy');
  assert.equal(img.getAttribute('src'), 'u/ada/avatar');
  assert.equal(img.alt, 'Ada');
  assert.equal(img.width, 24);
  assert.equal(window.getComputedStyle(box).borderRadius, '50%');
  img.dispatchEvent(new window.Event('error'));
  assert.equal(box.querySelector('img'), null, 'the picture goes');
  assert.equal(box.firstChild, dot, 'the old marker shows');
  assert.equal(box.style.width, '24px', 'and the box keeps its size: nothing moves');
  assert.ok(box.classList.contains('av-none'));
  const none = window.personAvatar(null, 'X', 16);
  assert.equal(none.querySelector('img'), null, 'no address: an empty disc of the same size');
  assert.equal(none.style.width, '16px');
});

test('header: your avatar and email, and clicking it opens My profile', async () => {
  const { window, doc } = await boot(APPS, null, (u) => (u === 'api/me/profile' ? PROFILE : null));
  await settle(window, () => doc.getElementById('who-btn'), 'the header');
  const b = doc.getElementById('who-btn');
  assert.equal(b.textContent, 'evan@example.com');
  assert.equal(b.querySelector('.av img').getAttribute('src'), 'u/evan@example.com/avatar');
  assert.equal(b.querySelector('.av img').alt, '', 'decoration: the email beside it says who');
  b.click();
  await settle(window, () => doc.getElementById('profile-dlg'), 'My profile');
});

test('access: App accounts rows start with the person\'s avatar', async () => {
  const APPV = {
    apps: [{ key: 'jellyfin', label: 'Jellyfin', apps: ['jellyfin'], provision: 'manual', signin: 'own', error: null, count: 0, create: null }],
    people: [{ pk: 9, name: 'Liz', email: 'liz@x', username: 'liz', cells: {} },
             { pk: 10, name: 'Nobody', email: 'no@x', username: '', cells: {} }],
    orphans: {}
  };
  const { window, doc } = await boot(APPS, null, (u) =>
    u === 'api/admin/access' ? { enabled: false } : u.startsWith('api/admin/access/apps') ? APPV : null);
  await enterAdmin(window, doc);
  doc.getElementById('admin-tab-access').click();
  await settle(window, () => doc.querySelector('.acc-switch [data-view="apps"]'), 'switch');
  doc.querySelector('.acc-switch [data-view="apps"]').click();
  await settle(window, () => doc.querySelector('.acc-who .av'), 'rows');
  const srcs = [...doc.querySelectorAll('.acc-who .av img')].map((i) => i.getAttribute('src'));
  assert.deepEqual(srcs, ['u/liz/avatar', 'u/no@x/avatar'], 'by username, else email');
  const who = doc.querySelector('.acc-who');
  assert.equal(who.firstChild.className, 'acc-av-btn', 'before the name: a button (an admin sets their picture)');
  assert.equal(who.firstChild.firstChild.className, 'av');
  assert.match(who.textContent, /^Liz/);
});

test('choreboard: the legend and act-as menu show avatars where the payload has them', async () => {
  const { window, doc } = await boot();
  const day = window.calDay(new window.Date());
  const ev = (who_id, who) => ({ date: day, title: who, initial: who[0], series: who_id, who, name: 'Dog', key: 'k' + who_id,
                                  person_id: who_id, who_id, can: [], cannot: {} });
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  window.renderWidget(el, { type: 'choreboard.calendar', shape: 'calendar', data: { label: 'C', view: 'week', actions: true,
    can_act_as: true, events: [ev(1, 'Evan'), ev(2, 'Toby')],
    legend: [{ label: 'Evan', series: 1, id: 1, avatar: 'u/evan@x/avatar' }, { label: 'Toby', series: 2, id: 2 }],
    people: [{ id: 1, name: 'Evan', avatar: 'u/evan@x/avatar' }, { id: 2, name: 'Toby' }] } },
    { key: 'def7', size: 'XL', span: [12, 8] });
  const [evan, toby] = el.querySelectorAll('.cal-legend .cal-who');
  assert.equal(evan.querySelector('.av img').getAttribute('src'), 'u/evan@x/avatar');
  assert.ok(evan.querySelector('.av > i'), 'his colour inside, should the picture fail');
  assert.equal(evan.textContent, 'Evan');
  assert.equal(toby.querySelector('.av'), null, 'no avatar: the colour dot as before');
  assert.ok(toby.querySelector(':scope > i'));
  el.querySelector('.cal-as-pick').click();
  const items = [...doc.querySelectorAll('.cal-as-menu [role=menuitem]')];
  assert.equal(items[0].querySelector('.av img').getAttribute('src'), 'u/evan@x/avatar');
  assert.equal(items[0].textContent, 'Evan');
  assert.equal(items[1].querySelector('.av'), null);
  doc.body.click();
});

test('profile: an indicator per app says where the picture went, the words in its hover', async () => {
  const at = '2026-12-06T12:03:00+00:00';
  const { dlg } = await openProfile({ ...PROFILE, pushes: [
    { app: 'jellyfin', label: 'Jellyfin', state: 'updated', detail: 'picture set', at },
    { app: 'memos', label: 'Memos', state: 'no-account', detail: 'no Memos account', at },
    { app: 'music-assistant', label: 'Music Assistant', state: 'failed', detail: 'the token was refused', at }] });
  const inds = [...dlg.querySelectorAll('.prof-push')];
  assert.deepEqual(inds.map((i) => i.dataset.app), ['jellyfin', 'memos', 'music-assistant']);
  assert.match(inds[0].title, /^Jellyfin: updated .+ \u2014 picture set$/);
  assert.equal(inds[1].title, 'Memos: no account');
  assert.ok(inds[2].classList.contains('acc-ind-missing'));
  assert.match(inds[2].title, /failed .* the token was refused$/);
  assert.equal(inds[0].getAttribute('aria-label'), inds[0].title);
});
