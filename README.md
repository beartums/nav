# nav

A per-user home page for a self-hosted lab: one tile for every app **you**
may open, and widgets that show what those apps know (what's downloading,
what's on the calendar, whose turn it is to walk the dog).

The tile list is not curated by hand. It's a renderer over Authentik's
applications API, which already returns only the applications the calling
user may access: grant access in Authentik and the tile appears on the next
load. nav sits behind [Pomerium](https://www.pomerium.com/), which signs
people in and tells nav who is asking.

- **Tiles** from Authentik, per user; admins can rename, re-icon, regroup and
  hide them, and add custom tiles for things Authentik doesn't front.
- **Layouts**: admin templates, and personal dashboards copied from them.
- **Widgets**: a provider fetches from an app and returns one of a few
  shapes (stat, list, calendar, …) that the page knows how to draw. Built in:
  Sonarr/Radarr/Overseerr, qBittorrent/SABnzbd, Prometheus queries, Mealie,
  weather and clocks, Choreboard (interactive), and a `remote` widget for any
  HTTP service that speaks a shape. The contract is [docs/widgets.md](docs/widgets.md).
- **Health**: a red dot on a tile whose app isn't answering.
- **Impersonation** ("view as") for staff, to see someone else's tiles.
- **Music libraries** (optional, `NAV_MUSIC_LIBRARIES`): each person picks which
  music libraries they see, and nav applies that in Jellyfin, Plex, Navidrome
  and Music Assistant at once. Admins can block a library for someone. The
  logic is in `api/music.py`.
- **Jobs** (optional, `NAV_JOBS_CATALOG`): the lab's scheduled work in one place,
  grouped by function — Kubernetes CronJobs (live state, last run, a progress
  bar against the usual run time, Run now), GitHub Actions workflows, and host
  timers (described, with the command). Schedule and pause changes are staged
  and go out as one pull request on the GitOps repo. Every CronJob run is kept in
  a History view with its result and the end of its log. The logic is in `api/jobs.py`.
  A CronJob entry can declare `params` (`[{name, pattern}]`): then another tool can
  `POST api/admin/jobs/<id>/run` with `{"params": {"NAME": "value"}}` (each value must
  match its pattern in full; anything undeclared is refused) to start a run with those
  environment variables, and poll the `status` path the answer names
  (`api/admin/jobs/<id>/runs/by-name/<job>`: state and log tail). Admin-only, like the tab.
- **Users** (the admin tab called Access before v1.30): people × groups, with the apps each person
  reaches. For labs that keep Authentik group membership in Terraform, a click
  stages a change and **Open PR** turns the staged changes into one pull request
  on the GitOps repo; nothing changes until it is merged and applied.
  **+ Add person** creates the Authentik user straight away (users live in
  Authentik, not Terraform) with an Authentik password -- typed, or made by
  nav and shown once -- so they can sign in when the internet is down (Google
  sign-in still links them by email), and stages their groups -- plus, for an
  address outside the household domain, the edge's email allow-list -- for the
  same pull request. On **App accounts**, the key beside a person sets one
  password in Authentik and in each of their app accounts that has its own
  (Jellyfin, Navidrome, Audiobookshelf, Immich, Pingvin, Seerr, Jellyseerr,
  Music Assistant); creating accounts can also make it their Authentik password.
  Every Users grid hides rows and columns (the ✕ on a heading; **Layout**
  brings them back), reorders them by dragging a heading, and resizes a column
  by dragging its right edge -- remembered per view, in this browser.

## Profiles and avatars

Menu → **My profile** shows who Authentik says you are (name, username, email:
read-only, change them in Authentik) and your avatar. **Change picture** or
**Remove**, then Save. The picture is one of your uploads (same checks and
quota as backgrounds; it can't be withdrawn while it is an avatar).

Every person has one avatar address that never changes:

```
https://<nav>/u/<username>/avatar      # or /u/<email>/avatar
```

Give it to anything that asks for an avatar URL (Music Assistant, Authentik's
avatar setting). It serves the current picture with `Cache-Control: public,
max-age=300`, so a change shows within five minutes.

- **No sign-in needed.** Apps fetch it without a session, so it is the one
  route that ignores `NAV_REQUIRE_IDENTITY`; the proxy must let `/u/` through
  unauthenticated (with Pomerium: a second Ingress for path `/u/` with
  `allow_public_unauthenticated_access`). Everything else stays gated.
- **It never says who exists.** Anyone without a picture, and any name nobody
  has, gets a 200 with initials drawn from the name in the URL, in a colour
  derived from it. `?s=<px>` sizes the initials (16–1024); pictures are served
  as uploaded.
- **Usernames** resolve against Authentik's active users, read at most every
  five minutes (one list for all lookups, so made-up names cost Authentik
  nothing). A new user's address works within five minutes; a deactivated
  user's falls back to initials.

- **HEAD works too**, with GET's status and headers and no body (Authentik
  probes an avatar URL with HEAD first).

nav's own pages show the same avatars: yours in the header (click it for My
profile), each person's beside their name in Access, and in a choreboard
widget's legend and act-as menu (choreboard's own `avatar_url` when it sends
one, else nav's, else the colour dot as before).

API (signed in): `GET /api/me/profile` → `{email, username, name, avatar_url,
avatar_path, has_avatar, authentik, pushes}`; `PUT /api/me/avatar` with the raw image
as the body; `DELETE /api/me/avatar`. The logic is in `api/profiles.py`.

**Admins set anyone's picture:** in Access, click a person's avatar. It opens
the same dialog for them, through `GET /api/admin/people/<username|email>/profile`
and `PUT`/`DELETE /api/admin/people/<username|email>/avatar` (admin only; only
people Authentik knows). The upload counts against the admin's image quota, and
the picture is pushed to apps exactly as if they had saved it.

### Pushed into apps that can't fetch it

Some apps take an avatar only as an upload. nav pushes it into them for each
person's account there (the account App accounts matched, with the key from
User management):

| App | What nav sets | The key must be |
|---|---|---|
| Jellyfin | the picture (Seerr follows Jellyfin) | an API key (admin) |
| Memos | the picture, as a data: URI (2 MiB at most) | an **admin's** token |
| Music Assistant | the `/u/<username>/avatar` URL, once | a token with `users.manage` |

- **When:** after Save or Remove on My profile (the save doesn't wait),
  nightly after 03:00 `NAV_TZ` for everyone, and on `POST
  /api/admin/avatars/sync` (admin), which answers per person and app.
- **Only what nav set:** nav remembers what it pushed. Remove clears a
  Jellyfin or Memos picture only if nav put it there; a picture someone chose
  in the app is never touched, and a picture nav already pushed isn't pushed
  again. Music Assistant always gets the URL (initials when there's no picture).
- **Nothing converted:** nav stores JPEG, PNG, WebP or GIF, which both apps
  take; a picture an app can't take is skipped, with the reason.
- **Results:** My profile shows an indicator per app (hover, or press and
  hold, for what happened and when). An app without a key, or a person
  without an account there, is skipped, not an error. Logic: `api/avatars.py`.

## Links to a place

The address bar says where you are, so a refresh stays put and a link opens the
same place (query parameters only; `ui/static/urlstate.js`):

| URL | Opens |
|---|---|
| `/?dashboard=5` | dashboard 5 (`default`: the shared one) |
| `/?admin=templates&template=3` | admin mode, template 3 |
| `/?admin=access&view=apps&pivot=1` | Access → App accounts, one row per app |
| `/?admin=access&view=admins` | Access → Admins: who is admin in each app, toggled and applied at once |
| `/?admin=users&conn=plex` | User management, the Plex connection |

Back and Forward move between them; leaving a page with unsaved changes asks
first. A link beats what the browser remembers (view, pivot), which still
applies when the link says nothing. An `?admin=` link opens the dashboard for
someone who isn't an admin.

## Layout

```
api/     FastAPI + Postgres (psycopg); providers, layouts, health probes
ui/      the page: index.html + static/ (plain scripts, no build step)
tests/   the page in jsdom, clicked through (node --test)
docs/    the widget shapes
```

One image serves both the API (`/api/...`) and the page, so they always
match.

## Run the tests

```sh
python3 -m unittest discover -s api -p 'test_*.py'     # standard library only
cd tests && npm ci && npm test                          # the page
```

## Configuration

nav reads its identity from headers Pomerium adds; **never expose it except
through Pomerium** — anyone who can reach it directly can name any user.

| Variable | |
|---|---|
| `NAV_DSN` | Postgres connection string (required) |
| `AUTHENTIK_URL`, `AUTHENTIK_TOKEN` | Authentik, and an admin API token to list each user's applications |
| `NAV_IDENTITY_HEADER` | header carrying the user's email (default `x-authentik-email`) |
| `NAV_GROUPS_HEADER` | header carrying their groups (default `x-authentik-groups`) |
| `NAV_REQUIRE_IDENTITY` | refuse requests without the identity header (default `true`) |
| `NAV_ADMIN_GROUP` | group(s) whose members administer nav, comma-separated -- any one is enough (default `nav-admins`) |
| `NAV_ADMINS` | comma-separated emails that are admins regardless (break-glass) |
| `NAV_IMPERSONATE_GROUP` | group allowed to "view as" (default `staff`) |
| `NAV_ACCESS_GROUP` | group(s) allowed to use Access (default: the admin groups) |
| `NAV_APP_SIGNIN` | how people sign in to each app, shown on App accounts: `key=method,...` with method `header`, `oidc`, `own`, `plex` or `jellyfin` (defaults in `api/appaccounts.py`) |
| `NAV_APP_ADMIN_GROUP` | apps whose sign-in sets admin from an Authentik group: `key=group,...` (e.g. `immich=family-admins,grafana=grafana-admins`). App accounts then stages that group change instead of changing admin in the app, where the next sign-in would undo it |
| `NAV_JELLYFIN_LOCKOUT`, `NAV_JELLYFIN_ADMIN_LAN_ONLY` | the sign-in rule nav applies when it makes a Jellyfin account or changes admin: failed sign-ins before lockout per role (`admin=3,user=5`; Jellyfin's default never locks out), and admins signing in from the LAN only (`true`). Unset: those fields are left alone |
| `NAV_MUSIC_LIBRARIES` | `true` turns on music libraries, self-service: Menu → My music libraries lets each person choose which music libraries they see, and Access → Music lets an admin block libraries per person. nav writes the result into Jellyfin, Plex, Navidrome and Music Assistant (their keys in User management), matching libraries across apps by folder name. This changes access in those apps. Unset: off |
| `NAV_JOBS_CATALOG` | Path of a JSON catalog of jobs (shape in `api/jobs.py`). Unset: the Jobs tab says it is off. Needs list/get on CronJobs, Jobs and pods (and pods/log) cluster-wide or in the catalogued namespaces, and create on Jobs where Run now is allowed. Schedule changes also need `NAV_GITOPS_*`; GitHub jobs need the token to read and dispatch Actions |
| `NAV_GITOPS_REPO`, `NAV_GITOPS_TOKEN` | `owner/name` of the repo holding the Authentik Terraform, and a token that may push branches and open PRs there (both unset: Access is off) |
| `NAV_GITOPS_BASE`, `NAV_GITOPS_TF_DIR` | the branch to read and target (default `main`), and the `.tf` directory (default `terraform/authentik`) |
| `NAV_GITOPS_CF_FILE`, `NAV_GITOPS_CF_POLICY` | the `.tf` file and resource name of the edge's email allow-list (a Cloudflare Access policy with `email = { email = "…" }` include entries). Add person stages a new outside address there in the same PR. Unset: the panel says to add it by hand |
| `NAV_HOME_EMAIL_DOMAIN` | the household's own email domain. Add person treats any other address as outside (unset: no outside-access step) |
| `NAV_NEW_PERSON_GROUPS` | groups Add person pre-selects (default `family`; only Terraform-managed ones are offered) |
| `NAV_AUTHENTIK_PUBLIC_URL` | Authentik's public address. Unused since Add person always sets a password (kept for recovery links) |
| `NAV_APP_DOMAIN` | apps' public links default to `https://<slug>.<this>` |
| `NAV_PUBLIC_URL` | nav's own public address, for the avatar URL given to Music Assistant (default `https://nav.<NAV_APP_DOMAIN>`) |
| `NAV_<APP>_URL`, `_KEY`, `_PUBLIC` | per-app upstream URL, API key and public link (or set them in the UI) |
| `NAV_SECRET_KEY` | encrypts API keys stored from the UI |
| `NAV_TZ` | the household's time zone, for calendars and clocks |
| `NAV_ICONS_DIR` | app icons served at `/icons/` (default `/app/icons`) |

## Releases

Push a `vX.Y.Z` tag; CI builds `ghcr.io/beartums/nav:vX.Y.Z` (amd64 + arm64).
Every push to `main` also builds `sha-<commit>`.
