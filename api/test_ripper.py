"""The ARM widget's data (ripper.py) and the activity shape's contract."""
import unittest

import ripper
from widgets import check_shape

BUSY = {"state": "busy", "now": {"title": "Some Band Some Album (2008)", "step": "reading",
                                 "track": 7, "track_title": "Track Seven", "done": 5, "total": 14,
                                 "started": 1794715083.0},
        "recent": [{"title": "Other Band Another Album (2005)", "status": "success",
                    "finished": 1794713734.1, "took": 632, "tracks": 17, "error": None},
                   {"title": "Unidentified disc", "status": "fail", "finished": 1794700000.0,
                    "took": 40, "tracks": None, "error": "Received SIGTERM"}]}


class Activity(unittest.TestCase):
    def test_busy(self):
        d = ripper.activity(BUSY, "CD ripper")
        self.assertIsNone(check_shape("activity", d))
        self.assertEqual(d["summary"], "Ripping 5/14")
        self.assertEqual(d["now"]["detail"], "Reading track 7 of 14: Track Seven")
        self.assertEqual((d["now"]["done"], d["now"]["total"]), (5, 14))
        ok, bad = d["recent"]
        self.assertTrue(ok["ok"])
        self.assertFalse(bad["ok"])
        self.assertEqual(ok["note"], "11 min · 17 tracks")
        self.assertEqual(bad["note"], "40 s · Received SIGTERM")

    def test_idle_stalled_unknown(self):
        self.assertEqual(ripper.activity({"state": "idle", "now": None, "recent": []})["summary"], "Idle")
        st = ripper.activity({"state": "stalled", "now": {"title": "X", "step": "reading", "done": 2, "total": 9}})
        self.assertEqual(st["summary"], "Stalled")
        self.assertIn("cut off", st["note"])
        self.assertEqual(ripper.activity({"state": "weird"})["state"], "unknown")

    def test_no_track_count_yet(self):
        d = ripper.activity({"state": "busy", "now": {"title": "A disc", "step": "starting"}})
        self.assertEqual(d["summary"], "Ripping")
        self.assertEqual(d["now"]["detail"], "Starting")

    def test_recent_is_capped(self):
        many = {"state": "idle", "recent": [{"title": f"A{n}", "status": "success"} for n in range(8)]}
        self.assertEqual(len(ripper.activity(many)["recent"]), 5)
        self.assertEqual(len(ripper.activity(many, recent=8)["recent"]), 8)

    def test_contract(self):
        self.assertIsNotNone(check_shape("activity", {"state": "spinning"}))
        self.assertIsNotNone(check_shape("activity", {"state": "idle", "recent": "no"}))
        self.assertIsNone(check_shape("activity", {"state": "idle"}))
        self.assertEqual(ripper.minutes(3725), "1 h 2 min")


if __name__ == "__main__":
    unittest.main()
