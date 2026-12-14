"""Adding a chore from the week: the choreboard calls `add` makes, as the viewer."""
import asyncio
import os
import unittest

os.environ.setdefault("NAV_DSN", "postgresql://unused/none")
try:
    import providers  # noqa: E402
    from widgets import ActionError  # noqa: E402
except ImportError as e:  # CI's unit job is stdlib-only (no fastapi/httpx)
    raise unittest.SkipTest(f"app needs requirements.txt: {e}")


def add(params):
    calls = []

    async def cb(method, path, body=None, params=None):
        calls.append((method, path, body))
        return {"id": 42} if path == "/api/chores" else {"id": 7}
    got = asyncio.run(providers.ChoreboardCalendar._add(cb, params))
    return got, calls


class Add(unittest.TestCase):
    def test_existing_chore_that_day_only(self):
        got, calls = add({"date": "2026-12-16", "chore_id": 3, "person_id": 2})
        self.assertEqual(calls, [("POST", "/api/rules", {"chore_id": 3, "person_id": 2, "on": "2026-12-16"})])
        self.assertEqual(got["chore_id"], 3)

    def test_new_chore_weekly_for_anyone(self):
        got, calls = add({"date": "2026-12-16", "title": " Bins ", "icon": "🗑", "repeat": "weekly"})
        self.assertEqual(calls[0], ("POST", "/api/chores", {"title": "Bins", "icon": "🗑"}))
        self.assertEqual(calls[1], ("POST", "/api/rules", {"chore_id": 42, "person_id": None, "weekdays": [3],
                                                           "start": "2026-12-16"}))
        self.assertEqual(got["chore_id"], 42)

    def test_refuses_without_day_or_chore(self):
        for bad in ({"chore_id": 3}, {"date": "2026-12-16"}, {"date": "2026-12-16", "chore_id": 3, "repeat": "x"}):
            with self.assertRaises(ActionError):
                add(bad)

    def test_is_an_action(self):
        self.assertIn("add", providers.ChoreboardCalendar.actions)


if __name__ == "__main__":
    unittest.main()
