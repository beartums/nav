"""Jobs: the scheduled and one-off work the household runs, in one place.

A catalog (NAV_JOBS_CATALOG, a JSON file -- in a deployment, a ConfigMap the
infrastructure repo renders) lists each job, grouped by function, with what it
does. Three kinds:

  cronjob  a Kubernetes CronJob: live state from the cluster (schedule, paused,
           last run and how it went); "Run now" creates a Job from it, as
           `kubectl create job --from=cronjob/...` does; a schedule or pause
           change becomes a PR on the GitOps repo (NAV_GITOPS_*), because
           ArgoCD would undo an edit made in the cluster.
  github   a GitHub Actions workflow in the GitOps repo: last run from the API;
           "Run now" dispatches it (the workflow needs `workflow_dispatch`).
  host     a timer on a machine outside the cluster: described, with the
           command to run it by hand. nav never logs in to hosts.

Catalog shape:
  {"groups": [{"name": "Backups", "description": "..."}],
   "jobs": [{"id", "name", "group", "description", "kind",
             cronjob: "namespace", "cronjob", "manifest" (repo path; absent =
                      the schedule is not editable from nav), "run" (bool),
                      "params" (optional: [{"name", "pattern", "description"}]
                      -- environment variables a run may be given; see below)
             github:  "workflow" (file name), "schedule", "run" (bool)
             host:    "where", "schedule", "command"}]}

Run parameters: a cronjob entry may declare "params". `POST .../run` with
{"params": {"NAME": "value"}} then creates the Job with those variables added
to (or replacing the same name in) every container's env. Each value must
match its declared pattern in full; an undeclared name, a non-string value or
a job that declares none is refused. Omitting "params" runs the job as its
schedule would.

Cluster access: list/get CronJobs and Jobs cluster-wide; create Jobs only in
the namespaces whose jobs may be run from here (RBAC in the deployment). A
catalog job with "run": false never offers Run now, whatever RBAC allows.
"""
from __future__ import annotations

import copy
import json
import os
import re
import time
from typing import Any

import access
from health import K8S, SA

CATALOG = os.environ.get("NAV_JOBS_CATALOG", "").strip()
KINDS = {"cronjob", "github", "host"}
ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
PARAM_NAME = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
PARAM_MAX = 4096          # characters per value, whatever the pattern allows
JOB_NAME = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")


# --- the catalog -----------------------------------------------------------
def load(path: str | None = None) -> dict[str, Any] | None:
    """The catalog, checked; None when none is configured."""
    path = CATALOG if path is None else path
    if not path:
        return None
    with open(path, encoding="utf-8") as fh:
        cat = json.load(fh)
    return check(cat)


def check(cat: dict[str, Any]) -> dict[str, Any]:
    groups = [g["name"] for g in cat.get("groups", [])]
    seen = set()
    for j in cat.get("jobs", []):
        if not ID.match(j.get("id", "")) or j["id"] in seen:
            raise ValueError(f"job id {j.get('id')!r}: missing, malformed or repeated")
        seen.add(j["id"])
        if j.get("kind") not in KINDS:
            raise ValueError(f"job {j['id']}: kind must be one of {sorted(KINDS)}")
        if j.get("group") not in groups:
            raise ValueError(f"job {j['id']}: group {j.get('group')!r} is not in groups")
        if j["kind"] == "cronjob" and not (j.get("namespace") and j.get("cronjob")):
            raise ValueError(f"job {j['id']}: a cronjob needs namespace and cronjob")
        if j["kind"] == "github" and not j.get("workflow"):
            raise ValueError(f"job {j['id']}: a github job needs workflow")
        if "params" in j:
            if j["kind"] != "cronjob" or not isinstance(j["params"], list):
                raise ValueError(f"job {j['id']}: params is a list, and only for a cronjob")
            names = set()
            for p in j["params"]:
                name, pat = (p or {}).get("name", ""), (p or {}).get("pattern", "")
                if not PARAM_NAME.match(name) or name in names:
                    raise ValueError(f"job {j['id']}: param name {name!r} missing, malformed or repeated")
                names.add(name)
                try:
                    re.compile(pat)
                except (re.error, TypeError):
                    raise ValueError(f"job {j['id']}: param {name}: pattern {pat!r} is not a regex")
                if not pat:
                    raise ValueError(f"job {j['id']}: param {name} needs a pattern")
    return cat


def check_params(j: dict[str, Any], given: Any) -> dict[str, str]:
    """The run's parameters, each checked against the catalog. ValueError on
    anything not declared, not a string, or not matching its pattern in full."""
    if given is None or given == {}:
        return {}
    if not isinstance(given, dict):
        raise ValueError("params: an object of NAME: value")
    declared = {p["name"]: p["pattern"] for p in j.get("params") or []}
    if not declared:
        raise ValueError(f"{j['name']} takes no parameters")
    out = {}
    for name, value in given.items():
        if name not in declared:
            raise ValueError(f"{j['name']} takes no parameter {name!r} (only {', '.join(sorted(declared))})")
        if not isinstance(value, str) or len(value) > PARAM_MAX or not re.fullmatch(declared[name], value):
            raise ValueError(f"{name}: not a value this job accepts")
        out[name] = value
    return out


# --- cron text --------------------------------------------------------------
CRON_FIELD = re.compile(r"^[0-9A-Za-z*/,\-?]+$")
CRON_MACROS = {"@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"}


def valid_cron(s: str) -> bool:
    s = s.strip()
    if s in CRON_MACROS:
        return True
    parts = s.split()
    return len(parts) == 5 and all(CRON_FIELD.match(p) for p in parts)


# --- the CronJob's manifest, edited as text ---------------------------------
DOC_SPLIT = re.compile(r"(?m)^---[ \t]*$")


def edit_manifest(text: str, name: str, schedule: str | None = None, suspend: bool | None = None) -> str:
    """The file with one CronJob's spec.schedule and/or spec.suspend changed.

    Text in, text out: comments and layout stay (a YAML round trip would lose
    them). The CronJob is the document with `kind: CronJob` whose metadata
    name is `name`; its top-level spec keys are indented two spaces.
    """
    parts = DOC_SPLIT.split(text)
    seps = DOC_SPLIT.findall(text)
    want_name = re.compile(r"(?m)^  name:[ \t]*[\"']?" + re.escape(name) + r"[\"']?[ \t]*(#.*)?$")
    for i, doc in enumerate(parts):
        if not re.search(r"(?m)^kind:[ \t]*CronJob[ \t]*$", doc) or not want_name.search(doc):
            continue
        sched = re.search(r"(?m)^  schedule:[ \t]*(\"[^\"]*\"|'[^']*'|[^#\n]*?)[ \t]*(#.*)?$", doc)
        if not sched:
            raise ValueError(f"CronJob {name}: no spec.schedule line in the manifest")
        if schedule is not None:
            if not valid_cron(schedule):
                raise ValueError(f"{schedule!r} is not a cron schedule (five fields)")
            comment = f"   {sched.group(2)}" if sched.group(2) else ""
            line = f'  schedule: "{schedule.strip()}"{comment}'
            doc = doc[:sched.start()] + line + doc[sched.end():]
            sched = re.search(r"(?m)^  schedule:.*$", doc)
        if suspend is not None:
            sus = re.search(r"(?m)^  suspend:[ \t]*\S+[^\n]*$", doc)
            if sus:
                doc = doc[:sus.start()] + f"  suspend: {'true' if suspend else 'false'}" + doc[sus.end():]
            elif suspend:
                doc = doc[:sched.end()] + "\n  suspend: true" + doc[sched.end():]
        parts[i] = doc
        out = parts[0]
        for sep, part in zip(seps, parts[1:]):
            out += sep + part
        return out
    raise ValueError(f"no CronJob named {name} in the manifest")


# --- live state ---------------------------------------------------------------
def _when(job: dict[str, Any]) -> str:
    return job.get("metadata", {}).get("creationTimestamp", "")


def job_state(job: dict[str, Any]) -> str:
    st = job.get("status", {})
    for c in st.get("conditions") or []:
        if c.get("status") == "True" and c.get("type") in ("Complete", "SuccessCriteriaMet"):
            return "ok"
        if c.get("status") == "True" and c.get("type") in ("Failed", "FailureTarget"):
            return "failed"
    if st.get("active"):
        return "running"
    if st.get("succeeded"):
        return "ok"
    return "pending"


def cronjob_live(cj: dict[str, Any] | None, jobs: list[dict[str, Any]]) -> dict[str, Any]:
    """What the page shows for one CronJob: its schedule and the latest run."""
    if cj is None:
        return {"found": False}
    spec, st, uid = cj.get("spec", {}), cj.get("status", {}), cj["metadata"].get("uid")
    mine = [j for j in jobs if any(o.get("uid") == uid for o in j["metadata"].get("ownerReferences") or [])]
    mine.sort(key=_when, reverse=True)
    last = None
    if mine:
        j = mine[0]
        last = {"name": j["metadata"]["name"], "state": job_state(j),
                "started": j.get("status", {}).get("startTime") or _when(j),
                "finished": j.get("status", {}).get("completionTime"),
                "manual": (j["metadata"].get("annotations") or {}).get("cronjob.kubernetes.io/instantiate") == "manual"}
    return {"found": True, "schedule": spec.get("schedule"), "tz": spec.get("timeZone"),
            "suspended": bool(spec.get("suspend")), "last_scheduled": st.get("lastScheduleTime"),
            "last_success": st.get("lastSuccessfulTime"), "running": len(st.get("active") or []),
            "last": last}


def job_from_cronjob(cj: dict[str, Any], who: str, now: float | None = None,
                     env: dict[str, str] | None = None) -> dict[str, Any]:
    """The Job `kubectl create job --from=cronjob/<name>` would create, plus
    `env` (already checked) set in every container."""
    meta = cj["metadata"]
    tmpl = copy.deepcopy(cj["spec"]["jobTemplate"])
    stamp = time.strftime("%m%d%H%M%S", time.gmtime(now or time.time()))
    name = f"{meta['name'][:63 - len(stamp) - 5]}-nav-{stamp}"
    annotations = dict((tmpl.get("metadata") or {}).get("annotations") or {})
    annotations["cronjob.kubernetes.io/instantiate"] = "manual"
    annotations["nav/started-by"] = who
    if env:
        annotations["nav/params"] = json.dumps(env, sort_keys=True)
        for c in tmpl["spec"]["template"]["spec"].get("containers") or []:
            rest = [e for e in c.get("env") or [] if e.get("name") not in env]
            c["env"] = rest + [{"name": k, "value": v} for k, v in sorted(env.items())]
    return {
        "apiVersion": "batch/v1", "kind": "Job",
        "metadata": {"name": name, "namespace": meta["namespace"],
                     "labels": dict((tmpl.get("metadata") or {}).get("labels") or {}),
                     "annotations": annotations,
                     "ownerReferences": [{"apiVersion": "batch/v1", "kind": "CronJob", "name": meta["name"],
                                          "uid": meta["uid"], "controller": True}]},
        "spec": tmpl["spec"],
    }


def _k8s():
    import httpx
    with open(f"{SA}/token") as fh:
        token = fh.read().strip()
    return httpx.AsyncClient(base_url=K8S, verify=f"{SA}/ca.crt", timeout=15,
                             headers={"Authorization": f"Bearer {token}"})


def in_cluster() -> bool:
    return os.path.exists(f"{SA}/token")


_GH_CACHE: dict[str, Any] = {"at": 0.0, "runs": {}}


async def _github_runs(workflows: list[str]) -> dict[str, Any]:
    """Each workflow's latest run, cached a minute (three calls per page load otherwise)."""
    if not access.enabled() or not workflows:
        return {}
    if time.time() - _GH_CACHE["at"] < 60 and set(workflows) <= set(_GH_CACHE["runs"]):
        return _GH_CACHE["runs"]
    out: dict[str, Any] = {}
    async with access._client() as gh:
        for wf in workflows:
            try:
                r = await gh.get(f"/repos/{access.REPO}/actions/workflows/{wf}/runs", params={"per_page": 1})
                r.raise_for_status()
                runs = r.json().get("workflow_runs") or []
                if runs:
                    x = runs[0]
                    state = {"success": "ok", "failure": "failed", "cancelled": "failed",
                             "timed_out": "failed"}.get(x.get("conclusion") or "", "running"
                                                         if x.get("status") != "completed" else "unknown")
                    out[wf] = {"state": state, "started": x.get("run_started_at") or x.get("created_at"),
                               "url": x.get("html_url"), "event": x.get("event")}
                else:
                    out[wf] = None
            except Exception as exc:  # one unreadable workflow leaves the others
                out[wf] = {"state": "unknown", "error": type(exc).__name__}
    _GH_CACHE.update(at=time.time(), runs=out)
    return out


async def status(cat: dict[str, Any]) -> dict[str, Any]:
    """The catalog with each job's live state under "live"."""
    cronjobs: dict[tuple[str, str], dict[str, Any]] = {}
    jobs: list[dict[str, Any]] = []
    cluster_error = None
    if any(j["kind"] == "cronjob" for j in cat["jobs"]):
        if not in_cluster():
            cluster_error = "not running in a cluster"
        else:
            try:
                async with _k8s() as k:
                    a = await k.get("/apis/batch/v1/cronjobs")
                    b = await k.get("/apis/batch/v1/jobs")
                    a.raise_for_status()
                    b.raise_for_status()
                for cj in a.json().get("items", []):
                    cronjobs[(cj["metadata"]["namespace"], cj["metadata"]["name"])] = cj
                jobs = b.json().get("items", [])
            except Exception as exc:
                cluster_error = f"could not read the cluster ({type(exc).__name__})"
    gh = await _github_runs([j["workflow"] for j in cat["jobs"] if j["kind"] == "github"])
    out = []
    for j in cat["jobs"]:
        row = dict(j)
        if j["kind"] == "cronjob":
            row["live"] = ({"error": cluster_error} if cluster_error else
                           cronjob_live(cronjobs.get((j["namespace"], j["cronjob"])), jobs))
            row["can_edit"] = bool(j.get("manifest")) and access.enabled()
        elif j["kind"] == "github":
            row["live"] = {"last": gh.get(j["workflow"])} if access.enabled() else {"error": "GitHub not configured"}
        else:
            row["live"] = {}
        row["can_run"] = bool(j.get("run")) and j["kind"] in ("cronjob", "github") and (
            in_cluster() if j["kind"] == "cronjob" else access.enabled())
        out.append(row)
    return {"groups": cat.get("groups", []), "jobs": out, "can_pr": access.enabled()}


async def run(cat: dict[str, Any], job_id: str, who: str, params: Any = None) -> dict[str, Any]:
    j = next((x for x in cat["jobs"] if x["id"] == job_id), None)
    if j is None:
        raise KeyError(job_id)
    if not j.get("run"):
        raise PermissionError(f"{j['name']} is not run from nav")
    env = check_params(j, params)   # ValueError before anything is created
    if j["kind"] == "cronjob":
        async with _k8s() as k:
            r = await k.get(f"/apis/batch/v1/namespaces/{j['namespace']}/cronjobs/{j['cronjob']}")
            r.raise_for_status()
            body = job_from_cronjob(r.json(), who, env=env)
            c = await k.post(f"/apis/batch/v1/namespaces/{j['namespace']}/jobs", json=body)
            if c.status_code >= 400:
                raise RuntimeError(f"the cluster refused: {c.status_code} {c.json().get('message', '')[:200]}")
            name = c.json()["metadata"]["name"]
            return {"started": name, "namespace": j["namespace"],
                    "status": f"api/admin/jobs/{j['id']}/runs/by-name/{name}"}
    if env:
        raise ValueError("only a cronjob takes parameters")
    if j["kind"] == "github":
        async with access._client() as gh:
            r = await gh.post(f"/repos/{access.REPO}/actions/workflows/{j['workflow']}/dispatches",
                              json={"ref": access.BASE})
            if r.status_code >= 400:
                raise RuntimeError(f"GitHub refused: {r.status_code} {r.json().get('message', '')[:200]}")
        _GH_CACHE["at"] = 0.0
        return {"started": j["workflow"]}
    raise PermissionError("a host job is run on its host")


async def propose(cat: dict[str, Any], changes: list[dict[str, Any]], who: str) -> str:
    """One PR with every staged schedule / pause change. Returns its URL."""
    byid = {j["id"]: j for j in cat["jobs"]}
    files: dict[str, str] = {}
    lines = []
    for ch in changes:
        j = byid.get(ch.get("id"))
        if j is None or j["kind"] != "cronjob" or not j.get("manifest"):
            raise ValueError(f"{ch.get('id')}: its schedule is not edited from nav")
        path = j["manifest"]
        if path not in files:
            files[path] = await _read(path)
        sched = ch.get("schedule")
        sus = ch.get("suspend")
        files[path] = edit_manifest(files[path], j["cronjob"], schedule=sched,
                                    suspend=None if sus is None else bool(sus))
        what = []
        if sched is not None:
            what.append(f"schedule `{sched}`")
        if sus is not None:
            what.append("paused" if sus else "resumed")
        lines.append(f"- **{j['name']}** (`{j['namespace']}/{j['cronjob']}`): {', '.join(what)}")
    if not lines:
        raise ValueError("nothing to change")
    title = "jobs: " + ("; ".join(byid[c["id"]]["name"] for c in changes))[:60]
    body = "Staged on nav's Jobs page.\n\n" + "\n".join(lines)
    return await access.open_pr(files, title, body, who, prefix="nav-jobs")


async def _read(path: str) -> str:
    import base64
    async with access._client() as gh:
        r = await gh.get(f"/repos/{access.REPO}/contents/{path}", params={"ref": access.BASE})
        r.raise_for_status()
        return base64.b64decode(r.json()["content"]).decode()


async def run_status(cat: dict[str, Any], job_id: str, name: str, tail: int = 50) -> dict[str, Any] | None:
    """One run of a catalogued CronJob, live from the cluster: its state and
    the end of its log. None when the cluster no longer has it (the caller
    falls back to the recorded row). A Job not made by this entry's CronJob
    is refused, so this reads nothing the catalog doesn't list."""
    j = next((x for x in cat["jobs"] if x["id"] == job_id), None)
    if j is None or j["kind"] != "cronjob":
        raise KeyError(job_id)
    if not JOB_NAME.match(name):
        raise ValueError("not a Job name")
    async with _k8s() as k:
        r = await k.get(f"/apis/batch/v1/namespaces/{j['namespace']}/jobs/{name}")
        if r.status_code == 404:
            return None
        r.raise_for_status()
        job = r.json()
    owners = job["metadata"].get("ownerReferences") or []
    if not any(o.get("kind") == "CronJob" and o.get("name") == j["cronjob"] for o in owners):
        raise PermissionError(f"{name} is not a run of {j['name']}")
    row = run_row(job, job_id)
    try:
        log = await logs(j["namespace"], name, tail=tail)
    except Exception:
        log = None
    params = (job["metadata"].get("annotations") or {}).get("nav/params")
    return {"name": name, "job_id": job_id, "state": row["state"], "started_at": row["started_at"],
            "finished_at": row["finished_at"], "started_by": row["started_by"],
            "params": json.loads(params) if params else {}, "log": log, "log_source": "live" if log is not None else "none"}


# --- logs and history ---------------------------------------------------------
LOG_TAIL = 400            # lines kept per run (and shown for a live one)
LOG_BYTES = 256 * 1024
KEEP_DAYS = 180
EVERY = 60                # seconds between recorder rounds


async def logs(namespace: str, job_name: str, tail: int = LOG_TAIL) -> str | None:
    """The end of a Job's log: every container of every pod it made (init
    containers first). None when its pods are gone."""
    async with _k8s() as k:
        r = await k.get(f"/api/v1/namespaces/{namespace}/pods", params={"labelSelector": f"job-name={job_name}"})
        r.raise_for_status()
        pods = sorted(r.json().get("items", []), key=_when)
        if not pods:
            return None
        parts = []
        for p in pods:
            spec = p.get("spec", {})
            names = [c["name"] for c in spec.get("initContainers") or []] + [c["name"] for c in spec.get("containers") or []]
            for c in names:
                lg = await k.get(f"/api/v1/namespaces/{namespace}/pods/{p['metadata']['name']}/log",
                                 params={"container": c, "tailLines": tail, "limitBytes": LOG_BYTES})
                text = lg.text if lg.status_code == 200 else f"(no log: {lg.status_code})"
                if len(pods) > 1 or len(names) > 1:
                    parts.append(f"== {p['metadata']['name']} / {c} ==")
                parts.append(text.rstrip("\n"))
        return "\n".join(parts)


def run_row(job: dict[str, Any], job_id: str) -> dict[str, Any]:
    """A Kubernetes Job as a job_runs row."""
    m, st = job["metadata"], job.get("status", {})
    ann = m.get("annotations") or {}
    return {"uid": m["uid"], "job_id": job_id, "namespace": m["namespace"], "name": m["name"],
            "started_at": st.get("startTime") or m.get("creationTimestamp"),
            "finished_at": st.get("completionTime") or next(
                (c.get("lastTransitionTime") for c in st.get("conditions") or []
                 if c.get("type") in ("Failed", "FailureTarget") and c.get("status") == "True"), None),
            "state": job_state(job),
            "manual": ann.get("cronjob.kubernetes.io/instantiate") == "manual",
            "started_by": ann.get("nav/started-by")}


def catalogued_runs(cat: dict[str, Any], cronjobs: list[dict[str, Any]], jobs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every Job made by a catalogued CronJob, as rows."""
    ids = {(j["namespace"], j["cronjob"]): j["id"] for j in cat["jobs"] if j["kind"] == "cronjob"}
    by_uid = {}
    for cj in cronjobs:
        jid = ids.get((cj["metadata"]["namespace"], cj["metadata"]["name"]))
        if jid:
            by_uid[cj["metadata"]["uid"]] = jid
    out = []
    for j in jobs:
        jid = next((by_uid[o["uid"]] for o in j["metadata"].get("ownerReferences") or [] if o.get("uid") in by_uid), None)
        if jid:
            out.append(run_row(j, jid))
    return out


async def record(pool, cat: dict[str, Any]) -> None:
    """One recorder round: upsert every run; keep the log tail of runs that finished."""
    async with _k8s() as k:
        a = await k.get("/apis/batch/v1/cronjobs")
        b = await k.get("/apis/batch/v1/jobs")
        a.raise_for_status()
        b.raise_for_status()
    rows = catalogued_runs(cat, a.json().get("items", []), b.json().get("items", []))
    async with pool.connection() as conn:
        for r in rows:
            await conn.execute(
                """INSERT INTO job_runs (uid, job_id, namespace, name, started_at, finished_at, state, manual, started_by)
                   VALUES (%(uid)s, %(job_id)s, %(namespace)s, %(name)s, %(started_at)s, %(finished_at)s,
                           %(state)s, %(manual)s, %(started_by)s)
                   ON CONFLICT (uid) DO UPDATE SET finished_at = EXCLUDED.finished_at, state = EXCLUDED.state,
                       started_at = EXCLUDED.started_at, updated_at = now()""", r)
        # Runs the cluster no longer lists but we last saw running: gone before
        # finishing (deleted, or TTL'd between rounds). Say so rather than
        # leave them "running" forever.
        live = [r["uid"] for r in rows]
        await conn.execute(
            """UPDATE job_runs SET state = 'gone', updated_at = now()
               WHERE state IN ('running', 'pending') AND NOT (uid = ANY(%s))""", (live,))
        cur = await conn.execute(
            """SELECT uid, namespace, name FROM job_runs
               WHERE state IN ('ok', 'failed') AND log_tail IS NULL AND uid = ANY(%s)""", (live,))
        todo = await cur.fetchall()
        for t in todo:
            try:
                text = await logs(t["namespace"], t["name"])
            except Exception:
                continue  # try again next round
            await conn.execute("UPDATE job_runs SET log_tail = %s WHERE uid = %s", (text or "", t["uid"]))
        await conn.execute("DELETE FROM job_runs WHERE started_at < now() - make_interval(days => %s)", (KEEP_DAYS,))


async def loop(pool) -> None:
    import asyncio
    import logging
    log = logging.getLogger("nav.jobs")
    if not in_cluster():
        log.info("no service account token: job history off")
        return
    while True:
        try:
            cat = load()
            if cat is None:
                return
            await record(pool, cat)
        except Exception as exc:  # a failed round leaves the last rows standing
            log.warning("job recorder round failed: %s", exc)
        await asyncio.sleep(EVERY)


async def typical(pool, job_ids: list[str]) -> dict[str, float]:
    """Median seconds of each job's last 10 successful runs: the yardstick for
    a running one's progress bar (jobs report no progress of their own)."""
    if not job_ids:
        return {}
    async with pool.connection() as conn:
        cur = await conn.execute(
            """SELECT job_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS median FROM (
                 SELECT job_id, EXTRACT(EPOCH FROM finished_at - started_at) AS secs,
                        row_number() OVER (PARTITION BY job_id ORDER BY started_at DESC) AS n
                 FROM job_runs WHERE state = 'ok' AND finished_at IS NOT NULL AND job_id = ANY(%s)) x
               WHERE n <= 10 GROUP BY job_id""", (job_ids,))
        return {r["job_id"]: float(r["median"]) for r in await cur.fetchall()}
