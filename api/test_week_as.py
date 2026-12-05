"""The combined week acting as someone in one source: `as=<def>:<person>`
reaches only that source's fetch; a refusal falls back to yourself."""
import os
import unittest

os.environ.setdefault("NAV_DSN", "postgresql://unused/none")
try:
    import app as nav  # noqa: E402
    import providers  # noqa: E402
    import widgets  # noqa: E402
except ImportError as e:  # CI's unit job is stdlib-only (no fastapi/httpx)
    raise unittest.SkipTest(f"app needs requirements.txt: {e}")


class Chores(widgets.Provider):
    type = "t.chores"
    app = widgets.EVERYONE
    shape = "calendar"
    acts_as = True
    refuse = False
    seen: list = []

    async def fetch(self, config, who, as_=None):
        Chores.seen.append((config["n"], as_))
        if as_ and Chores.refuse:
            raise ValueError("choreboard: 403")
        acting = {"id": as_, "name": "Toby"} if as_ else None
        return {"label": f"C{config['n']}", "view": "week", "events": [], "range": ["2026-01-01", "2026-12-31"],
                "actions": True, "people": [], "can_act_as": True, "acting_as": acting}


class ParseAs(unittest.TestCase):
    def test_week_takes_source_and_person(self):
        Week = widgets.REGISTRY["combined.week"]
        self.assertEqual(nav.acting_as(Week, "9:2"), (9, 2))
        self.assertIsNone(nav.acting_as(Week, ""))
        for bad in ("2", "x:2", "9:"):
            with self.assertRaises(nav.HTTPException) as cm:
                nav.acting_as(Week, bad)
            self.assertEqual(cm.exception.status_code, 400)

    def test_a_provider_that_cannot_still_refuses(self):
        with self.assertRaises(nav.HTTPException):
            nav.acting_as(widgets.REGISTRY["clock"], "2")

    def test_choreboard_still_takes_a_person_id(self):
        self.assertEqual(nav.acting_as(widgets.REGISTRY["choreboard.calendar"], "2"), 2)


class WeekAs(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.sources = widgets.SOURCES
        widgets.CACHE.entries.clear()
        Chores.seen, Chores.refuse = [], False

        async def sources(ref, who):
            return {"A": (Chores, {"n": 1}, 9), "B": (Chores, {"n": 2}, 10)}.get(ref)
        widgets.SOURCES = sources
        self.Week = widgets.REGISTRY["combined.week"]
        self.cfg = widgets.validate_config(self.Week, {"rows": "A, B"})

    def tearDown(self):
        widgets.SOURCES = self.sources
        widgets.CACHE.entries.clear()

    async def week(self, as_=None):
        p = await widgets.run(self.Week, self.cfg, "evan@x", as_=as_)
        self.assertNotIn("error", p)
        return p["data"]

    async def test_only_the_named_source_is_fetched_as_them(self):
        d = await self.week((10, 2))
        self.assertIn((2, 2), Chores.seen)
        self.assertIn((1, None), Chores.seen)
        rows = {r["def"]: r for r in d["rows"]}
        self.assertEqual(rows[10]["acting_as"], {"id": 2, "name": "Toby"})
        self.assertIsNone(rows[9]["acting_as"])
        self.assertTrue(rows[9]["can_act_as"])

    async def test_acting_as_is_its_own_cache_entry(self):
        plain = await self.week()
        toby = await self.week((9, 2))
        again = await self.week()
        self.assertIsNone(plain["rows"][0]["acting_as"])
        self.assertEqual(toby["rows"][0]["acting_as"]["id"], 2)
        self.assertIsNone(again["rows"][0]["acting_as"])

    async def test_a_refusal_shows_the_source_as_yourself_and_says_why(self):
        Chores.refuse = True
        d = await self.week((9, 2))
        self.assertEqual([r["def"] for r in d["rows"]], [9, 10], "the row is still there")
        self.assertIsNone(d["rows"][0]["acting_as"])
        self.assertTrue(any("acting as failed" in w for w in d["warnings"]))


if __name__ == "__main__":
    unittest.main()
