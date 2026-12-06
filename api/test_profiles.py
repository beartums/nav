"""profiles.py: resolving a name, the initials fallback, and the user list cache."""
import asyncio
import unittest
import xml.etree.ElementTree as ET

import profiles

USERS = [
    {"pk": 1, "username": "ada", "name": "Ada Lovelace", "email": "Ada@Example.com", "is_active": True,
     "type": "internal"},
    {"pk": 2, "username": "Grace", "name": "Grace Hopper", "email": "grace@example.com", "is_active": True},
    {"pk": 3, "username": "gone", "name": "Gone Person", "email": "gone@example.com", "is_active": False},
    {"pk": 4, "username": "robot", "name": "Robot", "email": "robot@example.com", "type": "service_account"},
    {"pk": 5, "username": "noemail", "name": "No Email", "email": ""},
    {"pk": 6, "username": "Twin", "name": "Twin One", "email": "t1@example.com"},
    {"pk": 7, "username": "twin", "name": "Twin Two", "email": "t2@example.com"},
]

SVG = "{http://www.w3.org/2000/svg}"


class Resolve(unittest.TestCase):
    def test_username_and_email(self):
        self.assertEqual(profiles.resolve("ada", USERS),
                         {"email": "ada@example.com", "username": "ada", "name": "Ada Lovelace"})
        self.assertEqual(profiles.resolve("ADA@example.COM", USERS)["username"], "ada")
        self.assertEqual(profiles.resolve("grace", USERS)["email"], "grace@example.com",
                         "case-insensitive when only one username matches")

    def test_exact_username_beats_a_case_insensitive_tie(self):
        self.assertEqual(profiles.resolve("twin", USERS)["email"], "t2@example.com")
        self.assertEqual(profiles.resolve("Twin", USERS)["email"], "t1@example.com")
        self.assertIsNone(profiles.resolve("TWIN", USERS), "two could be meant: neither")

    def test_never_resolves(self):
        for name in ("nobody", "gone", "gone@example.com", "robot", "noemail", "", "  ",
                     "x" * 300, "nobody@example.com"):
            self.assertIsNone(profiles.resolve(name, USERS), name)
        self.assertIsNone(profiles.resolve("ada", []))

    def test_person_is_by_email_only(self):
        self.assertEqual(profiles.person("ada@example.com", USERS)["name"], "Ada Lovelace")
        self.assertIsNone(profiles.person("ada", USERS))

    def test_avatar_path(self):
        self.assertEqual(profiles.avatar_path("ada", "ada@example.com"), "u/ada/avatar")
        self.assertEqual(profiles.avatar_path(None, "a+b@example.com"), "u/a%2Bb@example.com/avatar")
        self.assertEqual(profiles.avatar_path("x/y z", "e@x"), "u/x%2Fy%20z/avatar")


class Initials(unittest.TestCase):
    def test_initials(self):
        cases = {"Ada Lovelace": "AL", "ada": "A", "ada.lovelace@example.com": "AL",
                 "mary-jane watson": "MW", "  ": "?", "@@@": "?", "élodie": "É", "_x_": "X",
                 "<script>alert(1)</script>": "S"}
        for name, want in cases.items():
            self.assertEqual(profiles.initials(name), want, name)

    def test_colour_is_deterministic(self):
        self.assertEqual(profiles.hue("ada"), profiles.hue(" ADA "))
        self.assertNotEqual(profiles.hue("ada"), profiles.hue("grace"))
        self.assertTrue(0 <= profiles.hue("x") < 360)

    def test_size(self):
        self.assertEqual(profiles.size(None), profiles.SIZE_DEFAULT)
        self.assertEqual(profiles.size("abc"), profiles.SIZE_DEFAULT)
        self.assertEqual(profiles.size("64"), 64)
        self.assertEqual(profiles.size("1"), profiles.SIZE_MIN)
        self.assertEqual(profiles.size("99999"), profiles.SIZE_MAX)

    def test_svg_is_well_formed_and_escapes_the_name(self):
        for name in ('<b onload="x()">&</b>', "Ada Lovelace", "\"'<>&", "a]]>b", "ok@example.com"):
            svg = profiles.initials_svg(name, 64)
            root = ET.fromstring(svg)                 # raises if not well-formed
            self.assertEqual(root.tag, SVG + "svg")
            self.assertEqual(root.get("width"), "64")
            self.assertEqual(root.find(SVG + "title").text, name.strip())
            self.assertEqual(root.find(SVG + "text").text, profiles.initials(name))
            self.assertEqual({e.tag for e in root.iter()},
                             {SVG + t for t in ("svg", "title", "circle", "text")}, "nothing else")
        self.assertNotIn("<b", profiles.initials_svg('<b onload="x()">', 64))

    def test_same_name_same_picture(self):
        self.assertEqual(profiles.initials_svg("ada"), profiles.initials_svg("ada"))


class DirectoryCache(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        self.calls = 0
        self.fail = False

    async def fetch(self):
        self.calls += 1
        await asyncio.sleep(0)
        if self.fail:
            raise RuntimeError("authentik down")
        return [{"username": f"u{self.calls}"}]

    def d(self):
        return profiles.Directory(self.fetch, ttl=300, fail_retry=30, clock=lambda: self.now)

    def test_fetched_once_per_ttl_even_when_asked_at_once(self):
        d = self.d()

        async def go():
            return await asyncio.gather(*(d.get() for _ in range(20)))
        got = asyncio.run(go())
        self.assertEqual(self.calls, 1)
        self.assertTrue(all(g == [{"username": "u1"}] for g in got))
        self.now += 299
        asyncio.run(d.get())
        self.assertEqual(self.calls, 1)
        self.now += 2
        self.assertEqual(asyncio.run(d.get()), [{"username": "u2"}])

    def test_failure_keeps_the_last_list_and_backs_off(self):
        d = self.d()
        asyncio.run(d.get())
        self.now += 301
        self.fail = True
        self.assertEqual(asyncio.run(d.get()), [{"username": "u1"}], "stale beats nothing")
        self.assertEqual(self.calls, 2)
        self.now += 10
        asyncio.run(d.get())
        self.assertEqual(self.calls, 2, "not retried inside fail_retry")
        self.now += 25
        self.fail = False
        self.assertEqual(asyncio.run(d.get()), [{"username": "u3"}])

    def test_failure_with_nothing_cached_is_empty(self):
        self.fail = True
        self.assertEqual(asyncio.run(self.d().get()), [])


if __name__ == "__main__":
    unittest.main()
