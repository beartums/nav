"""Avatar pushes: each person's nav picture, copied into apps that can't fetch one.

Most apps that show an avatar can be given /u/<name>/avatar (profiles.py) and
fetch it themselves. Three here can't, or won't, so nav pushes the picture
into them with the Connections key (creds.py), for the account appaccounts.py
already matched to the person:

  jellyfin         the picture itself (POST /UserImage, base64 text); Seerr
                   follows Jellyfin by itself
  memos            the picture as a data: URI (it refuses http(s) URLs)
  music-assistant  the stable /u/<username>/avatar URL: it stores a string
                   and the browser fetches it, so it is set once per person

WHEN
  On Save or Remove on the Profile page (a background task: the request
  doesn't wait), nightly for everyone (a catch-up for anything that failed),
  and on POST /api/admin/avatars/sync.

ONLY WHAT IS OURS
  nav remembers, per person and app, which picture it last pushed. With no
  picture in nav, a Jellyfin or Memos picture is cleared only if nav put it
  there: one someone chose in the app itself is left alone. And a picture
  nav already pushed is not pushed again, so a later change made in the app
  stands until the nav picture changes. Music Assistant always gets the URL
  (initials when there is no picture), re-set only when it differs.

FORMATS
  nav stores JPEG, PNG, WebP or GIF of at most 3 MB (images.py); the Profile
  page sends a 512 px JPEG. Jellyfin 12.4 takes any image type; Memos 26.11
  takes those four up to 2 MiB. So nothing is converted: a picture an app
  can't take is skipped with a reason, never sent to fail.

The pure half (plan, due) is standard library only, like the rest of nav's
tested modules; the pushes take any httpx-like client.
"""
from __future__ import annotations

import base64
import datetime as dt
from dataclasses import dataclass
from typing import Any

# The apps pushed to, by appaccounts adapter key, in the order shown.
APPS = ("jellyfin", "memos", "music-assistant")
TYPES = {"image/jpeg", "image/png", "image/webp", "image/gif"}
LIMIT = {"memos": 2 << 20}          # user_service.go maxAvatarImageBytes
NIGHTLY_HOUR = 3                     # local time (NAV_TZ): the catch-up runs after this


@dataclass(frozen=True)
class Picture:
    data: bytes
    mime: str
    sha: str


@dataclass(frozen=True)
class Step:
    """What to do in one app for one person.

    do: "set" | "clear" | "none"; for "none", state says why (same, skipped).
    value: what "set" sends -- the sha (Jellyfin, Memos) or the URL (Music
    Assistant), and what is remembered as pushed afterwards."""
    do: str
    state: str
    detail: str
    value: str | None = None


def plan(app: str, pic: Picture | None, pushed: str | None,
         current: str | None = None, url: str | None = None) -> Step:
    """One app's step. `pushed` is what nav last put there (sha or URL, None
    when nothing or cleared); `current` is the app's value where nav can read
    it (Music Assistant's avatar_url); `url` is the person's public avatar URL."""
    if app == "music-assistant":
        if not url:
            return Step("none", "skipped", "nav's public address is unknown: set NAV_PUBLIC_URL")
        if current == url:
            return Step("none", "same", "already set to your avatar URL")
        return Step("set", "updated", "avatar URL set", url)
    if pic is None:
        if pushed:
            return Step("clear", "cleared", "picture removed (nav had set it)")
        return Step("none", "same", "no picture in nav; the app's own is left alone")
    if pushed == pic.sha:
        return Step("none", "same", "already has this picture")
    if pic.mime not in TYPES:
        return Step("none", "skipped", f"can't send {pic.mime}")
    if app in LIMIT and len(pic.data) > LIMIT[app]:
        return Step("none", "skipped", f"picture is over {LIMIT[app] // (1 << 20)} MiB, the app's limit")
    return Step("set", "updated", "picture set", pic.sha)


def remembered(step: Step, before: str | None) -> str | None:
    """What nav has pushed after a step succeeds."""
    if step.do == "set":
        return step.value
    if step.do == "clear":
        return None
    return before


def due(now: dt.datetime, last_day: dt.date | None, hour: int = NIGHTLY_HOUR) -> bool:
    """Is the nightly catch-up due? Once per local day, at or after `hour`. A
    pod started later in the day still runs that day's."""
    return now.hour >= hour and (last_day is None or last_day < now.date())


def data_uri(pic: Picture) -> str:
    return f"data:{pic.mime};base64," + base64.b64encode(pic.data).decode()


def _ma_error(r: Any) -> None:
    body = r.json()
    if isinstance(body, dict) and body.get("error_code"):
        raise ValueError(f"Music Assistant: {body.get('details') or body.get('error_code')}")


# --- the pushes: (client, base_url, key, account, step, picture) -------------------
# From each app's source at the deployed release (2026-12-06). account is the
# appaccounts.account() the adapter listed, matched to the person.

async def _jellyfin(client: Any, base: str, key: str, acc: dict[str, Any], step: Step,
                    pic: Picture | None) -> None:
    # ImageController.cs: POST /UserImage?userId= with the image base64-encoded as
    # text and its real Content-Type; DELETE /UserImage?userId= clears. Admin key: 204.
    params = {"ApiKey": key, "userId": _id(acc)}
    if step.do == "clear":
        r = await client.delete(base + "/UserImage", params=params)
    else:
        assert pic is not None
        r = await client.post(base + "/UserImage", params=params, content=base64.b64encode(pic.data),
                              headers={"Content-Type": pic.mime})
    r.raise_for_status()


async def _memos(client: Any, base: str, key: str, acc: dict[str, Any], step: Step,
                 pic: Picture | None) -> None:
    # user_service.go UpdateUser: PATCH /api/users/{username}?update_mask=avatar_url,
    # a data: URI (PNG, JPEG, GIF or WebP, 2 MiB) or "" to clear. Another user's
    # needs an ADMIN's token.
    name = _id(acc)
    value = data_uri(pic) if step.do == "set" and pic is not None else ""
    r = await client.patch(f"{base}/api/users/{name}", params={"update_mask": "avatar_url"},
                           headers={"Authorization": f"Bearer {key}"},
                           json={"name": f"users/{name}", "avatarUrl": value})
    r.raise_for_status()


async def _music_assistant(client: Any, base: str, key: str, acc: dict[str, Any], step: Step,
                           pic: Picture | None) -> None:
    # webserver/auth.py: auth/user/update {user_id, avatar_url}; another user's needs
    # the users.manage scope. It stores the string; the browser fetches it.
    r = await client.post(base + "/api", headers={"Authorization": f"Bearer {key}"},
                          json={"command": "auth/user/update",
                                "args": {"user_id": _id(acc), "avatar_url": step.value}})
    r.raise_for_status()
    _ma_error(r)


PUSH = {"jellyfin": _jellyfin, "memos": _memos, "music-assistant": _music_assistant}

# What a refused key needs, per app, for the result.
REFUSED = {"jellyfin": "the API key was refused",
           "memos": "the Memos token was refused: setting someone else's avatar needs an admin's token",
           "music-assistant": "the token was refused: it needs the users.manage scope (an admin's)"}


def _id(acc: dict[str, Any]) -> str:
    if not acc.get("id"):
        raise ValueError("the app listed this account without an id")
    return str(acc["id"])


def summary(results: dict[str, dict[str, Any]]) -> str:
    """One log line: "jellyfin updated, memos no-account, ..."."""
    return ", ".join(f"{k} {v['state']}" for k, v in results.items())
