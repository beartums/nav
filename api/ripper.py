"""The ARM widget's data: an ARM status service's answer as the `activity`
shape (widgets.py).

ARM (Automatic Ripping Machine) keeps its jobs in its own database and its
JSON API behind an admin login, so the widget reads a small read-only service
beside it instead -- GET /status with a bearer token, answering:

  {"state": "busy" | "idle" | "stalled",
   "now": {"title", "step", "track", "track_title", "done", "total", "started"} | null,
   "recent": [{"title", "status", "finished", "took", "tracks", "error"}]}

(griflab's tools/cd-ripper/arm-status.py is one.) Standard library only.
"""
from __future__ import annotations

from typing import Any

STEPS = {"starting": "Starting", "reading": "Reading", "encoding": "Encoding", "finishing": "Finishing"}


def minutes(secs: Any) -> str:
    try:
        s = int(secs)
    except (TypeError, ValueError):
        return ""
    if s < 60:
        return f"{s} s"
    h, m = divmod(round(s / 60), 60)
    return f"{h} h {m} min" if h else f"{m} min"


def activity(status: dict[str, Any], label: str = "", recent: int = 5) -> dict[str, Any]:
    state = status.get("state") if status.get("state") in ("busy", "idle", "stalled") else "unknown"
    now = status.get("now") or None
    out: dict[str, Any] = {"label": label, "state": state, "now": None, "recent": []}
    if now:
        done, total = now.get("done"), now.get("total")
        step = STEPS.get(now.get("step") or "", "Ripping")
        detail = step
        if now.get("track"):
            detail += f" track {now['track']}" + (f" of {total}" if total else "")
            if now.get("track_title"):
                detail += f": {now['track_title']}"
        out["now"] = {"title": now.get("title") or "A disc", "detail": detail,
                      "done": done, "total": total, "started": now.get("started")}
    count = f" {now.get('done') or 0}/{now.get('total')}" if now and now.get("total") else ""
    out["summary"] = {"busy": f"Ripping{count}", "stalled": "Stalled", "idle": "Idle",
                      "unknown": "Unknown"}[state]
    if state == "stalled":
        out["note"] = "A rip stopped moving: it was probably cut off. Check ARM."
    for r in (status.get("recent") or [])[:max(0, recent)]:
        ok = r.get("status") == "success"
        bits = [minutes(r.get("took"))] if r.get("took") else []
        if r.get("tracks"):
            bits.append(f"{r['tracks']} tracks")
        if not ok:
            bits.append(r.get("error") or "failed")
        out["recent"].append({"title": r.get("title") or "A disc", "ok": ok,
                              "when": r.get("finished"), "note": " · ".join(bits)})
    return out
