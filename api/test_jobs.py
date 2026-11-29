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


if __name__ == "__main__":
    unittest.main()
