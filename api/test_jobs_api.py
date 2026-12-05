"""Run now with parameters, and the by-name status a caller polls (app.py + jobs.py)."""
import json
import os
import tempfile
import unittest

os.environ.setdefault("NAV_DSN", "postgresql://unused/none")
try:
    from fastapi.testclient import TestClient  # noqa: E402
    import app as nav  # noqa: E402
except ImportError as e:  # CI's unit job is stdlib-only (no fastapi/httpx)
    raise unittest.SkipTest(f"app needs requirements.txt: {e}")
import jobs  # noqa: E402

CAT = {"groups": [{"name": "G"}], "jobs": [
    {"id": "repair", "name": "Repair", "group": "G", "kind": "cronjob", "namespace": "tools", "cronjob": "repair",
     "run": True, "params": [{"name": "ITEM_IDS", "pattern": "^[0-9]+(,[0-9]+){0,199}$"}]},
    {"id": "plain", "name": "Plain", "group": "G", "kind": "cronjob", "namespace": "tools", "cronjob": "plain",
     "run": True}]}
CRONJOB = {"metadata": {"name": "repair", "namespace": "tools", "uid": "cj-9"},
           "spec": {"jobTemplate": {"spec": {"template": {"spec": {"containers": [{"name": "c"}]}}}}}}


class Resp:
    def __init__(self, status, body=None, text=""):
        self.status_code, self._body, self.text = status, body, text

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            import httpx
            raise httpx.HTTPStatusError("x", request=None, response=None)


class FakeK8s:
    def __init__(self, store):
        self.store = store

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def get(self, path, params=None):
        if path.endswith("/cronjobs/repair") or path.endswith("/cronjobs/plain"):
            return Resp(200, CRONJOB)
        if "/jobs/" in path:
            name = path.rsplit("/", 1)[1]
            return Resp(200, self.store[name]) if name in self.store else Resp(404, {})
        if path.endswith("/pods"):
            return Resp(200, {"items": [{"metadata": {"name": "p1", "creationTimestamp": "t"},
                                         "spec": {"containers": [{"name": "c"}]}}]})
        if path.endswith("/log"):
            return Resp(200, text="line 1\nline 2\n")
        return Resp(404, {})

    async def post(self, path, json=None):
        self.store[json["metadata"]["name"]] = {**json, "metadata": {**json["metadata"], "uid": "u"},
                                                "status": {"active": 1, "startTime": "2026-12-04T10:00:00Z"}}
        self.store["posted"] = json
        return Resp(201, json)


class RunWithParams(unittest.TestCase):
    def setUp(self):
        fh = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        json.dump(CAT, fh)
        fh.close()
        self.path = fh.name
        self.saved = (jobs.CATALOG, jobs._k8s, jobs.in_cluster, set(nav.ADMINS))
        self.store = {}
        jobs.CATALOG = self.path
        jobs._k8s = lambda: FakeK8s(self.store)
        jobs.in_cluster = lambda: True
        nav.ADMINS.add("admin@x")
        self.c = TestClient(nav.app)
        self.h = {nav.IDENTITY_HEADER: "admin@x"}

    def tearDown(self):
        jobs.CATALOG, jobs._k8s, jobs.in_cluster, admins = self.saved
        nav.ADMINS.clear()
        nav.ADMINS.update(admins)
        os.unlink(self.path)

    def test_run_with_params_then_poll(self):
        r = self.c.post("/api/admin/jobs/repair/run", json={"params": {"ITEM_IDS": "3,4"}}, headers=self.h)
        self.assertEqual(r.status_code, 200, r.text)
        got = r.json()
        env = self.store["posted"]["spec"]["template"]["spec"]["containers"][0]["env"]
        self.assertEqual(env, [{"name": "ITEM_IDS", "value": "3,4"}])
        self.assertEqual(got["status"], f"api/admin/jobs/repair/runs/by-name/{got['started']}")
        s = self.c.get("/" + got["status"], headers=self.h)
        self.assertEqual(s.status_code, 200, s.text)
        self.assertEqual(s.json()["state"], "running")
        self.assertEqual(s.json()["params"], {"ITEM_IDS": "3,4"})
        self.assertIn("line 2", s.json()["log"])

    def test_no_body_still_runs(self):
        r = self.c.post("/api/admin/jobs/plain/run", headers=self.h)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotIn("env", self.store["posted"]["spec"]["template"]["spec"]["containers"][0])

    def test_refusals(self):
        for job, body in (("repair", {"params": {"ITEM_IDS": "1;x"}}), ("repair", {"params": {"OTHER": "1"}}),
                          ("plain", {"params": {"ITEM_IDS": "1"}}), ("repair", ["x"])):
            r = self.c.post(f"/api/admin/jobs/{job}/run", json=body, headers=self.h)
            self.assertEqual(r.status_code, 400, (job, body, r.text))
        self.assertNotIn("posted", self.store)
        r = self.c.post("/api/admin/jobs/repair/run", content=b"{nope", headers=self.h)
        self.assertEqual(r.status_code, 400)

    def test_admin_only(self):
        r = self.c.post("/api/admin/jobs/repair/run", json={"params": {"ITEM_IDS": "1"}},
                        headers={nav.IDENTITY_HEADER: "someone@x"})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.c.get("/api/admin/jobs/repair/runs/by-name/x",
                                    headers={nav.IDENTITY_HEADER: "someone@x"}).status_code, 403)

    def test_status_refuses_a_job_of_another_cronjob(self):
        self.store["stranger"] = {"metadata": {"name": "stranger", "namespace": "tools", "uid": "s",
                                               "ownerReferences": [{"kind": "CronJob", "name": "other"}]},
                                  "status": {}}
        self.assertEqual(self.c.get("/api/admin/jobs/repair/runs/by-name/stranger", headers=self.h).status_code, 403)
        self.assertEqual(self.c.get("/api/admin/jobs/repair/runs/by-name/Bad_Name", headers=self.h).status_code, 400)


if __name__ == "__main__":
    unittest.main()
