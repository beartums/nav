import unittest

import jobs

MANIFEST = """# A comment that must survive.
apiVersion: v1
kind: ConfigMap
metadata:
  name: backup
data:
  schedule: "not this one"
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: immich-db-backup
  namespace: immich
spec:
  schedule: "15 2 * * *"   # after Authentik's
  concurrencyPolicy: Forbid
  jobTemplate:
    spec:
      template:
        spec:
          containers: []
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: other
spec:
  schedule: 0 4 * * *
  suspend: false
  jobTemplate: {}
"""


class Manifest(unittest.TestCase):
    def test_schedule_keeps_comment_and_other_docs(self):
        out = jobs.edit_manifest(MANIFEST, "immich-db-backup", schedule="30 3 * * *")
        self.assertIn('  schedule: "30 3 * * *"   # after Authentik\'s', out)
        self.assertIn('schedule: "not this one"', out)
        self.assertIn("schedule: 0 4 * * *", out)
        self.assertTrue(out.startswith("# A comment that must survive."))
        self.assertEqual(out.count("---"), 2)

    def test_suspend_inserted_after_schedule(self):
        out = jobs.edit_manifest(MANIFEST, "immich-db-backup", suspend=True)
        self.assertIn('  schedule: "15 2 * * *"   # after Authentik\'s\n  suspend: true\n  concurrencyPolicy', out)

    def test_suspend_replaced(self):
        out = jobs.edit_manifest(MANIFEST, "other", suspend=True)
        self.assertIn("  suspend: true\n  jobTemplate", out)
        self.assertNotIn("suspend: false", out)

    def test_resume_without_line_is_noop(self):
        self.assertEqual(jobs.edit_manifest(MANIFEST, "immich-db-backup", suspend=False), MANIFEST)

    def test_unknown_or_bad(self):
        with self.assertRaises(ValueError):
            jobs.edit_manifest(MANIFEST, "nope", schedule="0 1 * * *")
        with self.assertRaises(ValueError):
            jobs.edit_manifest(MANIFEST, "other", schedule="every day")

    def test_valid_cron(self):
        for ok in ("0 3 * * *", "*/15 * * * *", "0 14 * * 1,4", "@daily"):
            self.assertTrue(jobs.valid_cron(ok), ok)
        for bad in ("0 3 * *", "rm -rf /", "0 3 * * * *"):
            self.assertFalse(jobs.valid_cron(bad), bad)


CJ = {"metadata": {"name": "immich-db-backup", "namespace": "immich", "uid": "cj-1"},
      "spec": {"schedule": "15 2 * * *", "suspend": False,
               "jobTemplate": {"metadata": {"labels": {"app": "x"}}, "spec": {"template": {"spec": {}}}}},
      "status": {"lastScheduleTime": "2026-11-29T02:15:00Z", "lastSuccessfulTime": "2026-11-29T02:16:34Z"}}


def job(name, uid, created, **status):
    return {"metadata": {"name": name, "namespace": "immich", "uid": uid, "creationTimestamp": created,
                         "ownerReferences": [{"uid": "cj-1"}]}, "status": status}


class Live(unittest.TestCase):
    def test_from_cronjob(self):
        b = jobs.job_from_cronjob(CJ, "eric", now=0)
        self.assertEqual(b["metadata"]["ownerReferences"][0]["uid"], "cj-1")
        self.assertEqual(b["metadata"]["annotations"]["cronjob.kubernetes.io/instantiate"], "manual")
        self.assertEqual(b["metadata"]["annotations"]["nav/started-by"], "eric")
        self.assertLessEqual(len(b["metadata"]["name"]), 63)
        self.assertEqual(b["spec"], CJ["spec"]["jobTemplate"]["spec"])

    def test_state_and_latest(self):
        js = [job("a", "1", "2026-11-28T02:15:00Z", succeeded=1, conditions=[{"type": "Complete", "status": "True"}]),
              job("b", "2", "2026-11-29T02:15:00Z", active=1, startTime="2026-11-29T02:15:01Z")]
        live = jobs.cronjob_live(CJ, js)
        self.assertEqual(live["last"]["name"], "b")
        self.assertEqual(live["last"]["state"], "running")
        self.assertEqual(jobs.job_state(js[0]), "ok")
        self.assertEqual(jobs.job_state({"status": {"conditions": [{"type": "Failed", "status": "True"}]}}), "failed")
        self.assertEqual(jobs.cronjob_live(None, []), {"found": False})

    def test_catalogued_runs(self):
        cat = {"jobs": [{"id": "immich-db", "kind": "cronjob", "namespace": "immich", "cronjob": "immich-db-backup"}]}
        stray = {"metadata": {"name": "z", "namespace": "x", "uid": "9", "ownerReferences": [{"uid": "other"}]}, "status": {}}
        rows = jobs.catalogued_runs(cat, [CJ], [job("a", "1", "2026-11-28T02:15:00Z",
                                                    conditions=[{"type": "Failed", "status": "True",
                                                                 "lastTransitionTime": "2026-11-28T02:20:00Z"}]), stray])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["job_id"], "immich-db")
        self.assertEqual(rows[0]["state"], "failed")
        self.assertEqual(rows[0]["finished_at"], "2026-11-28T02:20:00Z")


class Catalog(unittest.TestCase):
    def test_check(self):
        good = {"groups": [{"name": "Backups"}],
                "jobs": [{"id": "a", "name": "A", "group": "Backups", "kind": "host"}]}
        self.assertIs(jobs.check(good), good)
        for bad in ({"groups": [], "jobs": [{"id": "a", "group": "Backups", "kind": "host"}]},
                    {"groups": [{"name": "B"}], "jobs": [{"id": "a", "group": "B", "kind": "cron"}]},
                    {"groups": [{"name": "B"}], "jobs": [{"id": "a", "group": "B", "kind": "cronjob"}]},
                    {"groups": [{"name": "B"}], "jobs": [{"id": "a", "group": "B", "kind": "host"},
                                                         {"id": "a", "group": "B", "kind": "host"}]}):
            with self.assertRaises(ValueError):
                jobs.check(bad)


PJOB = {"id": "repair", "name": "Repair", "kind": "cronjob", "namespace": "tools", "cronjob": "repair", "run": True,
        "params": [{"name": "ITEM_IDS", "pattern": "^[0-9]+(,[0-9]+){0,199}$"}]}
CJ_ENV = {"metadata": {"name": "repair", "namespace": "tools", "uid": "cj-2"},
          "spec": {"jobTemplate": {"spec": {"template": {"spec": {"containers": [
              {"name": "a", "env": [{"name": "TZ", "value": "UTC"}, {"name": "ITEM_IDS", "value": "old"}]},
              {"name": "b"}]}}}}}}


class Params(unittest.TestCase):
    def test_accepts_declared_and_matching(self):
        self.assertEqual(jobs.check_params(PJOB, {"ITEM_IDS": "1,22,333"}), {"ITEM_IDS": "1,22,333"})
        self.assertEqual(jobs.check_params(PJOB, None), {})
        self.assertEqual(jobs.check_params(PJOB, {}), {})

    def test_refuses(self):
        for bad in ({"OTHER": "1"}, {"ITEM_IDS": "1;rm -rf /"}, {"ITEM_IDS": "1,"}, {"ITEM_IDS": ""},
                    {"ITEM_IDS": 1}, {"ITEM_IDS": "1\n2"}, {"ITEM_IDS": ",".join(["1"] * 201)}, ["ITEM_IDS"], "x"):
            with self.assertRaises(ValueError, msg=repr(bad)):
                jobs.check_params(PJOB, bad)
        with self.assertRaises(ValueError):
            jobs.check_params({**PJOB, "params": []}, {"ITEM_IDS": "1"})
        with self.assertRaises(ValueError):
            jobs.check_params({k: v for k, v in PJOB.items() if k != "params"}, {"ITEM_IDS": "1"})

    def test_env_added_to_every_container_and_replaces(self):
        b = jobs.job_from_cronjob(CJ_ENV, "eric", now=0, env={"ITEM_IDS": "5,6"})
        a, c = b["spec"]["template"]["spec"]["containers"]
        self.assertEqual(a["env"], [{"name": "TZ", "value": "UTC"}, {"name": "ITEM_IDS", "value": "5,6"}])
        self.assertEqual(c["env"], [{"name": "ITEM_IDS", "value": "5,6"}])
        self.assertEqual(b["metadata"]["annotations"]["nav/params"], '{"ITEM_IDS": "5,6"}')
        # the CronJob itself is untouched
        self.assertEqual(CJ_ENV["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"][1]["value"], "old")
        self.assertNotIn("env", CJ_ENV["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][1])

    def test_no_env_no_annotation(self):
        b = jobs.job_from_cronjob(CJ_ENV, "eric", now=0)
        self.assertNotIn("nav/params", b["metadata"]["annotations"])

    def test_catalog_params_checked(self):
        cat = lambda p, kind="cronjob": {"groups": [{"name": "G"}], "jobs": [
            {"id": "a", "name": "A", "group": "G", "kind": kind, "namespace": "n", "cronjob": "c", "workflow": "w", "params": p}]}
        self.assertTrue(jobs.check(cat([{"name": "ITEM_IDS", "pattern": "^[0-9]+$"}])))
        for bad in ([{"name": "lower", "pattern": "x"}], [{"name": "A", "pattern": "("}], [{"name": "A"}],
                    [{"name": "A", "pattern": "x"}, {"name": "A", "pattern": "y"}], "A"):
            with self.assertRaises(ValueError, msg=repr(bad)):
                jobs.check(cat(bad))
        with self.assertRaises(ValueError):
            jobs.check(cat([{"name": "A", "pattern": "x"}], kind="github"))

    def test_run_refuses_bad_params_before_touching_the_cluster(self):
        import asyncio
        def boom():
            raise AssertionError("the cluster must not be called")
        orig, jobs._k8s = jobs._k8s, boom
        try:
            with self.assertRaises(ValueError):
                asyncio.run(jobs.run({"jobs": [PJOB]}, "repair", "eric", {"ITEM_IDS": "x"}))
        finally:
            jobs._k8s = orig


if __name__ == "__main__":
    unittest.main()
