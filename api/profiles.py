"""Profiles: each person's avatar, and one address that always shows it.

v1 of a user registry. Authentik stays the source of identity (name,
username, email); nav keeps only what Authentik has no place for -- for now,
which uploaded picture is someone's avatar. A profile is keyed by the email
Pomerium names the person by, like everything else in nav.

THE ADDRESS: /u/<name>/avatar
  <name> is an Authentik username or an email. Apps that want an avatar as a
  URL (Music Assistant, Authentik's own avatar setting) get one that never
  changes and always serves the current picture, so it is cached for minutes,
  not forever -- unlike /api/images/<sha>, which names one picture for good.

  It is the one route that needs no identity header: an app fetching an
  avatar has no Pomerium session. So it must say nothing about who exists.
  Everyone without a picture -- including a name nobody has -- gets initials
  drawn from the name AS GIVEN, in a colour derived from it, with the same
  200 and the same headers. A known user's initials are not taken from
  Authentik, because "Robert Smith" for /u/bob/ where an unknown name would
  get "B" is exactly the difference that would answer "does bob exist".

RESOLVING A USERNAME
  Against Authentik's list of active users, fetched once and reused for
  DIRECTORY_TTL (Directory below). One list serves every lookup, so a stream
  of made-up names costs Authentik nothing; a failed fetch keeps the last list
  and waits FAIL_RETRY before asking again.

STANDARD LIBRARY ONLY (CI runs these tests without pip); the routes are in
app.py, the pictures themselves in images.py and its tables.
"""
from __future__ import annotations

import asyncio
import hashlib
import re
import time
from typing import Any, Awaitable, Callable
from urllib.parse import quote
from xml.sax.saxutils import escape, quoteattr

DIRECTORY_TTL = 300          # s: how long a username keeps resolving to the same email
FAIL_RETRY = 30              # s: after Authentik failed, how long before asking again
MAX_NAME = 254               # longest name looked at (an email's limit)
SIZE_DEFAULT, SIZE_MIN, SIZE_MAX = 128, 16, 1024
CACHE = "public, max-age=300"   # the picture changes, so never immutable
HEADERS = {                     # as /api/images/<sha>: only ever a picture
    "Cache-Control": CACHE,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
}

_SPLIT = re.compile(r"[\s._+\-]+")


def initials(name: str) -> str:
    """One or two capitals for a name: "Ada Lovelace" -> "AL", "ada.lovelace@x" -> "AL",
    "ada" -> "A". An email counts only before the @. "?" when nothing is a letter or digit."""
    base = (name or "").strip()[:MAX_NAME]
    if "@" in base:
        base = base.split("@", 1)[0]
    firsts = [next((c for c in part if c.isalnum()), "") for part in _SPLIT.split(base)]
    firsts = [c for c in firsts if c]
    if not firsts:
        return "?"
    picked = firsts[0] + (firsts[-1] if len(firsts) > 1 else "")
    return picked.upper()


def hue(name: str) -> int:
    """0-359 from the name, the same on every server and every run."""
    key = (name or "").strip().lower()[:MAX_NAME].encode()
    return int(hashlib.sha256(key).hexdigest()[:8], 16) % 360


def size(raw: str | None) -> int:
    """?s=<px> as a square size, clamped; anything unreadable is the default."""
    try:
        n = int(str(raw))
    except (TypeError, ValueError):
        return SIZE_DEFAULT
    return max(SIZE_MIN, min(SIZE_MAX, n))


def initials_svg(name: str, px: int = SIZE_DEFAULT) -> str:
    """The fallback avatar: initials on a disc of the name's colour. The name
    appears only escaped (in <title>), so whatever a URL carries cannot become
    markup."""
    px = max(SIZE_MIN, min(SIZE_MAX, int(px)))
    text = initials(name)
    label = (name or "").strip()[:MAX_NAME]
    font = 40 if len(text) == 1 else 34
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{px}" height="{px}" viewBox="0 0 100 100" '
        f'role="img" aria-label={quoteattr(text)}>'
        f"<title>{escape(label)}</title>"
        f'<circle cx="50" cy="50" r="50" fill="hsl({hue(name)}, 45%, 40%)"/>'
        f'<text x="50" y="50" dy=".35em" text-anchor="middle" fill="#fff" '
        f'font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="{font}" '
        f'font-weight="600">{escape(text)}</text></svg>'
    )


def _active(users: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [u for u in users or [] if u.get("is_active", True) and "service" not in str(u.get("type", ""))]


def resolve(name: str, users: list[dict[str, Any]]) -> dict[str, str] | None:
    """{email, username, name} for an Authentik username or email, or None.

    A username matches exactly, else case-insensitively when only one user
    does; an email matches case-insensitively. Inactive and service accounts
    never match, so a disabled person's picture stops being served."""
    name = (name or "").strip()
    if not name or len(name) > MAX_NAME:
        return None
    live = _active(users)
    if "@" in name:
        hits = [u for u in live if str(u.get("email") or "").strip().lower() == name.lower()]
    else:
        hits = [u for u in live if u.get("username") == name]
        if not hits:
            hits = [u for u in live if str(u.get("username") or "").lower() == name.lower()]
            if len(hits) > 1:
                return None
    hits = [u for u in hits if u.get("email")]
    if not hits:
        return None
    u = hits[0]
    return {"email": str(u["email"]).strip().lower(), "username": str(u.get("username") or ""),
            "name": str(u.get("name") or "")}


def person(email: str, users: list[dict[str, Any]]) -> dict[str, str] | None:
    """The signed-in person as Authentik knows them, by the email nav was given."""
    return resolve(email, users) if email and "@" in email else None


def avatar_path(username: str | None, email: str) -> str:
    """The stable address, relative to nav's root: by username when there is one
    (shorter, and no @ in it), else by email."""
    return "u/" + quote(username or email, safe="@") + "/avatar"


class Directory:
    """Authentik's users, fetched at most once per DIRECTORY_TTL by whoever
    asks first. `fetch` is an async function returning the user list. A failure
    keeps serving the last good list (or none) and is not retried for
    FAIL_RETRY, so an Authentik outage is not multiplied by request rate."""

    def __init__(self, fetch: Callable[[], Awaitable[list[dict[str, Any]]]],
                 ttl: float = DIRECTORY_TTL, fail_retry: float = FAIL_RETRY,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.fetch, self.ttl, self.fail_retry, self.clock = fetch, ttl, fail_retry, clock
        self.users: list[dict[str, Any]] = []
        self.next_at = float("-inf")       # when the list may be fetched again
        self.lock: asyncio.Lock | None = None

    def forget(self) -> None:
        self.next_at = float("-inf")

    async def get(self) -> list[dict[str, Any]]:
        if self.clock() < self.next_at:
            return self.users
        if self.lock is None:
            self.lock = asyncio.Lock()
        async with self.lock:
            if self.clock() < self.next_at:       # someone else just fetched
                return self.users
            try:
                self.users = list(await self.fetch())
                self.next_at = self.clock() + self.ttl
            except Exception:  # noqa: BLE001 -- an avatar must answer, not raise
                self.next_at = self.clock() + self.fail_retry
        return self.users
