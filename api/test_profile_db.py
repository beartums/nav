"""Avatars against a REAL Postgres: quota, in-use, and the public route.

Skipped unless NAV_TEST_DSN names a throwaway database -- CI has none, and this
test DROPS THE PUBLIC SCHEMA of whatever it is pointed at. Run it the way
test_layouts_db.py says.
"""
import os
import unittest

DSN = os.environ.get("NAV_TEST_DSN")
if not DSN:
    raise unittest.SkipTest("NAV_TEST_DSN not set (needs a throwaway Postgres)")

os.environ["NAV_DSN"] = DSN

import psycopg  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import app as nav  # noqa: E402
import images  # noqa: E402
import profiles  # noqa: E402

USERS = [{"pk": 1, "username": "ada", "name": "Ada Lovelace", "email": "ada@x", "is_active": True},
         {"pk": 2, "username": "bob", "name": "Bob", "email": "bob@x", "is_active": True}]


def png(n: int) -> bytes:
    return b"\x89PNG\r\n\x1a\n" + n.to_bytes(4, "big") + b"\0" * 16


ADA, BOB = {"x-authentik-email": "ada@x"}, {"x-authentik-email": "bob@x"}


class Avatars(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with psycopg.connect(DSN, autocommit=True) as c:
            c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")

        async def users():
            return USERS
        cls.saved = (nav.DIRECTORY, nav._read_app)
        nav.DIRECTORY = profiles.Directory(users)

        async def no_app(ad, url, key):        # Save's push finds no app here
            return {"accounts": [], "error": "not in this test"}
        nav._read_app = no_app
        cls.ctx = TestClient(nav.app)
        cls.c = cls.ctx.__enter__()          # runs the lifespan: schema

    @classmethod
    def tearDownClass(cls):
        cls.ctx.__exit__(None, None, None)
        nav.DIRECTORY, nav._read_app = cls.saved

    def setUp(self):
        with psycopg.connect(DSN, autocommit=True) as c:
            c.execute("DELETE FROM user_profiles; DELETE FROM image_uploads; DELETE FROM images; "
                      "DELETE FROM avatar_pushes;")

    def put(self, data, h=ADA):
        return self.c.put("/api/me/avatar", content=data, headers={**h, "Content-Type": "image/png"})

    def test_an_admin_sets_and_clears_someone_elses_picture(self):
        admin = {**ADA, "x-authentik-groups": "nav-admins"}
        url = "/api/admin/people/bob/avatar"
        self.assertEqual(self.c.put(url, content=png(5), headers={**BOB, "Content-Type": "image/png"}).status_code,
                         403, "not an admin: refused")
        self.assertEqual(self.c.get("/api/admin/people/nobody/profile", headers=admin).status_code, 404,
                         "only people Authentik knows")
        r = self.c.put(url, content=png(5), headers={**admin, "Content-Type": "image/png"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["email"], r.json()["has_avatar"]), ("bob@x", True))
        self.assertEqual(self.c.get("/u/bob/avatar").content, png(5))
        self.assertEqual(self.c.get("/api/me/profile", headers=BOB).json()["has_avatar"], True, "it is Bob's")
        self.assertEqual(len(self.c.get("/api/images", headers=ADA).json()["images"]), 1,
                         "the upload counts as the admin's")
        self.assertEqual(self.c.get("/api/admin/people/bob@x/profile", headers=admin).json()["username"], "bob")
        r = self.c.delete(url, headers=admin)
        self.assertFalse(r.json()["has_avatar"])
        self.assertEqual(self.c.get("/u/bob/avatar").headers["content-type"], "image/svg+xml")

    def test_profile_set_serve_clear(self):
        p = self.c.get("/api/me/profile", headers={**ADA, "x-forwarded-proto": "https", "host": "nav.example.com"})
        self.assertEqual(p.status_code, 200, p.text)
        self.assertEqual(p.json(), {"email": "ada@x", "username": "ada", "name": "Ada Lovelace", "authentik": True,
                                    "avatar_path": "u/ada/avatar", "has_avatar": False,
                                    "avatar_url": "https://nav.example.com/u/ada/avatar", "pushes": []})
        self.assertEqual(self.c.get("/u/ada/avatar").headers["content-type"], "image/svg+xml")
        r = self.put(png(1))
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["has_avatar"])
        got = self.c.get("/u/ada/avatar")               # no identity header
        self.assertEqual((got.status_code, got.content), (200, png(1)))
        self.assertEqual(self.c.get("/u/ada@x/avatar").content, png(1))
        self.put(png(2))
        self.assertEqual(self.c.get("/u/ada/avatar").content, png(2), "same address, new picture")
        self.assertEqual(len(self.c.get("/api/images", headers=ADA).json()["images"]), 2,
                         "the replaced picture stays among your uploads")
        r = self.c.delete("/api/me/avatar", headers=ADA)
        self.assertFalse(r.json()["has_avatar"])
        self.assertEqual(self.c.get("/u/ada/avatar").headers["content-type"], "image/svg+xml")

    def test_pushes_to_apps_and_clears_only_ours(self):
        import appaccounts as aa
        import avatars as av
        accounts = {"jellyfin": [aa.account(login="ada", id="j1"), aa.account(login="eve", id="j9")],
                    "memos": [aa.account(login="ada", email="ada@x", id="ada")],
                    "music-assistant": [aa.account(login="ada", id="m1")]}
        calls = []

        async def read(ad, url, key):
            return {"accounts": accounts[ad.key], "error": None}

        def rec(app):
            async def f(client, url, key, acc, step, pic):
                calls.append((app, acc["id"], step.do, step.value))
            return f
        saved = (nav._read_app, dict(av.PUSH), nav.ADMINS, os.environ.get("NAV_PUBLIC_URL"))
        nav._read_app = read
        av.PUSH.update({k: rec(k) for k in av.APPS})
        nav.ADMINS = {"ada@x"}
        os.environ["NAV_PUBLIC_URL"] = "https://nav.example.com/"
        try:
            self.put(png(7))                         # Save: pushed after the answer
            sha = images.name(png(7))
            self.assertEqual(sorted(calls), [("jellyfin", "j1", "set", sha), ("memos", "ada", "set", sha),
                                             ("music-assistant", "m1", "set", "https://nav.example.com/u/ada/avatar")])
            shown = {p["app"]: p["state"] for p in self.c.get("/api/me/profile", headers=ADA).json()["pushes"]}
            self.assertEqual(shown, {"jellyfin": "updated", "memos": "updated", "music-assistant": "updated"})

            calls.clear()
            accounts["music-assistant"][0]["avatar"] = "https://nav.example.com/u/ada/avatar"
            r = self.c.post("/api/admin/avatars/sync", headers=ADA)
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(calls, [], "nothing changed, nothing pushed")
            got = r.json()["people"]
            self.assertEqual({k: v["state"] for k, v in got["ada@x"].items()},
                             {"jellyfin": "same", "memos": "same", "music-assistant": "same"})
            self.assertEqual({v["state"] for v in got["bob@x"].values()}, {"no-account"})

            self.c.delete("/api/me/avatar", headers=ADA)
            self.assertEqual(sorted(c[:3] for c in calls), [("jellyfin", "j1", "clear"), ("memos", "ada", "clear")])
            calls.clear()
            self.c.post("/api/admin/avatars/sync", headers=ADA)
            self.assertEqual(calls, [], "cleared once; never again, and never one nav didn't set")
            self.assertEqual(self.c.post("/api/admin/avatars/sync", headers=BOB).status_code, 403)
        finally:
            nav._read_app, nav.ADMINS = saved[0], saved[2]
            av.PUSH.clear()
            av.PUSH.update(saved[1])
            if saved[3] is None:
                os.environ.pop("NAV_PUBLIC_URL", None)
            else:
                os.environ["NAV_PUBLIC_URL"] = saved[3]

    def test_failures_are_kept_not_raised(self):
        import avatars as av
        import appaccounts as aa

        async def read(ad, url, key):
            if ad.key == "memos":
                return {"accounts": [], "error": "the key was refused (does it belong to an admin?)"}
            return {"accounts": [aa.account(login="ada", id="x")], "error": None}

        async def boom(*a):
            raise ValueError("Music Assistant: The users.manage scope is required")
        saved = (nav._read_app, dict(av.PUSH))
        nav._read_app = read
        av.PUSH["music-assistant"] = boom

        async def ok(*a):
            return None
        av.PUSH["jellyfin"] = ok
        try:
            r = self.put(png(8))
            self.assertEqual(r.status_code, 200, "the Save itself never fails for a push")
            shown = {p["app"]: (p["state"], p["detail"])
                     for p in self.c.get("/api/me/profile", headers=ADA).json()["pushes"]}
            self.assertEqual(shown["jellyfin"][0], "updated")
            self.assertEqual(shown["memos"][0], "skipped")
            self.assertIn("refused", shown["memos"][1])
            self.assertEqual(shown["music-assistant"], ("failed", "Music Assistant: The users.manage scope is required"))
        finally:
            nav._read_app = saved[0]
            av.PUSH.clear()
            av.PUSH.update(saved[1])

    def test_checks_like_any_upload(self):
        self.assertEqual(self.put(b"<svg/>").status_code, 422)
        self.assertEqual(self.put(b"").status_code, 422)
        self.assertEqual(self.c.put("/api/me/avatar", content=png(1)).status_code, 401)

    def test_quota_is_shared_with_images(self):
        saved = images.PER_OWNER_COUNT
        images.PER_OWNER_COUNT = 2
        try:
            for n in (1, 2):
                r = self.c.post("/api/images", content=png(n), headers=ADA)
                self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(self.put(png(3)).status_code, 413, "a new picture past the quota")
            self.assertEqual(self.put(png(1)).status_code, 200, "one already yours costs nothing")
        finally:
            images.PER_OWNER_COUNT = saved

    def test_avatar_counts_as_in_use(self):
        self.put(png(1))
        sha = images.name(png(1))
        r = self.c.delete(f"/api/images/{sha}", headers=ADA)
        self.assertEqual(r.status_code, 409)
        self.assertIn("your avatar", r.json()["detail"])
        self.assertEqual(self.c.get("/api/images", headers=ADA).json()["images"][0]["used"], 1)
        # The same picture uploaded by someone else: their claim is blocked too,
        # without naming whose avatar it is.
        self.c.post("/api/images", content=png(1), headers=BOB)
        r = self.c.delete(f"/api/images/{sha}", headers=BOB)
        self.assertEqual(r.status_code, 409)
        self.assertIn("someone's avatar", r.json()["detail"])
        self.assertNotIn("ada", r.json()["detail"])
        self.c.delete("/api/me/avatar", headers=ADA)
        self.assertEqual(self.c.delete(f"/api/images/{sha}", headers=ADA).status_code, 200)


if __name__ == "__main__":
    unittest.main()
