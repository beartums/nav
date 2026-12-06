"""nav's backend: per-user tile presentation, on top of Authentik's access answer.

WHAT THIS IS AND IS NOT
  It is NOT an authorization component. Which applications a user may reach is
  decided by Authentik's policy bindings and enforced by Pomerium. This service
  asks Authentik "what can this person reach" and then decorates the answer with
  the user's own layout, ordering and overrides.

  If this service loses its database, nav still renders the correct tiles. That
  property is deliberate and worth keeping: preferences degrade, access does not.

IDENTITY COMES FROM POMERIUM, NOT FROM A TOKEN HERE
  nav is a gated route, so every request has already been authenticated. Pomerium
  supplies the user in a header (Pomerium's jwt_claims_headers, named by
  NAV_IDENTITY_HEADER). There is no OIDC, no JWKS and no token validation in this
  service -- which is the entire reason nav was moved behind Pomerium rather
  than keeping its browser-side PKCE flow.

  🔴 THAT MAKES THE HEADER LOAD-BEARING. Reaching this service without passing
  through Pomerium would let a caller name any user. It is only ever exposed via
  the Ingress, and REQUIRE_IDENTITY (default on) refuses to start serving
  identity-bearing routes if the header is absent, rather than falling back to
  anonymous.

THE ADMIN TOKEN
  Per-user filtering needs either the user's own token or an admin token plus
  ?for_user=<id>. Dropping browser PKCE means the latter. This service therefore
  holds a credential that can read every application and user in Authentik --
  more power than nav has ever had -- and its blast radius is bounded by
  Pomerium gating the only route to it.

  NEVER pass superuser_full_list=true: it disables the per-user filtering that is
  the entire point (learned the hard way, 2026-09-25).
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from contextlib import asynccontextmanager
from typing import Any, Callable

import httpx
import psycopg
from fastapi import BackgroundTasks, Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from urls import group_can_see, launchable, offered_to, pick_account, valid_slug
import access
import appaccounts
import avatars
import creds
import health
import images
import people
import profiles
import layouts
import jobs
import music
from layouts import OVERRIDABLE, merge
import widgets
import providers  # noqa: F401 -- importing registers every provider
import ticketmaster

AUTHENTIK_URL = os.environ.get(
    "AUTHENTIK_URL", "http://authentik-server.authentik.svc.cluster.local"
).rstrip("/")
AUTHENTIK_TOKEN = os.environ.get("AUTHENTIK_TOKEN", "")
DSN = os.environ["NAV_DSN"]
IDENTITY_HEADER = os.environ.get("NAV_IDENTITY_HEADER", "x-authentik-email")
REQUIRE_IDENTITY = os.environ.get("NAV_REQUIRE_IDENTITY", "true").lower() != "false"
GROUPS_HEADER = os.environ.get("NAV_GROUPS_HEADER", "x-authentik-groups")
# Comma-separated: membership of ANY of them makes an administrator, so a wider
# "runs everything" group can imply nav admin without replacing the narrow one.
ADMIN_GROUPS = {g.strip().lower() for g in os.environ.get("NAV_ADMIN_GROUP", "nav-admins").split(",") if g.strip()}
ADMIN_GROUP = "' or '".join(sorted(ADMIN_GROUPS))   # for messages only
# An explicit list, kept as a BOOTSTRAP AND BREAK-GLASS path rather than the
# primary mechanism. If the groups claim stops arriving -- a Pomerium upgrade, a
# changed scope mapping -- group-based admin fails closed and there would be no
# way back into the UI that configures it. This is the way back.
ADMINS = {a.strip().lower() for a in os.environ.get("NAV_ADMINS", "").split(",") if a.strip()}

# Impersonation: "what would this person actually see?" Gated on its own group
# rather than on admin, because it is a different power -- an admin edits the
# dashboard, an impersonator reads other people's access.
#
# 🔴 IT GRANTS NOTHING. It renders a tile list; every tile is a link, and
# Pomerium gates each target independently on the real caller's identity. An
# impersonator who clicks a tile they cannot reach gets the same 403 as before.
# What it does expose is WHICH APPLICATIONS someone has -- real information
# disclosure, which is why it is a group and why every use is logged.
IMPERSONATE_GROUP = os.environ.get("NAV_IMPERSONATE_GROUP", "staff").strip().lower()

pool: AsyncConnectionPool | None = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    global pool
    pool = AsyncConnectionPool(DSN, min_size=1, max_size=8, open=False, kwargs={"row_factory": dict_row})
    try:
        await pool.open(wait=True, timeout=30)
    except Exception as exc:
        # A malformed DSN surfaces as a 30-second PoolTimeout, which reads like
        # the database is down when it is actually a parse error -- hit
        # 2026-09-28 with a `%` in the password, where a URI DSN needs `%25`.
        #
        # Say so without echoing the DSN: psycopg's own message already put the
        # password fragment in the pod log, which is how it ended up somewhere
        # it should not be.
        hint = ""
        if "%" in DSN and "://" in DSN:
            hint = (" — NAV_DSN is a URI and contains '%'. A literal percent must be '%25'. "
                    "Prefer libpq keyword/value form, which has no escaping rules: "
                    "'host=... port=5432 dbname=nav user=nav password=...'")
        raise RuntimeError(f"could not open the database pool: {type(exc).__name__}{hint}") from None
    # Schema on start rather than a migration job: it is idempotent, it is one
    # file, and a separate Job is a second thing that can fail silently before
    # the app does.
    with open(os.path.join(os.path.dirname(__file__), "schema.sql")) as fh:
        ddl = fh.read()
    async with pool.connection() as conn:
        await conn.execute(ddl)
    await load_connections()
    providers.EVENT_LOG = event_log
    checks = asyncio.create_task(health.loop())
    recorder = asyncio.create_task(jobs.loop(pool))
    nightly = asyncio.create_task(avatar_loop())
    yield
    checks.cancel()
    recorder.cancel()
    nightly.cancel()
    await pool.close()


app = FastAPI(title="nav-api", lifespan=lifespan)


async def whoami(request: Request) -> str:
    who = request.headers.get(IDENTITY_HEADER, "").strip().lower()
    if not who:
        if REQUIRE_IDENTITY:
            # Fail closed. An anonymous fallback here would mean a request that
            # bypassed Pomerium silently got someone's defaults.
            raise HTTPException(401, f"no {IDENTITY_HEADER}; this route is reachable only through Pomerium")
        return "anonymous"
    return who


def parse_groups(raw: str) -> set[str]:
    """Split however Pomerium rendered the claim.

    The `groups` claim is a JSON array in the token, and jwtClaimHeaders
    flattens it into one header. Which separator it uses is not documented
    clearly enough to depend on -- Authentik's own outpost used `|`, and
    comma is the other obvious candidate -- so accept all of them plus a
    literal JSON array. Guessing one and being wrong fails closed and silently,
    which for an admin check means "nobody is an admin and nothing says why".
    """
    raw = (raw or "").strip()
    if not raw:
        return set()
    if raw.startswith("["):
        try:
            return {str(g).strip().lower() for g in json.loads(raw)}
        except ValueError:
            pass
    for sep in ("|", ";", ","):
        if sep in raw:
            return {g.strip().lower() for g in raw.split(sep) if g.strip()}
    return {raw.lower()}


async def is_admin(request: Request, who: str) -> bool:
    if who in ADMINS:                       # break-glass list, see above
        return True
    return bool(ADMIN_GROUPS & parse_groups(request.headers.get(GROUPS_HEADER, "")))


async def may_impersonate(request: Request, who: str) -> bool:
    if who in ADMINS:                       # break-glass, same reasoning as admin
        return True
    return IMPERSONATE_GROUP in parse_groups(request.headers.get(GROUPS_HEADER, ""))


async def require_impersonator(request: Request, who: str = Depends(whoami)) -> str:
    if not await may_impersonate(request, who):
        raise HTTPException(
            403,
            f"impersonation needs membership of '{IMPERSONATE_GROUP}', "
            f"delivered in the {GROUPS_HEADER} header")
    return who


async def require_admin(request: Request, who: str = Depends(whoami)) -> str:
    if not await is_admin(request, who):
        raise HTTPException(
            403,
            f"not an administrator of nav: needs membership of '{ADMIN_GROUP}', "
            f"delivered in the {GROUPS_HEADER} header")
    return who


@app.get("/healthz")
async def healthz() -> dict[str, Any]:
    """Deliberately identity-free, so a probe does not need a header."""
    try:
        async with pool.connection() as conn:  # type: ignore[union-attr]
            await conn.execute("SELECT 1")
        return {"ok": True, "db": True}
    except Exception as exc:  # noqa: BLE001 -- the probe must report, not raise
        return JSONResponse({"ok": False, "db": False, "error": str(exc)}, status_code=503)


@app.get("/api/health")
async def app_health(who: str = Depends(whoami), host: list[str] | None = Query(None)) -> dict[str, Any]:
    """Up / down / unknown for the hosts asked about (health.py).

    Only the hosts the page names, which are its own tiles' -- so this tells
    nobody about an app they were not already shown."""
    return {"hosts": health.lookup((host or [])[:200])}


@app.get("/api/version")
async def version(_: str = Depends(whoami)) -> dict[str, Any]:
    """What is actually running.

    UTC is sent, not a formatted local string: the server has no idea what
    timezone the reader is in, and the browser does. Formatting here would be
    guessing.

    Reports the nav-api build only. The page itself is served from a ConfigMap
    and is not versioned — it can change without a rebuild, so a single number
    covering both would sometimes be a lie.
    """
    return {
        "version": os.environ.get("NAV_VERSION", "unknown"),
        "built_at": os.environ.get("NAV_BUILT_AT", "unknown"),
    }


@app.get("/api/me")
async def me(request: Request, who: str = Depends(whoami)) -> dict[str, Any]:
    return {
        "user": who,
        "admin": await is_admin(request, who),
        # Whether to OFFER the control. The server re-checks on every call;
        # this only decides whether the UI draws it.
        "may_impersonate": await may_impersonate(request, who),
        "groups": sorted(parse_groups(request.headers.get(GROUPS_HEADER, ""))),
    }


# Authentik's per-user application list costs ~1.6 s (it evaluates every
# policy binding), and each page load asked for it twice. So: an answer under
# APPS_FRESH old is used as is; an older one, up to APPS_STALE, is served at
# once while a fresh one is fetched behind it, so a change in access shows
# from the next load on. Tiles are only links; Pomerium still gates each app.
APPS_FRESH = 60
APPS_STALE = 24 * 3600
_APPS_SEEN: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_APPS_FETCH: dict[str, asyncio.Task] = {}


def forget_access() -> None:
    """After nav itself changes someone's access: every next read is fresh."""
    _APPS_SEEN.clear()


async def authentik_apps(who: str) -> list[dict[str, Any]]:
    """authentik_apps_live, cached per person (see APPS_FRESH)."""
    hit = _APPS_SEEN.get(who)
    age = time.monotonic() - hit[0] if hit else None
    if hit and age < APPS_FRESH:
        return hit[1]
    task = _APPS_FETCH.get(who)
    if task is None:
        task = asyncio.create_task(authentik_apps_live(who))
        _APPS_FETCH[who] = task

        def done(t: asyncio.Task, who: str = who) -> None:
            _APPS_FETCH.pop(who, None)
            if not t.cancelled() and t.exception() is None:
                _APPS_SEEN[who] = (time.monotonic(), t.result())
        task.add_done_callback(done)
    if hit and age < APPS_STALE:
        return hit[1]
    return await asyncio.shield(task)


async def authentik_apps_live(who: str) -> list[dict[str, Any]]:
    """The access answer, straight from Authentik and unmodified.

    Resolved by email rather than trusting a client-supplied id: the header is
    the only identity this service accepts, so the lookup has to start there.
    """
    if not AUTHENTIK_TOKEN:
        raise HTTPException(503, "AUTHENTIK_TOKEN is not set; cannot resolve applications")
    headers = {"Authorization": f"Bearer {AUTHENTIK_TOKEN}"}
    async with httpx.AsyncClient(base_url=AUTHENTIK_URL, headers=headers, timeout=15) as client:
        users = await client.get("/api/v3/core/users/", params={"email": who})
        users.raise_for_status()
        results = users.json().get("results") or []
        if not results:
            return []
        # The rule lives in urls.py so it can be tested without a database.
        uid, ambiguous = pick_account(results)
        if ambiguous:
            raise HTTPException(409, ambiguous)
        if uid is None:
            return []

        # for_user filters to what THIS user may reach. superuser_full_list
        # would return everything and is the documented way to break this.
        apps = await client.get(
            "/api/v3/core/applications/",
            params={"for_user": uid, "page_size": 100},
        )
        apps.raise_for_status()
        return apps.json().get("results") or []


async def user_groups(email: str) -> set[str]:
    """Group names for one user, lowercased. Used only while impersonating."""
    if not AUTHENTIK_TOKEN:
        return set()
    headers = {"Authorization": f"Bearer {AUTHENTIK_TOKEN}"}
    async with httpx.AsyncClient(base_url=AUTHENTIK_URL, headers=headers, timeout=15) as client:
        r = await client.get("/api/v3/core/users/", params={"email": email})
        r.raise_for_status()
        results = r.json().get("results") or []
    if not results:
        return set()
    return {str(g.get("name", "")).strip().lower()
            for g in (results[0].get("groups_obj") or []) if g.get("name")}


async def apps_for_groups(groups: list[str]) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    """What a user whose ONLY group is `group` could reach.

    Returns (applications, undeterminable_slugs, missing_group_names).

    COMPUTED, NOT SAMPLED. See group_can_see() in urls.py for why, and for the
    assumption it rests on. In short: Authentik has no `for_group`, and showing
    a real member's view answers a different question, because real people
    belong to several groups at once.

    `superuser_full_list` is used DELIBERATELY, and this is the one place it is
    correct. Elsewhere it is the documented way to break nav -- it returns every
    application regardless of who asks. Here the full list is the INPUT to an
    evaluation that then decides, per application, what this hypothetical user
    could reach; the caller is already gated on the impersonation group.
    """
    if not AUTHENTIK_TOKEN:
        raise HTTPException(503, "AUTHENTIK_TOKEN is not set; cannot evaluate the group")
    headers = {"Authorization": f"Bearer {AUTHENTIK_TOKEN}"}
    async with httpx.AsyncClient(base_url=AUTHENTIK_URL, headers=headers, timeout=20) as client:
        have = await client.get("/api/v3/core/groups/", params={"page_size": 200})
        have.raise_for_status()
        known = {(x.get("name") or "").strip().lower()
                 for x in (have.json().get("results") or [])}
        missing = [g for g in groups if g.strip().lower() not in known]
        if missing:
            return [], [], missing

        a = await client.get("/api/v3/core/applications/",
                             params={"page_size": 200, "superuser_full_list": "true"})
        a.raise_for_status()
        apps = a.json().get("results") or []

        b = await client.get("/api/v3/policies/bindings/", params={"page_size": 500})
        b.raise_for_status()
        bindings = b.json().get("results") or []

    # Bindings also hang off flows and stages; only those targeting an
    # application say anything about who may reach it.
    app_uuids = {x.get("pk") for x in apps}
    by_target: dict[str, list[dict[str, Any]]] = {}
    for x in bindings:
        if x.get("target") in app_uuids:
            by_target.setdefault(x["target"], []).append(x)

    out, unknown = [], []
    for app in apps:
        verdict = group_can_see(by_target.get(app.get("pk"), []), groups,
                                app.get("policy_engine_mode") or "any")
        if verdict is None:
            # Neither shown nor silently dropped: named, so the screen can say
            # it does not know rather than implying it does.
            unknown.append(app.get("slug") or str(app.get("pk")))
        elif verdict:
            out.append(app)
    return out, sorted(unknown), []


# `frameable` is opt-in per application and defaults false, because Pomerium
# sets `X-Frame-Options: SAMEORIGIN` on every response and nav is a different
# origin from every app it links to. Offering "open in side frame" by default
# would produce a blank panel for every tile -- a failure that looks like the
# app being broken rather than the browser refusing.
#
# Making one frameable takes a Pomerium annotation on THAT app's Ingress, and
# possibly a change in the app itself (Grafana ships X-Frame-Options: deny).
# The overridable fields, the cascade and merge() live in layouts.py, with the
# template/dashboard model they now belong to.


# --- layouts: which one a request sees -----------------------------------------

async def default_template(conn: Any) -> dict[str, Any]:
    row = await (await conn.execute(
        "SELECT * FROM layouts WHERE kind = 'template' AND is_default")).fetchone()
    if row is None:
        # The migration creates one and deleting it is refused, so this is a
        # database someone edited by hand. Say so rather than render nothing.
        raise HTTPException(500, "no default template -- set one: UPDATE layouts SET is_default")
    return row


async def viewable_layout(conn: Any, lid: int | None, who: str) -> dict[str, Any]:
    """The layout to render. Templates are readable by everyone (a user with no
    dashboard sees the default one); a dashboard only by its owner -- anyone
    else gets the same 404 as a layout that does not exist."""
    if lid is None:
        return await default_template(conn)
    row = await (await conn.execute("SELECT * FROM layouts WHERE id = %s", (lid,))).fetchone()
    if row is None or (row["kind"] == "dashboard" and row["owner"] != who):
        raise HTTPException(404, f"no layout {lid}")
    return row


async def tiles_of(conn: Any, lid: int) -> dict[str, dict[str, Any]]:
    rows = await (await conn.execute(
        "SELECT slug, fields FROM layout_tiles WHERE layout_id = %s", (lid,))).fetchall()
    return {r["slug"]: (r["fields"] or {}) for r in rows}


def layout_info(row: dict[str, Any]) -> dict[str, Any]:
    return {k: row.get(k) for k in ("id", "kind", "name", "template_id", "is_default",
                                    "group_order", "group_hidden")} | {"mode": row.get("mode") or "packed",
                                                                        "free_groups": row.get("free_groups") or [],
                                                                        "style": row.get("style") or {},
                                                                        "group_parents": row.get("group_parents") or {},
                                                                        "group_style": row.get("group_style") or {},
                                                                        "free_cols": row.get("free_cols") or layouts.FREE_COLS}


@app.get("/api/apps")
async def list_apps(request: Request, who: str = Depends(whoami), layout: int | None = None,
                    include_hidden: bool = False,
                    as_user: str | None = None,
                    as_group: list[str] | None = Query(None)) -> dict[str, Any]:
    """Authentik's answer, with the admin and user layers applied.

    THE CASCADE IS Authentik -> admin_overrides -> profile.settings:
      * Terraform seeds Authentik with the new-instance defaults
      * an admin changes what THIS instance shows, in the database
      * a user changes what THEY see, in their profile

    Merged here rather than in the browser so there is one implementation to be
    wrong in, and so `hidden` actually removes a tile rather than hiding it from
    a page that already received it.

    `include_hidden` is for the admin editor: it keeps hidden tiles in the list
    and attaches each app's pre-merge `base` and its `override`, so the editor
    can show what a field would revert to.
    """
    # Admin-only, and silently ignored otherwise rather than refused: a normal
    # page load that happened to carry the parameter should still render, it
    # just must not reveal tiles an admin chose to hide.
    # `is_admin_` and not `admin`: that name was reused below for the
    # admin_overrides rows, and the reply's "admin" key carried THE ROWS --
    # truthy for every user once any override existed, so everyone got the
    # admin menu (writes were still refused server-side). Fixed 2026-10-11.
    is_admin_ = await is_admin(request, who)
    want_hidden = include_hidden
    # The admin view: hidden tiles, every custom tile, base/override for the
    # editor. A dashboard's OWNER gets hidden tiles back too (to unhide them)
    # but never the custom tiles they are not offered.
    include_hidden = include_hidden and is_admin_

    # --- impersonation ---------------------------------------------------
    # `subject` is whose access is being rendered; `who` stays the real caller
    # and is what every write path and every log line uses. Nothing below may
    # substitute one for the other.
    subject, impersonating = who, None
    if as_user or as_group:
        if not await may_impersonate(request, who):
            raise HTTPException(
                403,
                f"impersonation needs membership of '{IMPERSONATE_GROUP}', "
                f"delivered in the {GROUPS_HEADER} header")
        groups_req = [g.strip() for g in (as_group or []) if g and g.strip()]
        added_slugs: set[str] = set()
        raw = []

        # ONE user, MANY groups. A person is a specific account; groups are a
        # hypothesis about membership, and several of them is still one
        # hypothesis.
        if as_user:
            subject = as_user.strip().lower()
            raw = await authentik_apps(subject)

        unknown: list[str] = []
        if groups_req:
            group_apps, unknown, missing = await apps_for_groups(groups_req)
            if missing:
                raise HTTPException(
                    404, "no such group in Authentik: " + ", ".join(sorted(missing)))
            if as_user:
                # The DELTA is the point of combining them: what would this
                # person gain by being added to these groups? Everything they
                # already reach is not news.
                have = {a.get("slug") for a in raw}
                extra = [a for a in group_apps if a.get("slug") not in have]
                added_slugs = {a.get("slug") for a in extra}
                raw = raw + extra
            else:
                raw = group_apps

        if as_user and groups_req:
            label = (f"{subject} plus " +
                     ", ".join(f"\u201c{g}\u201d" for g in groups_req))
        elif as_user:
            label = subject
        else:
            label = ("anyone whose only group" +
                     ("s are " if len(groups_req) > 1 else " is ") +
                     ", ".join(f"\u201c{g}\u201d" for g in groups_req))

        impersonating = {
            "kind": "user" if as_user and not groups_req
                    else "both" if as_user else "group",
            "subject": label,
            "user": subject if as_user else None,
            "groups": groups_req,
            # Applications whose bindings this cannot read exactly. Named
            # rather than dropped, so the screen admits what it does not know.
            "undetermined": unknown,
            # Slugs the GROUPS add on top of what the user already has.
            "added": sorted(x for x in added_slugs if x),
        }

        # Audited, deliberately unconditional. Reading someone else's access is
        # the kind of thing that should never be inferable only from absence.
        print(f"impersonation: {who} viewed as {label}", flush=True)
        include_hidden = want_hidden = False
        layout = None       # theirs is unknowable here: the default template

    if not impersonating:
        raw = await authentik_apps(subject)
    if impersonating and not raw:
        # Distinguish "reaches nothing" from "no such person" -- otherwise a
        # typo in an email reads as "locked out of everything".
        impersonating["empty"] = True
    async with pool.connection() as conn:  # type: ignore[union-attr]
        clicks = await (await conn.execute(
            # `who`, never `subject`. Click counts are personal usage
            # telemetry, and "which apps does this person open most" is not
            # part of the question impersonation exists to answer. Under
            # impersonation these are zeroed below rather than swapped.
            "SELECT slug, clicks FROM app_clicks WHERE owner = %s", (who,))).fetchall()
        shared = await (await conn.execute(
            "SELECT slug, SUM(clicks) AS clicks FROM app_clicks GROUP BY slug")).fetchall()
        admin_rows = await (await conn.execute("SELECT slug, fields FROM admin_overrides")).fetchall()
        lay = await viewable_layout(conn, layout, who)
        own = await tiles_of(conn, lay["id"])
        # A dashboard's fallback for apps it has no row for: its template, or
        # the default one if that template has since been deleted.
        tpl: dict[str, dict[str, Any]] = {}
        if lay["kind"] == "dashboard":
            tpl = await tiles_of(conn, lay["template_id"] or (await default_template(conn))["id"])

        customs = await (await conn.execute(
            "SELECT * FROM custom_tiles ORDER BY slug")).fetchall()

    mine = {} if impersonating else {r["slug"]: r["clicks"] for r in clicks}
    added = set(impersonating["added"]) if impersonating else set()
    everyone = {r["slug"]: int(r["clicks"]) for r in shared}
    # Presentation only: any layout keys left in admin_overrides are ignored.
    pres = {r["slug"]: layouts.split(r["fields"] or {})[0] for r in admin_rows}
    own_dash = lay["kind"] == "dashboard" and lay["owner"] == who
    show_hidden = want_hidden and (include_hidden or own_dash)

    def layered(slug: str, base: dict[str, Any]) -> dict[str, Any]:
        return merge(base, pres.get(slug, {}),
                     layouts.tile_layer(slug, lay["kind"], own, tpl, lay.get("mode") or "packed"))

    def editor_fields(slug: str, base: dict[str, Any]) -> dict[str, Any]:
        """What the editor needs to show what a field would revert to."""
        if own_dash:
            return {"base": merge(base, pres.get(slug, {})), "override": own.get(slug, {})}
        return {"base": base, "override": {**pres.get(slug, {}), **own.get(slug, {})}}

    out = []
    for a in raw:
        if a.get("meta_hide"):
            continue
        url = a.get("launch_url") or a.get("meta_launch_url")
        if not launchable(url):
            continue
        slug = a.get("slug")
        base = {
            "slug": slug,
            "name": a.get("name"),
            "url": url,
            "description": a.get("meta_description") or "",
            "category": a.get("group") or "",
            "icon": a.get("meta_icon") or "",
            "icon_light": "",
            "hidden": False,
            "above_fold": False,
            "frameable": False,
            "order": None,
        }
        merged = layered(slug, base)
        if merged.get("hidden") and not show_hidden:
            continue
        merged["clicks_mine"] = mine.get(slug, 0)
        merged["clicks_all"] = everyone.get(slug, 0)
        if impersonating and slug in added:
            # "What do these groups ADD for this person" is the question; the
            # tiles they already had are context, not the answer.
            merged["added"] = True
        if show_hidden:
            # The editor has to show what a field would be WITHOUT the
            # override, or "revert to default" is a button whose outcome nobody
            # can see in advance. Only sent when asked for, so the normal page
            # load does not carry two copies of everything.
            merged.update(editor_fields(slug, base))
        out.append(merged)

    # Custom tiles last, and only for slugs Authentik did not already supply.
    # A collision is rejected at write time, but Authentik's set changes
    # without asking nav -- an application created later can take a slug a
    # custom tile already holds. Authentik wins, because that one is backed by
    # real access; the custom row is reported as shadowed rather than silently
    # dropped, so the admin editor can say so.
    seen = {a["slug"] for a in out}
    # The SUBJECT's groups. The header carries the real caller's, which is the
    # right answer normally and the wrong one entirely while impersonating --
    # custom tiles would be filtered by the viewer's membership rather than by
    # the person being viewed, so the screen would confidently show the wrong
    # list. Fetched from Authentik only when impersonating; the header is free
    # and correct the rest of the time.
    if impersonating:
        # The hypothesis under test: the chosen groups, plus the real
        # membership of the chosen user when there is one.
        groups = {g.strip().lower() for g in impersonating["groups"]}
        if impersonating["user"]:
            groups |= await user_groups(impersonating["user"])
    else:
        groups = parse_groups(request.headers.get(GROUPS_HEADER, ""))
    for row in customs:
        slug = row["slug"]
        if slug in seen:
            continue
        # visible_to is presentation, NOT a gate: see the schema comment. The
        # admin editor (include_hidden) sees every tile so it can edit one it
        # is not itself offered.
        if not include_hidden and not offered_to(row["visible_to"], groups, who):
            continue
        base = {
            "slug": slug,
            "name": row["name"],
            "url": row["url"],
            "description": row["description"] or "",
            "category": row["category"] or "",
            "icon": row["icon"] or "",
            "icon_light": row["icon_light"] or "",
            "hidden": False,
            "above_fold": False,
            "frameable": False,
            "order": None,
        }
        merged = layered(slug, base)
        if merged.get("hidden") and not show_hidden:
            continue
        merged["clicks_mine"] = mine.get(slug, 0)
        merged["clicks_all"] = everyone.get(slug, 0)
        # The UI needs to tell the two apart: a custom tile has an editable URL
        # and can be deleted, neither of which is true of an Authentik one.
        merged["custom"] = True
        merged["visible_to"] = row["visible_to"] or []
        if show_hidden:
            merged.update(editor_fields(slug, base))
        out.append(merged)

    # may_impersonate belongs HERE as well as on /api/me, because /api/apps is
    # the only call the page makes on load -- it never fetches /api/me, so a
    # flag that lives only there is a flag the UI can never see. That is
    # exactly how "View as" shipped invisible.
    return {"user": who, "admin": is_admin_, "layout": layout_info(lay), "apps": out,
            "may_impersonate": await may_impersonate(request, who),
            "impersonating": impersonating, "music": MUSIC_ON}


@app.post("/api/apps/{slug}/click")
async def record_click(slug: str, who: str = Depends(whoami)) -> dict[str, Any]:
    """Popularity, which is why a shared store was needed at all."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute(
            """INSERT INTO app_clicks (owner, slug, clicks) VALUES (%s, %s, 1)
               ON CONFLICT (owner, slug)
               DO UPDATE SET clicks = app_clicks.clicks + 1, last_at = now()""",
            (who, slug),
        )
    return {"ok": True}


# --- layouts: templates and dashboards (roadmap #34) ---------------------------
#
# One set of routes for both kinds, authorised by kind: a TEMPLATE needs an
# admin, a DASHBOARD its owner (anyone else gets a 404, as if it did not exist).
# The page's edit UI is the same grid pointed at a different layout id.

async def writable_layout(conn: Any, request: Request, who: str, lid: int) -> dict[str, Any]:
    row = await (await conn.execute("SELECT * FROM layouts WHERE id = %s", (lid,))).fetchone()
    if row is None or (row["kind"] == "dashboard" and row["owner"] != who):
        raise HTTPException(404, f"no layout {lid}")
    if row["kind"] == "template" and not await is_admin(request, who):
        raise HTTPException(403, f"templates are edited by administrators of nav ('{ADMIN_GROUP}')")
    return row


async def touch(conn: Any, lid: int, who: str) -> None:
    await conn.execute("UPDATE layouts SET updated_at = now(), updated_by = %s WHERE id = %s",
                       (who, lid))


def bad(exc: ValueError) -> HTTPException:
    return HTTPException(422, str(exc))


async def copy_layout(conn: Any, src: dict[str, Any], dst: int, who: str) -> None:
    """Tiles, placements and groups from `src` into `dst` (assumed empty).
    A free source's grid comes too, so a dashboard made from a free template
    (or a copy of a free dashboard) starts as the same page."""
    if (src.get("mode") or "packed") == "free":
        await conn.execute(
            "UPDATE layouts SET mode = 'free', free_groups = %s, free_cols = %s WHERE id = %s",
            (json.dumps(src.get("free_groups") or []), src.get("free_cols") or layouts.FREE_COLS, dst))
    await conn.execute(
        "UPDATE layouts SET group_order = %s, group_hidden = %s, group_parents = %s, group_style = %s WHERE id = %s",
        (json.dumps(src["group_order"]), json.dumps(src["group_hidden"]),
         json.dumps(src.get("group_parents") or {}), json.dumps(src.get("group_style") or {}), dst))
    await conn.execute(
        "INSERT INTO layout_tiles (layout_id, slug, fields) "
        "SELECT %s, slug, fields FROM layout_tiles WHERE layout_id = %s", (dst, src["id"]))
    await conn.execute(
        "INSERT INTO widget_placements (layout_id, def_id, category, ord, size, hidden, above_fold, x, y, created_by) "
        "SELECT %s, def_id, category, ord, size, hidden, above_fold, x, y, %s FROM widget_placements "
        "WHERE layout_id = %s",
        (dst, who, src["id"]))


@app.get("/api/layouts")
async def list_layouts(who: str = Depends(whoami)) -> dict[str, Any]:
    """Every template (anyone may view or copy one) and the caller's dashboards."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        tpls = await (await conn.execute(
            "SELECT id, name, is_default, mode, updated_at FROM layouts WHERE kind = 'template' "
            "ORDER BY is_default DESC, lower(name)")).fetchall()
        dash = await (await conn.execute(
            "SELECT id, name, template_id, mode, updated_at FROM layouts "
            "WHERE kind = 'dashboard' AND owner = %s ORDER BY created_at, id", (who,))).fetchall()
    return {"templates": tpls, "dashboards": dash}


@app.post("/api/layouts")
async def create_layout(body: dict[str, Any], request: Request,
                        who: str = Depends(whoami)) -> dict[str, Any]:
    """{kind, name, from_id?, mode?}. A dashboard is a full copy of `from_id` --
    a template, or one of the caller's dashboards -- defaulting to the default
    template. A template is empty, or a copy of another template. mode `free`
    (dashboards only) is EMPTY: nothing is copied, so no from_id."""
    kind = body.get("kind")
    if kind not in layouts.KINDS:
        raise HTTPException(422, f"kind must be one of {list(layouts.KINDS)}")
    mode = body.get("mode") or "packed"
    if mode not in layouts.MODES:
        raise HTTPException(422, f"mode must be one of {list(layouts.MODES)}")
    if mode == "free" and body.get("from_id") is not None:
        raise HTTPException(422, "a new free layout starts empty; a copy takes its source's mode")
    try:
        name = layouts.clean_name(body.get("name"))
    except ValueError as exc:
        raise bad(exc) from None
    if kind == "template" and not await is_admin(request, who):
        raise HTTPException(403, f"templates are made by administrators of nav ('{ADMIN_GROUP}')")
    src_id = body.get("from_id")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            src = None
            if src_id is not None:
                src = await viewable_layout(conn, int(src_id), who)
                if kind == "template" and src["kind"] != "template":
                    raise HTTPException(422, "a template is copied from another template")
            elif kind == "dashboard" and mode == "packed":
                src = await default_template(conn)
            # The template a dashboard reverts to: the one copied, or the one
            # the copied dashboard came from.
            tpl_id = None
            if kind == "dashboard" and src is not None:
                tpl_id = src["id"] if src["kind"] == "template" else src["template_id"]
            try:
                row = await (await conn.execute(
                    "INSERT INTO layouts (kind, owner, name, template_id, mode, updated_by) "
                    "VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
                    (kind, who if kind == "dashboard" else None, name, tpl_id, mode, who))).fetchone()
            except psycopg.errors.UniqueViolation:
                raise HTTPException(409, f"there is already a {kind} called {name!r}") from None
            if src is not None:
                await copy_layout(conn, src, row["id"], who)
    return {"ok": True, "id": row["id"]}


@app.put("/api/layouts/{lid}")
async def update_layout(lid: int, body: dict[str, Any], request: Request,
                        who: str = Depends(whoami)) -> dict[str, Any]:
    """{name?, is_default?: true}. Default is moved, never cleared: there is
    always exactly one, because a device with no dashboard has to show one."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            row = await writable_layout(conn, request, who, lid)
            if "name" in body:
                try:
                    name = layouts.clean_name(body["name"])
                except ValueError as exc:
                    raise bad(exc) from None
                try:
                    await conn.execute("UPDATE layouts SET name = %s WHERE id = %s", (name, lid))
                except psycopg.errors.UniqueViolation:
                    raise HTTPException(409, f"there is already a {row['kind']} called {name!r}") from None
            if body.get("is_default") is True:
                if row["kind"] != "template":
                    raise HTTPException(422, "only a template can be the default")
                await conn.execute("UPDATE layouts SET is_default = false WHERE is_default")
                await conn.execute("UPDATE layouts SET is_default = true WHERE id = %s", (lid,))
            await touch(conn, lid, who)
    return {"ok": True, "id": lid}


@app.delete("/api/layouts/{lid}")
async def delete_layout(lid: int, request: Request, who: str = Depends(whoami)) -> dict[str, Any]:
    """Devices showing it fall back to the default template; dashboards copied
    from a deleted template revert to the default from then on."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        row = await writable_layout(conn, request, who, lid)
        if row["is_default"]:
            raise HTTPException(409, "make another template the default first")
        await conn.execute("DELETE FROM layouts WHERE id = %s", (lid,))
    return {"ok": True}


@app.post("/api/layouts/{lid}/revert")
async def revert_layout(lid: int, request: Request, who: str = Depends(whoami)) -> dict[str, Any]:
    """Re-copy a dashboard from its template, keeping its name and id (so every
    device showing it keeps showing it)."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            row = await writable_layout(conn, request, who, lid)
            if row["kind"] != "dashboard":
                raise HTTPException(422, "only a dashboard reverts to its template")
            if row.get("mode") == "free" and row["template_id"] is None:
                raise HTTPException(422, "a free dashboard has no template to revert to")
            src = None
            if row["template_id"] is not None:
                src = await (await conn.execute(
                    "SELECT * FROM layouts WHERE id = %s", (row["template_id"],))).fetchone()
            src = src or await default_template(conn)
            await conn.execute("DELETE FROM layout_tiles WHERE layout_id = %s", (lid,))
            await conn.execute("DELETE FROM widget_placements WHERE layout_id = %s", (lid,))
            await copy_layout(conn, src, lid, who)
            await conn.execute("UPDATE layouts SET template_id = %s WHERE id = %s", (src["id"], lid))
            await touch(conn, lid, who)
    return {"ok": True, "id": lid, "template_id": src["id"]}


def layout_tile_fields(kind: str, raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise HTTPException(422, "tile fields must be an object")
    try:
        fields = layouts.tile_fields(kind, raw)
    except ValueError as exc:
        raise bad(exc) from None
    size = fields.get("size")
    # Named, or (a tile on a free dashboard) any span "COLSxROWS".
    if size is not None and size not in widgets.TILE_SIZES and not widgets.custom_ok(size):
        raise HTTPException(422, f"tile size must be one of {list(widgets.TILE_SIZES)} or COLSxROWS, "
                                 f"not {size!r}")
    return fields


async def put_tiles(conn: Any, lid: int, items: dict[str, dict[str, Any]]) -> None:
    """Replace each named tile's row. Already validated."""
    for slug, fields in items.items():
        await conn.execute(
            """INSERT INTO layout_tiles (layout_id, slug, fields) VALUES (%s, %s, %s)
               ON CONFLICT (layout_id, slug) DO UPDATE SET fields = EXCLUDED.fields""",
            (lid, slug, json.dumps(fields)))


@app.put("/api/layouts/{lid}/tiles")
async def set_layout_tiles(lid: int, body: dict[str, Any], request: Request,
                           who: str = Depends(whoami)) -> dict[str, Any]:
    """{tiles: {slug: fields}}: each tile's row REPLACED, in one transaction.
    A template takes layout fields only; a dashboard any overridable field."""
    items = body.get("tiles")
    if not isinstance(items, dict):
        raise HTTPException(400, "tiles must be an object keyed by slug")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            row = await writable_layout(conn, request, who, lid)
            clean = {str(s): layout_tile_fields(row["kind"], f) for s, f in items.items()}
            await put_tiles(conn, lid, clean)
            await touch(conn, lid, who)
    return {"ok": True, "count": len(items)}


@app.delete("/api/layouts/{lid}/tiles/{slug}")
async def clear_layout_tile(lid: int, slug: str, request: Request,
                            who: str = Depends(whoami)) -> dict[str, Any]:
    """Forget one tile: in a template, back to the tile's defaults; in a
    dashboard, back to the template's row for it."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await writable_layout(conn, request, who, lid)
        await conn.execute("DELETE FROM layout_tiles WHERE layout_id = %s AND slug = %s", (lid, slug))
        await touch(conn, lid, who)
    return {"ok": True}


async def put_order(conn: Any, lid: int, cat: str, items: Any) -> None:
    """One group's sequence, tiles and widgets together. Tiles are MERGED
    (order + category only), not replaced: the page's copy of a tile's other
    fields may be stale, and this must not be the write that reverts a rename."""
    if not cat or not isinstance(items, list):
        raise HTTPException(400, "layout needs a category and a list of items")
    for i, it in enumerate(items):
        if not isinstance(it, dict):
            raise HTTPException(400, f"item {i} is not an object")
        if "app" in it:
            await conn.execute(
                """INSERT INTO layout_tiles (layout_id, slug, fields) VALUES (%s, %s, %s)
                   ON CONFLICT (layout_id, slug)
                   DO UPDATE SET fields = layout_tiles.fields || EXCLUDED.fields""",
                (lid, str(it["app"]), json.dumps({"order": i, "category": cat})))
        elif "widget" in it:
            cur = await conn.execute(
                "UPDATE widget_placements SET ord = %s, category = %s "
                "WHERE id = %s AND layout_id = %s", (i, cat, int(it["widget"]), lid))
            if cur.rowcount == 0:
                raise HTTPException(404, f"placement {it['widget']} is not in layout {lid}")
        else:
            raise HTTPException(400, f"item {i} needs `app` or `widget`")


@app.put("/api/layouts/{lid}/order")
async def set_layout_order(lid: int, body: dict[str, Any], request: Request,
                           who: str = Depends(whoami)) -> dict[str, Any]:
    """{category, items: [{"app": slug} | {"widget": placement_id}, ...]}, in
    ONE transaction: a reorder half-applied leaves duplicate positions."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            await writable_layout(conn, request, who, lid)
            await put_order(conn, lid, str(body.get("category") or "").strip(), body.get("items"))
            await touch(conn, lid, who)
    return {"ok": True}


@app.put("/api/layouts/{lid}/groups")
async def set_layout_groups(lid: int, body: dict[str, Any], request: Request,
                            who: str = Depends(whoami)) -> dict[str, Any]:
    """{order?: [group...], hidden?: [group...], parents?: {group: parent},
    styles?: {group: {heading, name, desc}}}. Each one sent replaces that whole setting."""
    sets, args = [], []
    try:
        for key, col in (("order", "group_order"), ("hidden", "group_hidden")):
            if key in body:
                sets.append(f"{col} = %s")
                args.append(json.dumps(layouts.clean_groups(body[key], key)))
        if "parents" in body:
            sets.append("group_parents = %s")
            args.append(json.dumps(layouts.clean_group_parents(body["parents"])))
        if "styles" in body:
            sets.append("group_style = %s")
            args.append(json.dumps(layouts.clean_group_style(body["styles"])))
    except ValueError as exc:
        raise bad(exc) from None
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await writable_layout(conn, request, who, lid)
        if sets:
            await conn.execute(f"UPDATE layouts SET {', '.join(sets)} WHERE id = %s", (*args, lid))
        await touch(conn, lid, who)
    return {"ok": True}


def checked_image(data: bytes) -> tuple[str, str]:
    """(sha, mime) for an upload, or 400 saying why not (images.check)."""
    try:
        mime = images.check(data)
    except ValueError as exc:
        raise bad(exc) from None
    return images.name(data), mime


async def store_image(conn: Any, who: str, data: bytes, sha: str, mime: str) -> None:
    """Keep the picture and `who`'s claim on it, inside the caller's
    transaction; 413 past the per-person quota. Shared by backgrounds and
    avatars, so both count against the same allowance."""
    mine = await (await conn.execute(
        "SELECT 1 FROM image_uploads WHERE sha = %s AND owner = %s", (sha, who))).fetchone()
    if mine is not None:
        return
    # Your uploads count against you, even a picture someone else
    # sent first: deleting is per claim, so the quota is too.
    used = await (await conn.execute(
        "SELECT count(*) AS n, COALESCE(sum(i.bytes), 0) AS b FROM image_uploads u "
        "JOIN images i ON i.sha = u.sha WHERE u.owner = %s", (who,))).fetchone()
    if used["n"] >= images.PER_OWNER_COUNT or used["b"] + len(data) > images.PER_OWNER_BYTES:
        raise HTTPException(413, f"you have uploaded {used['n']} images "
                                 f"({used['b'] // (1024 * 1024)} MB); the limit is "
                                 f"{images.PER_OWNER_COUNT} or {images.PER_OWNER_BYTES // (1024 * 1024)} MB")
    await conn.execute(
        "INSERT INTO images (sha, owner, mime, bytes, data) VALUES (%s, %s, %s, %s, %s) "
        "ON CONFLICT (sha) DO NOTHING", (sha, who, mime, len(data), data))
    await conn.execute("INSERT INTO image_uploads (sha, owner) VALUES (%s, %s) "
                       "ON CONFLICT DO NOTHING", (sha, who))


@app.post("/api/images")
async def upload_image(request: Request, who: str = Depends(whoami)) -> dict[str, Any]:
    """The raw image bytes as the body. Returns {url}: a path to put in a
    background. The same picture again is the same URL, stored once."""
    data = await request.body()
    sha, mime = checked_image(data)
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            await store_image(conn, who, data, sha, mime)
    return {"ok": True, "url": f"api/images/{sha}", "bytes": len(data), "mime": mime}


async def image_uses(conn: Any, sha: str, who: str = "") -> list[str]:
    """Where a picture is a background or an avatar, as names a person can act
    on: "your dashboard 'Kitchen'", "a template", "the tile 'plex'", "your
    avatar". Text search on the stored JSON -- the hash is 64 hex characters,
    so a match is the picture. Someone else's avatar is not named."""
    out: list[str] = []
    rows = await (await conn.execute(
        "SELECT email FROM user_profiles WHERE avatar_sha = %s", (sha,))).fetchall()
    out += ["your avatar" if r["email"] == who else "someone's avatar" for r in rows]
    rows = await (await conn.execute(
        "SELECT name, kind FROM layouts WHERE style::text LIKE %s OR free_groups::text LIKE %s",
        (f"%{sha}%", f"%{sha}%"))).fetchall()
    out += [f"the {r['kind']} '{r['name']}'" for r in rows]
    rows = await (await conn.execute(
        "SELECT DISTINCT l.name, t.slug FROM layout_tiles t JOIN layouts l ON l.id = t.layout_id "
        "WHERE t.fields::text LIKE %s", (f"%{sha}%",))).fetchall()
    out += [f"the tile '{r['slug']}' on '{r['name']}'" for r in rows]
    rows = await (await conn.execute(
        "SELECT slug FROM admin_overrides WHERE fields::text LIKE %s", (f"%{sha}%",))).fetchall()
    out += [f"the tile '{r['slug']}' (site-wide)" for r in rows]
    rows = await (await conn.execute(
        "SELECT title FROM widget_defs WHERE config::text LIKE %s", (f"%{sha}%",))).fetchall()
    out += [f"the widget '{r['title']}'" for r in rows]
    return out


@app.get("/api/images")
async def my_images(who: str = Depends(whoami)) -> dict[str, Any]:
    """The pictures you uploaded, newest first, each with how much it is used."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        rows = await (await conn.execute(
            "SELECT u.sha, i.bytes, i.mime, u.created_at FROM image_uploads u JOIN images i ON i.sha = u.sha "
            "WHERE u.owner = %s ORDER BY u.created_at DESC", (who,))).fetchall()
        out = []
        for r in rows:
            out.append({"url": f"api/images/{r['sha']}", "bytes": r["bytes"], "mime": r["mime"],
                        "uploaded": r["created_at"].isoformat(), "used": len(await image_uses(conn, r["sha"], who))})
    return {"images": out, "limit": {"count": images.PER_OWNER_COUNT, "bytes": images.PER_OWNER_BYTES}}


@app.delete("/api/images/{sha}")
async def delete_image(sha: str, who: str = Depends(whoami)) -> dict[str, Any]:
    """Withdraw your upload. Refused while the picture is a background
    anywhere -- a deleted image would leave a hole where it was -- and the
    reply says where, so it can be changed first. The bytes go when nobody's
    claim is left."""
    if not images.SHA.match(sha):
        raise HTTPException(404, "no such image")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            mine = await (await conn.execute(
                "SELECT 1 FROM image_uploads WHERE sha = %s AND owner = %s", (sha, who))).fetchone()
            if mine is None:
                raise HTTPException(404, "not one of your uploads")
            uses = await image_uses(conn, sha, who)
            if uses:
                raise HTTPException(409, "still in use: " + "; ".join(uses[:5]) +
                                         (f" and {len(uses) - 5} more" if len(uses) > 5 else "") +
                                         " -- change those first")
            await conn.execute("DELETE FROM image_uploads WHERE sha = %s AND owner = %s", (sha, who))
            left = await (await conn.execute(
                "SELECT 1 FROM image_uploads WHERE sha = %s LIMIT 1", (sha,))).fetchone()
            if left is None:
                await conn.execute("DELETE FROM images WHERE sha = %s", (sha,))
    return {"ok": True, "gone": left is None}


@app.get("/api/images/{sha}")
async def get_image(sha: str, who: str = Depends(whoami)) -> Response:
    """One image, to anyone signed in (it is a background, not a secret).
    Named by its hash, so cached for good; served so the browser can only
    ever treat it as a picture."""
    if not images.SHA.match(sha):
        raise HTTPException(404, "no such image")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        row = await (await conn.execute("SELECT mime, data FROM images WHERE sha = %s", (sha,))).fetchone()
    if row is None:
        raise HTTPException(404, "no such image")
    return Response(content=bytes(row["data"]), media_type=row["mime"], headers={
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
    })


# --- profiles: your avatar, and the address that always shows it (profiles.py) ---

# Usernames resolve against one list of Authentik's users, refetched every
# few minutes -- never once per request, since /u/ answers anyone.
DIRECTORY = profiles.Directory(lambda: _ak_users_live())


def public_base(request: Request) -> str:
    """nav's own address as the caller reached it (Pomerium keeps the Host and
    says the scheme), for showing a full avatar URL."""
    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme).split(",")[0].strip()
    host = request.headers.get("host") or request.url.netloc
    return f"{proto}://{host}/"


async def avatar_sha(conn: Any, email: str) -> str | None:
    row = await (await conn.execute(
        "SELECT avatar_sha FROM user_profiles WHERE email = %s", (email,))).fetchone()
    return row["avatar_sha"] if row else None


async def my_profile(request: Request, who: str, me_ak: dict[str, Any] | None = None) -> dict[str, Any]:
    """{email, username, name, avatar_url, avatar_path, has_avatar, authentik}:
    name and username from Authentik (null when it can't be asked or doesn't
    know this email), the picture from nav. `who` is whose profile: yours, or
    (an admin's page) anyone's."""
    me_ak = me_ak or profiles.person(who, await DIRECTORY.get())
    async with pool.connection() as conn:  # type: ignore[union-attr]
        sha = await avatar_sha(conn, who)
    path = profiles.avatar_path(me_ak["username"] if me_ak else None, who)
    return {"email": who, "username": me_ak["username"] if me_ak else None,
            "name": me_ak["name"] if me_ak else None, "authentik": me_ak is not None,
            "avatar_path": path, "avatar_url": public_base(request) + path, "has_avatar": sha is not None,
            "pushes": await avatar_pushes(who)}


@app.get("/api/me/profile")
async def get_my_profile(request: Request, who: str = Depends(whoami)) -> dict[str, Any]:
    return await my_profile(request, who)


async def set_avatar(request: Request, tasks: BackgroundTasks, email: str, uploader: str) -> None:
    """The request body (raw image bytes) becomes `email`'s avatar: checked,
    stored and counted like POST /api/images -- as one of the UPLOADER's
    uploads (an admin setting someone's picture spends the admin's quota).
    The picture it replaces stays among the uploads. Then pushed to the apps
    that can't fetch it (avatars.py), after the answer is sent."""
    data = await request.body()
    sha, mime = checked_image(data)
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            await store_image(conn, uploader, data, sha, mime)
            await conn.execute(
                "INSERT INTO user_profiles (email, avatar_sha) VALUES (%s, %s) ON CONFLICT (email) "
                "DO UPDATE SET avatar_sha = EXCLUDED.avatar_sha, updated_at = now()", (email, sha))
    tasks.add_task(sync_avatars, [email], public_base(request))


async def clear_avatar(request: Request, tasks: BackgroundTasks, email: str) -> None:
    """Back to initials. The picture stays among the uploads; apps nav had
    pushed it to lose it (avatars.py), after the answer is sent."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute("UPDATE user_profiles SET avatar_sha = NULL, updated_at = now() WHERE email = %s", (email,))
    tasks.add_task(sync_avatars, [email], public_base(request))


@app.put("/api/me/avatar")
async def set_my_avatar(request: Request, tasks: BackgroundTasks, who: str = Depends(whoami)) -> dict[str, Any]:
    """Your avatar: the raw image bytes as the body (set_avatar)."""
    await set_avatar(request, tasks, who, who)
    return await my_profile(request, who)


@app.delete("/api/me/avatar")
async def clear_my_avatar(request: Request, tasks: BackgroundTasks, who: str = Depends(whoami)) -> dict[str, Any]:
    await clear_avatar(request, tasks, who)
    return await my_profile(request, who)


# An admin sets anyone's picture (Access: click a person's avatar). Only for
# people Authentik knows -- by email or username -- so a typo can't make a
# profile for nobody; the profile is keyed by the email Authentik has.

async def someone(name: str) -> dict[str, Any]:
    found = profiles.resolve(name, await DIRECTORY.get())
    if not found:
        raise HTTPException(404, f"Authentik has no active person '{name}'")
    return found


@app.get("/api/admin/people/{name}/profile")
async def get_their_profile(name: str, request: Request, _: str = Depends(require_admin)) -> dict[str, Any]:
    found = await someone(name)
    return await my_profile(request, found["email"], found)


@app.put("/api/admin/people/{name}/avatar")
async def set_their_avatar(name: str, request: Request, tasks: BackgroundTasks,
                           who: str = Depends(require_admin)) -> dict[str, Any]:
    found = await someone(name)
    await set_avatar(request, tasks, found["email"], who)
    return await my_profile(request, found["email"], found)


@app.delete("/api/admin/people/{name}/avatar")
async def clear_their_avatar(name: str, request: Request, tasks: BackgroundTasks,
                             _: str = Depends(require_admin)) -> dict[str, Any]:
    found = await someone(name)
    await clear_avatar(request, tasks, found["email"])
    return await my_profile(request, found["email"], found)


async def avatar_image(email: str) -> tuple[bytes, str, str] | None:
    """(bytes, mime, sha) of someone's avatar, or None."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        row = await (await conn.execute(
            "SELECT i.sha, i.mime, i.data FROM user_profiles p JOIN images i ON i.sha = p.avatar_sha "
            "WHERE p.email = %s", (email,))).fetchone()
    return (bytes(row["data"]), row["mime"], row["sha"]) if row else None


@app.api_route("/u/{name}/avatar", methods=["GET", "HEAD"], include_in_schema=False)
async def public_avatar(name: str, request: Request, s: str | None = None) -> Response:
    """Someone's avatar, at an address that never changes: <name> is an
    Authentik username or email. NO IDENTITY: apps fetch this without a
    session, so it is the one route that doesn't call whoami -- and it
    answers 200 for every name, a picture or initials, so it can't be used to
    ask who exists (see profiles.py). ?s= sizes the initials only.

    HEAD answers exactly as GET, without the body: Authentik probes an avatar
    URL with HEAD first, and takes an error as the whole host being down."""
    found = profiles.resolve(name, await DIRECTORY.get())
    got = await avatar_image(found["email"]) if found else None
    if got is not None:
        data, mime, etag = got
    else:
        data, mime = profiles.initials_svg(name, profiles.size(s)).encode(), "image/svg+xml"
        etag = images.name(data)[:32]
    etag = f'"{etag}"'
    headers = {**profiles.HEADERS, "ETag": etag}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    if request.method == "HEAD":
        return Response(media_type=mime, headers={**headers, "Content-Length": str(len(data))})
    return Response(content=data, media_type=mime, headers=headers)


# --- avatar pushes: the picture, into apps that can't fetch it (avatars.py) ---

_AVATAR_LOCK: asyncio.Lock | None = None


def avatar_base(fallback: str | None = None) -> str | None:
    """nav's public address for an app to fetch avatars from, ending in /:
    NAV_PUBLIC_URL, else https://nav.<NAV_APP_DOMAIN> (the address every app
    gets by default, creds.py), else the caller's own address when there is one."""
    url = os.environ.get("NAV_PUBLIC_URL", "").strip().rstrip("/")
    if not url and creds.APP_DOMAIN:
        url = f"https://nav.{creds.APP_DOMAIN}"
    return url + "/" if url else fallback


async def avatar_pushes(email: str) -> list[dict[str, Any]]:
    """The last push to each app for one person, for the Profile page."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        rows = {r["app"]: r for r in await (await conn.execute(
            "SELECT app, state, detail, at FROM avatar_pushes WHERE email = %s", (email,))).fetchall()}
    return [{"app": k, "label": appaccounts.ADAPTERS[k].label, "state": rows[k]["state"],
             "detail": rows[k]["detail"], "at": rows[k]["at"].isoformat()}
            for k in avatars.APPS if k in rows]


async def sync_avatars(emails: list[str] | None = None, fallback: str | None = None) -> dict[str, Any]:
    """Push avatars for these people (everyone in Authentik when None):
    {people: {email: {app: {state, detail}}}, apps: {app: error|None}}. Never
    raises -- it runs after a request has been answered, and nightly."""
    global _AVATAR_LOCK
    if _AVATAR_LOCK is None:
        _AVATAR_LOCK = asyncio.Lock()
    async with _AVATAR_LOCK:                # one at a time: a Save during the nightly waits
        try:
            return await _sync_avatars(emails, avatar_base(fallback))
        except Exception as exc:  # noqa: BLE001 -- logged and reported, never raised
            print(f"avatars: sync failed: {type(exc).__name__}: {exc}", flush=True)
            return {"people": {}, "apps": {}, "error": f"{type(exc).__name__}: {exc}"[:200]}


async def _sync_avatars(emails: list[str] | None, base: str | None) -> dict[str, Any]:
    users = [u for u in await DIRECTORY.get() if u.get("email")]
    if emails is not None:
        want = {e.lower() for e in emails}
        users = [u for u in users if str(u["email"]).strip().lower() in want]
    out: dict[str, Any] = {"people": {}, "apps": {}}
    if not users:
        return out
    links: dict[str, dict[str, int]] = {}
    async with pool.connection() as conn:  # type: ignore[union-attr]
        for r in await (await conn.execute("SELECT app, account, person_pk FROM account_links")).fetchall():
            links.setdefault(r["app"], {})[r["account"]] = r["person_pk"]
        pushed = {(r["email"], r["app"]): r["pushed"] for r in await (await conn.execute(
            "SELECT email, app, pushed FROM avatar_pushes")).fetchall()}

    # Each app's accounts, read and matched the way App accounts does.
    conns: dict[str, tuple[str, str]] = {}
    found: dict[str, list[dict[str, Any]]] = {}
    for k in avatars.APPS:
        ad = appaccounts.ADAPTERS[k]
        url, key, _ = creds.resolve(ad.conn)
        got = await _read_app(ad, url, key)
        out["apps"][k] = got["error"]
        if not got["error"]:
            conns[k], found[k] = (url, key), got["accounts"]
    cells = appaccounts.match(users, found, {}, links=links)["people"]

    async with httpx.AsyncClient(timeout=20) as client:
        for u in users:
            email = str(u["email"]).strip().lower()
            got = await avatar_image(email)
            pic = avatars.Picture(*got) if got else None
            url = base + profiles.avatar_path(u.get("username"), email) if base else None
            res: dict[str, dict[str, str]] = {}
            for k in avatars.APPS:
                label = appaccounts.ADAPTERS[k].label
                before = pushed.get((email, k))
                if out["apps"][k] is not None:
                    state, detail, after = "skipped", out["apps"][k], before
                else:
                    cell = (cells.get(u["pk"]) or {}).get(k)
                    acc = next((a for a in found[k] if cell and cell.get("status") != "missing"
                                and appaccounts.acct_key(a) == cell.get("key")), None)
                    if acc is None:
                        state, detail, after = "no-account", f"no {label} account", before
                    else:
                        step = avatars.plan(k, pic, before, acc.get("avatar"), url)
                        state, detail, after = step.state, step.detail, before
                        if step.do != "none":
                            try:
                                await avatars.PUSH[k](client, *conns[k], acc, step, pic)
                                after = avatars.remembered(step, before)
                            except httpx.HTTPStatusError as exc:
                                code = exc.response.status_code
                                state, detail = "failed", (avatars.REFUSED[k] if code in (401, 403)
                                                           else f"HTTP {code}: {exc.response.text[:160]}")
                            except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
                                state, detail = "failed", _http_why(exc, conns[k][0])
                res[k] = {"state": state, "detail": detail}
                async with pool.connection() as conn:  # type: ignore[union-attr]
                    await conn.execute(
                        "INSERT INTO avatar_pushes (email, app, pushed, state, detail) VALUES (%s, %s, %s, %s, %s) "
                        "ON CONFLICT (email, app) DO UPDATE SET pushed = EXCLUDED.pushed, state = EXCLUDED.state, "
                        "detail = EXCLUDED.detail, at = now()", (email, k, after, state, detail))
            out["people"][email] = res
            print(f"avatars: {email}: {avatars.summary(res)}", flush=True)
    return out


async def _claim_avatar_day(day: Any) -> bool:
    """Take today's nightly run; False when another replica (or an earlier
    start) already has."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        row = await (await conn.execute(
            "UPDATE avatar_sync_state SET last_day = %s WHERE id = 1 AND (last_day IS NULL OR last_day < %s) "
            "RETURNING id", (day, day))).fetchone()
    return row is not None


async def avatar_loop() -> None:
    """The nightly catch-up: every 15 minutes, is today's due (avatars.due)?
    The first look waits two minutes, so a start isn't also a burst of pushes."""
    import datetime as dt
    from zoneinfo import ZoneInfo
    try:
        zone = ZoneInfo(os.environ.get("NAV_TZ") or "UTC")
    except Exception:  # noqa: BLE001 -- a bad NAV_TZ: UTC rather than no catch-up
        zone = ZoneInfo("UTC")
    await asyncio.sleep(120)
    while True:
        try:
            now = dt.datetime.now(zone)
            if avatars.due(now, None) and await _claim_avatar_day(now.date()):
                await sync_avatars()
        except Exception as exc:  # noqa: BLE001 -- a failed round waits for the next
            print(f"avatars: nightly round failed: {type(exc).__name__}: {exc}", flush=True)
        await asyncio.sleep(900)


@app.post("/api/admin/avatars/sync")
async def admin_sync_avatars(request: Request, who: str = Depends(require_admin)) -> dict[str, Any]:
    """Push everyone's avatar now: {people: {email: {app: {state, detail}}},
    apps: {app: why it couldn't be read, or null}}."""
    print(f"avatars: {who} ran a sync", flush=True)
    return await sync_avatars(None, public_base(request))


@app.put("/api/layouts/{lid}/style")
async def set_layout_style(lid: int, body: dict[str, Any], request: Request,
                           who: str = Depends(whoami)) -> dict[str, Any]:
    """{bg: {c?, img?} | null}: the page's background, on any layout."""
    try:
        bg = layouts.clean_bg(body.get("bg"))
    except ValueError as exc:
        raise bad(exc) from None
    style = {"bg": bg} if bg else {}
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await writable_layout(conn, request, who, lid)
        await conn.execute("UPDATE layouts SET style = %s WHERE id = %s", (json.dumps(style), lid))
        await touch(conn, lid, who)
    return {"ok": True, "style": style}


@app.put("/api/layouts/{lid}/free-groups")
async def set_free_groups(lid: int, body: dict[str, Any], request: Request,
                          who: str = Depends(whoami)) -> dict[str, Any]:
    """{groups: [{id, name, kind, x, y, w, h}]}: a free layout's groups, the
    whole list REPLACED. Members of a removed dynamic group are the page's to
    move; this stores rectangles, nothing else."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        row = await writable_layout(conn, request, who, lid)
        if row.get("mode") != "free":
            raise HTTPException(422, "groups on the page grid are for free layouts")
        try:
            groups = layouts.clean_free_groups(body.get("groups"), row.get("free_cols") or layouts.FREE_COLS)
        except ValueError as exc:
            raise bad(exc) from None
        await conn.execute("UPDATE layouts SET free_groups = %s WHERE id = %s", (json.dumps(groups), lid))
        await touch(conn, lid, who)
    return {"ok": True, "count": len(groups)}


async def add_placement(conn: Any, lay: dict[str, Any], def_id: int, body: dict[str, Any],
                        who: str) -> int:
    d = await (await conn.execute(
        "SELECT id, type, owner FROM widget_defs WHERE id = %s", (def_id,))).fetchone()
    # Someone else's personal widget is a 404, like a dashboard: not even its
    # existence is shared.
    if d is None or (d["owner"] is not None and d["owner"] != who):
        raise HTTPException(404, f"no widget {def_id}")
    if lay["kind"] == "template" and d["owner"] is not None:
        raise HTTPException(422, "a template holds library widgets only -- a personal "
                                 "one would show only to its owner")
    category = str(body.get("category") or "").strip()
    if not category:
        raise HTTPException(422, "a placement needs a group")
    try:
        x = layouts.clean_cell(body.get("x"), "x", layouts.FREE_COLS_MAX)
        y = layouts.clean_cell(body.get("y"), "y", layouts.FREE_ROWS_MAX)
    except ValueError as exc:
        raise bad(exc) from None
    ord_ = body.get("ord")
    if isinstance(ord_, int) and not isinstance(ord_, bool):
        # The page knows the group's shared tile+widget sequence; the
        # server only knows the widget half of it.
        r = await (await conn.execute(
            "INSERT INTO widget_placements (layout_id, def_id, category, ord, x, y, created_by) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING id",
            (lay["id"], def_id, category, ord_, x, y, who))).fetchone()
    else:
        # Appended: after the widgets already in the group.
        r = await (await conn.execute(
            "INSERT INTO widget_placements (layout_id, def_id, category, ord, x, y, created_by) "
            "SELECT %s, %s, %s, COALESCE(MAX(ord) + 1, 0), %s, %s, %s FROM widget_placements "
            "WHERE layout_id = %s AND category = %s RETURNING id",
            (lay["id"], def_id, category, x, y, who, lay["id"], category))).fetchone()
    return r["id"]


async def edit_placement(conn: Any, lid: int | None, pid: int, body: dict[str, Any]) -> None:
    """Resize (`size`), move to another group (`category`), hide (`hidden`) or
    keep showing when its group is collapsed (`above_fold`). `lid` None: any
    layout (the pre-templates admin route)."""
    row = await (await conn.execute(
        "SELECT p.id, p.layout_id, d.type, d.config FROM widget_placements p "
        "JOIN widget_defs d ON d.id = p.def_id WHERE p.id = %s", (pid,))).fetchone()
    if row is None or (lid is not None and row["layout_id"] != lid):
        raise HTTPException(404, f"no placement {pid}")
    sets, args = [], []
    if "size" in body:
        size = body["size"]
        cls = widgets.REGISTRY.get(row["type"])
        shape = def_shape(cls, row["config"]) if cls else None
        if cls is None or not widgets.size_ok(shape, size):
            allowed = widgets.SIZES.get(shape, ()) if cls else ()
            raise HTTPException(422, f"size must be one of {list(allowed)}, COLSxROWS up to "
                                     f"{widgets.CUSTOM_MAX[0]}x{widgets.CUSTOM_MAX[1]}, "
                                     f"or null for the default")
        sets.append("size = %s"); args.append(size)
    if "category" in body:
        cat = str(body["category"] or "").strip()
        if not cat:
            raise HTTPException(422, "a placement needs a group")
        sets.append("category = %s"); args.append(cat)
    for k, hi in (("x", layouts.FREE_COLS_MAX), ("y", layouts.FREE_ROWS_MAX)):
        if k in body:
            try:
                v = layouts.clean_cell(body[k], k, hi)
            except ValueError as exc:
                raise bad(exc) from None
            sets.append(f"{k} = %s"); args.append(v)
    for flag in ("hidden", "above_fold"):
        if flag in body:
            if not isinstance(body[flag], bool):
                raise HTTPException(422, f"{flag} must be true or false")
            sets.append(f"{flag} = %s"); args.append(body[flag])
    if sets:
        await conn.execute(f"UPDATE widget_placements SET {', '.join(sets)} WHERE id = %s",
                           (*args, pid))


@app.post("/api/layouts/{lid}/placements")
async def place_in_layout(lid: int, body: dict[str, Any], request: Request,
                          who: str = Depends(whoami)) -> dict[str, Any]:
    """{def_id, category, ord?}."""
    def_id = body.get("def_id")
    if not isinstance(def_id, int) or isinstance(def_id, bool):
        raise HTTPException(422, "def_id must be a widget id")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            lay = await writable_layout(conn, request, who, lid)
            pid = await add_placement(conn, lay, def_id, body, who)
            await touch(conn, lid, who)
    return {"ok": True, "id": pid}


@app.put("/api/layouts/{lid}/placements/{pid}")
async def update_layout_placement(lid: int, pid: int, body: dict[str, Any], request: Request,
                                  who: str = Depends(whoami)) -> dict[str, Any]:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            await writable_layout(conn, request, who, lid)
            await edit_placement(conn, lid, pid, body)
            await touch(conn, lid, who)
    return {"ok": True, "id": pid}


@app.delete("/api/layouts/{lid}/placements/{pid}")
async def delete_layout_placement(lid: int, pid: int, request: Request,
                                  who: str = Depends(whoami)) -> dict[str, Any]:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await writable_layout(conn, request, who, lid)
        await conn.execute("DELETE FROM widget_placements WHERE id = %s AND layout_id = %s",
                           (pid, lid))
        await touch(conn, lid, who)
    return {"ok": True}


@app.get("/api/device/{device_id}")
async def get_device(device_id: str, who: str = Depends(whoami)) -> dict[str, Any]:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        row = await (await conn.execute(
            "SELECT device_id, layout_id, label FROM device_selection WHERE owner = %s AND device_id = %s",
            (who, device_id))).fetchone()
    return row or {"device_id": device_id, "layout_id": None, "label": None}


@app.put("/api/device/{device_id}")
async def set_device(device_id: str, body: dict[str, Any], who: str = Depends(whoami)) -> dict[str, Any]:
    """Which layout this device shows -- a template or one of the caller's
    dashboards; null for the default template. The selection is per device,
    the layouts themselves are not."""
    lid = body.get("layout_id")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        if lid is not None:
            await viewable_layout(conn, int(lid), who)
        row = await (await conn.execute(
            """INSERT INTO device_selection (owner, device_id, layout_id, label)
               VALUES (%s, %s, %s, %s)
               ON CONFLICT (owner, device_id)
               DO UPDATE SET layout_id = EXCLUDED.layout_id,
                             label      = COALESCE(EXCLUDED.label, device_selection.label),
                             seen_at    = now()
               RETURNING device_id, layout_id, label""",
            (who, device_id, lid, body.get("label")))).fetchone()
    return row


@app.get("/api/admin/overrides")
async def get_overrides(_: str = Depends(whoami)) -> dict[str, Any]:
    """Readable by anyone, because the UI needs to show what it is overriding.
    Presentation (site-wide) only since templates: layout is per layout."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        rows = await (await conn.execute(
            "SELECT slug, fields, updated_by, updated_at FROM admin_overrides")).fetchall()
    return {r["slug"]: r for r in rows}


# Site-wide PRESENTATION: what a tile is called and looks like, in every
# template. Layout fields are refused (they belong to a layout: /api/layouts),
# so an edit of one half can never clear the other -- which is what sending
# presentation alone to /api/admin/overrides would do (it replaces both).

def presentation_fields(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise HTTPException(422, "tile fields must be an object")
    unknown = set(raw) - set(OVERRIDABLE)
    if unknown:
        raise HTTPException(422, f"unknown tile field(s): {', '.join(sorted(unknown))}")
    lay = set(raw) & set(layouts.LAYOUT_KEYS)
    if lay:
        raise HTTPException(422, f"{', '.join(sorted(lay))} belong(s) to a layout: "
                                 f"PUT /api/layouts/{{id}}/tiles")
    try:
        if "colour" in raw:
            raw = {**raw, "colour": layouts.clean_colour(raw["colour"])}
        if "image" in raw:
            raw = {**raw, "image": layouts.clean_image(raw["image"])}
    except ValueError as exc:
        raise bad(exc) from None
    return raw


@app.put("/api/admin/presentation")
async def set_presentation(body: dict[str, Any], who: str = Depends(require_admin)) -> dict[str, Any]:
    """{tiles: {slug: fields}}: each tile's presentation REPLACED, one transaction."""
    items = body.get("tiles")
    if not isinstance(items, dict):
        raise HTTPException(400, "tiles must be an object keyed by slug")
    clean = {str(s): presentation_fields(f) for s, f in items.items()}
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            for slug, fields in clean.items():
                await conn.execute(
                    """INSERT INTO admin_overrides (slug, fields, updated_by) VALUES (%s, %s, %s)
                       ON CONFLICT (slug) DO UPDATE SET fields = EXCLUDED.fields,
                                                        updated_by = EXCLUDED.updated_by,
                                                        updated_at = now()""",
                    (slug, json.dumps(fields), who))
    return {"ok": True, "count": len(clean)}


@app.delete("/api/admin/presentation/{slug}")
async def clear_presentation(slug: str, _: str = Depends(require_admin)) -> dict[str, Any]:
    """Back to Authentik's name, icon and description -- whatever Terraform seeded."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute("DELETE FROM admin_overrides WHERE slug = %s", (slug,))
    return {"ok": True, "slug": slug}


# ⚠️ PRE-TEMPLATE ROUTES, KEPT FOR THE ROLLOUT. The page ships about a minute
# before this service does, so for a while an OLD page talks to THIS api; and
# until step 6 the admin page still uses them. An override object mixes both
# halves, so it is SPLIT: presentation to admin_overrides (site-wide), layout to
# the DEFAULT template -- the layout these routes always edited. Retire them
# once the page writes through /api/layouts.

async def save_override(conn: Any, slug: str, fields: dict[str, Any], who: str,
                        tpl: int) -> None:
    pres, lay = layouts.split(fields)
    await conn.execute(
        """INSERT INTO admin_overrides (slug, fields, updated_by) VALUES (%s, %s, %s)
           ON CONFLICT (slug) DO UPDATE SET fields = EXCLUDED.fields,
                                            updated_by = EXCLUDED.updated_by,
                                            updated_at = now()""",
        (slug, json.dumps(pres), who))
    if lay:
        await put_tiles(conn, tpl, {slug: lay})
    else:
        await conn.execute("DELETE FROM layout_tiles WHERE layout_id = %s AND slug = %s",
                           (tpl, slug))


def clean_fields(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Known fields only, and a `size` the page can draw.

    🔴 An unknown size is REFUSED, not dropped. It used to be dropped "so the
    rest of the edit survives" -- and on 2026-10-11 that hid a version skew:
    the page shipped XS minutes before this service learned it, every XS tile
    saved as no size at all with a 200, and the tiles grew back on the next
    reload with nothing ever saying why. A 422 makes the page say so."""
    fields = {k: v for k, v in (raw or {}).items() if k in OVERRIDABLE}
    if "size" in fields and fields["size"] not in widgets.TILE_SIZES:
        raise HTTPException(422, f"tile size must be one of {list(widgets.TILE_SIZES)}, "
                                 f"not {fields['size']!r}")
    try:
        if "colour" in fields:
            fields["colour"] = layouts.clean_colour(fields["colour"])
        if "image" in fields:
            fields["image"] = layouts.clean_image(fields["image"])
    except ValueError as exc:
        raise bad(exc) from None
    return fields


@app.put("/api/admin/overrides/{slug}")
async def set_override(slug: str, body: dict[str, Any], who: str = Depends(require_admin)) -> dict[str, Any]:
    """Change what THIS instance shows for one application.

    Does not touch Authentik. Terraform owns the new-instance defaults there and
    would overwrite anything written back on the next apply — which is exactly
    the conflict this layer exists to avoid.
    """
    fields = clean_fields(body.get("fields"))
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            await save_override(conn, slug, fields, who, (await default_template(conn))["id"])
    return {"ok": True, "slug": slug, "fields": fields}


@app.put("/api/admin/overrides")
async def set_overrides(body: dict[str, Any], who: str = Depends(require_admin)) -> dict[str, Any]:
    """Several applications at once, in one transaction.

    Dragging a tile to a new position renumbers every tile in that category, so
    a per-app endpoint would mean a burst of requests that can half-apply — and
    a half-applied reorder leaves duplicate positions, which is worse than not
    reordering at all.
    """
    items = body.get("overrides") or {}
    if not isinstance(items, dict):
        raise HTTPException(400, "overrides must be an object keyed by slug")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            tpl = (await default_template(conn))["id"]
            for slug, raw in items.items():
                await save_override(conn, slug, clean_fields(raw), who, tpl)
    return {"ok": True, "count": len(items)}


@app.delete("/api/admin/overrides/{slug}")
async def clear_override(slug: str, _: str = Depends(require_admin)) -> dict[str, Any]:
    """Revert to Authentik's value — i.e. to whatever Terraform seeded. The
    default template's row too: this route edited both before templates."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            await conn.execute("DELETE FROM admin_overrides WHERE slug = %s", (slug,))
            await conn.execute("DELETE FROM layout_tiles WHERE layout_id = %s AND slug = %s",
                               ((await default_template(conn))["id"], slug))
    return {"ok": True, "slug": slug}


@app.get("/api/admin/custom-tiles")
async def list_custom(_: str = Depends(require_admin)) -> dict[str, Any]:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        rows = await (await conn.execute(
            "SELECT * FROM custom_tiles ORDER BY slug")).fetchall()
    return {"tiles": [dict(r) for r in rows]}


@app.put("/api/admin/custom-tiles/{slug}")
async def set_custom(slug: str, body: dict[str, Any], request: Request,
                     who: str = Depends(require_admin)) -> dict[str, Any]:
    """Create or update a custom tile. See the schema comment: a BOOKMARK.

    Validated here rather than trusted from the editor because these two
    fields are the ones that end up in an href and a filesystem-ish lookup.
    """
    if not valid_slug(slug):
        raise HTTPException(422, "slug must be lowercase letters, digits and "
                                 "hyphens, starting with a letter or digit")
    url = str(body.get("url") or "").strip()
    if not launchable(url):
        raise HTTPException(422, "url must be http(s) or a root-relative path")
    name = str(body.get("name") or "").strip()
    if not name:
        raise HTTPException(422, "a tile needs a name")

    visible_to = body.get("visible_to") or []
    if not isinstance(visible_to, list):
        raise HTTPException(422, "visible_to must be a list of group names")
    # Normalised to `group:<name>` / `user:<email>` on the way in, so the
    # reader never has to guess. A bare value stays a group, which is what the
    # column meant before users could be picked.
    cleaned = []
    for raw in visible_to:
        e = str(raw).strip().lower()
        if not e:
            continue
        if not e.startswith(("group:", "user:")):
            e = "group:" + e
        if e in ("group:", "user:"):
            continue
        cleaned.append(e)
    visible_to = sorted(set(cleaned))

    # Refuse a slug Authentik already uses. The check is against the CALLING
    # admin's view, which is the only application list this service can get
    # per-user -- an application the admin cannot see could still collide
    # later, which is why list_apps lets Authentik win at render time too.
    existing = {a.get("slug") for a in await authentik_apps(who)}
    async with pool.connection() as conn:  # type: ignore[union-attr]
        already = await (await conn.execute(
            "SELECT 1 FROM custom_tiles WHERE slug = %s", (slug,))).fetchone()
        if slug in existing and not already:
            raise HTTPException(409, f"'{slug}' is already an Authentik application; "
                                     f"pick another slug")
        await conn.execute(
            """INSERT INTO custom_tiles
                   (slug, url, name, description, category, icon, icon_light,
                    visible_to, created_by)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
               ON CONFLICT (slug) DO UPDATE SET
                   url = EXCLUDED.url, name = EXCLUDED.name,
                   description = EXCLUDED.description, category = EXCLUDED.category,
                   icon = EXCLUDED.icon, icon_light = EXCLUDED.icon_light,
                   visible_to = EXCLUDED.visible_to, updated_at = now()""",
            (slug, url, name,
             str(body.get("description") or "").strip(),
             str(body.get("category") or "").strip(),
             str(body.get("icon") or "").strip(),
             str(body.get("icon_light") or "").strip(),
             json.dumps(visible_to), who),
        )
    return {"ok": True, "slug": slug}


@app.delete("/api/admin/custom-tiles/{slug}")
async def delete_custom(slug: str, _: str = Depends(require_admin)) -> dict[str, Any]:
    """Delete the tile AND its override.

    Leaving admin_overrides behind means a later tile that happens to reuse
    the slug silently inherits a deleted tile's name and icon.
    """
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute("DELETE FROM custom_tiles WHERE slug = %s", (slug,))
        await conn.execute("DELETE FROM admin_overrides WHERE slug = %s", (slug,))
    return {"ok": True}


@app.get("/api/admin/principals")
async def principals(request: Request, who: str = Depends(whoami)) -> dict[str, Any]:
    """Groups and users, for the audience picker on a custom tile.

    🔴 Read the schema comment on custom_tiles first. Choosing an audience here
    decides who is OFFERED a bookmark. It grants nothing and protects nothing.
    Anything that genuinely needs gating belongs in tools/pomerium/tiers.yaml,
    where the tile follows the access decision instead of being set beside it.

    Admin-only, because it lists every account in Authentik -- that is a
    directory, and a normal page load has no reason to hold one.
    """
    # Admins need it for a tile's audience; impersonators need it to choose a
    # subject. Same directory either way, so one gate covering both beats a
    # second endpoint returning the same rows.
    if not (await is_admin(request, who) or await may_impersonate(request, who)):
        raise HTTPException(
            403,
            f"listing groups and users needs '{ADMIN_GROUP}' or '{IMPERSONATE_GROUP}'")
    if not AUTHENTIK_TOKEN:
        raise HTTPException(503, "AUTHENTIK_TOKEN is not set; cannot list principals")
    headers = {"Authorization": f"Bearer {AUTHENTIK_TOKEN}"}
    async with httpx.AsyncClient(base_url=AUTHENTIK_URL, headers=headers, timeout=15) as client:
        g = await client.get("/api/v3/core/groups/",
                             params={"page_size": 200, "ordering": "name"})
        g.raise_for_status()
        u = await client.get("/api/v3/core/users/",
                             params={"page_size": 200, "ordering": "username",
                                     "is_active": "true"})
        u.raise_for_status()

    groups = [r["name"] for r in (g.json().get("results") or []) if r.get("name")]
    users = [
        {"email": (r.get("email") or "").lower(),
         "name": r.get("name") or r.get("username") or ""}
        # No email means nothing to match against: whoami() identifies people
        # by the email Pomerium puts in the header, so such an account could
        # never satisfy a user: entry and listing it would only mislead.
        for r in (u.json().get("results") or []) if r.get("email")
    ]
    # A CURATED list, when one has been saved. Authentik holds every account
    # and every group, most of which are noise in a "view as" picker --
    # service accounts, admin roles nothing is bound to. The site setting says
    # which are worth offering; absent, everything is offered, which is the
    # behaviour this started with and a sane default for a fresh install.
    #
    # `all_*` is always the full list, because the screen that EDITS the
    # curation needs to show what is available, not just what is already on.
    async with pool.connection() as conn:  # type: ignore[union-attr]
        row = await (await conn.execute(
            "SELECT value FROM site_settings WHERE key = %s", ("viewas_list",))).fetchone()
    picked = (row["value"] if row else None) or {}
    pg, pu = picked.get("groups"), picked.get("users")
    return {
        "groups": [g for g in groups if g in pg] if isinstance(pg, list) else groups,
        "users": [u for u in users if u["email"] in pu] if isinstance(pu, list) else users,
        "all_groups": groups,
        "all_users": users,
        "curated": isinstance(pg, list) or isinstance(pu, list),
    }


@app.get("/api/site")
async def get_site(_: str = Depends(whoami)) -> dict[str, Any]:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        rows = await (await conn.execute("SELECT key, value FROM site_settings")).fetchall()
        tpl = await default_template(conn)
    out = {r["key"]: r["value"] for r in rows}
    # ⚠️ Pre-template keys, moved to the default template; served from there
    # until the page reads them off /api/apps' `layout`.
    out["group_order"], out["group_hidden"] = tpl["group_order"], tpl["group_hidden"]
    return out


LAYOUT_SITE_KEYS = {"group_order": "group_order", "group_hidden": "group_hidden"}


@app.put("/api/site/{key}")
async def set_site(key: str, body: dict[str, Any], who: str = Depends(require_admin)) -> dict[str, Any]:
    if key in LAYOUT_SITE_KEYS:
        # ⚠️ Pre-template route: these belong to the default template now.
        try:
            groups = layouts.clean_groups(body.get("value"), key)
        except ValueError as exc:
            raise bad(exc) from None
        async with pool.connection() as conn:  # type: ignore[union-attr]
            tpl = (await default_template(conn))["id"]
            await conn.execute(f"UPDATE layouts SET {LAYOUT_SITE_KEYS[key]} = %s WHERE id = %s",
                               (json.dumps(groups), tpl))
            await touch(conn, tpl, who)
        return {"ok": True, "key": key}
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute(
            """INSERT INTO site_settings (key, value, updated_by) VALUES (%s, %s, %s)
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value,
                                               updated_by = EXCLUDED.updated_by,
                                               updated_at = now()""",
            (key, json.dumps(body.get("value")), who))
    return {"ok": True, "key": key}


# --- widgets (roadmap #34) ----------------------------------------------------
#
# Interface and permission model: widgets.py. Providers: providers.py.
#
# 🔴 ALWAYS THE REAL CALLER, NEVER AN IMPERSONATED SUBJECT. Impersonation shows
# whose TILES someone has; it must never become a way to read data from an app
# the caller cannot open. These routes take no as_user / as_group at all.

# Each user's reachable slugs, briefly cached: every widget refresh would
# otherwise be two Authentik calls. The cost is that a revoked application's
# widgets keep loading for up to this long -- the tile goes at once, the data
# within a minute. Failures are not cached (Cache.get re-raises).
ACCESS_TTL = 60
ACCESS = widgets.Cache()


async def reachable_slugs(who: str) -> set[str]:
    # authentik_apps is cached itself; a second cache here held a stale answer longer.
    return {a.get("slug") for a in await authentik_apps(who) if a.get("slug")}


async def viewer_groups(who: str) -> set[str]:
    """The viewer's Authentik groups, cached like their apps: for a widget
    read on their behalf (the combined week), which has no request headers."""
    async def make() -> tuple[dict[str, Any], int]:
        return {"groups": sorted(await user_groups(who))}, ACCESS_TTL
    got = await ACCESS.get("groups\x00" + who, make)
    return set(got["groups"])


async def resolve_source(ref: str, who: str) -> tuple[Any, dict[str, Any], int] | None:
    """widgets.SOURCES: another saved widget, as `who` may see it -- their own
    copy of that title first (a customized one), then the library's. None
    when there's no such widget or they may not see it."""
    ref = (ref or "").strip()
    if not ref:
        return None
    by_id = ref[1:].isdigit() and ref.startswith("#")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        rows = await (await conn.execute(
            "SELECT id, type, title, config, owner, audience FROM widget_defs"
            " WHERE (owner IS NULL OR owner = %s) AND " + ("id = %s" if by_id else "lower(title) = lower(%s)")
            + " ORDER BY (owner IS NULL), id", (who, int(ref[1:]) if by_id else ref))).fetchall()
    for r in rows:
        cls = widgets.REGISTRY.get(r["type"])
        if cls is None or cls.shape == "week":                 # no week inside a week
            continue
        if not may_see(cls, r, await reachable_slugs(who), await viewer_groups(who)):
            continue
        try:
            return cls, widgets.validate_config(cls, r["config"]), r["id"]
        except widgets.ConfigError:
            continue
    return None


widgets.SOURCES = resolve_source


@app.get("/api/widgets/types")
async def widget_types(request: Request, who: str = Depends(whoami)) -> dict[str, Any]:
    """The widget types this caller may add -- filtered, not merely flagged, so
    the list itself does not advertise apps someone cannot reach."""
    slugs = await reachable_slugs(who)
    admin = await is_admin(request, who)
    return {"types": [widgets.describe(cls) for cls in widgets.REGISTRY.values()
                      if widgets.visible(cls, slugs) and (admin or not cls.admin_only)]}


async def admin_only_gate(cls: Any, request: Request, who: str) -> None:
    if cls.admin_only and not await is_admin(request, who):
        raise HTTPException(403, f"only a nav administrator may set up a {cls.title or cls.type} widget")


@app.post("/api/widgets/preview")
async def widget_preview(body: dict[str, Any], request: Request,
                         who: str = Depends(whoami)) -> dict[str, Any]:
    """Data for an UNSAVED definition: {type, config}.

    The designer previews with this before saving, and until widgets are stored
    (step 3) it is the only data path. A provider failure is a 200 with `error`
    -- that is the tile's problem to show, not a failed request.
    """
    cls = widgets.REGISTRY.get(str(body.get("type", "")))
    if cls is None:
        raise HTTPException(404, f"no widget type {body.get('type')!r}")
    await admin_only_gate(cls, request, who)
    slugs = await reachable_slugs(who)
    if not widgets.visible(cls, slugs):
        raise HTTPException(403, widgets.forbidden(cls, {}))
    try:
        config = widgets.validate_config(cls, body.get("config"))
    except widgets.ConfigError as exc:
        raise HTTPException(400, str(exc)) from None
    if not widgets.allowed(cls, config, slugs):
        raise HTTPException(403, widgets.forbidden(cls, config))
    return await widgets.run(cls, config, who)


@app.post("/api/widgets/labels")
async def widget_labels(body: dict[str, Any], request: Request,
                        who: str = Depends(whoami)) -> dict[str, Any]:
    """Labels an UNSAVED definition's query returns, for the designer to offer
    as {{label}}. Same gate as preview. Uncached: it runs when someone asks."""
    cls = widgets.REGISTRY.get(str(body.get("type", "")))
    if cls is None:
        raise HTTPException(404, f"no widget type {body.get('type')!r}")
    await admin_only_gate(cls, request, who)
    slugs = await reachable_slugs(who)
    if not widgets.visible(cls, slugs):
        raise HTTPException(403, widgets.forbidden(cls, {}))
    try:
        config = widgets.validate_config(cls, body.get("config"))
    except widgets.ConfigError as exc:
        raise HTTPException(400, str(exc)) from None
    if not widgets.allowed(cls, config, slugs):
        raise HTTPException(403, widgets.forbidden(cls, config))
    try:
        return {"labels": await cls().labels(config, who)}
    except Exception as exc:  # noqa: BLE001 -- the designer shows it, like a preview error
        return {"labels": {}, "error": f"{type(exc).__name__}: {exc}"[:300]}


# --- saved widgets and their placements ----------------------------------------
#
# Reads are for everyone and filtered per viewer; writes are admin-only. A
# definition whose type is no longer registered (a provider removed in code)
# is kept and shown to admins as `missing`, so it can be deleted rather than
# vanishing with its placements still in the table.

def def_shape(cls: Any, config: dict[str, Any] | None) -> str:
    try:
        return cls.shape_for(config or {})
    except Exception:  # noqa: BLE001 -- a broken config still has the class's shape
        return cls.shape


def widget_row(r: dict[str, Any], admin: bool = False) -> dict[str, Any]:
    """The config goes to every viewer of the widget: it is the starting point
    for editing a placed widget in place, and says nothing preview would not
    -- a type the caller cannot see is never listed at all. The audience is
    an admin's business: group names are not every viewer's."""
    cls = widgets.REGISTRY.get(r["type"])
    out = {"id": r["id"], "type": r["type"], "title": r["title"], "config": r["config"],
           "shape": def_shape(cls, r["config"]) if cls else None, "missing": cls is None}
    if admin and r.get("owner") is None:
        out["audience"] = r.get("audience") or []
    return out


def may_see(cls: Any, r: dict[str, Any], slugs: set[str], groups: set[str]) -> bool:
    """A definition's data: the apps its config reads, or -- for a library
    widget only -- membership of the audience an admin gave it."""
    try:
        config = widgets.validate_config(cls, r["config"])
    except widgets.ConfigError:
        config = r["config"] or {}
    if widgets.allowed(cls, config, slugs):
        return True
    return r.get("owner") is None and widgets.in_audience(r.get("audience"), groups)


@app.get("/api/widgets")
async def list_widgets(request: Request, who: str = Depends(whoami),
                       layout: int | None = None) -> dict[str, Any]:
    """The library plus the caller's own definitions, and the placements of
    ONE layout (default: the default template), same as /api/apps."""
    admin = await is_admin(request, who)
    slugs = await reachable_slugs(who)
    groups = parse_groups(request.headers.get(GROUPS_HEADER, ""))
    async with pool.connection() as conn:  # type: ignore[union-attr]
        lay = await viewable_layout(conn, layout, who)
        defs = await (await conn.execute(
            "SELECT id, type, title, config, owner, audience FROM widget_defs "
            "WHERE owner IS NULL OR owner = %s ORDER BY title, id", (who,))).fetchall()
        places = await (await conn.execute(
            "SELECT id, def_id, category, ord, size, hidden, above_fold, x, y FROM widget_placements "
            "WHERE layout_id = %s ORDER BY category, ord, id", (lay["id"],))).fetchall()
    keep = []
    for r in defs:
        cls = widgets.REGISTRY.get(r["type"])
        if cls is None and not admin:
            continue
        if cls is not None and not may_see(cls, r, slugs, groups):
            # Not even listed: the definition's title alone can say what an
            # app holds ("Mom's audiobook queue").
            continue
        keep.append(widget_row(r, admin) | {"mine": r["owner"] is not None})
    ids = {d["id"] for d in keep}
    return {"defs": keep, "layout_id": lay["id"],
            "placements": [dict(p) for p in places if p["def_id"] in ids]}


async def stored_def(def_id: int, who: str | None = None) -> dict[str, Any]:
    """A definition the caller may use: the library's, or their own. Someone
    else's personal widget is a 404 -- not even its title is shared."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        r = await (await conn.execute(
            "SELECT id, type, title, config, owner, audience FROM widget_defs WHERE id = %s",
            (def_id,))).fetchone()
    if r is None or (r["owner"] is not None and r["owner"] != who):
        raise HTTPException(404, f"no widget {def_id}")
    return r


def acting_as(cls: Any, raw: Any) -> Any:
    """`as` on a widget's data or action: an upstream person id, for a
    provider whose upstream checks the viewer may act as them (acts_as);
    the combined week's is `<source def>:<person id>` (cls.parse_as)."""
    if raw in (None, ""):
        return None
    if not cls.acts_as:
        raise HTTPException(400, f"{cls.type} can't act as someone else")
    try:
        return cls.parse_as(raw)
    except (TypeError, ValueError):
        raise HTTPException(400, cls.as_hint) from None


@app.get("/api/widgets/{def_id}/data")
async def widget_data(def_id: int, request: Request, as_: str | None = Query(None, alias="as"),
                      who: str = Depends(whoami)) -> dict[str, Any]:
    r = await stored_def(def_id, who)
    cls = widgets.REGISTRY.get(r["type"])
    if cls is None:
        return {"type": r["type"], "shape": None,
                "error": f"widget type {r['type']!r} no longer exists"}
    groups = parse_groups(request.headers.get(GROUPS_HEADER, ""))
    if not may_see(cls, r, await reachable_slugs(who), groups):
        raise HTTPException(403, widgets.forbidden(cls, r["config"] or {}))
    try:
        config = widgets.validate_config(cls, r["config"])
    except widgets.ConfigError as exc:
        # A provider's schema changed under a saved definition. The tile says
        # so; a 400 would read as the PAGE asking for something wrong.
        return {"type": cls.type, "shape": def_shape(cls, r["config"]),
                "error": f"saved config is no longer valid: {exc}"}
    return await widgets.run(cls, config, who, as_=acting_as(cls, as_))


@app.post("/api/widgets/{def_id}/action")
async def widget_action(def_id: int, body: dict[str, Any], request: Request,
                        who: str = Depends(whoami)) -> dict[str, Any]:
    """Do something from a widget (a chore marked done, a swap approved), as
    the viewer. Same gate as reading it: if you can't see the widget, you
    can't act through it. The provider's upstream decides what the viewer is
    allowed to do; its refusal comes back as the error."""
    r = await stored_def(def_id, who)
    cls = widgets.REGISTRY.get(r["type"])
    if cls is None or not cls.actions:
        raise HTTPException(400, "this widget has no actions")
    groups = parse_groups(request.headers.get(GROUPS_HEADER, ""))
    if not may_see(cls, r, await reachable_slugs(who), groups):
        raise HTTPException(403, widgets.forbidden(cls, r["config"] or {}))
    action = str(body.get("action") or "")
    if action not in cls.actions:
        raise HTTPException(400, f"unknown action {action!r}")
    params = body.get("params") or {}
    if not isinstance(params, dict):
        raise HTTPException(400, "params must be an object")
    as_ = acting_as(cls, body.get("as"))
    if as_:
        print(f"impersonation: {who} acted as {r['type']} person {as_}: {action}", flush=True)
    try:
        config = widgets.validate_config(cls, r["config"])
        result = await (cls().act(config, who, action, params, as_=as_) if as_
                        else cls().act(config, who, action, params))
    except widgets.ConfigError as exc:
        raise HTTPException(400, f"saved config is no longer valid: {exc}") from None
    except widgets.ActionError as exc:
        raise HTTPException(exc.status, exc.message) from None
    widgets.CACHE.forget(cls, config)
    widgets.CACHE.forget_type("combined.week")     # it shows this widget's chores too
    return {"ok": True, "result": result}


async def checked_def(body: dict[str, Any], who: str,
                      request: Request) -> tuple[str, str, dict[str, Any]]:
    """Validate a definition the way preview does: the admin must be able to
    see the type, and the config must pass its schema."""
    cls = widgets.REGISTRY.get(str(body.get("type", "")))
    if cls is None:
        raise HTTPException(404, f"no widget type {body.get('type')!r}")
    await admin_only_gate(cls, request, who)
    slugs = await reachable_slugs(who)
    if not widgets.visible(cls, slugs):
        raise HTTPException(403, widgets.forbidden(cls, {}))
    title = str(body.get("title") or "").strip()
    if not title:
        raise HTTPException(422, "a widget needs a name")
    try:
        config = widgets.validate_config(cls, body.get("config"))
    except widgets.ConfigError as exc:
        raise HTTPException(400, str(exc)) from None
    if not widgets.allowed(cls, config, slugs):
        raise HTTPException(403, widgets.forbidden(cls, config))
    return cls.type, title, config


def checked_audience(body: dict[str, Any]) -> list[str]:
    """Who sees this library widget's data without its app (widgets.py). An
    admin's call, made per widget and visible in the designer."""
    try:
        return widgets.clean_audience(body.get("audience"))
    except widgets.ConfigError as exc:
        raise HTTPException(400, str(exc)) from None


# --- event history (providers.EVENT_LOG) -----------------------------------------

async def event_log(source: str, events: list[dict[str, Any]], today: str,
                    keep_from: str) -> tuple[list[dict[str, Any]], str | None]:
    """Remember what `source` lists now; forget what it no longer lists in the
    future (ticketmaster.gone_from_future) and what is older than keep_from.
    Returns the events kept from before today, and the earliest day kept."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            for e in events:
                await conn.execute(
                    "INSERT INTO event_log (source, day, title, data) VALUES (%s, %s, %s, %s) "
                    "ON CONFLICT (source, day, title) DO UPDATE SET data = EXCLUDED.data, seen_at = now()",
                    (source, e["date"], e["title"], Jsonb(e)))
            rows = await (await conn.execute(
                "SELECT day::text AS day, title FROM event_log WHERE source = %s AND day > %s",
                (source, today))).fetchall()
            for day, title in ticketmaster.gone_from_future([(r["day"], r["title"]) for r in rows], events, today):
                await conn.execute("DELETE FROM event_log WHERE source = %s AND day = %s AND title = %s",
                                   (source, day, title))
            await conn.execute("DELETE FROM event_log WHERE source = %s AND day < %s", (source, keep_from))
            past = await (await conn.execute(
                "SELECT data FROM event_log WHERE source = %s AND day < %s ORDER BY day, title",
                (source, today))).fetchall()
            first = await (await conn.execute(
                "SELECT min(day)::text AS d FROM event_log WHERE source = %s", (source,))).fetchone()
    return [r["data"] for r in past], first["d"] if first else None


# --- app connections: upstream URLs and keys (creds.py) -------------------------
#
# Admin-only. A key goes in and never comes out: GET says whether one is set
# and its last four characters. Changing a connection empties the widget cache,
# so the next refresh uses it rather than serving the old answer for a ttl.

async def load_connections() -> None:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        rows = await (await conn.execute(
            "SELECT slug, url, public_url, secret, hint, label, auth, custom "
            "FROM app_connections")).fetchall()
    creds.STORED.clear()
    creds.STORED.update({r["slug"]: dict(r) for r in rows
                         if r["slug"] in creds.APPS or r["custom"]})


def _login_key(slug: str) -> bool:
    """Is this connection's key an admin's "<login>:<password>"?"""
    return any(a.conn == slug and a.login for a in appaccounts.ADAPTERS.values())


def known_app(slug: str) -> str:
    if not creds.exists(slug):
        raise HTTPException(404, f"no connection {slug!r}")
    return slug


# --- Jobs (jobs.py): the household's scheduled work, by function ------------
def _jobs_catalog() -> dict[str, Any]:
    try:
        cat = jobs.load()
    except (OSError, ValueError) as exc:
        raise HTTPException(500, f"the jobs catalog cannot be read: {exc}")
    if cat is None:
        raise HTTPException(404, "Jobs are off on this server (NAV_JOBS_CATALOG unset)")
    return cat


@app.get("/api/admin/jobs")
async def list_jobs(_: str = Depends(require_admin)) -> dict[str, Any]:
    out = await jobs.status(_jobs_catalog())
    try:
        typ = await jobs.typical(pool, [j["id"] for j in out["jobs"] if j["kind"] == "cronjob"])
    except psycopg.Error:
        typ = {}
    for j in out["jobs"]:
        j["typical_seconds"] = typ.get(j["id"])
    return out


def _run_out(r: dict[str, Any]) -> dict[str, Any]:
    return {k: (v.isoformat() if hasattr(v, "isoformat") else v) for k, v in r.items() if k != "log_tail"}


@app.get("/api/admin/jobs/runs")
async def job_runs(job: str | None = None, limit: int = Query(200, ge=1, le=1000),
                   _: str = Depends(require_admin)) -> dict[str, Any]:
    """Recorded runs, newest first (one job's with ?job=)."""
    _jobs_catalog()
    async with pool.connection() as conn:
        cur = await conn.execute(
            """SELECT uid, job_id, namespace, name, started_at, finished_at, state, manual, started_by,
                      log_tail IS NOT NULL AND log_tail <> '' AS has_log
               FROM job_runs WHERE (%(job)s::text IS NULL OR job_id = %(job)s)
               ORDER BY started_at DESC NULLS LAST LIMIT %(limit)s""", {"job": job, "limit": limit})
        rows = await cur.fetchall()
    return {"runs": [_run_out(r) for r in rows]}


@app.get("/api/admin/jobs/runs/{uid}")
async def job_run(uid: str, _: str = Depends(require_admin)) -> dict[str, Any]:
    """One run with its log: live from the cluster while its pod exists, else
    the tail kept when it finished."""
    _jobs_catalog()
    async with pool.connection() as conn:
        cur = await conn.execute("SELECT * FROM job_runs WHERE uid = %s", (uid,))
        row = await cur.fetchone()
    if row is None:
        raise HTTPException(404, "no such run")
    out = _run_out(row)
    live = None
    if jobs.in_cluster():
        try:
            live = await jobs.logs(row["namespace"], row["name"])
        except Exception:
            live = None
    out["log"] = live if live is not None else row["log_tail"]
    out["log_source"] = "live" if live is not None else ("kept" if row["log_tail"] else "none")
    return out


@app.post("/api/admin/jobs/{job_id}/run")
async def run_job(job_id: str, request: Request, who: str = Depends(require_admin)) -> dict[str, Any]:
    """Start a run now. Optional body {"params": {"NAME": "value"}}: only names
    the catalog entry declares, each matching its pattern (jobs.check_params)."""
    cat = _jobs_catalog()
    raw = await request.body()
    try:
        body = json.loads(raw) if raw.strip() else {}
    except ValueError:
        raise HTTPException(400, "the body is not JSON")
    if not isinstance(body, dict):
        raise HTTPException(400, 'the body is an object: {"params": {...}}')
    try:
        return await jobs.run(cat, job_id, who, body.get("params"))
    except KeyError:
        raise HTTPException(404, f"no job {job_id}")
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except PermissionError as exc:
        raise HTTPException(403, str(exc))
    except (RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(502, str(exc) or type(exc).__name__)


@app.get("/api/admin/jobs/{job_id}/runs/by-name/{name}")
async def job_run_by_name(job_id: str, name: str, tail: int = Query(50, ge=1, le=400),
                          _: str = Depends(require_admin)) -> dict[str, Any]:
    """One run by the Job name Run now returned, for a caller to poll: state
    (pending | running | ok | failed, or gone) and the end of its log. Live
    from the cluster; once the Job is gone, the recorded row."""
    cat = _jobs_catalog()
    try:
        out = await jobs.run_status(cat, job_id, name, tail=tail) if jobs.in_cluster() else None
    except KeyError:
        raise HTTPException(404, f"no cronjob {job_id}")
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except PermissionError as exc:
        raise HTTPException(403, str(exc))
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"the cluster: {type(exc).__name__}")
    if out is not None:
        return out
    async with pool.connection() as conn:
        cur = await conn.execute("SELECT * FROM job_runs WHERE job_id = %s AND name = %s", (job_id, name))
        row = await cur.fetchone()
    if row is None:
        raise HTTPException(404, "no such run")
    got = _run_out(row)
    tail_text = "\n".join((row["log_tail"] or "").splitlines()[-tail:])
    return {"name": name, "job_id": job_id, "state": got["state"], "started_at": got["started_at"],
            "finished_at": got["finished_at"], "started_by": got["started_by"], "params": {},
            "log": tail_text or None, "log_source": "kept" if row["log_tail"] else "none"}


@app.post("/api/admin/jobs/schedule")
async def propose_job_schedules(body: dict[str, Any], who: str = Depends(require_admin)) -> dict[str, Any]:
    """Staged schedule / pause changes -> one PR on the GitOps repo (ArgoCD
    would undo an edit made in the cluster)."""
    cat = _jobs_catalog()
    if not access.enabled():
        raise HTTPException(409, "schedule changes need NAV_GITOPS_REPO / NAV_GITOPS_TOKEN")
    changes = body.get("changes")
    if not isinstance(changes, list) or not changes:
        raise HTTPException(400, "changes: a non-empty list")
    try:
        return {"pr": await jobs.propose(cat, changes, who)}
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"GitHub: {type(exc).__name__}")


@app.get("/api/admin/connections")
async def list_connections(_: str = Depends(require_admin)) -> dict[str, Any]:
    # An app read for its accounts says what its key must be (often: an admin's).
    notes = {a.conn: a.note for a in appaccounts.ADAPTERS.values() if a.note}
    logins = {a.conn: a.login for a in appaccounts.ADAPTERS.values() if a.login}

    # Which admin page shows it: Integrations (widgets read it), User
    # management (its accounts are read), or both -- one key either way.
    def uses(s: str) -> list[str]:
        out = [] if s in creds.ACCOUNTS_ONLY else ["widgets"]
        return out + (["accounts"] if s in notes else [])

    return {"can_store": creds.can_store(),
            "connections": [creds.describe(s) | {"uses": uses(s)} | ({"note": notes[s]} if s in notes else {})
                            | ({"login": logins[s]} if s in logins else {})
                            for s in creds.slugs()]}


@app.post("/api/admin/connections")
async def add_connection(body: dict[str, Any], who: str = Depends(require_admin)) -> dict[str, Any]:
    """A custom connection for remote widgets: {slug, label?, url, auth?, key?}."""
    try:
        slug = creds.clean_slug(body.get("slug"))
        url = creds.clean_url(body.get("url"), "url")
        if not url:
            raise creds.CredError("a custom connection needs a base URL")
        auth = creds.clean_auth(body.get("auth") or "bearer")
        label = str(body.get("label") or "").strip()[:60] or slug
        secret = hint = None
        if body.get("key"):
            k = creds.clean_key(body["key"])
            secret, hint = creds.seal(k), creds.hint(k)
    except creds.CredError as exc:
        raise HTTPException(422, str(exc)) from None
    if creds.exists(slug):
        raise HTTPException(409, f"connection {slug!r} already exists")
    if sum(1 for r in creds.STORED.values() if r.get("custom")) >= creds.CUSTOM_MAX:
        raise HTTPException(422, f"at most {creds.CUSTOM_MAX} custom connections")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute(
            "INSERT INTO app_connections (slug, url, secret, hint, label, auth, custom, updated_by) "
            "VALUES (%s, %s, %s, %s, %s, %s, true, %s)", (slug, url, secret, hint, label, auth, who))
    await load_connections()
    print(f"connection: {who} added {slug}", flush=True)
    return {"ok": True, "connection": creds.describe(slug)}


@app.delete("/api/admin/connections/{slug}")
async def delete_connection(slug: str, who: str = Depends(require_admin)) -> dict[str, Any]:
    """A custom connection goes; a built-in goes back to env vars and defaults."""
    known_app(slug)
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute("DELETE FROM app_connections WHERE slug = %s", (slug,))
    await load_connections()
    widgets.CACHE.entries.clear()
    print(f"connection: {who} removed {slug}", flush=True)
    return {"ok": True}


@app.put("/api/admin/connections/{slug}")
async def save_connection(slug: str, body: dict[str, Any],
                          who: str = Depends(require_admin)) -> dict[str, Any]:
    """{url?, public_url?, key?}: a field left out is unchanged; url or
    public_url "" goes back to the default; key "" removes the stored key."""
    known_app(slug)
    row = dict(creds.STORED.get(slug) or {})
    custom = slug not in creds.APPS
    try:
        for f in ("url", "public_url"):
            if f in body:
                row[f] = creds.clean_url(body[f], f)
        if custom and not row.get("url"):
            raise creds.CredError("a custom connection needs a base URL")
        if custom and "auth" in body:
            row["auth"] = creds.clean_auth(body["auth"])
        if custom and "label" in body:
            row["label"] = str(body["label"] or "").strip()[:60] or slug
        if "key" in body:
            if body["key"] in (None, ""):
                row["secret"], row["hint"] = None, None
            else:
                k = creds.clean_key(body["key"])
                row["secret"], row["hint"] = creds.seal(k), creds.hint(k, login=_login_key(slug))
    except creds.CredError as exc:
        raise HTTPException(422, str(exc)) from None
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute(
            "INSERT INTO app_connections (slug, url, public_url, secret, hint, label, auth, custom, "
            "updated_by) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT (slug) DO UPDATE SET "
            "url = EXCLUDED.url, public_url = EXCLUDED.public_url, secret = EXCLUDED.secret, "
            "hint = EXCLUDED.hint, label = EXCLUDED.label, auth = EXCLUDED.auth, "
            "updated_by = EXCLUDED.updated_by, updated_at = now()",
            (slug, row.get("url"), row.get("public_url"), row.get("secret"), row.get("hint"),
             row.get("label"), row.get("auth"), custom, who))
    await load_connections()
    widgets.CACHE.entries.clear()
    print(f"connection: {who} changed {slug} ({', '.join(sorted(body))})", flush=True)
    return {"ok": True, "connection": creds.describe(slug)}


@app.post("/api/admin/connections/{slug}/test")
async def test_connection(slug: str, body: dict[str, Any] | None = None,
                          _: str = Depends(require_admin)) -> dict[str, Any]:
    """One cheap authenticated call. {url?, key?} tests what is typed, before
    saving; a field left out is the saved value. The answer is a result, not
    a status code: a refused key is a 200 saying so."""
    known_app(slug)
    url, key, _pub = creds.resolve(slug)
    body = body or {}
    try:
        new_url = creds.clean_url(body.get("url"), "url") if body.get("url") else None
        new_key = creds.clean_key(body["key"]) if body.get("key") else None
    except creds.CredError as exc:
        return {"ok": False, "detail": str(exc)}
    if new_url and new_url.rstrip("/") != url and not new_key:
        # The saved key only ever goes where it was saved for.
        return {"ok": False, "detail": "testing a new address needs the key typed too"}
    url, key = (new_url or url).rstrip("/"), new_key or key
    if not url:
        return {"ok": False, "detail": "no address set"}
    if not key:
        return {"ok": False, "detail": "no key set"}
    saved = not new_url and not new_key       # a try of what is stored, worth remembering
    ad = next((a for a in appaccounts.ADAPTERS.values() if a.conn == slug), None)
    if ad is not None:
        # An app read for its accounts: the test is that read.
        got = await _read_app(ad, url, key)
        if saved:
            creds.note(slug, not got["error"], got["error"] or "")
        if got["error"]:
            return {"ok": False, "detail": got["error"]}
        return {"ok": True, "detail": f"connected to {url}: {len(got['accounts'])} account(s) listed"}
    try:
        async with httpx.AsyncClient(timeout=6) as client:
            test = creds.APPS[slug]["test"] if slug in creds.APPS else ""
            r = await client.get(url + test, headers=creds.headers(slug, key), params=creds.params(slug, key))
    except httpx.HTTPError as exc:
        out = {"ok": False, "detail": f"{type(exc).__name__}: cannot reach {url}"}
    else:
        out = ({"ok": False, "detail": f"HTTP {r.status_code}: the key was refused"} if r.status_code in (401, 403)
               else {"ok": False, "detail": f"HTTP {r.status_code} from {url}"} if r.status_code >= 400
               else {"ok": True, "detail": f"connected to {url}"})
    if saved:
        creds.note(slug, out["ok"], "" if out["ok"] else out["detail"])
    return out


@app.post("/api/admin/widgets")
async def create_widget(body: dict[str, Any], request: Request,
                        who: str = Depends(require_admin)) -> dict[str, Any]:
    wtype, title, config = await checked_def(body, who, request)
    audience = checked_audience(body)
    async with pool.connection() as conn:  # type: ignore[union-attr]
        r = await (await conn.execute(
            "INSERT INTO widget_defs (type, title, config, audience, updated_by) "
            "VALUES (%s, %s, %s, %s, %s) RETURNING id",
            (wtype, title, json.dumps(config), audience, who))).fetchone()
    return {"ok": True, "id": r["id"]}


@app.put("/api/admin/widgets/{def_id}")
async def update_widget(def_id: int, body: dict[str, Any], request: Request,
                        who: str = Depends(require_admin)) -> dict[str, Any]:
    await stored_def(def_id)       # the library's: a personal one is a 404 here
    wtype, title, config = await checked_def(body, who, request)
    audience = checked_audience(body)
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute(
            "UPDATE widget_defs SET type = %s, title = %s, config = %s, audience = %s, "
            "updated_by = %s, updated_at = now() WHERE id = %s",
            (wtype, title, json.dumps(config), audience, who, def_id))
    return {"ok": True, "id": def_id}


@app.delete("/api/admin/widgets/{def_id}")
async def delete_widget(def_id: int, _: str = Depends(require_admin)) -> dict[str, Any]:
    """A library widget, and so every placement of it -- in every template
    AND every dashboard that copied it."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute("DELETE FROM widget_defs WHERE id = %s AND owner IS NULL", (def_id,))
    return {"ok": True}


# --- personal widgets: the caller's own definitions ------------------------------
#
# The same validation as the library's (checked_def): a type the caller cannot
# see is refused, so a personal widget never shows more than preview already
# would. Placeable only on the owner's dashboards (add_placement refuses a
# template), and invisible to everyone else (stored_def).

PERSONAL_MAX = 50


async def own_def(conn: Any, def_id: int, who: str) -> None:
    r = await (await conn.execute(
        "SELECT owner FROM widget_defs WHERE id = %s", (def_id,))).fetchone()
    if r is None or r["owner"] != who:
        raise HTTPException(404, f"no widget {def_id} of yours")


async def personal_room(conn: Any, who: str) -> None:
    n = await (await conn.execute(
        "SELECT count(*) AS n FROM widget_defs WHERE owner = %s", (who,))).fetchone()
    if n["n"] >= PERSONAL_MAX:
        raise HTTPException(422, f"at most {PERSONAL_MAX} widgets of your own")


async def insert_personal(conn: Any, who: str, wtype: str, title: str,
                          config: dict[str, Any], forked_from: int | None = None) -> int:
    await personal_room(conn, who)
    r = await (await conn.execute(
        "INSERT INTO widget_defs (type, title, config, owner, updated_by, forked_from) "
        "VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
        (wtype, title, json.dumps(config), who, who, forked_from))).fetchone()
    return r["id"]


@app.post("/api/widgets")
async def create_personal(body: dict[str, Any], request: Request,
                          who: str = Depends(whoami)) -> dict[str, Any]:
    wtype, title, config = await checked_def(body, who, request)
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            did = await insert_personal(conn, who, wtype, title, config)
    return {"ok": True, "id": did}


@app.put("/api/layouts/{lid}/placements/{pid}/widget")
async def edit_placed_widget(lid: int, pid: int, body: dict[str, Any], request: Request,
                             who: str = Depends(whoami)) -> dict[str, Any]:
    """Edit ONE placed widget on your dashboard, `{title, config}` (the type is
    the placed widget's). Your own widget placed nowhere else is edited in
    place; a library widget, or yours placed elsewhere too, becomes a new
    widget of yours for this placement only -- group, order and size kept, and
    every other placement keeps what it showed."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            lay = await writable_layout(conn, request, who, lid)
            if lay["kind"] != "dashboard":
                raise HTTPException(422, "a template's widgets are edited in the library")
            row = await (await conn.execute(
                "SELECT p.def_id, d.type, d.owner, d.forked_from FROM widget_placements p "
                "JOIN widget_defs d ON d.id = p.def_id WHERE p.id = %s AND p.layout_id = %s",
                (pid, lid))).fetchone()
            if row is None or (row["owner"] is not None and row["owner"] != who):
                raise HTTPException(404, f"no placement {pid} in layout {lid}")
            wtype, title, config = await checked_def({**body, "type": row["type"]}, who, request)
            others = await (await conn.execute(
                "SELECT count(*) AS n FROM widget_placements WHERE def_id = %s AND id <> %s",
                (row["def_id"], pid))).fetchone()
            if row["owner"] == who and others["n"] == 0:
                did = row["def_id"]
                await conn.execute(
                    "UPDATE widget_defs SET title = %s, config = %s, updated_by = %s, "
                    "updated_at = now() WHERE id = %s", (title, json.dumps(config), who, did))
            else:
                # Remember the shared widget it came from (a copy of a copy: its origin).
                origin = row["def_id"] if row["owner"] is None else row["forked_from"]
                did = await insert_personal(conn, who, wtype, title, config, origin)
                await conn.execute("UPDATE widget_placements SET def_id = %s WHERE id = %s",
                                   (did, pid))
            await touch(conn, lid, who)
    return {"ok": True, "id": pid, "def_id": did, "copied": did != row["def_id"]}


@app.put("/api/widgets/{def_id}")
async def update_personal(def_id: int, body: dict[str, Any], request: Request,
                          who: str = Depends(whoami)) -> dict[str, Any]:
    wtype, title, config = await checked_def(body, who, request)
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await own_def(conn, def_id, who)
        await conn.execute(
            "UPDATE widget_defs SET type = %s, title = %s, config = %s, updated_by = %s, "
            "updated_at = now() WHERE id = %s AND owner = %s",
            (wtype, title, json.dumps(config), who, def_id, who))
    return {"ok": True, "id": def_id}


@app.delete("/api/widgets/{def_id}")
async def delete_personal(def_id: int, who: str = Depends(whoami)) -> dict[str, Any]:
    """And its placements, in every one of the owner's dashboards."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await own_def(conn, def_id, who)
        await conn.execute("DELETE FROM widget_defs WHERE id = %s AND owner = %s", (def_id, who))
    return {"ok": True}


# ⚠️ Pre-template placement routes (see save_override): the default template.

@app.post("/api/admin/widgets/{def_id}/placements")
async def place_widget(def_id: int, body: dict[str, Any],
                       who: str = Depends(require_admin)) -> dict[str, Any]:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            pid = await add_placement(conn, await default_template(conn), def_id, body, who)
    return {"ok": True, "id": pid}


@app.put("/api/admin/widget-placements/{pid}")
async def update_placement(pid: int, body: dict[str, Any],
                           _: str = Depends(require_admin)) -> dict[str, Any]:
    """Resize (`size`) or move to another group (`category`)."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await edit_placement(conn, None, pid, body)
    return {"ok": True, "id": pid}


@app.put("/api/admin/layout")
async def set_layout(body: dict[str, Any], who: str = Depends(require_admin)) -> dict[str, Any]:
    """One group's order in the default template; see /api/layouts/{id}/order."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            tpl = (await default_template(conn))["id"]
            await put_order(conn, tpl, str(body.get("category") or "").strip(), body.get("items"))
            await touch(conn, tpl, who)
    return {"ok": True, "count": len(body.get("items") or [])}


@app.delete("/api/admin/widget-placements/{pid}")
async def unplace_widget(pid: int, _: str = Depends(require_admin)) -> dict[str, Any]:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute("DELETE FROM widget_placements WHERE id = %s", (pid,))
    return {"ok": True}



# --- copies: duplicate a layout, or make a template from one --------------------

async def copy_whole(conn: Any, src: dict[str, Any], dst: int, who: str, to_template: bool,
                     widgets_mode: str = "leave") -> int:
    """Everything in `src` into the empty layout `dst`: grid, groups, styles,
    background, tiles and placements. Into a TEMPLATE, a tile keeps its layout
    fields only (what a tile is called is site-wide there), and a template
    holds library widgets only, so a personal widget placed in `src` goes
    across by `widgets_mode` (SAVE_WIDGETS):
      leave    the shared widget it was copied from, if known; else left out
      update   its changes written into that shared widget (everywhere it is
               used); one with no origin becomes a new shared widget
      new      a new shared widget, for this template
    Returns how many placements were left out."""
    await conn.execute(
        "UPDATE layouts SET mode = %s, free_groups = %s, free_cols = %s, style = %s, group_order = %s, "
        "group_hidden = %s, group_parents = %s, group_style = %s WHERE id = %s",
        (src.get("mode") or "packed", json.dumps(src.get("free_groups") or []),
         src.get("free_cols") or layouts.FREE_COLS, json.dumps(src.get("style") or {}),
         json.dumps(src["group_order"]), json.dumps(src["group_hidden"]),
         json.dumps(src.get("group_parents") or {}), json.dumps(src.get("group_style") or {}), dst))
    for slug, fields in (await tiles_of(conn, src["id"])).items():
        if to_template:
            fields = {k: v for k, v in fields.items() if k in layouts.LAYOUT_KEYS}
        await conn.execute("INSERT INTO layout_tiles (layout_id, slug, fields) VALUES (%s, %s, %s)",
                           (dst, slug, json.dumps(fields)))
    owner_ok = "AND d.owner IS NULL" if to_template else ""
    await conn.execute(
        "INSERT INTO widget_placements (layout_id, def_id, category, ord, size, hidden, above_fold, x, y, created_by) "
        "SELECT %s, p.def_id, p.category, p.ord, p.size, p.hidden, p.above_fold, p.x, p.y, %s "
        f"FROM widget_placements p JOIN widget_defs d ON d.id = p.def_id WHERE p.layout_id = %s {owner_ok}",
        (dst, who, src["id"]))
    if not to_template:
        return 0
    personal = await (await conn.execute(
        "SELECT p.*, d.type, d.title, d.config, d.forked_from, o.id AS origin FROM widget_placements p "
        "JOIN widget_defs d ON d.id = p.def_id LEFT JOIN widget_defs o ON o.id = d.forked_from AND o.owner IS NULL "
        "WHERE p.layout_id = %s AND d.owner IS NOT NULL ORDER BY p.id", (src["id"],))).fetchall()
    skipped = 0
    for p in personal:
        if widgets_mode == "leave":
            target = p["origin"]
        elif widgets_mode == "update" and p["origin"]:
            target = p["origin"]
            await conn.execute(
                "UPDATE widget_defs SET title = %s, config = %s, updated_by = %s, updated_at = now() WHERE id = %s",
                (p["title"], json.dumps(p["config"]), who, target))
        else:
            r = await (await conn.execute(
                "INSERT INTO widget_defs (type, title, config, updated_by) VALUES (%s, %s, %s, %s) RETURNING id",
                (p["type"], p["title"], json.dumps(p["config"]), who))).fetchone()
            target = r["id"]
        if target is None:
            skipped += 1
            continue
        await conn.execute(
            "INSERT INTO widget_placements (layout_id, def_id, category, ord, size, hidden, above_fold, x, y, created_by) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (dst, target, p["category"], p["ord"], p["size"], p["hidden"], p["above_fold"], p["x"], p["y"], who))
    return skipped


SAVE_WIDGETS = ("leave", "update", "new")


async def free_name(conn: Any, kind: str, owner: str | None, want: str) -> str:
    """`want`, or "want (2)", "want (3)"... -- the first not taken."""
    base = want[: layouts.NAME_MAX - 5]
    for i in range(1, 100):
        name = base if i == 1 else f"{base} ({i})"
        taken = await (await conn.execute(
            "SELECT 1 FROM layouts WHERE COALESCE(owner, '') = %s AND lower(name) = lower(%s)",
            (owner or "", name))).fetchone()
        if not taken:
            return name
    raise HTTPException(409, "pick another name")


@app.post("/api/layouts/{lid}/duplicate")
async def duplicate_layout(lid: int, body: dict[str, Any], request: Request,
                           who: str = Depends(whoami)) -> dict[str, Any]:
    """{name?}: a copy of the same kind -- a template (admins) or one of your
    dashboards. Default name: "<name> (copy)"."""
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            src = await viewable_layout(conn, lid, who)
            kind = src["kind"]
            if kind == "template" and not await is_admin(request, who):
                raise HTTPException(403, f"templates are copied by administrators of nav ('{ADMIN_GROUP}')")
            if kind == "dashboard" and src["owner"] != who:
                raise HTTPException(404, f"no layout {lid}")
            owner = who if kind == "dashboard" else None
            try:
                want = layouts.clean_name(body.get("name") or f"{src['name']} (copy)")
            except ValueError as exc:
                raise bad(exc) from None
            name = await free_name(conn, kind, owner, want)
            row = await (await conn.execute(
                "INSERT INTO layouts (kind, owner, name, template_id, mode, updated_by) "
                "VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
                (kind, owner, name, src["template_id"], src.get("mode") or "packed", who))).fetchone()
            await copy_whole(conn, src, row["id"], who, kind == "template")
    return {"ok": True, "id": row["id"], "name": name}


@app.post("/api/layouts/{lid}/to-template")
async def layout_to_template(lid: int, body: dict[str, Any], request: Request,
                             who: str = Depends(require_admin)) -> dict[str, Any]:
    """{name?, target?, widgets?}: save a layout the admin can see (their own
    dashboard, or another template) to a template -- a NEW one by `name`, or
    over the template `target` (same kind of layout: free or packed), which
    keeps its id, its default-ness and the dashboards made from it (they keep
    what they have), and takes `name` if given. `widgets`: what becomes of
    personal widgets on it (copy_whole: leave | update | new)."""
    mode = body.get("widgets") or "leave"
    if mode not in SAVE_WIDGETS:
        raise HTTPException(422, f"widgets is one of {list(SAVE_WIDGETS)}")
    target = body.get("target")
    if target is not None and (not isinstance(target, int) or isinstance(target, bool)):
        raise HTTPException(422, "target is a template's id")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            src = await viewable_layout(conn, lid, who)
            try:
                want = layouts.clean_name(body.get("name") or src["name"])
            except ValueError as exc:
                raise bad(exc) from None
            if target is None:
                name = await free_name(conn, "template", None, want)
                row = await (await conn.execute(
                    "INSERT INTO layouts (kind, owner, name, mode, updated_by) VALUES ('template', NULL, %s, %s, %s) "
                    "RETURNING id", (name, src.get("mode") or "packed", who))).fetchone()
                dst = row["id"]
            else:
                if target == lid:
                    raise HTTPException(422, "a template can't be saved over itself")
                old = await (await conn.execute(
                    "SELECT id, name, mode FROM layouts WHERE id = %s AND kind = 'template' FOR UPDATE",
                    (target,))).fetchone()
                if old is None:
                    raise HTTPException(404, f"no template {target}")
                if (old["mode"] or "packed") != (src.get("mode") or "packed"):
                    raise HTTPException(422, f"“{old['name']}” is a {old['mode'] or 'packed'} layout and this one is "
                                             f"{src.get('mode') or 'packed'}: save over one of the same kind")
                name = old["name"]
                if body.get("name") and want != old["name"]:
                    name = await free_name(conn, "template", None, want)
                await conn.execute("DELETE FROM widget_placements WHERE layout_id = %s", (target,))
                await conn.execute("DELETE FROM layout_tiles WHERE layout_id = %s", (target,))
                await conn.execute("UPDATE layouts SET name = %s, updated_by = %s, updated_at = now() WHERE id = %s",
                                   (name, who, target))
                dst = target
            skipped = await copy_whole(conn, src, dst, who, True, mode)
    return {"ok": True, "id": dst, "name": name, "skipped_widgets": skipped, "replaced": target is not None}


@app.put("/api/layouts/{lid}/grid")
async def set_layout_grid(lid: int, body: dict[str, Any], request: Request,
                          who: str = Depends(whoami)) -> dict[str, Any]:
    """{cols, tiles?: {slug: {x, y, size}}, placements?: {id: {x, y, size}}, free_groups?}:
    a free layout's column count, with everything already on it moved and
    resized to keep its place (the page works out the new cells). One
    transaction: a half-rescaled page would overlap itself."""
    cols = body.get("cols")
    if cols not in layouts.FREE_COLS_CHOICES or isinstance(cols, bool):
        raise HTTPException(422, f"cols must be one of {list(layouts.FREE_COLS_CHOICES)}")
    try:
        groups = layouts.clean_free_groups(body["free_groups"], cols) if "free_groups" in body else None
        tiles = {}
        for slug, v in (body.get("tiles") or {}).items():
            x = layouts.clean_cell(v.get("x"), "x", cols)
            y = layouts.clean_cell(v.get("y"), "y", layouts.FREE_ROWS_MAX)
            size = v.get("size")
            if size is not None and not (size in widgets.TILE_SIZES or widgets.custom_ok(size)):
                raise ValueError(f"{slug}: size must be a named size or COLSxROWS")
            tiles[slug] = {"x": x, "y": y, "size": size}
        places = {}
        for pid, v in (body.get("placements") or {}).items():
            x = layouts.clean_cell(v.get("x"), "x", cols)
            y = layouts.clean_cell(v.get("y"), "y", layouts.FREE_ROWS_MAX)
            size = v.get("size")
            if size is not None and not widgets.custom_ok(size) and not isinstance(size, str):
                raise ValueError(f"placement {pid}: bad size")
            places[int(pid)] = {"x": x, "y": y, "size": size}
    except (ValueError, AttributeError, TypeError) as exc:
        raise bad(ValueError(str(exc))) from None
    async with pool.connection() as conn:  # type: ignore[union-attr]
        async with conn.transaction():
            row = await writable_layout(conn, request, who, lid)
            if row.get("mode") != "free":
                raise HTTPException(422, "only a free layout has a grid to resize")
            await conn.execute("UPDATE layouts SET free_cols = %s WHERE id = %s", (cols, lid))
            if groups is not None:
                await conn.execute("UPDATE layouts SET free_groups = %s WHERE id = %s", (json.dumps(groups), lid))
            for slug, v in tiles.items():
                patch = {"x": v["x"], "y": v["y"]} | ({"size": v["size"]} if v["size"] else {})
                await conn.execute(
                    "UPDATE layout_tiles SET fields = fields || %s::jsonb WHERE layout_id = %s AND slug = %s",
                    (json.dumps(patch), lid, slug))
            for pid, v in places.items():
                await conn.execute(
                    "UPDATE widget_placements SET x = %s, y = %s, size = COALESCE(%s, size) WHERE id = %s AND layout_id = %s",
                    (v["x"], v["y"], v["size"], pid, lid))
            await touch(conn, lid, who)
    return {"ok": True, "cols": cols}


# --- access: group membership, staged as a Terraform PR (access.py) --------------

# Changing who reaches what is a bigger power than editing the dashboard, so it
# has its own group; by default the same as nav admin.
ACCESS_GROUPS = {g.strip().lower() for g in os.environ.get("NAV_ACCESS_GROUP", "").split(",") if g.strip()} \
    or ADMIN_GROUPS


async def require_access_admin(request: Request, who: str = Depends(whoami)) -> str:
    if who in ADMINS or ACCESS_GROUPS & parse_groups(request.headers.get(GROUPS_HEADER, "")):
        return who
    raise HTTPException(403, f"managing access needs membership of '{' or '.join(sorted(ACCESS_GROUPS))}'")


def _shown(a: dict[str, Any]) -> bool:
    """An application a person would see as a tile (the same rule as /api/apps)."""
    return not a.get("meta_hide") and launchable(a.get("launch_url") or a.get("meta_launch_url"))


# The Access panel's reads (Authentik, and each app's accounts) are reused for
# ten minutes: who has what changes rarely, the per-person checks are the slow
# part (~1.5 s each), and the page shows how old they are. ?fresh=1 (the
# panel's Refresh, and after opening a PR) reads again. NOT ACCESS_TTL above:
# that one bounds how long a revoked app's widgets keep loading.
PANEL_TTL = 600
_AK_CACHE: dict[str, Any] = {"at": 0.0, "data": None}


async def _authentik_access(fresh: bool = False) -> dict[str, Any]:
    """Users, groups, applications and their bindings: one round of reads, in parallel."""
    if not fresh and _AK_CACHE["data"] is not None and time.monotonic() - _AK_CACHE["at"] < PANEL_TTL:
        return _AK_CACHE["data"]
    if not AUTHENTIK_TOKEN:
        raise HTTPException(503, "AUTHENTIK_TOKEN is not set")
    headers = {"Authorization": f"Bearer {AUTHENTIK_TOKEN}"}
    async with httpx.AsyncClient(base_url=AUTHENTIK_URL, headers=headers, timeout=20) as client:
        u, a, b = await asyncio.gather(
            client.get("/api/v3/core/users/", params={"page_size": 200, "is_active": "true"}),
            client.get("/api/v3/core/applications/", params={"page_size": 200, "superuser_full_list": "true"}),
            client.get("/api/v3/policies/bindings/", params={"page_size": 500}))
        for r in (u, a, b):
            r.raise_for_status()
        users = [x for x in u.json().get("results") or [] if "service" not in str(x.get("type", ""))]
        apps = a.json().get("results") or []

        # What each person reaches today, from Authentik itself (direct bindings included).
        async def reach_of(pk: int) -> tuple[int, list[str]]:
            r = await client.get("/api/v3/core/applications/", params={"for_user": pk, "page_size": 200})
            r.raise_for_status()
            return pk, sorted(y["slug"] for y in r.json().get("results") or [] if _shown(y))

        reach = dict(await asyncio.gather(*(reach_of(x["pk"]) for x in users)))
    uuids = {x.get("pk") for x in apps}
    by_target: dict[str, list[dict[str, Any]]] = {}
    for x in b.json().get("results") or []:
        if x.get("target") in uuids:
            by_target.setdefault(x["target"], []).append(x)
    data = {"users": users, "apps": [x for x in apps if _shown(x)], "by_target": by_target, "reach": reach}
    _AK_CACHE.update(at=time.monotonic(), data=data, wall=time.time())
    return data


def _group_apps(ak: dict[str, Any], gs: set[str]) -> tuple[set[str], set[str]]:
    """(apps a member of exactly these groups reaches, apps that can't be judged)."""
    yes, unknown = set(), set()
    for app_ in ak["apps"]:
        v = group_can_see(ak["by_target"].get(app_.get("pk"), []), list(gs), app_.get("policy_engine_mode") or "any")
        if v is None:
            unknown.add(app_["slug"])
        elif v:
            yes.add(app_["slug"])
    return yes, unknown


async def _pending() -> list[dict[str, Any]]:
    async with pool.connection() as conn:
        cur = await conn.execute(
            "SELECT id, user_pk AS pk, user_name AS name, group_name AS \"group\", action, by_whom, at"
            " FROM access_changes ORDER BY at, id")
        return await cur.fetchall()


async def _pending_emails() -> list[dict[str, Any]]:
    async with pool.connection() as conn:
        cur = await conn.execute("SELECT email, user_pk AS pk, user_name AS name, by_whom, at"
                                 " FROM access_emails ORDER BY at, email")
        return await cur.fetchall()


def _iso(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{k: v for k, v in c.items() if k != "at"} | {"at": c["at"].isoformat()} for c in rows]


def _access_view(tf: dict[str, str], ak: dict[str, Any], pending: list[dict[str, Any]]) -> dict[str, Any]:
    tfg = access.groups(tf)
    groups_out = [{"name": n, "managed": g["members"] is not None, "path": g["path"]} for n, g in sorted(tfg.items())]
    names = {x["slug"]: x.get("name") or x["slug"] for x in ak["apps"]}
    users_out = []
    for u in ak["users"]:
        pk = u["pk"]
        live = {g.get("name") for g in (u.get("groups_obj") or []) if g.get("name")}
        # On main: Terraform's lists for managed groups, Authentik's for the rest.
        main = {n for n, g in tfg.items() if g["members"] is not None and pk in g["members"]} | \
               {n for n in live if n not in tfg or tfg[n]["members"] is None}
        after = set(main)
        for c in pending:
            if c["pk"] == pk:
                (after.add if c["action"] == "add" else after.discard)(c["group"])
        before_apps, unk1 = _group_apps(ak, main)
        after_apps, unk2 = _group_apps(ak, after)
        users_out.append({
            "pk": pk, "username": u.get("username"), "name": u.get("name") or u.get("username"),
            "email": u.get("email"),
            "groups": sorted(main), "live": sorted(live),
            "drift": sorted((main ^ live) & {n for n, g in tfg.items() if g["members"] is not None}),
            "apps": [{"slug": s, "name": names.get(s, s)} for s in ak["reach"].get(pk, [])],
            "gains": sorted(names.get(s, s) for s in after_apps - before_apps),
            "losses": sorted(names.get(s, s) for s in before_apps - after_apps),
            "unknown": sorted(names.get(s, s) for s in (unk1 | unk2)),
        })
    return {"enabled": True, "repo": access.REPO, "base": access.BASE, "groups": groups_out,
            "users": sorted(users_out, key=lambda x: (x["name"] or "").lower()),
            "pending": [{k: v for k, v in c.items() if k != "at"} | {"at": c["at"].isoformat()} for c in pending]}


@app.get("/api/admin/access")
async def get_access(_: str = Depends(require_access_admin), fresh: bool = False) -> dict[str, Any]:
    if not access.enabled():
        return {"enabled": False}
    tf, ak = await asyncio.gather(access.read_tf(), _authentik_access(fresh))
    view = _access_view(tf, ak, await _pending())
    view["pending_emails"] = _iso(await _pending_emails())
    view["add_person"] = {"groups": [g for g in people.DEFAULT_GROUPS if any(
        x["name"] == g and x["managed"] for x in view["groups"])],
        "home_domain": people.HOME_DOMAIN or None, "outside_access": access.cf_enabled(),
        "outside_file": access.CF_FILE or None}
    async with pool.connection() as conn:
        cur = await conn.execute("SELECT url, by_whom, at FROM access_prs ORDER BY at DESC LIMIT 1")
        last = await cur.fetchone()
    view["last_pr"] = last and {"url": last["url"], "by": last["by_whom"], "at": last["at"].isoformat()}
    view["as_of"] = _AK_CACHE.get("wall") or time.time()
    return view


# --- app accounts: who has an account in each app (appaccounts.py) --------------

_APPS_CACHE: dict[str, Any] = {"at": 0.0, "data": None}


async def _read_app(ad: Any, url: str, key: str) -> dict[str, Any]:
    """One app's accounts, or why not -- never raises."""
    if not url:
        return {"accounts": [], "error": f"no address -- set it in Connections → {ad.label}"}
    if not key:
        return {"accounts": [], "error": f"no key -- add one in Connections → {ad.label}"}
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            return {"accounts": await ad.fetch(client, url, key), "error": None}
    except httpx.HTTPStatusError as exc:
        code = exc.response.status_code
        why = "the key was refused (does it belong to an admin?)" if code in (401, 403) else f"HTTP {code}"
        if code == 400 and "Bad Request (400)" in exc.response.text:
            # Django's answer to a Host it doesn't list, before the key is read.
            why = "HTTP 400: the app refused the address nav uses (a Django app's ALLOWED_HOSTS), not the key"
        return {"accounts": [], "error": why}
    except httpx.HTTPError as exc:
        return {"accounts": [], "error": f"{type(exc).__name__}: cannot reach {url}"}
    except (ValueError, KeyError, TypeError) as exc:
        return {"accounts": [], "error": f"unexpected reply ({type(exc).__name__}: {exc})"[:200]}


async def _read_apps(fresh: bool) -> dict[str, dict[str, Any]]:
    if not fresh and _APPS_CACHE["data"] is not None and time.monotonic() - _APPS_CACHE["at"] < PANEL_TTL:
        return _APPS_CACHE["data"]

    async def one(ad: Any) -> tuple[str, dict[str, Any]]:
        url, key, _ = creds.resolve(ad.conn)
        got = await _read_app(ad, url, key)
        if url and key:              # a missing key isn't a failed try
            creds.note(ad.conn, not got["error"], got["error"] or "")
        return ad.key, got

    data = dict(await asyncio.gather(*(one(a) for a in appaccounts.ADAPTERS.values())))
    _APPS_CACHE.update(at=time.monotonic(), data=data, wall=time.time())
    return data


@app.get("/api/admin/access/apps")
async def get_app_accounts(who: str = Depends(require_access_admin), fresh: bool = False) -> dict[str, Any]:
    """Each app's own accounts, lined up against the people in Authentik.
    Read-only; reused for a minute (?fresh=1 reads again)."""
    ak, got = await asyncio.gather(_authentik_access(fresh), _read_apps(fresh))
    links: dict[str, dict[str, int]] = {}
    only: dict[str, dict[str, dict[str, Any]]] = {}
    async with pool.connection() as conn:  # type: ignore[union-attr]
        for r in await (await conn.execute("SELECT app, account, person_pk FROM account_links")).fetchall():
            links.setdefault(r["app"], {})[r["account"]] = r["person_pk"]
        for r in await (await conn.execute("SELECT app, account, note, by_whom, at FROM app_only_accounts")).fetchall():
            only.setdefault(r["app"], {})[r["account"]] = r
    m = appaccounts.match(ak["users"], {k: v["accounts"] for k, v in got.items() if not v["error"]},
                          ak["reach"], links=links)
    # App-only accounts (made by nav for someone outside Authentik) aren't strays:
    # out of the orphans, into their own list -- with any that the app no longer has.
    app_only: dict[str, list[dict[str, Any]]] = {}
    for app_key, rows in only.items():
        listed = {appaccounts.acct_key(a): a for a in (got.get(app_key) or {}).get("accounts") or []}
        app_only[app_key] = [{"account": k, "note": r["note"], "by": r["by_whom"], "at": r["at"].isoformat(),
                              "gone": k not in listed and not (got.get(app_key) or {}).get("error"),
                              **({kk: listed[k].get(kk) for kk in ("login", "disabled", "last_seen")} if k in listed else {})}
                             for k, r in sorted(rows.items())]
        if app_key in m["orphans"]:
            m["orphans"][app_key] = [o for o in m["orphans"][app_key] if o["key"] not in rows]
    print(f"access: {who} read app accounts", flush=True)
    return {
        "apps": [{"key": a.key, "label": a.label, "conn": a.conn, "apps": list(a.apps), "provision": a.provision,
                  "signin": appaccounts.signin_of(a.key, os.environ.get("NAV_APP_SIGNIN", "")),
                  "create": appaccounts.creatable(a.key),
                  "admin": _admin_how(a.key),
                  "password": a.key in appaccounts.PASSWORDS,
                  "error": got[a.key]["error"], "count": len(got[a.key]["accounts"])}
                 for a in appaccounts.ADAPTERS.values()],
        "people": sorted(({"pk": u["pk"], "name": u.get("name") or u.get("username"), "email": u.get("email"),
                           "username": u.get("username"),
                           "cells": m["people"].get(u["pk"], {})} for u in ak["users"]),
                         key=lambda x: (x["name"] or "").lower()),
        "orphans": {k: v for k, v in m["orphans"].items() if v},
        "app_only": app_only,
        "jellyfin_only": True,
        "as_of": min(_AK_CACHE.get("wall") or time.time(), _APPS_CACHE.get("wall") or time.time()),
    }


def _admin_how(key: str) -> dict[str, Any] | None:
    """How admin is changed in an app: {how: "group", group, also} when its sign-in
    sets it from an Authentik group (NAV_APP_ADMIN_GROUP), {how: "app"} when nav
    can set it there, None when neither."""
    groups = appaccounts.admin_groups(os.environ.get("NAV_APP_ADMIN_GROUP", ""))
    if key in groups:
        g = groups[key]
        also = [appaccounts.ADAPTERS[k].label for k, v in groups.items() if v == g and k != key]
        return {"how": "group", "group": g, "also": also + (["nav"] if g.lower() in ADMIN_GROUPS else [])}
    if key not in appaccounts.ROLES:
        return None
    notes = {k: n for k, n in (("grant", appaccounts.role_note(key, True)), ("revoke", appaccounts.role_note(key, False))) if n}
    return {"how": "app"} | notes


async def _set_admin(client: Any, app_key: str, url: str, key: str, find: Callable[[dict[str, Any]], bool],
                     admin: bool) -> str:
    """Grant or revoke admin on the one account `find` picks, read fresh from the app.
    Raises ValueError with the reason nav won't (or can't)."""
    ad = appaccounts.ADAPTERS[app_key]
    accounts = await ad.fetch(client, url, key)
    acc = next((a for a in accounts if find(a)), None)
    if acc is None:
        raise ValueError(f"{ad.label} doesn't list that account (any more)")
    if (acc["role"] == "admin") == admin:
        return "already " + ("admin" if admin else "not admin")
    if not admin and appaccounts.is_last_admin(accounts, acc):
        raise ValueError(f"that is {ad.label}'s only admin")
    await appaccounts.ROLES[app_key](client, url, key, acc, admin)
    return "made admin" if admin else "admin removed"


def _http_why(exc: Exception, url: str) -> str:
    if isinstance(exc, httpx.HTTPStatusError):
        code = exc.response.status_code
        return ("the app refused: the key can't change roles (it needs an admin's, with write rights)"
                if code in (401, 403) else f"HTTP {code}: {exc.response.text[:160]}")
    if isinstance(exc, httpx.HTTPError):
        return f"{type(exc).__name__}: cannot reach {url}"
    return str(exc)[:200]


@app.post("/api/admin/access/apps/admins")
async def set_app_admins(body: dict[str, Any], who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """{changes: [{app, account, admin}]}: the Admins page's Apply. Each app is read
    once; grants go before removals, so a swap never trips the last-admin guard.
    Every change answers for itself: {results: [{app, account, admin, ok, detail}]}."""
    raw = body.get("changes")
    if not isinstance(raw, list) or not raw:
        raise HTTPException(422, "changes: [{app, account, admin}] is required")
    by_app: dict[str, list[dict[str, Any]]] = {}
    results: list[dict[str, Any]] = []
    for c in raw:
        app_key = str((c or {}).get("app") or "")
        account = str((c or {}).get("account") or "").strip().lower()
        admin = (c or {}).get("admin")
        one = {"app": app_key, "account": account, "admin": admin}
        how = _admin_how(app_key) if app_key in appaccounts.ADAPTERS else None
        if not account or not isinstance(admin, bool):
            results.append(one | {"ok": False, "detail": "app, account and admin (true/false) are required"})
        elif not how or how["how"] != "app":
            results.append(one | {"ok": False, "detail": "nav can't change admin in this app"
                                  + (f" (it comes from the group {how['group']})" if how else "")})
        else:
            by_app.setdefault(app_key, []).append(one)
    async with httpx.AsyncClient(timeout=20) as client:
        for app_key, changes in by_app.items():
            ad = appaccounts.ADAPTERS[app_key]
            url, key, _ = creds.resolve(ad.conn)
            if not url or not key:
                results += [c | {"ok": False, "detail": f"no address or key -- set it in User management → {ad.label}"}
                            for c in changes]
                continue
            try:
                accounts = await ad.fetch(client, url, key)
            except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
                results += [c | {"ok": False, "detail": f"couldn't read {ad.label}: {_http_why(exc, url)}"} for c in changes]
                continue
            for c in sorted(changes, key=lambda c: not c["admin"]):          # grants first
                acc = next((a for a in accounts if appaccounts.acct_key(a) == c["account"]), None)
                try:
                    if acc is None:
                        raise ValueError(f"{ad.label} doesn't list that account (any more)")
                    if (acc["role"] == "admin") == c["admin"]:
                        results.append(c | {"ok": True, "detail": "already " + ("admin" if c["admin"] else "not admin")})
                        continue
                    if not c["admin"] and appaccounts.is_last_admin(accounts, acc):
                        raise ValueError(f"that is {ad.label}'s only admin")
                    await appaccounts.ROLES[app_key](client, url, key, acc, c["admin"])
                    acc["role"] = "admin" if c["admin"] else "user"
                    results.append(c | {"ok": True, "detail": "made admin" if c["admin"] else "admin removed"})
                except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
                    results.append(c | {"ok": False, "detail": _http_why(exc, url)})
    _APPS_CACHE["data"] = None
    print(f"access: {who} applied admin changes: "
          + ", ".join(f"{r['app']} {'grant' if r['admin'] else 'revoke'} {'ok' if r['ok'] else 'failed'}" for r in results),
          flush=True)
    return {"results": results}


def _jellyfin_conn() -> tuple[str, str]:
    url, key, _ = creds.resolve(appaccounts.ADAPTERS["jellyfin"].conn)
    if not url or not key:
        raise HTTPException(409, "no address or key -- set it in User management → Jellyfin")
    return url, key


@app.get("/api/admin/access/apps/jellyfin-only/libraries")
async def jellyfin_only_libraries(who: str = Depends(require_access_admin)) -> dict[str, Any]:
    url, key = _jellyfin_conn()
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            return {"libraries": await appaccounts.jellyfin_libraries(client, url, key)}
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(502, f"Jellyfin: {_http_why(exc, url)}") from None


@app.post("/api/admin/access/apps/jellyfin-only")
async def make_jellyfin_only(body: dict[str, Any], who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """{username, password, note, libraries: [folder id] | null}: a Jellyfin account for
    someone with no Authentik user -- Jellyfin's own sign-in, from outside the house
    too. A regular user with the deployment's user rule (lockout, remote ok)."""
    name, pw = str(body.get("username") or "").strip(), str(body.get("password") or "")
    note = str(body.get("note") or "").strip()[:120]
    libs = body.get("libraries")
    if not appaccounts.JF_NAME.match(name):
        raise HTTPException(422, "the username is 2-32 letters, digits, '.', '_' or '-' (starting with a letter or digit)")
    if len(pw) < appaccounts.MIN_PASSWORD:
        raise HTTPException(422, f"the password needs at least {appaccounts.MIN_PASSWORD} characters")
    if libs is not None and (not isinstance(libs, list) or not libs or not all(isinstance(x, str) for x in libs)):
        raise HTTPException(422, "libraries is a list of library ids, or null for every library")
    url, key = _jellyfin_conn()
    try:
        async with httpx.AsyncClient(timeout=20) as client:
            have = await appaccounts.ADAPTERS["jellyfin"].fetch(client, url, key)
            if any((a.get("login") or "").lower() == name.lower() for a in have):
                raise HTTPException(409, f"Jellyfin already has {name}")
            await appaccounts.make_jellyfin_only(client, url, key, name, pw, libs)
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"Jellyfin: {_http_why(exc, url)}") from None
    except (ValueError, KeyError, TypeError) as exc:
        raise HTTPException(502, f"Jellyfin: {exc}") from None
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute("INSERT INTO app_only_accounts (app, account, note, by_whom) VALUES ('jellyfin', %s, %s, %s) "
                           "ON CONFLICT (app, account) DO UPDATE SET note = EXCLUDED.note", (name.lower(), note, who))
    _APPS_CACHE["data"] = None
    print(f"access: {who} made a Jellyfin-only account", flush=True)
    return {"ok": True, "detail": f"made {name} in Jellyfin" + ("" if libs is None else f" ({len(libs)} libraries)")}


@app.delete("/api/admin/access/apps/jellyfin-only")
async def remove_jellyfin_only(account: str, who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """Delete a Jellyfin-only account from Jellyfin (only one nav made that way)."""
    account = account.strip().lower()
    async with pool.connection() as conn:  # type: ignore[union-attr]
        row = await (await conn.execute("SELECT 1 FROM app_only_accounts WHERE app = 'jellyfin' AND account = %s",
                                        (account,))).fetchone()
    if not row:
        raise HTTPException(404, "not a Jellyfin-only account nav made")
    url, key = _jellyfin_conn()
    try:
        async with httpx.AsyncClient(timeout=20) as client:
            acc = next((a for a in await appaccounts.ADAPTERS["jellyfin"].fetch(client, url, key)
                        if appaccounts.acct_key(a) == account), None)
            if acc and acc.get("role") == "admin":
                raise HTTPException(409, "it is an admin now; remove admin first")
            if acc:
                await appaccounts.delete_jellyfin_user(client, url, key, str(acc["id"]))
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"Jellyfin: {_http_why(exc, url)}") from None
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute("DELETE FROM app_only_accounts WHERE app = 'jellyfin' AND account = %s", (account,))
    _APPS_CACHE["data"] = None
    print(f"access: {who} removed a Jellyfin-only account", flush=True)
    return {"ok": True, "detail": "removed from Jellyfin" if acc else "Jellyfin no longer had it; forgotten"}


@app.post("/api/admin/access/apps/create")
async def create_app_accounts(body: dict[str, Any], who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """{pk, apps: {key: mode}, password, admins: [key], authentik}: make this Authentik person an account in each
    app, the way chosen (appaccounts.CREATORS), named by their username, email or name
    as the app needs, with the one password (never stored or logged); for the apps
    in `admins` (where nav sets admin in the app), then make that account admin.
    `authentik`: the same password becomes their Authentik password too.
    Each app answers for itself: {results: {key: {ok, detail}}} (Authentik as "authentik")."""
    try:
        pk, chosen, password = int(body["pk"]), dict(body.get("apps") or {}), str(body.get("password") or "")
        also_ak = body.get("authentik") is True
        admins = {str(k) for k in (body.get("admins") or [])}
    except (KeyError, TypeError, ValueError):
        raise HTTPException(422, "pk, apps {app: mode} and (for most) password are required") from None
    modes = {k: appaccounts.mode_of(str(k), str(m)) for k, m in chosen.items()}
    bad_ = [k for k, m in modes.items() if m is None]
    if not modes or bad_:
        raise HTTPException(422, f"nav can't make accounts that way in: {', '.join(bad_) or 'nothing chosen'}")
    no_admin = [k for k in admins if k in modes and (_admin_how(k) or {}).get("how") != "app"]
    if no_admin:
        raise HTTPException(422, f"nav can't make an admin in: {', '.join(no_admin)}")
    if (also_ak or any(m.needs == "password" for m in modes.values())) and len(password) < appaccounts.MIN_PASSWORD:
        raise HTTPException(422, f"the password needs at least {appaccounts.MIN_PASSWORD} characters")
    person = await _person(pk)
    results: dict[str, dict[str, Any]] = {}
    async with httpx.AsyncClient(timeout=20) as client:
        for k, m in modes.items():
            ad = appaccounts.ADAPTERS[k]
            url, key, _ = creds.resolve(ad.conn)
            if not url or not key:
                results[k] = {"ok": False, "detail": f"no address or key -- set it in Connections → {ad.label}"}
                continue
            try:
                await m.make(client, url, key, person, password)
                results[k] = {"ok": True, "detail": f"{m.label.lower()}: {person[m.login]}"}
                if k in admins:
                    try:
                        said = await _set_admin(client, k, url, key, lambda a: _is_person(a, person), True)
                        results[k]["detail"] += f" · {said}"
                    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
                        # Made all the same: ok, so nobody makes it twice; warn says the rest.
                        results[k] |= {"warn": True, "detail": results[k]["detail"]
                                       + f" · but NOT made admin: {_http_why(exc, url)}"}
            except httpx.HTTPStatusError as exc:
                code = exc.response.status_code
                why = ("the key can't create users -- it needs an admin's, with create rights" if code in (401, 403)
                       else f"HTTP {code}: {exc.response.text[:160]}")
                results[k] = {"ok": False, "detail": why}
            except httpx.HTTPError as exc:
                results[k] = {"ok": False, "detail": f"{type(exc).__name__}: cannot reach {url}"}
            except (ValueError, KeyError, TypeError) as exc:
                results[k] = {"ok": False, "detail": f"{exc}"[:200]}
    if also_ak:
        results["authentik"] = await _ak_password(pk, password)
    _APPS_CACHE["data"] = None                     # the next read shows the new accounts
    print(f"access: {who} made accounts for {person['username']}: "
          + ", ".join(f"{k}/{chosen[k]} {'ok' if v['ok'] else 'failed'}" for k, v in results.items()), flush=True)
    return {"results": results}


async def _ak_password(pk: int, password: str) -> dict[str, Any]:
    """Set this person's Authentik password: {ok, detail}."""
    try:
        async with _ak_client() as client:
            await people.set_password(client, pk, password)
        return {"ok": True, "detail": "Authentik password set"}
    except (ValueError, httpx.HTTPError) as exc:
        return {"ok": False, "detail": f"Authentik: {str(exc)[:200] or type(exc).__name__}"}


@app.post("/api/admin/access/apps/password")
async def set_passwords(body: dict[str, Any], who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """{pk, password, authentik, apps: {app: account key}}: one password, set as this
    person's Authentik password (authentik: true) and in each app's account (the key
    the App accounts view gave). Each app is read fresh and the account must still be
    the one matched to this person. Never stored or logged.
    {results: {app | "authentik": {ok, detail}}}."""
    try:
        pk, password = int(body["pk"]), str(body.get("password") or "")
        chosen = {str(k): str(v).strip().lower() for k, v in dict(body.get("apps") or {}).items()}
        also_ak = body.get("authentik") is True
    except (KeyError, TypeError, ValueError):
        raise HTTPException(422, "pk, password, and apps {app: account} and/or authentik are required") from None
    if not chosen and not also_ak:
        raise HTTPException(422, "nothing chosen")
    bad_ = [k for k in chosen if k not in appaccounts.PASSWORDS]
    if bad_:
        raise HTTPException(422, f"nav can't set passwords in: {', '.join(bad_)}")
    if len(password) < appaccounts.MIN_PASSWORD:
        raise HTTPException(422, f"the password needs at least {appaccounts.MIN_PASSWORD} characters")
    await _person(pk)
    results: dict[str, dict[str, Any]] = {}
    if also_ak:
        results["authentik"] = await _ak_password(pk, password)
    ak = await _authentik_access(False)
    links: dict[str, dict[str, int]] = {}
    async with pool.connection() as conn:  # type: ignore[union-attr]
        for r in await (await conn.execute("SELECT app, account, person_pk FROM account_links")).fetchall():
            links.setdefault(r["app"], {})[r["account"]] = r["person_pk"]
    async with httpx.AsyncClient(timeout=20) as client:
        for k, want in chosen.items():
            ad = appaccounts.ADAPTERS[k]
            url, key, _ = creds.resolve(ad.conn)
            if not url or not key:
                results[k] = {"ok": False, "detail": f"no address or key -- set it in User management → {ad.label}"}
                continue
            try:
                accounts = await ad.fetch(client, url, key)
                cell = appaccounts.match(ak["users"], {k: accounts}, ak["reach"], links=links)["people"].get(pk, {}).get(k)
                if not cell or cell.get("key") != want or cell.get("status") == "missing":
                    raise ValueError(f"{ad.label} no longer has that account for this person")
                acc = next(a for a in accounts if appaccounts.acct_key(a) == want)
                await appaccounts.PASSWORDS[k](client, url, key, acc, password)
                results[k] = {"ok": True, "detail": f"password set for {acc.get('login') or acc.get('email') or want}"}
            except httpx.HTTPStatusError as exc:
                code = exc.response.status_code
                results[k] = {"ok": False, "detail": ("the key can't change passwords -- it needs an admin's, with update rights"
                                                      if code in (401, 403) else f"HTTP {code}: {exc.response.text[:160]}")}
            except (httpx.HTTPError, ValueError, KeyError, TypeError, StopIteration) as exc:
                results[k] = {"ok": False, "detail": _http_why(exc, url)}
    print(f"access: {who} set passwords for person {pk}: "
          + ", ".join(f"{k} {'ok' if v['ok'] else 'failed'}" for k, v in results.items()), flush=True)
    return {"results": results}


def _is_person(acc: dict[str, Any], person: dict[str, str]) -> bool:
    """The account just made for this person (by email, else login or name)."""
    if acc.get("email") and acc["email"] == person["email"]:
        return True
    login = (acc.get("login") or "").lower()
    return bool(login) and login in {person["username"].lower(), person["email"], person["name"].lower()}


async def _person(pk: int) -> dict[str, str]:
    """An Authentik person as the account makers need them, or 404."""
    ak = await _authentik_access(False)
    u = next((x for x in ak["users"] if x["pk"] == pk), None)
    if not u or not u.get("username") or not u.get("email"):
        raise HTTPException(404, "no such person in Authentik, or no username/email")
    return {"username": u["username"], "email": str(u["email"]).lower(), "name": u.get("name") or u["username"]}


async def _choreboard_email(account: str, email: str) -> str:
    """Choreboard binds a first visit by email; a member made by name has none, so the
    visit would make a second member. Give the hand-matched member their email."""
    url, key, _ = creds.resolve(appaccounts.ADAPTERS["choreboard"].conn)
    if not url or not key:
        return "set their email on the choreboard member by hand (no choreboard key)"
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            h = {"Authorization": f"Bearer {key}"}
            r = await client.get(url + "/api/people", headers=h)
            r.raise_for_status()
            m = next((x for x in r.json() if appaccounts.acct_key(
                {"login": x.get("name"), "email": x.get("email"), "name": x.get("name")}) == account), None)
            if not m:
                return "no such choreboard member now"
            if (m.get("email") or "").lower() == email:
                return ""
            if m.get("email"):
                return f"the choreboard member already has another email ({m['email']}); left alone"
            r = await client.patch(f"{url}/api/people/{m['id']}", headers=h, json={"email": email})
            r.raise_for_status()
            return f"gave the choreboard member {email}: their first visit lands on it"
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code in (401, 403):
            return f"set {email} on the choreboard member by hand (the key can only read)"
        return f"choreboard said HTTP {exc.response.status_code}; set the email by hand"
    except httpx.HTTPError:
        return "could not reach choreboard; set the email by hand"


@app.put("/api/admin/access/apps/links")
async def link_app_account(body: dict[str, Any], who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """{app, account, pk}: this app account is this person (an account nothing
    matched). pk null undoes it."""
    app_key, account = str(body.get("app") or ""), str(body.get("account") or "").strip().lower()
    pk = body.get("pk")
    if app_key not in appaccounts.ADAPTERS or not account:
        raise HTTPException(422, "app (an App accounts app) and account are required")
    if pk is not None and (isinstance(pk, bool) or not isinstance(pk, int)):
        raise HTTPException(422, "pk must be a person's number, or null to undo")
    async with pool.connection() as conn:  # type: ignore[union-attr]
        if pk is None:
            await conn.execute("DELETE FROM account_links WHERE app = %s AND account = %s", (app_key, account))
        else:
            await conn.execute(
                "INSERT INTO account_links (app, account, person_pk, by_whom) VALUES (%s, %s, %s, %s) "
                "ON CONFLICT (app, account) DO UPDATE SET person_pk = EXCLUDED.person_pk, "
                "by_whom = EXCLUDED.by_whom, at = now()", (app_key, account, pk, who))
    detail = ""
    if pk is not None and app_key == "choreboard":
        detail = await _choreboard_email(account, (await _person(pk))["email"])
    print(f"access: {who} {'unlinked' if pk is None else 'linked'} {app_key} account", flush=True)
    return {"ok": True, "detail": detail}


@app.post("/api/admin/access/changes")
async def stage_access_change(body: dict[str, Any], who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """Stage one membership change; staging the opposite of what's on main drops it."""
    if not access.enabled():
        raise HTTPException(409, "the Access panel is off: NAV_GITOPS_REPO / NAV_GITOPS_TOKEN unset")
    try:
        pk, group, add = int(body["pk"]), str(body["group"]), bool(body["add"])
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "pk, group and add are required") from None
    g = access.groups(await access.read_tf()).get(group)
    if g is None or g["members"] is None:
        raise HTTPException(400, f"{group}: membership isn't managed in Terraform")
    async with pool.connection() as conn:
        await conn.execute("DELETE FROM access_changes WHERE user_pk = %s AND group_name = %s", (pk, group))
        if (pk in g["members"]) != add:
            name = str(body.get("name") or pk)[:80]
            await conn.execute(
                "INSERT INTO access_changes (user_pk, user_name, group_name, action, by_whom)"
                " VALUES (%s, %s, %s, %s, %s)", (pk, name, group, "add" if add else "remove", who))
    print(f"access: {who} staged {'add' if add else 'remove'} {pk} {group}", flush=True)
    return {"pending": [c | {"at": c["at"].isoformat()} for c in await _pending()]}


@app.delete("/api/admin/access/changes")
async def clear_access_changes(who: str = Depends(require_access_admin)) -> dict[str, Any]:
    async with pool.connection() as conn:
        await conn.execute("DELETE FROM access_changes")
        await conn.execute("DELETE FROM access_emails")
    print(f"access: {who} cleared the staged changes", flush=True)
    return {"pending": [], "pending_emails": []}


@app.post("/api/admin/access/pr")
async def open_access_pr(who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """Every staged change as one pull request; the staged list is then cleared."""
    if not access.enabled():
        raise HTTPException(409, "the Access panel is off: NAV_GITOPS_REPO / NAV_GITOPS_TOKEN unset")
    pending, emails = await _pending(), await _pending_emails()
    if not pending and not emails:
        raise HTTPException(400, "nothing staged")
    tf, ak = await asyncio.gather(access.read_tf(), _authentik_access(True))
    try:
        changed = access.edit_all(tf, pending, emails)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from None
    if not changed:
        raise HTTPException(409, "main already matches every staged change: clear them")
    view = _access_view(tf, ak, pending)
    gains = {u["pk"]: u["gains"] for u in view["users"]}
    losses = {u["pk"]: u["losses"] for u in view["users"]}
    names = sorted({c["name"] for c in pending} | {e["name"] for e in emails})
    what = "group membership" + (" and outside access" if emails else "")
    title = f"access: {', '.join(names[:3])}{' +' + str(len(names) - 3) if len(names) > 3 else ''} {what}"
    try:
        url = await access.open_pr(changed, title, access.describe(pending, gains, losses, emails), who)
    except httpx.HTTPStatusError as exc:
        raise HTTPException(502, f"GitHub refused: {exc.response.status_code} {exc.response.text[:200]}") from None
    async with pool.connection() as conn:
        await conn.execute("INSERT INTO access_prs (url, by_whom) VALUES (%s, %s)", (url, who))
        await conn.execute("DELETE FROM access_changes")
        await conn.execute("DELETE FROM access_emails")
    print(f"access: {who} opened {url} ({len(pending)} change(s), {len(emails)} address(es))", flush=True)
    return {"url": url}


# --- add a person: the Authentik user now, their groups staged (people.py) ------

def _ak_client(timeout: float = 20) -> httpx.AsyncClient:
    if not AUTHENTIK_TOKEN:
        raise HTTPException(503, "AUTHENTIK_TOKEN is not set")
    return httpx.AsyncClient(base_url=AUTHENTIK_URL, timeout=timeout,
                             headers={"Authorization": f"Bearer {AUTHENTIK_TOKEN}"})


@app.post("/api/admin/access/people/check")
async def check_person(body: dict[str, Any], _: str = Depends(require_access_admin)) -> dict[str, Any]:
    """Is the username or email taken? Asked as the form is filled, before Create."""
    username, email = str(body.get("username") or "").strip(), str(body.get("email") or "").strip()
    async with _ak_client() as client:
        try:
            taken = await people.conflicts(client, username, email)
        except httpx.HTTPError as exc:
            raise HTTPException(502, f"Authentik: {exc}") from None
    return {"taken": taken, "outside": people.outside(email) if people.EMAIL.match(email) else None}


@app.post("/api/admin/access/people")
async def add_person(body: dict[str, Any], who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """Create the Authentik user now; stage their groups (and outside access) for the next PR.

    Users live in Authentik's database, not Terraform, so this one write goes
    straight to Authentik; membership still goes through the pull request."""
    if not access.enabled():
        raise HTTPException(409, "the Access panel is off: NAV_GITOPS_REPO / NAV_GITOPS_TOKEN unset")
    try:
        p = people.validate(body)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None
    tfg = access.groups(await access.read_tf())
    bad = [g for g in p["groups"] if g not in tfg or tfg[g]["members"] is None]
    if bad:
        raise HTTPException(400, f"not a Terraform-managed group: {', '.join(bad)}")
    async with _ak_client() as client:
        try:
            taken = await people.conflicts(client, p["username"], p["email"])
            if taken:
                raise HTTPException(409, f"already in Authentik: {' and '.join(taken)}")
            user = await people.create(client, p)
        except httpx.HTTPStatusError as exc:
            raise HTTPException(502, f"Authentik refused: {exc.response.status_code} {exc.response.text[:200]}") from None
        except httpx.HTTPError as exc:
            raise HTTPException(502, f"Authentik: {type(exc).__name__}") from None
        pk = user["pk"]
        print(f"access: {who} created Authentik user {pk} {p['username']}", flush=True)
        # The user exists from here on: a failure below is reported, not raised.
        # The Authentik password: how they sign in without the internet.
        signin: dict[str, Any] = {"way": "password"}
        try:
            await people.set_password(client, pk, p["password"])
            if p["generated"]:
                signin["password"] = p["password"]
        except (ValueError, httpx.HTTPError) as exc:
            signin["error"] = str(exc)[:300] or type(exc).__name__
    async with pool.connection() as conn:
        for g in p["groups"]:
            await conn.execute(
                "INSERT INTO access_changes (user_pk, user_name, group_name, action, by_whom)"
                " VALUES (%s, %s, %s, 'add', %s) ON CONFLICT (user_pk, group_name) DO NOTHING",
                (pk, p["username"], g, who))
    edge: dict[str, Any] = {"outside": people.outside(p["email"])}
    if edge["outside"]:
        if not access.cf_enabled():
            edge["status"] = "manual"
        else:
            tf = await access.read_tf()
            have = access.cf_emails(tf.get(access.CF_FILE, ""))
            if have is None:
                edge["status"] = "manual"
            elif p["email"].lower() in (e.lower() for e in have):
                edge["status"] = "already"
            else:
                async with pool.connection() as conn:
                    await conn.execute(
                        "INSERT INTO access_emails (email, user_pk, user_name, by_whom) VALUES (%s, %s, %s, %s)"
                        " ON CONFLICT (email) DO NOTHING", (p["email"], pk, p["username"], who))
                edge["status"] = "staged"
        edge["file"] = access.CF_FILE or None
    _AK_CACHE["data"] = None       # the new person shows on the next read
    forget_access()
    return {"pk": pk, "username": p["username"], "name": p["name"], "email": p["email"],
            "signin": signin, "groups": p["groups"], "edge": edge}


# --- the page ------------------------------------------------------------------
#
# One image serves the API and the page, so the two can never be from
# different versions (they were, as two deployments: a new script inside an old
# page broke the dashboard on 2026-10-10). Declared LAST: the catch-all below
# must not shadow an /api route.
#
#   /static/index.html  the page (ui/index.html); every other path that is not
#                       /api, /static or /icons gets it too
#   /static/<file>      its CSS and scripts (ui/static/); a missing file is a
#                       404, never the page -- a <script> handed HTML fails as a
#                       baffling syntax error
#   /icons/<file>       app icons, from NAV_ICONS_DIR (the deployment mounts its
#                       own; none is bundled)
#
# Everything is no-cache: revalidated on every load (cheap, by ETag), so after
# a rollout a browser never mixes a cached old script with a new page.
# --- music libraries, self-service (music.py) -------------------------------------
# Each person picks the music libraries they see (Menu -> My music libraries); an
# access admin can block libraries for someone (Access -> Music). nav writes the
# result into Jellyfin, Plex, Navidrome and Music Assistant at once. Off unless
# NAV_MUSIC_LIBRARIES is set: it changes access in those apps.
MUSIC_ON = (os.environ.get("NAV_MUSIC_LIBRARIES") or "").strip().lower() in ("1", "true", "yes")
MUSIC_TTL = 60
_MUSIC_CACHE: dict[str, Any] = {"at": 0.0, "wall": 0.0, "data": None}
_AK_USERS: dict[str, Any] = {"at": 0.0, "data": None}


def _music_off() -> None:
    if not MUSIC_ON:
        raise HTTPException(404, "music libraries are off (NAV_MUSIC_LIBRARIES)")


async def _ak_users() -> list[dict[str, Any]]:
    """Authentik's people, without the slow per-person reach the Access panel needs."""
    if _AK_CACHE["data"] is not None and time.monotonic() - _AK_CACHE["at"] < PANEL_TTL:
        return _AK_CACHE["data"]["users"]
    if _AK_USERS["data"] is not None and time.monotonic() - _AK_USERS["at"] < PANEL_TTL:
        return _AK_USERS["data"]
    users = await _ak_users_live()
    _AK_USERS.update(at=time.monotonic(), data=users)
    return users


async def _ak_users_live() -> list[dict[str, Any]]:
    """Authentik's active people (no service accounts), read now."""
    if not AUTHENTIK_TOKEN:
        raise HTTPException(503, "AUTHENTIK_TOKEN is not set")
    async with httpx.AsyncClient(base_url=AUTHENTIK_URL, headers={"Authorization": f"Bearer {AUTHENTIK_TOKEN}"},
                                 timeout=20) as client:
        r = await client.get("/api/v3/core/users/", params={"page_size": 200, "is_active": "true"})
        r.raise_for_status()
    return [x for x in r.json().get("results") or [] if "service" not in str(x.get("type", ""))]


async def _music_read(fresh: bool = False) -> dict[str, Any]:
    """{apps: {key: {libs, accounts, error}}, links}: each music app's libraries, who
    sees which, and its accounts (to match people). Reused for a minute."""
    if not fresh and _MUSIC_CACHE["data"] is not None and time.monotonic() - _MUSIC_CACHE["at"] < MUSIC_TTL:
        return _MUSIC_CACHE["data"]

    async def one(app_key: str) -> tuple[str, dict[str, Any]]:
        ad = appaccounts.ADAPTERS[app_key]
        url, key, _ = creds.resolve(ad.conn)
        got = await _read_app(ad, url, key)
        if got["error"]:
            return app_key, {"libs": None, "accounts": [], "error": got["error"]}
        try:
            async with httpx.AsyncClient(timeout=20) as client:
                libs = await music.READ[app_key](client, url, key)
            return app_key, {"libs": libs, "accounts": got["accounts"], "error": None}
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
            return app_key, {"libs": None, "accounts": got["accounts"],
                             "error": "reading its libraries: " + _http_why(exc, url)}

    apps = dict(await asyncio.gather(*(one(k) for k in music.APPS)))
    links: dict[str, dict[str, int]] = {}
    async with pool.connection() as conn:  # type: ignore[union-attr]
        for r in await (await conn.execute("SELECT app, account, person_pk FROM account_links")).fetchall():
            links.setdefault(r["app"], {})[r["account"]] = r["person_pk"]
    data = {"apps": apps, "links": links}
    _MUSIC_CACHE.update(at=time.monotonic(), wall=time.time(), data=data)
    return data


async def _music_prefs() -> dict[int, dict[str, list[str]]]:
    async with pool.connection() as conn:  # type: ignore[union-attr]
        rows = await (await conn.execute("SELECT person_pk, blocked, hidden FROM music_prefs")).fetchall()
    return {r["person_pk"]: {"blocked": list(r["blocked"] or []), "hidden": list(r["hidden"] or [])} for r in rows}


def _music_folders(data: dict[str, Any]) -> list[str]:
    return sorted({f for v in data["apps"].values() if v["libs"] for f in v["libs"].libs}, key=str.lower)


def _music_cells(data: dict[str, Any], users: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
    found = {k: v["accounts"] for k, v in data["apps"].items() if v["libs"] is not None}
    return appaccounts.match(users, found, {}, links=data["links"])["people"]


def _music_person(pk: int, data: dict[str, Any], cells: dict[int, dict[str, Any]],
                  pref: dict[str, list[str]]) -> dict[str, Any]:
    folders = _music_folders(data)
    want = music.want_of(folders, pref.get("blocked") or [], pref.get("hidden") or [])
    out = []
    for k in music.APPS:
        v = data["apps"][k]
        acct = (cells.get(pk, {}).get(k) or {}).get("key")
        out.append({"key": k, "label": appaccounts.ADAPTERS[k].label,
                    "folders": sorted(v["libs"].libs) if v["libs"] else []}
                   | music.status(v["libs"], v["error"], acct, want))
    return {"libraries": [{"folder": f, "blocked": f in (pref.get("blocked") or []),
                           "hidden": f in (pref.get("hidden") or [])} for f in folders],
            "apps": out}


async def _music_apply(pk: int, users: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Make every music app match what this person should see; read fresh first."""
    data = await _music_read(True)
    cells = _music_cells(data, users)
    pref = (await _music_prefs()).get(pk, {})
    want = music.want_of(_music_folders(data), pref.get("blocked") or [], pref.get("hidden") or [])
    results = []
    async with httpx.AsyncClient(timeout=30) as client:
        for k in music.APPS:
            v = data["apps"][k]
            acct = (cells.get(pk, {}).get(k) or {}).get("key")
            st = music.status(v["libs"], v["error"], acct, want)
            if st["state"] != "drift":
                continue
            url, key, _ = creds.resolve(appaccounts.ADAPTERS[k].conn)
            try:
                await music.WRITE[k](client, url, key, v["libs"], acct, want)
                results.append({"app": k, "ok": True, "detail": "updated"})
            except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
                results.append({"app": k, "ok": False, "detail": _http_why(exc, url)})
    _MUSIC_CACHE["data"] = None
    return results


async def _music_save(pk: int, who: str, **cols: list[str]) -> None:
    names = list(cols)                                   # only "blocked" / "hidden" (callers)
    sets = ", ".join(f"{c} = EXCLUDED.{c}" for c in names)
    async with pool.connection() as conn:  # type: ignore[union-attr]
        await conn.execute(
            f"INSERT INTO music_prefs (person_pk, {', '.join(names)}, by_whom) "
            f"VALUES (%s, {', '.join(['%s::jsonb'] * len(names))}, %s) "
            f"ON CONFLICT (person_pk) DO UPDATE SET {sets}, by_whom = EXCLUDED.by_whom, at = now()",
            (pk, *[json.dumps(sorted(set(cols[c]))) for c in names], who))


def _folder_list(body: dict[str, Any], name: str, folders: list[str]) -> list[str]:
    raw = body.get(name)
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        raise HTTPException(422, f"{name}: a list of library folders is required")
    unknown = sorted(set(raw) - set(folders))
    if unknown:
        raise HTTPException(422, f"no such music library: {', '.join(unknown)}")
    return raw


def _me_pk(users: list[dict[str, Any]], who: str) -> int | None:
    hit = [u for u in users if (u.get("email") or "").lower() == who] or \
          [u for u in users if (u.get("username") or "").lower() == who]
    return hit[0]["pk"] if len(hit) == 1 else None


@app.get("/api/music")
async def my_music(who: str = Depends(whoami), fresh: bool = False) -> dict[str, Any]:
    """The caller's music libraries: which they see, and whether each app agrees."""
    if not MUSIC_ON:
        return {"enabled": False}
    users = await _ak_users()
    pk = _me_pk(users, who)
    if pk is None:
        return {"enabled": True, "person": None}
    data = await _music_read(fresh)
    pref = (await _music_prefs()).get(pk, {})
    return {"enabled": True, "person": pk} | _music_person(pk, data, _music_cells(data, users), pref)


@app.put("/api/music")
async def set_my_music(body: dict[str, Any], who: str = Depends(whoami)) -> dict[str, Any]:
    """{hidden: [folder]}: the libraries the caller doesn't want; applied at once."""
    _music_off()
    users = await _ak_users()
    pk = _me_pk(users, who)
    if pk is None:
        raise HTTPException(404, "you aren't in Authentik under this sign-in")
    data = await _music_read()
    hidden = _folder_list(body, "hidden", _music_folders(data))
    await _music_save(pk, who, hidden=hidden)
    results = await _music_apply(pk, users)
    print(f"music: {who} hid {len(hidden)}; " + ", ".join(
        f"{r['app']} {'ok' if r['ok'] else 'failed'}" for r in results), flush=True)
    data = await _music_read()
    pref = (await _music_prefs()).get(pk, {})
    return {"enabled": True, "person": pk, "results": results} | _music_person(pk, data, _music_cells(data, users), pref)


@app.get("/api/admin/music")
async def admin_music(who: str = Depends(require_access_admin), fresh: bool = False) -> dict[str, Any]:
    """Everyone's music libraries: blocked by an admin, hidden by them, and each app's state."""
    _music_off()
    users = await _ak_users()
    data = await _music_read(fresh)
    cells = _music_cells(data, users)
    prefs = await _music_prefs()
    people_out = []
    for u in sorted(users, key=lambda x: (x.get("name") or x.get("username") or "").lower()):
        v = _music_person(u["pk"], data, cells, prefs.get(u["pk"], {}))
        if all(a["state"] in ("none", "error") for a in v["apps"]) and u["pk"] not in prefs:
            continue                       # no music app account, nothing chosen: not listed
        people_out.append({"pk": u["pk"], "name": u.get("name") or u.get("username"), "email": u.get("email")} | v)
    return {"folders": _music_folders(data), "people": people_out,
            "apps": [{"key": k, "label": appaccounts.ADAPTERS[k].label, "error": data["apps"][k]["error"]}
                     for k in music.APPS],
            "as_of": _MUSIC_CACHE.get("wall") or time.time()}


@app.put("/api/admin/music/{pk}")
async def admin_set_music(pk: int, body: dict[str, Any], who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """{blocked: [folder]}: the libraries this person may not see; applied at once."""
    _music_off()
    users = await _ak_users()
    if not any(u["pk"] == pk for u in users):
        raise HTTPException(404, "no such person")
    data = await _music_read()
    blocked = _folder_list(body, "blocked", _music_folders(data))
    await _music_save(pk, who, blocked=blocked)
    results = await _music_apply(pk, users)
    print(f"music: {who} blocked {len(blocked)} for {pk}; " + ", ".join(
        f"{r['app']} {'ok' if r['ok'] else 'failed'}" for r in results), flush=True)
    return {"results": results}


@app.post("/api/admin/music/{pk}/apply")
async def admin_apply_music(pk: int, who: str = Depends(require_access_admin)) -> dict[str, Any]:
    """Put each app back to what this person should see (after a change made in the app)."""
    _music_off()
    users = await _ak_users()
    results = await _music_apply(pk, users)
    print(f"music: {who} re-applied {pk}: " + ", ".join(
        f"{r['app']} {'ok' if r['ok'] else 'failed'}" for r in results), flush=True)
    return {"results": results}


from pathlib import Path

from fastapi.responses import FileResponse

_HERE = Path(__file__).resolve().parent
UI_DIR = Path(os.environ.get("NAV_UI_DIR") or next(
    (p for p in (_HERE / "ui", _HERE.parent / "ui") if p.is_dir()), _HERE / "ui"))
ICONS_DIR = Path(os.environ.get("NAV_ICONS_DIR", "/app/icons"))
NO_CACHE = {"Cache-Control": "no-cache"}


def _file_in(base: Path, rel: str) -> Path:
    """`rel` inside `base`, or 404 -- never a path that climbs out of it."""
    p = (base / rel).resolve()
    if not p.is_relative_to(base.resolve()) or not p.is_file():
        raise HTTPException(404, "not found")
    return p


def _page() -> FileResponse:
    return FileResponse(_file_in(UI_DIR, "index.html"), headers=NO_CACHE)


@app.get("/static/{rel:path}", include_in_schema=False)
async def static_file(rel: str) -> FileResponse:
    if rel == "index.html":
        return _page()
    return FileResponse(_file_in(UI_DIR / "static", rel), headers=NO_CACHE)


@app.get("/icons/{rel:path}", include_in_schema=False)
async def icon_file(rel: str) -> FileResponse:
    return FileResponse(_file_in(ICONS_DIR, rel), headers={"Cache-Control": "public, max-age=3600"})


@app.get("/{rest:path}", include_in_schema=False)
async def page(rest: str) -> FileResponse:
    if rest == "api" or rest.startswith("api/"):
        raise HTTPException(404, f"no API route /{rest}")
    return _page()
