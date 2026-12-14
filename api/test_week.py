import unittest

import week


class Week(unittest.TestCase):
    def test_weather_by_day(self):
        p = {"data": {"daily": [{"date": "2026-10-18", "hi": 64, "lo": 51, "icon": "clear", "text": "Clear",
                                 "pop": 0, "sunrise": "x"}]}}
        self.assertEqual(week.weather_days(p), {"2026-10-18": {"icon": "clear", "hi": 64, "lo": 51, "text": "Clear",
                                                               "pop": 0, "rain": None}})
        self.assertEqual(week.weather_days(None), {})
        past = {"data": {"past": [{"date": "2026-10-16", "hi": 60, "lo": 50, "icon": "rain", "text": "Rain", "rain": 4.2}],
                         "daily": [{"date": "2026-10-18", "hi": 64, "lo": 51, "icon": "clear", "text": "Clear"}]}}
        got = week.weather_days(past)
        self.assertEqual(got["2026-10-16"]["rain"], 4.2, "what the weather was, with the rain that fell")
        self.assertIn("2026-10-18", got)

    def test_events_say_which_widget_they_came_from(self):
        p = {"data": {"events": [{"date": "2026-10-19", "title": "Dog", "key": "k1", "can": ["done"]}, "junk"]}}
        self.assertEqual(week.events_of(p, 7), [{"date": "2026-10-19", "title": "Dog", "key": "k1", "can": ["done"],
                                                 "def": 7}])

    def test_span_is_what_every_source_covers(self):
        a = {"data": {"range": ["2026-09-10", "2026-12-20"]}}
        b = {"data": {"range": ["2026-10-01", "2026-12-30"]}}
        self.assertEqual(week.span([a, b, None, {"data": {}}]), ["2026-10-01", "2026-12-20"])
        self.assertIsNone(week.span([]))

    def test_problems_name_the_source(self):
        self.assertIn("no widget", week.problem("Chores", None))
        self.assertEqual(week.problem("X", {"error": "HTTP 500"}), "X: HTTP 500")
        self.assertIsNone(week.problem("X", {"data": {}}))


class Actions(unittest.TestCase):
    def test_a_source_with_actions_passes_them_and_its_people(self):
        p = {"data": {"actions": True, "people": [{"id": 1, "name": "Ann"}]}}
        self.assertEqual(week.actions_of(p), {"actions": True, "people": [{"id": 1, "name": "Ann"}],
                                              "can_act_as": False, "acting_as": None, "me_avatar": None})

    def test_passes_whether_the_viewer_may_act_as_and_as_whom(self):
        p = {"data": {"actions": True, "people": [], "can_act_as": True, "acting_as": {"id": 2, "name": "Toby"}}}
        got = week.actions_of(p)
        self.assertEqual((got["can_act_as"], got["acting_as"]), (True, {"id": 2, "name": "Toby"}))

    def test_passes_adding_for_admins_only(self):
        chores = [{"id": 3, "title": "Dishes", "icon": ""}]
        got = week.actions_of({"data": {"actions": True, "can_add": True, "chores": chores}})
        self.assertEqual((got["can_add"], got["chores"]), (True, chores))
        self.assertNotIn("can_add", week.actions_of({"data": {"actions": True}}))

    def test_without_actions_nothing(self):
        self.assertEqual(week.actions_of({"data": {"actions": False, "people": [{"id": 1}]}}), {})
        self.assertEqual(week.actions_of(None), {})


class ForgetType(unittest.TestCase):
    def test_drops_only_that_type(self):
        import widgets
        c = widgets.Cache()
        c.entries = {"combined.week\x00{}\x00a": (0, {}), "combined.week\x00{}": (0, {}),
                     "choreboard.calendar\x00{}": (0, {})}
        self.assertEqual(c.forget_type("combined.week"), 2)
        self.assertEqual(list(c.entries), ["choreboard.calendar\x00{}"])


class DayUrl(unittest.TestCase):
    def test_from_the_inbox_link(self):
        self.assertEqual(week.day_url("https://cb.example/inbox?act_as=2"), "https://cb.example/calendar?date=")
        self.assertIsNone(week.day_url(""))


if __name__ == "__main__":
    unittest.main()
