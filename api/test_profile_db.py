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

USERS = [{"username": "ada", "name": "Ada Lovelace", "email": "ada@x", "is_active": True},
         {"username": "bob", "name": "Bob", "email": "bob@x", "is_active": True}]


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
        cls.saved = nav.DIRECTORY
        nav.DIRECTORY = profiles.Directory(users)
        cls.ctx = TestClient(nav.app)
        cls.c = cls.ctx.__enter__()          # runs the lifespan: schema

    @classmethod
    def tearDownClass(cls):
        cls.ctx.__exit__(None, None, None)
        nav.DIRECTORY = cls.saved

    def setUp(self):
        with psycopg.connect(DSN, autocommit=True) as c:
            c.execute("DELETE FROM user_profiles; DELETE FROM image_uploads; DELETE FROM images;")

    def put(self, data, h=ADA):
        return self.c.put("/api/me/avatar", content=data, headers={**h, "Content-Type": "image/png"})

    def test_profile_set_serve_clear(self):
        p = self.c.get("/api/me/profile", headers={**ADA, "x-forwarded-proto": "https", "host": "nav.example.com"})
        self.assertEqual(p.status_code, 200, p.text)
        self.assertEqual(p.json(), {"email": "ada@x", "username": "ada", "name": "Ada Lovelace", "authentik": True,
                                    "avatar_path": "u/ada/avatar", "has_avatar": False,
                                    "avatar_url": "https://nav.example.com/u/ada/avatar"})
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
