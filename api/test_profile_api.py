"""The public avatar route without a database: no identity needed, never a 404."""
import os
import unittest

os.environ.setdefault("NAV_DSN", "postgresql://unused/none")
try:
    from fastapi.testclient import TestClient  # noqa: E402
    import app as nav  # noqa: E402
except ImportError as e:  # CI's unit job is stdlib-only (no fastapi/httpx)
    raise unittest.SkipTest(f"app needs requirements.txt: {e}")
import profiles  # noqa: E402

USERS = [{"username": "ada", "name": "Ada Lovelace", "email": "ada@example.com", "is_active": True},
         {"username": "bob", "name": "Robert Smith", "email": "bob@example.com", "is_active": True}]
PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 32


class PublicAvatar(unittest.TestCase):
    def setUp(self):
        self.saved = (nav.DIRECTORY, nav.avatar_image, nav.REQUIRE_IDENTITY)
        self.asked = []

        async def users():
            return USERS

        async def avatar_image(email):
            self.asked.append(email)
            return (PNG, "image/png", "a" * 64) if email == "ada@example.com" else None
        nav.DIRECTORY = profiles.Directory(users)
        nav.avatar_image = avatar_image
        nav.REQUIRE_IDENTITY = True
        self.c = TestClient(nav.app)

    def tearDown(self):
        nav.DIRECTORY, nav.avatar_image, nav.REQUIRE_IDENTITY = self.saved

    def test_works_without_identity_while_the_rest_refuses(self):
        self.assertEqual(self.c.get("/api/me/profile").status_code, 401, "the guard is on")
        for path in ("/u/ada/avatar", "/u/ada@example.com/avatar", "/u/ADA@EXAMPLE.COM/avatar"):
            r = self.c.get(path)
            self.assertEqual(r.status_code, 200, path)
            self.assertEqual(r.content, PNG)
            self.assertEqual(r.headers["content-type"], "image/png")
        self.assertEqual(self.asked, ["ada@example.com"] * 3)

    def test_headers(self):
        r = self.c.get("/u/ada/avatar")
        self.assertEqual(r.headers["cache-control"], "public, max-age=300")
        self.assertEqual(r.headers["x-content-type-options"], "nosniff")
        self.assertEqual(r.headers["content-security-policy"], "default-src 'none'; sandbox")
        self.assertEqual(r.headers["etag"], '"' + "a" * 64 + '"')
        again = self.c.get("/u/ada/avatar", headers={"If-None-Match": r.headers["etag"]})
        self.assertEqual(again.status_code, 304)

    def test_head_answers_like_get_without_a_body(self):
        # Authentik probes an avatar URL with HEAD and takes an error as the host being down.
        for path in ("/u/ada/avatar", "/u/nobody/avatar"):
            g, h = self.c.get(path), self.c.head(path)
            self.assertEqual(h.status_code, 200, path)
            self.assertEqual(h.content, b"")
            for k in ("content-type", "cache-control", "etag", "x-content-type-options",
                      "content-security-policy", "content-length"):
                self.assertEqual(h.headers.get(k), g.headers.get(k), f"{path} {k}")
            again = self.c.head(path, headers={"If-None-Match": g.headers["etag"]})
            self.assertEqual((again.status_code, again.content), (304, b""))
            self.assertEqual(again.headers["etag"], g.headers["etag"])

    def test_known_without_picture_and_unknown_look_alike(self):
        known = self.c.get("/u/bob/avatar")
        unknown = self.c.get("/u/bobby/avatar")
        for r in (known, unknown):
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.headers["content-type"], "image/svg+xml")
            self.assertEqual(r.headers["cache-control"], "public, max-age=300")
            self.assertEqual(r.headers["content-security-policy"], "default-src 'none'; sandbox")
        # Initials come from the name as given, so a known name draws exactly
        # what an unknown one with the same spelling would.
        self.assertIn(">B</text>", known.text)
        self.assertNotIn("RS", known.text)
        self.assertEqual(known.content, profiles.initials_svg("bob").encode())
        self.assertEqual(set(known.headers) - {"content-length", "etag"},
                         set(unknown.headers) - {"content-length", "etag"})

    def test_size_and_escaping(self):
        r = self.c.get("/u/%3Cb%3Ex/avatar", params={"s": "48"})
        self.assertEqual(r.status_code, 200)
        self.assertIn('width="48"', r.text)
        self.assertIn("&lt;b&gt;x", r.text)
        self.assertNotIn("<b>", r.text)

    def test_authentik_down_still_answers(self):
        async def broken():
            raise RuntimeError("down")
        nav.DIRECTORY = profiles.Directory(broken)
        r = self.c.get("/u/ada/avatar")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["content-type"], "image/svg+xml")


if __name__ == "__main__":
    unittest.main()
