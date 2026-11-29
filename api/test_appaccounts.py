"""appaccounts.py: matching app accounts to people."""
import unittest

import appaccounts as aa


async def _none(*a):
    return []


AD = {"jf": aa.Adapter("jf", "Jellyfin", "jellyfin", ("jellyfin",), "manual", _none),
      "gr": aa.Adapter("gr", "Grafana", "grafana", ("grafana",), "first", _none)}
PEOPLE = [{"pk": 5, "username": "beartums", "email": "Bear@x.test"},
          {"pk": 8, "username": "mum", "email": "mum@x.test"},
          {"pk": 9, "username": "kid", "email": "kid@x.test"}]


class Match(unittest.TestCase):
    def test_statuses_and_orphans(self):
        found = {"jf": [aa.account(login="bear", email="bear@x.test", admin=True),
                        aa.account(login="mum", disabled=True),
                        aa.account(login="ghost")],
                 "gr": []}
        reach = {5: ["jellyfin", "grafana"], 8: [], 9: ["jellyfin"]}
        got = aa.match(PEOPLE, found, reach, AD)
        self.assertEqual(got["people"][5]["jf"]["status"], "account")
        self.assertEqual(got["people"][5]["jf"]["role"], "admin")
        self.assertEqual(got["people"][8]["jf"], {"status": "stale", "role": "user", "disabled": True,
                                                  "last_seen": None, "login": "mum", "key": "mum"})
        self.assertEqual(got["people"][9]["jf"], {"status": "missing", "provision": "manual"})
        self.assertEqual(got["people"][5]["gr"], {"status": "missing", "provision": "first"})
        self.assertNotIn("gr", got["people"][8])
        self.assertEqual([a["login"] for a in got["orphans"]["jf"]], ["ghost"])

    def test_plex_home_managed_profiles(self):
        home = ('<MediaContainer><User id="1" admin="1" restricted="0" username="bear" email="b@x" title="bear"/>'
                '<User id="4" admin="0" restricted="1" title="Tucker"/>'
                '<User id="5" admin="0" restricted="0" username="mum" email="m@x" title="Mum"/></MediaContainer>')
        friends = '<MediaContainer><User id="5" username="mum" email="m@x" title="Mum"><Server machineIdentifier="M1"/></User></MediaContainer>'
        got, _ = run(aa._plex, {"/identity": _Resp({"MediaContainer": {"machineIdentifier": "M1"}}),
                                "/users/account.json": _Resp({"user": {"username": "bear", "email": "b@x"}}),
                                "/api/users": _Resp(None, text=friends), "/api/home/users": _Resp(None, text=home)})
        self.assertEqual([a["login"] for a in got], ["bear", "mum", "Tucker"], "owner and listed friends once")
        self.assertIsNone(got[2]["email"])
        self.assertIn("managed", got[2]["note"])


    def test_email_beats_login(self):
        # "mum" by login would go to pk 8, but the email names pk 9.
        found = {"jf": [aa.account(login="mum", email="kid@x.test")]}
        got = aa.match(PEOPLE, found, {}, AD)
        self.assertEqual(got["people"][9]["jf"]["login"], "mum")
        self.assertNotIn("jf", got["people"][8])

    def test_hand_links_come_last_and_mark_the_cell(self):
        found = {"jf": [aa.account(login="Grandpa"), aa.account(login="bear", email="bear@x.test")]}
        got = aa.match(PEOPLE, found, {8: ["jellyfin"]}, AD, links={"jf": {"grandpa": 8, "bear": 9}})
        self.assertEqual(got["people"][8]["jf"]["linked"], "grandpa")
        self.assertEqual(got["people"][8]["jf"]["status"], "account")
        self.assertEqual(got["people"][5]["jf"]["login"], "bear", "an email match beats a hand link")
        self.assertNotIn("jf", got["people"][9])
        self.assertEqual(got["orphans"]["jf"], [])

    def test_orphans_carry_their_key(self):
        got = aa.match(PEOPLE, {"jf": [aa.account(login="Ghost")]}, {}, AD)
        self.assertEqual(got["orphans"]["jf"][0]["key"], "ghost")

    def test_name_only_for_an_account_with_no_email(self):
        people = PEOPLE + [{"pk": 11, "username": "tg", "email": "tg@x.test", "name": "Tucker Smith"}]
        found = {"jf": [aa.account(login="Tucker", name="Tucker"),                       # managed: no email
                        aa.account(login="Tucker2", email="other@x.test", name="Tucker Smith")]}
        got = aa.match(people, found, {}, AD)
        self.assertEqual(got["people"][11]["jf"]["login"], "Tucker", "first name, no email: matched")
        self.assertEqual([a["login"] for a in got["orphans"]["jf"]], ["Tucker2"],
                         "an account WITH an email never matches by name")

    def test_email_shaped_login_matches_as_email(self):
        # FileBrowser behind a proxy: the username is the email, no email field.
        found = {"jf": [aa.account(login="Kid@x.test")]}
        got = aa.match(PEOPLE, found, {}, AD)
        self.assertEqual(got["people"][9]["jf"]["login"], "Kid@x.test")
        self.assertEqual(got["orphans"]["jf"], [])

    def test_account_shape(self):
        self.assertEqual(aa.account(login=" a ", email="A@B.C", name="", last_seen=""),
                         {"login": "a", "email": "a@b.c", "name": None, "role": "user",
                          "disabled": False, "last_seen": None})


if __name__ == "__main__":
    unittest.main()


import asyncio  # noqa: E402
import datetime  # noqa: E402
import json as _json  # noqa: E402


class _Resp:
    def __init__(self, body, status=200, text=None, cookies=None):
        self.status_code, self._body, self.cookies = status, body, cookies or {}
        self.text = text if text is not None else _json.dumps(body)

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(self.status_code)


class _Client:
    """Answers by path; records what was asked."""
    def __init__(self, routes):
        self.routes, self.seen = routes, []

    async def get(self, url, params=None, headers=None):
        self.seen.append((url, params, headers))
        return self.routes["/" + url.split("/", 3)[-1]]

    async def post(self, url, json=None, headers=None, params=None):
        self.seen.append((url, json, headers))
        return self.routes["/" + url.split("/", 3)[-1]]

    async def patch(self, url, json=None, headers=None, params=None):
        self.seen.append(("PATCH " + url, json, params))
        return self.routes.get("PATCH /" + url.split("/", 3)[-1], _Resp({}))

    async def delete(self, url, params=None, headers=None):
        self.seen.append(("DELETE " + url, None, params))
        return _Resp(None, text="")

    async def put(self, url, json=None, headers=None, params=None):
        self.seen.append(("PUT " + url, json, params))
        return self.routes.get("PUT /" + url.split("/", 3)[-1], _Resp({}))


def run(fn, routes, key="k"):
    c = _Client(routes)
    return asyncio.run(fn(c, "http://app", key)), c


NOW = datetime.datetime.now(datetime.timezone.utc)


class Adapters(unittest.TestCase):
    def test_seerr_pages_and_admin_bit(self):
        users = [{"id": 1, "username": "owner", "email": "o@x", "permissions": 0},
                 {"id": 2, "plexUsername": "mum", "email": "m@x", "permissions": 32},
                 {"id": 3, "jellyfinUsername": "kid", "email": "k@x", "permissions": 2 | 32}]
        got, c = run(aa._seerr, {"/api/v1/user": _Resp({"results": users, "pageInfo": {"results": 3}})})
        self.assertEqual([(a["login"], a["role"]) for a in got], [("owner", "admin"), ("mum", "user"), ("kid", "admin")])
        self.assertEqual(c.seen[0][2], {"X-Api-Key": "k"})

    def test_jellyfin(self):
        recent = (NOW - datetime.timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%S.1234567Z")
        got, c = run(aa._jellyfin, {"/Users": _Resp([
            {"Name": "bear", "Policy": {"IsAdministrator": True, "IsDisabled": False}, "LastActivityDate": recent},
            {"Name": "old", "Policy": {"IsDisabled": True}}])})
        self.assertEqual(got[0]["role"], "admin")
        self.assertTrue(got[0]["last_seen"].startswith(recent[:19]))
        self.assertTrue(got[1]["disabled"])
        self.assertEqual(c.seen[0][1], {"ApiKey": "k"})

    def test_plex_owner_and_friends_sharing_this_server(self):
        xml = ('<MediaContainer><User id="1" username="mum" email="m@x" title="Mum"><Server machineIdentifier="M1"/></User>'
               '<User id="2" title="Kid"><Server machineIdentifier="M1"/></User>'
               '<User id="3" username="elsewhere"><Server machineIdentifier="OTHER"/></User></MediaContainer>')
        got, c = run(aa._plex, {"/identity": _Resp({"MediaContainer": {"machineIdentifier": "M1"}}),
                                "/users/account.json": _Resp({"user": {"username": "bear", "email": "b@x"}}),
                                "/api/users": _Resp(None, text=xml),
                                "/api/home/users": _Resp(None, status=401, text="")})
        self.assertEqual([(a["login"], a["role"]) for a in got], [("bear", "admin"), ("mum", "user"), ("Kid", "user")])
        self.assertTrue(c.seen[0][0].startswith("http://app/identity"), "the local server first")
        self.assertTrue(c.seen[1][0].startswith("https://plex.tv/"), "then plex.tv")

    def test_audiobookshelf_drops_tokens(self):
        got, _ = run(aa._audiobookshelf, {"/api/users": _Resp({"users": [
            {"username": "root", "type": "root", "isActive": True, "token": "SECRET", "lastSeen": 1_700_000_000_000},
            {"username": "kid", "type": "user", "isActive": False}]})})
        self.assertNotIn("SECRET", _json.dumps(got))
        self.assertEqual(got[0]["role"], "admin")
        self.assertTrue(got[0]["last_seen"].startswith("2023-11-14"))
        self.assertTrue(got[1]["disabled"])

    def test_navidrome_logs_in_and_uses_its_header(self):
        aa.ND_TOKENS.clear()
        got, c = run(aa._navidrome, {"/auth/login": _Resp({"token": "JWT"}),
                                     "/api/user": _Resp([{"userName": "bear", "isAdmin": True, "email": "b@x"}])},
                     key="admin:pw")
        self.assertEqual(c.seen[0][1], {"username": "admin", "password": "pw"})
        self.assertEqual(c.seen[1][2], {"X-ND-Authorization": "Bearer JWT"})
        self.assertEqual(got[0]["role"], "admin")
        with self.assertRaises(ValueError):
            run(aa._navidrome, {}, key="nopassword")

    def test_grafana_never_seen_sentinel(self):
        got, _ = run(aa._grafana, {"/api/org/users": _Resp([
            {"login": "a", "role": "Admin", "lastSeenAt": "2016-01-01T00:00:00Z"},
            {"login": "b", "role": "Viewer", "isDisabled": True,
             "lastSeenAt": (NOW - datetime.timedelta(days=1)).isoformat()}])})
        self.assertEqual((got[0]["role"], got[0]["last_seen"]), ("admin", None))
        self.assertTrue(got[1]["disabled"] and got[1]["last_seen"])

    def test_paperless_token_prefix_and_others(self):
        got, c = run(aa._paperless, {"/api/users/": _Resp({"results": [
            {"username": "a", "is_superuser": True, "first_name": "A", "last_name": "B", "is_active": True}]})})
        self.assertEqual(c.seen[0][2], {"Authorization": "Token k"})
        self.assertEqual((got[0]["name"], got[0]["role"]), ("A B", "admin"))
        got, _ = run(aa._immich, {"/api/admin/users": _Resp([{"email": "e@x", "isAdmin": False, "status": "deleted"}])})
        self.assertTrue(got[0]["disabled"])
        got, _ = run(aa._mealie, {"/api/admin/users": _Resp({"items": [{"username": "a", "admin": True, "fullName": "A"}]})})
        self.assertEqual(got[0]["role"], "admin")
        got, _ = run(aa._filebrowser, {"/api/users": _Resp([{"username": "a", "permissions": {"admin": True}}])})
        self.assertEqual(got[0]["role"], "admin")

    def test_music_assistant_drops_service_accounts(self):
        got, c = run(aa._music_assistant, {"/api": _Resp([
            {"username": "bear", "display_name": "Bear", "role": "admin", "enabled": True},
            {"username": "kid", "role": "user", "enabled": False},
            {"username": "ha", "role": "service", "enabled": True}])})
        self.assertEqual(c.seen[0][1], {"command": "auth/users", "args": {}})
        self.assertEqual(c.seen[0][2], {"Authorization": "Bearer k"})
        self.assertEqual([(a["login"], a["role"], a["disabled"]) for a in got],
                         [("bear", "admin", False), ("kid", "user", True)])

    def test_memos_pages_and_archived(self):
        class Paged(_Client):
            async def get(self, url, params=None, headers=None):
                self.seen.append((url, params, headers))
                if not params.get("pageToken"):
                    return _Resp({"users": [{"name": "users/bear", "username": "bear", "role": "ADMIN",
                                             "email": "B@x"}], "nextPageToken": "p2"})
                return _Resp({"users": [{"name": "users/old", "role": "USER", "state": "ARCHIVED"}]})
        c = Paged({})
        got = asyncio.run(aa._memos(c, "http://app", "k"))
        self.assertEqual(c.seen[0][0], "http://app/api/users")
        self.assertEqual(c.seen[1][1]["pageToken"], "p2")
        self.assertEqual([(a["login"], a["role"], a["disabled"]) for a in got],
                         [("bear", "admin", False), ("old", "user", True)])

    def test_aurral(self):
        got, c = run(aa._aurral, {"/api/users": _Resp([{"username": "bear", "role": "admin", "status": "active"},
                                                       {"username": "kid", "role": "user", "status": "suspended"}])})
        self.assertEqual(c.seen[0][2], {"X-Api-Key": "k"})
        self.assertEqual([(a["role"], a["disabled"]) for a in got], [("admin", False), ("user", True)])

    def test_affine_signs_in_and_reads_with_the_session(self):
        got, c = run(aa._affine, {
            "/api/auth/sign-in": _Resp({}, cookies={"affine_session": "S", "affine_user_id": "U"}),
            "/graphql": _Resp({"data": {"users": [{"email": "b@x", "name": "Bear", "features": ["administrator"]},
                                                  {"email": "k@x", "disabled": True, "features": []}]}})},
            key="b@x:pa:ss")
        self.assertEqual(c.seen[0][1], {"email": "b@x", "password": "pa:ss"})
        self.assertEqual(c.seen[1][2], {"Cookie": "affine_session=S; affine_user_id=U"})
        self.assertEqual([(a["login"], a["role"], a["disabled"]) for a in got],
                         [("b@x", "admin", False), ("k@x", "user", True)])
        with self.assertRaises(ValueError):
            run(aa._affine, {"/api/auth/sign-in": _Resp({}), "/graphql": _Resp({"errors": [{"message": "no"}]})},
                key="b@x:pw")
        with self.assertRaises(ValueError):
            run(aa._affine, {}, key="nopassword")

    def test_pingvin_signs_in_and_sends_the_cookie(self):
        got, c = run(aa._pingvin, {"/api/auth/signIn": _Resp({"accessToken": "JWT"}),
                                   "/api/users": _Resp([{"username": "bear", "email": "b@x", "isAdmin": True}])},
                     key="bear:pw")
        self.assertEqual(c.seen[0][1], {"username": "bear", "password": "pw"})
        self.assertEqual(c.seen[1][2], {"Cookie": "access_token=JWT"})
        self.assertEqual(got[0]["role"], "admin")
        _, c = run(aa._pingvin, {"/api/auth/signIn": _Resp({"accessToken": "J"}), "/api/users": _Resp([])},
                   key="b@x:pw")
        self.assertEqual(c.seen[0][1], {"email": "b@x", "password": "pw"})


class SigninTest(unittest.TestCase):
    def test_every_adapter_has_a_known_signin(self):
        for a in aa.ADAPTERS.values():
            self.assertIn(a.signin, aa.SIGNIN, a.key)

    def test_env_overrides_one_app(self):
        self.assertEqual(aa.signin_of("mealie", "navidrome=header, mealie=oidc"), "oidc")
        self.assertEqual(aa.signin_of("mealie", "mealie=bogus"), aa.ADAPTERS["mealie"].signin)
        self.assertEqual(aa.signin_of("jellyfin", ""), "own")


PERSON = {"username": "liz", "email": "liz@x.test", "name": "Liz G"}


def make(fn, routes, key="k"):
    c = _Client(routes)
    asyncio.run(fn(c, "http://app", key, PERSON, "pw-12345678"))
    return c


class Creators(unittest.TestCase):
    def test_registry_covers_the_manual_apps_not_jellyseerr(self):
        self.assertEqual(sorted(aa.CREATORS), ["audiobookshelf", "immich", "jellyfin", "music-assistant",
                                               "navidrome", "pingvin", "plex", "seerr"])
        self.assertIsNone(aa.creatable("jellyseerr"))
        self.assertEqual([m["id"] for m in aa.creatable("plex")], ["invite", "managed"])
        self.assertEqual([m["id"] for m in aa.creatable("seerr")], ["local", "plex"])

    def test_jellyfin(self):
        c = make(aa._make_jellyfin, {"/Users/New": _Resp({"Id": "x"})})
        self.assertEqual(c.seen[0][1], {"Name": "liz", "Password": "pw-12345678"})

    def test_audiobookshelf_is_active(self):
        c = make(aa._make_audiobookshelf, {"/api/users": _Resp({"user": {"id": "u"}})})
        self.assertEqual(c.seen[0][1], {"username": "liz", "password": "pw-12345678", "email": "liz@x.test",
                                        "type": "user", "isActive": True})

    def test_immich_by_email(self):
        c = make(aa._make_immich, {"/api/admin/users": _Resp({"id": "u"})})
        self.assertEqual(c.seen[0][1]["email"], "liz@x.test")
        self.assertFalse(c.seen[0][1]["shouldChangePassword"])

    def test_navidrome_logs_in_then_creates(self):
        aa.ND_TOKENS.clear()
        c = make(aa._make_navidrome, {"/auth/login": _Resp({"token": "T"}), "/api/user": _Resp({"id": "1"})}, key="adm:pw")
        self.assertEqual(c.seen[1][2], {"X-ND-Authorization": "Bearer T"})
        self.assertEqual(c.seen[1][1]["userName"], "liz")

    def test_pingvin_username_is_cleaned(self):
        global PERSON
        keep = PERSON
        PERSON = dict(keep, username="liz-g")
        try:
            c = make(aa._make_pingvin, {"/api/auth/signIn": _Resp({"accessToken": "J"}), "/api/users": _Resp({"id": "u"})},
                     key="adm:pw")
        finally:
            PERSON = keep
        self.assertEqual(c.seen[1][1]["username"], "liz_g")

    def test_seerr_local(self):
        c = make(aa._make_seerr, {"/api/v1/user": _Resp({"id": 5})})
        self.assertEqual(c.seen[0][1], {"email": "liz@x.test", "username": "liz", "password": "pw-12345678"})

    def test_music_assistant_command(self):
        c = make(aa._make_music_assistant, {"/api": _Resp({"user_id": "u"})})
        self.assertEqual(c.seen[0][1]["command"], "auth/user/create")
        self.assertEqual(c.seen[0][1]["args"]["role"], "user")

    def test_plex_invites_with_plex_tv_section_ids(self):
        srv = '<MediaContainer><Server><Section id="111" key="1"/><Section id="222" key="2"/></Server></MediaContainer>'
        c = make(aa._make_plex, {"/identity": _Resp({"MediaContainer": {"machineIdentifier": "M1"}}),
                                 "/api/servers/M1": _Resp(None, text=srv),
                                 "/api/servers/M1/shared_servers": _Resp(None, text="<x/>")})
        self.assertEqual(c.seen[2][0], "https://plex.tv/api/servers/M1/shared_servers")
        self.assertEqual(c.seen[2][1]["server_id"], "M1")
        self.assertEqual(c.seen[2][1]["shared_server"], {"library_section_ids": ["111", "222"], "invited_email": "liz@x.test"})

    def test_plex_managed_profile_then_share_by_id(self):
        srv = '<MediaContainer><Server><Section id="111" key="1"/></Server></MediaContainer>'
        c = make(aa._make_plex_managed, {"/api/home/users": _Resp(None, text='<User id="77" title="Liz G"/>'),
                                         "/identity": _Resp({"MediaContainer": {"machineIdentifier": "M1"}}),
                                         "/api/servers/M1": _Resp(None, text=srv),
                                         "/api/servers/M1/shared_servers": _Resp(None, text="<x/>")})
        self.assertEqual(c.seen[0][0], "https://plex.tv/api/home/users")
        self.assertEqual(c.seen[-1][1]["shared_server"], {"library_section_ids": ["111"], "invited_id": "77"})

    def test_seerr_from_plex_needs_a_plex_friend(self):
        c = make(aa._make_seerr_from_plex, {"/api/v1/settings/plex/users": _Resp([{"id": "42", "email": "LIZ@x.test"}]),
                                            "/api/v1/user/import-from-plex": _Resp([])})
        self.assertEqual(c.seen[1][1], {"plexIds": ["42"]})
        with self.assertRaises(ValueError):
            make(aa._make_seerr_from_plex, {"/api/v1/settings/plex/users": _Resp([])})


def role(fn, routes, acc, admin, key="k"):
    c = _Client(routes)
    asyncio.run(fn(c, "http://app", key, acc, admin))
    return c


class Passwords(unittest.TestCase):
    def test_each_app_gets_the_new_password_without_the_old(self):
        c = role(aa._pw_jellyfin, {"/Users/Password": _Resp(None, text="")}, {"id": "u1"}, "new-pass-1")
        self.assertEqual(c.seen[0][:2], ("http://app/Users/Password", {"NewPw": "new-pass-1", "ResetPassword": False}))
        c = role(aa._pw_audiobookshelf, {}, {"id": "a1"}, "new-pass-1")
        self.assertEqual(c.seen[0][:2], ("PATCH http://app/api/users/a1", {"password": "new-pass-1"}))
        c = role(aa._pw_immich, {}, {"id": "i1"}, "new-pass-1")
        self.assertEqual(c.seen[0][:2], ("PUT http://app/api/admin/users/i1", {"password": "new-pass-1", "shouldChangePassword": False}))
        c = role(aa._pw_seerr, {"/api/v1/user/7/settings/password": _Resp(None, text="")}, {"id": "7"}, "new-pass-1")
        self.assertEqual(c.seen[0][1], {"newPassword": "new-pass-1"})
        c = role(aa._pw_music_assistant, {"/api": _Resp({})}, {"id": "m1"}, "new-pass-1")
        self.assertEqual(c.seen[0][1], {"command": "auth/user/update", "args": {"user_id": "m1", "password": "new-pass-1"}})

    def test_never_the_owner_or_the_key_s_own_login(self):
        with self.assertRaises(ValueError):
            role(aa._pw_seerr, {}, {"id": "1"}, "new-pass-1")
        for fn in (aa._pw_navidrome, aa._pw_pingvin):
            with self.assertRaises(ValueError):
                role(fn, {}, {"id": "1", "login": "Boss", "email": None}, "new-pass-1", key="boss:pw")


class Roles(unittest.TestCase):
    def test_seerr_flips_only_the_admin_bit_and_never_the_owner(self):
        c = role(aa._role_seerr, {"/api/v1/user/7/settings/permissions": _Resp({"permissions": 32 | 2})},
                 {"id": "7"}, False)
        self.assertEqual(c.seen[-1][1], {"permissions": 32})
        c = role(aa._role_seerr, {"/api/v1/user/7/settings/permissions": _Resp({"permissions": 32})}, {"id": "7"}, True)
        self.assertEqual(c.seen[-1][1], {"permissions": 34})
        with self.assertRaises(ValueError):
            role(aa._role_seerr, {}, {"id": "1"}, False)

    def test_jellyfin_sends_the_whole_policy_back(self):
        pol = {"IsAdministrator": False, "EnableAllFolders": True, "AuthenticationProviderId": "x"}
        c = role(aa._role_jellyfin, {"/Users/u1": _Resp({"Policy": pol}), "/Users/u1/Policy": _Resp(None, text="")},
                 {"id": "u1"}, True)
        self.assertEqual(c.seen[-1][1], pol | {"IsAdministrator": True})

    def test_login_keys_never_change_their_own_account(self):
        for fn in (aa._role_navidrome, aa._role_pingvin, aa._role_affine):
            with self.assertRaises(ValueError):
                role(fn, {}, {"id": "1", "login": "Boss", "email": None}, False, key="boss:pw")

    def test_mealie_puts_the_user_back_without_tokens(self):
        u = {"id": "m1", "username": "liz", "admin": False, "group": "Home", "tokens": [{"id": 3}]}
        c = role(aa._role_mealie, {"/api/admin/users/m1": _Resp(u)}, {"id": "m1"}, True)
        self.assertEqual(c.seen[-1][0], "PUT http://app/api/admin/users/m1")
        self.assertEqual(c.seen[-1][1], {"id": "m1", "username": "liz", "admin": True, "group": "Home"})

    def test_memos_patches_the_role_by_mask(self):
        c = role(aa._role_memos, {}, {"id": "liz"}, True)
        self.assertEqual(c.seen[-1], ("PATCH http://app/api/users/liz", {"name": "users/liz", "role": "ADMIN"},
                                      {"updateMask": "role"}))

    def test_filebrowser_sends_every_permission(self):
        users = [{"username": "liz@x.test", "permissions": {"admin": False, "modify": True}}]
        c = role(aa._role_filebrowser, {"/api/users": _Resp(users)}, {"id": "liz@x.test"}, True)
        self.assertEqual(c.seen[-1][1], {"which": ["permissions"], "data": {"permissions": {"admin": True, "modify": True}}})

    def test_paperless_sets_superuser_and_staff_together(self):
        c = role(aa._role_paperless, {}, {"id": 4}, False)
        self.assertEqual(c.seen[-1][1], {"is_superuser": False, "is_staff": False})

    def test_affine_reads_admin_by_enum_name(self):
        users = [{"id": "a1", "email": "x@x.test", "features": ["Admin"]}, {"id": "a2", "email": "y@x.test", "features": []}]
        got, _ = run(aa._affine, {"/api/auth/sign-in": _Resp({}), "/graphql": _Resp({"data": {"users": users}})},
                     key="boss@x.test:pw")
        self.assertEqual([(a["role"], a["id"]) for a in got], [("admin", "a1"), ("user", "a2")])

    def test_last_admin_and_groups(self):
        a, b = aa.account(login="a", admin=True), aa.account(login="b", admin=True, disabled=True)
        self.assertTrue(aa.is_last_admin([a, b], a), "a disabled admin doesn't count")
        self.assertFalse(aa.is_last_admin([a, aa.account(login="c", admin=True)], a))
        self.assertEqual(aa.admin_groups("immich=fam, grafana=ga,nope=x,jellyfin="), {"immich": "fam", "grafana": "ga"})
        self.assertNotIn("plex", aa.ROLES)


class JellyfinRule(unittest.TestCase):
    ENV = {"NAV_JELLYFIN_LOCKOUT": "admin=3, user=5", "NAV_JELLYFIN_ADMIN_LAN_ONLY": "true"}

    def setUp(self):
        import os
        self.saved = {k: os.environ.get(k) for k in self.ENV}
        os.environ.update(self.ENV)

    def tearDown(self):
        import os
        for k, v in self.saved.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)

    def test_rule_per_role_and_nothing_when_unset(self):
        self.assertEqual(aa.jellyfin_rule(True), {"LoginAttemptsBeforeLockout": 3, "EnableRemoteAccess": False})
        self.assertEqual(aa.jellyfin_rule(False), {"LoginAttemptsBeforeLockout": 5, "EnableRemoteAccess": True})
        self.assertEqual(aa.jellyfin_rule(True, {}), {})
        self.assertIn("home only", aa.role_note("jellyfin", True))

    def test_a_new_account_gets_the_user_rule(self):
        pol = {"IsAdministrator": False, "LoginAttemptsBeforeLockout": -1, "AuthenticationProviderId": "x"}
        c = make(aa._make_jellyfin, {"/Users/New": _Resp({"Id": "n1"}), "/Users/n1": _Resp({"Policy": pol}),
                                     "/Users/n1/Policy": _Resp(None, text="")})
        self.assertEqual(c.seen[-1][1], pol | {"LoginAttemptsBeforeLockout": 5, "EnableRemoteAccess": True})

    def test_admin_change_brings_the_admin_rule(self):
        pol = {"IsAdministrator": False, "LoginAttemptsBeforeLockout": 5, "EnableRemoteAccess": True}
        c = role(aa._role_jellyfin, {"/Users/u1": _Resp({"Policy": pol}), "/Users/u1/Policy": _Resp(None, text="")},
                 {"id": "u1"}, True)
        self.assertEqual(c.seen[-1][1], {"IsAdministrator": True, "LoginAttemptsBeforeLockout": 3, "EnableRemoteAccess": False})


class JellyfinOnly(unittest.TestCase):
    POL = {"IsAdministrator": False, "EnableAllFolders": True, "EnabledFolders": [], "AuthenticationProviderId": "x"}

    def go(self, libs):
        c = _Client({"/Users/New": _Resp({"Id": "n1"}), "/Users/n1": _Resp({"Policy": dict(self.POL)}),
                     "/Users/n1/Policy": _Resp(None, text="")})
        uid = asyncio.run(aa.make_jellyfin_only(c, "http://app", "k", "gran", "pw-12345678", libs))
        return uid, c

    def test_every_library_by_default(self):
        uid, c = self.go(None)
        self.assertEqual(uid, "n1")
        self.assertEqual(c.seen[0][1], {"Name": "gran", "Password": "pw-12345678"})
        self.assertEqual(c.seen[-1][1]["EnableAllFolders"], True)

    def test_chosen_libraries_only(self):
        _, c = self.go(["lib-a", "lib-b"])
        self.assertEqual((c.seen[-1][1]["EnableAllFolders"], c.seen[-1][1]["EnabledFolders"]), (False, ["lib-a", "lib-b"]))
        self.assertFalse(c.seen[-1][1]["IsAdministrator"])

    def test_names_and_libraries(self):
        self.assertTrue(aa.JF_NAME.match("gran.smith"))
        self.assertFalse(aa.JF_NAME.match("gran smith") or aa.JF_NAME.match("-x") or aa.JF_NAME.match("a"))
        got, _ = run(aa.jellyfin_libraries, {"/Library/MediaFolders": _Resp({"Items": [{"Id": "1", "Name": "Movies"}, {"Name": "?"}]})})
        self.assertEqual(got, [{"id": "1", "name": "Movies"}])
        c = _Client({})
        asyncio.run(aa.delete_jellyfin_user(c, "http://app", "k", "u9"))
        self.assertEqual(c.seen[0][0], "DELETE http://app/Users/u9")
