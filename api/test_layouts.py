"""layouts.py: the template/dashboard rules, without a database."""
import unittest

import layouts

from layouts import (LAYOUT_KEYS, PRESENTATION_KEYS, clean_groups, clean_name, merge, split,
                     tile_fields, tile_layer)


class Fields(unittest.TestCase):
    def test_split_is_a_partition(self):
        f = {"name": "Plex", "icon": "x", "category": "Media", "order": 0, "size": "XS"}
        pres, lay = split(f)
        self.assertEqual(pres, {"name": "Plex", "icon": "x"})
        self.assertEqual(lay, {"category": "Media", "order": 0, "size": "XS"})
        self.assertFalse(set(LAYOUT_KEYS) & set(PRESENTATION_KEYS))

    def test_template_refuses_presentation(self):
        self.assertEqual(tile_fields("template", {"size": "S", "order": 0}), {"size": "S", "order": 0})
        with self.assertRaisesRegex(ValueError, "site-wide"):
            tile_fields("template", {"name": "Films"})

    def test_dashboard_may_rename(self):
        self.assertEqual(tile_fields("dashboard", {"name": "Films", "size": "S"})["name"], "Films")

    def test_unknown_field_refused(self):
        with self.assertRaisesRegex(ValueError, "unknown"):
            tile_fields("dashboard", {"colur": "red"})


class Layers(unittest.TestCase):
    OWN = {"plex": {"category": "Mine", "order": 0}}
    TPL = {"plex": {"category": "Media", "hidden": True}, "seer": {"category": "Media", "order": 3}}

    def test_own_row_wins_whole(self):
        # NOT blended: the template's hidden must not reach a dashboard row.
        self.assertEqual(tile_layer("plex", "dashboard", self.OWN, self.TPL),
                         {"category": "Mine", "order": 0})

    def test_dashboard_falls_back_to_template_for_new_apps(self):
        self.assertEqual(tile_layer("seer", "dashboard", self.OWN, self.TPL)["category"], "Media")

    def test_template_has_no_fallback(self):
        self.assertEqual(tile_layer("seer", "template", {}, self.TPL), {})

    def test_merge_keeps_zero_and_false(self):
        m = merge({"order": None, "hidden": True}, {"order": 0, "hidden": False, "name": ""})
        self.assertEqual((m["order"], m["hidden"]), (0, False))
        self.assertNotIn("name", m)


class Names(unittest.TestCase):
    def test_name_is_trimmed_and_bounded(self):
        self.assertEqual(clean_name("  Family   page "), "Family page")
        with self.assertRaises(ValueError):
            clean_name("  ")
        with self.assertRaises(ValueError):
            clean_name("x" * 61)

    def test_groups(self):
        self.assertEqual(clean_groups([" Media", "Media", "", "Tools"], "order"), ["Media", "Tools"])
        with self.assertRaises(ValueError):
            clean_groups("Media", "order")


if __name__ == "__main__":
    unittest.main()


class FreeLayout(unittest.TestCase):
    def test_cells_are_whole_numbers_in_range_or_null(self):
        self.assertEqual(layouts.clean_cell(0, "x", 24), 0)
        self.assertIsNone(layouts.clean_cell(None, "x", 24))
        for bad in (24, -1, 1.5, True, "3"):
            with self.assertRaises(ValueError):
                layouts.clean_cell(bad, "x", 24)

    def test_tile_fields_take_and_check_x_y(self):
        self.assertEqual(layouts.tile_fields("dashboard", {"x": 3, "y": 10}), {"x": 3, "y": 10})
        with self.assertRaises(ValueError):
            layouts.tile_fields("dashboard", {"x": 99})

    def test_a_free_dashboard_never_falls_back_to_its_template(self):
        tpl = {"sonarr": {"category": "Media"}}
        self.assertEqual(layouts.tile_layer("sonarr", "dashboard", {}, tpl, "packed"), tpl["sonarr"])
        self.assertEqual(layouts.tile_layer("sonarr", "dashboard", {}, tpl, "free"), {})


class FreeGroups(unittest.TestCase):
    def test_a_valid_list_is_kept_and_tidied(self):
        got = layouts.clean_free_groups([{"id": "a1", "name": "  Media  stuff ", "kind": "dynamic",
                                          "x": 0, "y": 0, "w": 8, "h": 3}])
        self.assertEqual(got, [{"id": "a1", "name": "Media stuff", "kind": "dynamic", "x": 0, "y": 0, "w": 8, "h": 3}])

    def test_bad_lists_are_refused(self):
        ok = {"id": "a", "x": 0, "y": 0, "w": 4, "h": 2}
        for bad in ([{**ok, "id": "A!"}], [ok, ok], [{**ok, "kind": "odd"}], [{**ok, "x": 22, "w": 4}],
                    [{**ok, "w": 0}], "nope"):
            with self.assertRaises(ValueError):
                layouts.clean_free_groups(bad)


class Shapes(unittest.TestCase):
    base = {"id": "s1", "kind": "shape", "x": 2, "y": 1, "w": 6, "h": 3, "z": -1}

    def test_a_shape_keeps_its_look_and_layer(self):
        got = layouts.clean_free_groups([{**self.base, "name": "ignored", "look": {
            "form": "ellipse", "fill": "blue", "fill_a": 30, "line": "ink", "line_w": 3, "line_s": "dashed"}}])
        self.assertEqual(got, [{"id": "s1", "name": "", "kind": "shape", "x": 2, "y": 1, "w": 6, "h": 3, "z": -1,
                                "look": {"form": "ellipse", "fill_a": 30, "line_w": 3, "line_s": "dashed",
                                         "fill": "blue", "line": "ink"}}])

    def test_no_colour_is_transparent_and_defaults_fill_in(self):
        got = layouts.clean_free_groups([{**self.base, "z": 4, "look": {"form": "hline"}}])
        self.assertEqual(got[0]["look"], {"form": "hline", "fill_a": 100, "line_w": 2, "line_s": "solid"})

    def test_a_bad_shape_is_refused(self):
        for look, z in (({"form": "squiggle"}, -1), ({"img": "https://x.example/a.jpg"}, -1),
                        ({"img": {"img": "http://x.example/a.jpg"}}, -1), ({"img": {"img": "https://x/a", "zoom": 50}}, -1), ({"line_s": "wavy"}, -1), ({"fill": "puce"}, -1),
                        ({"fill_a": 101}, -1), ({"line_w": 17}, -1), ({"extra": 1}, -1),
                        ({}, 0), ({}, 1.5), ({}, True), ({}, 999)):
            with self.assertRaises(ValueError, msg=(look, z)):
                layouts.clean_free_groups([{**self.base, "look": look, "z": z}])


    def test_more_forms_and_a_photo_fill(self):
        for form in ("triangle", "diamond", "hexagon", "star", "arrow", "heart", "bubble"):
            got = layouts.clean_free_groups([{**self.base, "look": {"form": form}}])
            self.assertEqual(got[0]["look"]["form"], form)
        got = layouts.clean_free_groups([{**self.base, "look": {
            "form": "hexagon", "img": {"img": "api/images/" + "a" * 64, "pos": [20, 80], "zoom": 150, "c": "blue"}}}])
        self.assertEqual(got[0]["look"]["img"], {"img": "api/images/" + "a" * 64, "pos": [20, 80], "zoom": 150},
                         "a photo fill keeps its placement; a colour belongs to `fill`, not here")
        got = layouts.clean_free_groups([{**self.base, "look": {"img": {"pos": [10, 10]}}}])
        self.assertNotIn("img", got[0]["look"], "placement without a picture is nothing")


class TextBlocks(unittest.TestCase):
    def test_a_text_block_is_plain_text_on_the_page_with_a_style(self):
        g = {"id": "t1", "kind": "text", "x": 2, "y": 3, "w": 8, "h": 2, "name": "ignored",
             "text": "Pick up\r\nmilk\x07", "style": {"size": 20, "shadow": "soft"}, "bg": {"c": "blue"}}
        got = layouts.clean_free_groups([g])[0]
        self.assertEqual(got["text"], "Pick up\nmilk", "line breaks kept, control characters dropped")
        self.assertEqual(got["style"], {"size": 20, "shadow": "soft"})
        self.assertEqual(got["bg"], {"c": "blue"})
        self.assertEqual(got["name"], "")
        for bad in ({"text": 5}, {"text": "x" * 4001}):
            with self.assertRaises(ValueError, msg=bad):
                layouts.clean_free_groups([{**g, **bad}])


class Collapsible(unittest.TestCase):
    def test_a_frame_or_growing_group_may_be_collapsible(self):
        base = {"id": "g1", "x": 0, "y": 0, "w": 4, "h": 3, "name": "G"}
        self.assertTrue(layouts.clean_free_groups([{**base, "kind": "static", "collapsible": True}])[0]["collapsible"])
        self.assertNotIn("collapsible", layouts.clean_free_groups([{**base, "kind": "static", "collapsible": "yes"}])[0])
        self.assertNotIn("collapsible", layouts.clean_free_groups([{**base, "kind": "text", "collapsible": True}])[0])


class FreeGroupStyle(unittest.TestCase):
    def test_a_group_title_takes_a_text_style_with_a_shadow(self):
        g = {"id": "g1", "kind": "static", "x": 0, "y": 0, "w": 4, "h": 3, "name": "Kitchen",
             "style": {"font": "serif", "size": 24, "colour": "#FFFFFF", "shadow": "glow"}}
        got = layouts.clean_free_groups([g])
        self.assertEqual(got[0]["style"], {"font": "serif", "size": 24, "colour": "#ffffff", "shadow": "glow"})
        for bad in ({"shadow": "drop"}, {"blink": True}):
            with self.assertRaises(ValueError, msg=bad):
                layouts.clean_free_groups([{**g, "style": bad}])
        self.assertNotIn("style", layouts.clean_free_groups([{**g, "style": {}}])[0])


class Backgrounds(unittest.TestCase):
    def test_a_picture_can_be_placed_zoomed_and_fitted(self):
        img = "https://x.example/a.jpg"
        self.assertEqual(layouts.clean_bg({"img": img, "pos": [10, 90], "zoom": 220, "fit": "contain"}),
                         {"img": img, "pos": [10, 90], "zoom": 220, "fit": "contain"})
        self.assertEqual(layouts.clean_bg({"img": img, "pos": [50, 50], "zoom": 100, "fit": "cover"}), {"img": img},
                         "the defaults are not stored")
        self.assertEqual(layouts.clean_bg({"c": "blue", "pos": [0, 0]}), {"c": "blue"}, "placement needs a picture")
        for bad in ({"img": img, "pos": [101, 0]}, {"img": img, "pos": [1]}, {"img": img, "pos": [True, 1]},
                    {"img": img, "zoom": 99}, {"img": img, "zoom": 501}, {"img": img, "fit": "stretch"}):
            with self.assertRaises(ValueError, msg=bad):
                layouts.clean_bg(bad)


    def test_colours_are_theme_names_or_hex(self):
        self.assertEqual(layouts.clean_colour("blue"), "blue")
        self.assertEqual(layouts.clean_colour("#A0B1C2"), "#a0b1c2")
        self.assertIsNone(layouts.clean_colour(""))
        for bad in ("puce", "#12345", "rgb(1,2,3)", 7):
            with self.assertRaises(ValueError):
                layouts.clean_colour(bad)

    def test_a_background_is_a_colour_and_or_an_https_image(self):
        self.assertEqual(layouts.clean_bg({"c": "green", "img": "https://x.example/a.jpg"}),
                         {"c": "green", "img": "https://x.example/a.jpg"})
        self.assertIsNone(layouts.clean_bg({"c": None, "img": ""}), "nothing set is no background")
        for bad in ({"img": "http://x/a.jpg"}, {"img": "javascript:alert(1)"}, {"c": "blue", "x": 1}, "blue"):
            with self.assertRaises(ValueError):
                layouts.clean_bg(bad)

    def test_tile_colour_is_checked_and_groups_keep_theirs(self):
        self.assertEqual(layouts.tile_fields("dashboard", {"colour": "red"}), {"colour": "red"})
        with self.assertRaises(ValueError):
            layouts.tile_fields("dashboard", {"colour": "puce"})
        g = layouts.clean_free_groups([{"id": "a", "x": 0, "y": 0, "w": 4, "h": 2, "bg": {"c": "violet"}}])
        self.assertEqual(g[0]["bg"], {"c": "violet"})


class TextStylesAndNesting(unittest.TestCase):
    def test_text_style_closed_set(self):
        self.assertEqual(layouts.clean_text_style({"font": "serif", "size": 20, "weight": 700, "italic": True,
                                                    "colour": "#C0392B", "align": "center", "case": "upper"}),
                         {"font": "serif", "size": 20, "weight": 700, "italic": True, "colour": "#c0392b",
                          "align": "center", "case": "upper"})
        self.assertIsNone(layouts.clean_text_style({}))
        for bad in ({"font": "comic"}, {"size": 100}, {"size": True}, {"weight": 450}, {"colour": "red;x"},
                    {"italic": "yes"}, {"align": "justify"}, {"css": "x"}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                layouts.clean_text_style(bad)

    def test_tile_and_group_styles(self):
        self.assertEqual(layouts.tile_fields("template", {"text_style": {"name": {"italic": True}, "desc": {}}}),
                         {"text_style": {"name": {"italic": True}}})
        with self.assertRaises(ValueError):
            layouts.clean_tile_style({"heading": {"size": 12}})
        self.assertEqual(layouts.clean_group_style({"Media": {"heading": {"size": 20}}, "Empty": {}}),
                         {"Media": {"heading": {"size": 20}}})

    def test_parents_one_level(self):
        self.assertEqual(layouts.clean_group_parents({"Photos": "Media", " Music ": "Media"}),
                         {"Photos": "Media", "Music": "Media"})
        with self.assertRaises(ValueError):
            layouts.clean_group_parents({"A": "A"})
        with self.assertRaises(ValueError):
            layouts.clean_group_parents({"Photos": "Media", "Media": "Home"})   # two levels
