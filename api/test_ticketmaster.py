import datetime as dt
import unittest

import ticketmaster as tm


def ev(name, date, time="19:30:00", status="onsale", segment="Sports", genre="Basketball", **start):
    return {"name": name, "dates": {"start": {"localDate": date, "localTime": time, **start},
                                    "status": {"code": status}},
            "classifications": [{"segment": {"name": segment}, "genre": {"name": genre}}]}


class Ticketmaster(unittest.TestCase):
    def test_venue_prefers_an_exact_name(self):
        reply = {"_embedded": {"venues": [{"id": "a", "name": "Barclays Center Parking"},
                                          {"id": "b", "name": "Barclays Center"}]}}
        self.assertEqual(tm.venue_id(reply, "barclays center"), "b")
        self.assertEqual(tm.venue_id(reply, "Barclays"), "a")
        self.assertIsNone(tm.venue_id({}, "x"))

    def test_events_put_the_time_first_and_dedupe_packages(self):
        reply = {"_embedded": {"events": [
            ev("Brooklyn Nets vs. Knicks", "2026-10-21"),
            ev("Brooklyn Nets vs. Knicks", "2026-10-21"),                       # a VIP package
            ev("Big Show", "2026-10-23", time="20:00:00", segment="Music", genre="Rock"),
            ev("Gone", "2026-10-24", status="cancelled"),
            ev("Some day", "2026-10-25", timeTBA=True),
            {"name": "no date", "dates": {"start": {}}}]}}
        out = tm.events(reply)
        self.assertEqual([e["title"] for e in out],
                         ["7:30 PM Brooklyn Nets vs. Knicks", "8 PM Big Show", "7:30 PM Gone", "Some day"])
        self.assertEqual(out[0]["sub"], "Sports · Basketball")
        self.assertTrue(out[2]["struck"] and out[2]["sub"].endswith("cancelled"))
        self.assertEqual(out[1]["date"], "2026-10-23")

    def test_each_event_has_a_kind_and_colour_and_the_legend_lists_live_ones(self):
        reply = {"_embedded": {"events": [
            ev("Nets", "2026-10-21"),
            ev("Hockey night", "2026-10-22", genre="Hockey"),
            ev("Big Show", "2026-10-23", segment="Music", genre="Rock"),
            ev("Gone", "2026-10-24", segment="Arts & Theatre", genre="Comedy", status="cancelled"),
            ev("Mystery", "2026-10-25", segment="Undefined", genre="Undefined")]}}
        out = tm.events(reply)
        self.assertEqual([e["kind_key"] for e in out], ["basketball", "sports", "music", "arts & theatre", "other"])
        self.assertEqual([e["series"] for e in out], [1, 2, 3, 5, 6])
        # A cancelled show doesn't put its kind in the key.
        self.assertEqual([l["label"] for l in tm.legend(out)], ["Basketball", "Sports", "Concert", "Other"])

    def test_time_filters(self):
        reply = {"_embedded": {"events": [ev("Matinee", "2026-10-21", time="14:00:00"),
                                          ev("Evening", "2026-10-21", time="19:30:00"),
                                          ev("Late", "2026-10-21", time="23:00:00"),
                                          ev("Some day", "2026-10-22", timeTBA=True)]}}
        names = lambda *f: [e["title"].split(" ", 2)[-1] if e["title"][0].isdigit() else e["title"]
                            for e in tm.events(reply, *f)]
        self.assertEqual(names("exclude after", "20:00"), ["Matinee", "Evening", "Some day"])
        self.assertEqual(names("exclude before", "18:00"), ["Evening", "Late", "Some day"])
        self.assertEqual(names("exclude between", "12:00", "17:00"), ["Evening", "Late", "Some day"])
        self.assertEqual(names("exclude between", "22:00", "15:00"), ["Evening", "Some day"], "wraps midnight")
        self.assertEqual(tm.hhmm("6 PM", "x"), "18:00")
        self.assertEqual(tm.hhmm("7:30 pm", "x"), "19:30")
        with self.assertRaises(ValueError):
            tm.hhmm("dinner", "Time")

    def test_window_starts_at_the_week_start_with_slack(self):
        thu = dt.date(2026, 10, 15)
        self.assertEqual(tm.window(thu, 0), ("2026-10-10T00:00:00Z", "2026-12-07T00:00:00Z"))   # Sun Oct 11 - 1
        self.assertEqual(tm.window(dt.date(2026, 10, 11), 0)[0], "2026-10-10T00:00:00Z")      # a Sunday itself


if __name__ == "__main__":
    unittest.main()


class History(unittest.TestCase):
    """Ticketmaster drops events once they've happened; nav keeps what it saw."""

    def test_a_future_event_no_longer_listed_is_forgotten_a_past_one_is_not(self):
        stored = [("2026-11-20", "7 PM Nets"), ("2026-12-01", "8 PM Show"),
                  ("2026-12-05", "7 PM Moved"), ("2026-12-06", "1 PM Kept")]
        fresh = [{"date": "2026-12-06", "title": "1 PM Kept"}]
        self.assertEqual(tm.gone_from_future(stored, fresh, "2026-12-01"), [("2026-12-05", "7 PM Moved")],
                         "today and before stay: unlisted because they started, not because they didn't happen")

    def test_history_comes_first_and_once(self):
        past = [{"date": "2026-11-20", "title": "7 PM Nets"}, {"date": "2026-12-03", "title": "future copy"}]
        fresh = [{"date": "2026-12-02", "title": "8 PM Show"}, {"date": "2026-12-02", "title": "8 PM Show"}]
        got = tm.with_history(fresh, past, "2026-12-01")
        self.assertEqual([e["title"] for e in got], ["7 PM Nets", "8 PM Show"],
                         "only the past comes from the log; the listing is the truth for what's ahead")

    def test_stepping_back_stops_where_the_log_starts(self):
        self.assertEqual(tm.history_start("2026-11-30", 8, "2026-11-16"), "2026-11-16")
        self.assertEqual(tm.history_start("2026-11-30", 1, "2026-10-01"), "2026-11-23")
        self.assertEqual(tm.history_start("2026-11-30", 8, None), "2026-11-30", "nothing kept yet: no stepping back")
        self.assertEqual(tm.history_start("2026-11-30", 0, "2026-10-01"), "2026-11-30", "history off")


class EventLinks(unittest.TestCase):
    def test_an_event_keeps_its_ticketmaster_page(self):
        reply = {"_embedded": {"events": [
            {"name": "Nets vs Knicks", "url": "https://www.ticketmaster.com/event/1",
             "dates": {"start": {"localDate": "2026-12-02", "localTime": "19:30:00"}}},
            {"name": "Odd", "url": "javascript:alert(1)", "dates": {"start": {"localDate": "2026-12-03"}}}]}}
        evs = tm.events(reply)
        self.assertEqual(evs[0]["url"], "https://www.ticketmaster.com/event/1")
        self.assertNotIn("url", evs[1], "only an https link")
