"""avatars.py: what to push where, and the pushes themselves against a fake client."""
import asyncio
import base64
import datetime as dt
import json
import unittest

import appaccounts as aa
import avatars as av

JPG = av.Picture(b"\xff\xd8\xff" + b"\0" * 20, "image/jpeg", "a" * 64)
URL = "https://nav.example.com/u/ada/avatar"


class Plan(unittest.TestCase):
    def test_a_new_picture_is_set_once(self):
        for app in ("jellyfin", "memos"):
            s = av.plan(app, JPG, None)
            self.assertEqual((s.do, s.state, s.value), ("set", "updated", JPG.sha), app)
            self.assertEqual(av.remembered(s, None), JPG.sha)
            again = av.plan(app, JPG, JPG.sha)
            self.assertEqual((again.do, again.state), ("none", "same"), "never pushed twice")
            self.assertEqual(av.remembered(again, JPG.sha), JPG.sha)
            self.assertEqual(av.plan(app, JPG, "b" * 64).do, "set", "a changed picture is pushed")

    def test_clears_only_what_nav_set(self):
        for app in ("jellyfin", "memos"):
            ours = av.plan(app, None, JPG.sha)
            self.assertEqual((ours.do, ours.state), ("clear", "cleared"))
            self.assertIsNone(av.remembered(ours, JPG.sha))
            theirs = av.plan(app, None, None)
            self.assertEqual(theirs.do, "none", "a picture chosen in the app is left alone")
            self.assertIn("left alone", theirs.detail)

    def test_formats_and_limits(self):
        gif = av.Picture(b"GIF89a", "image/gif", "c" * 64)
        webp = av.Picture(b"RIFF....WEBP", "image/webp", "d" * 64)
        for app in ("jellyfin", "memos"):
            self.assertEqual(av.plan(app, gif, None).do, "set")
            self.assertEqual(av.plan(app, webp, None).do, "set")
            odd = av.plan(app, av.Picture(b"x", "image/heic", "e" * 64), None)
            self.assertEqual((odd.do, odd.state), ("none", "skipped"))
        big = av.Picture(b"\xff\xd8\xff" + b"\0" * (2 << 20), "image/jpeg", "f" * 64)
        self.assertEqual(av.plan("memos", big, None).state, "skipped", "Memos takes 2 MiB at most")
        self.assertEqual(av.plan("jellyfin", big, None).do, "set")

    def test_music_assistant_always_gets_the_url(self):
        for pic in (JPG, None):
            s = av.plan("music-assistant", pic, None, None, URL)
            self.assertEqual((s.do, s.value), ("set", URL))
        self.assertEqual(av.plan("music-assistant", None, None, "https://elsewhere/x.png", URL).do, "set",
                         "re-set when it differs")
        self.assertEqual(av.plan("music-assistant", JPG, URL, URL, URL).state, "same")
        self.assertEqual(av.plan("music-assistant", JPG, None, None, None).state, "skipped",
                         "no public address: nothing to give it")

    def test_due_once_a_day_after_the_hour(self):
        day = dt.date(2026, 12, 6)
        self.assertFalse(av.due(dt.datetime(2026, 12, 6, 2, 59), None))
        self.assertTrue(av.due(dt.datetime(2026, 12, 6, 3, 0), None))
        self.assertTrue(av.due(dt.datetime(2026, 12, 6, 14, 0), dt.date(2026, 12, 5)), "a late start still runs")
        self.assertFalse(av.due(dt.datetime(2026, 12, 6, 23, 0), day))


class _Resp:
    def __init__(self, body=None, status=200):
        self.status_code, self._body, self.text = status, body, json.dumps(body)

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(self.status_code)


class _Client:
    def __init__(self, reply=None):
        self.seen, self.reply = [], reply or _Resp(None, 204)

    async def post(self, url, **kw):
        self.seen.append(("POST", url, kw))
        return self.reply

    async def delete(self, url, **kw):
        self.seen.append(("DELETE", url, kw))
        return self.reply

    async def patch(self, url, **kw):
        self.seen.append(("PATCH", url, kw))
        return self.reply


def push(app, step, pic=JPG, acc=None, reply=None):
    c = _Client(reply)
    asyncio.run(av.PUSH[app](c, "http://app", "k", {"id": "u1"} if acc is None else acc, step, pic))
    return c.seen


class Pushes(unittest.TestCase):
    def test_jellyfin_base64_body_with_the_real_type(self):
        (m, url, kw), = push("jellyfin", av.plan("jellyfin", JPG, None))
        self.assertEqual((m, url), ("POST", "http://app/UserImage"))
        self.assertEqual(kw["params"], {"ApiKey": "k", "userId": "u1"})
        self.assertEqual(kw["headers"], {"Content-Type": "image/jpeg"})
        self.assertEqual(base64.b64decode(kw["content"]), JPG.data)

    def test_jellyfin_clear(self):
        (m, url, kw), = push("jellyfin", av.plan("jellyfin", None, JPG.sha), None)
        self.assertEqual((m, url, kw["params"]), ("DELETE", "http://app/UserImage", {"ApiKey": "k", "userId": "u1"}))

    def test_memos_data_uri_and_clear(self):
        (m, url, kw), = push("memos", av.plan("memos", JPG, None), acc={"id": "liz"})
        self.assertEqual((m, url), ("PATCH", "http://app/api/users/liz"))
        self.assertEqual(kw["params"], {"update_mask": "avatar_url"})
        self.assertEqual(kw["headers"], {"Authorization": "Bearer k"})
        self.assertEqual(kw["json"]["name"], "users/liz")
        self.assertEqual(kw["json"]["avatarUrl"], "data:image/jpeg;base64," + base64.b64encode(JPG.data).decode())
        (_, _, kw), = push("memos", av.plan("memos", None, JPG.sha), None, acc={"id": "liz"})
        self.assertEqual(kw["json"]["avatarUrl"], "")

    def test_music_assistant_command_and_error(self):
        (m, url, kw), = push("music-assistant", av.plan("music-assistant", None, None, None, URL), None,
                             reply=_Resp({"user_id": "u1"}))
        self.assertEqual((m, url), ("POST", "http://app/api"))
        self.assertEqual(kw["json"], {"command": "auth/user/update", "args": {"user_id": "u1", "avatar_url": URL}})
        with self.assertRaisesRegex(ValueError, "users.manage"):
            push("music-assistant", av.plan("music-assistant", None, None, None, URL), None,
                 reply=_Resp({"error_code": 20, "details": "The users.manage scope is required"}))

    def test_an_account_without_an_id_is_refused(self):
        with self.assertRaisesRegex(ValueError, "without an id"):
            push("jellyfin", av.plan("jellyfin", JPG, None), acc={})

    def test_music_assistant_adapter_keeps_the_current_url(self):
        class C:
            async def post(self, url, json=None, headers=None):
                return _Resp([{"user_id": "u1", "username": "ada", "role": "user", "avatar_url": URL},
                              {"user_id": "u2", "username": "bob", "role": "user"}])
        got = asyncio.run(aa._music_assistant(C(), "http://app", "k"))
        self.assertEqual(got[0]["avatar"], URL)
        self.assertNotIn("avatar", got[1], "absent unless the app has one")

    def test_summary(self):
        self.assertEqual(av.summary({"jellyfin": {"state": "updated"}, "memos": {"state": "no-account"}}),
                         "jellyfin updated, memos no-account")


if __name__ == "__main__":
    unittest.main()
