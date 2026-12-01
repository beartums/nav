# Free layout — design (not built)

Status (2026-10-25):
- v1.8.0: dashboards as tabs; free dashboards (empty at creation, explicit
  cells on a 24-column grid, drag from the panel with a snap ghost that turns
  red on overlap, reading order on a phone).
- v1.9.0: tiles resize by cells; one-row clock and venue strip; the panel floats.
- v1.10.0: groups on a free page -- `layouts.free_groups` (a list of
  {id, name, kind, x, y, w, h}). A static group is a frame (membership = inside
  the rectangle, nothing stored); a dynamic group's members carry category
  `fg:<id>` and no cells, and are packed in order by the ordinary group grid
  at the group's width. Resizes are refused where they would overlap.
- v1.11.0: backgrounds -- the page (`layouts.style.bg`, any layout), a group
  (`bg` on its free_groups entry), a tile (`colour`). A colour is a theme name
  (a series slot, so it follows light/dark) or #rrggbb, always mixed into its
  surface; an image is an https URL hosted elsewhere, under a scrim. Also: the
  "+ Group" drop (dropEffect must match effectAllowed), and the tile editor no
  longer drops a free tile's cells, group or custom size on save.
- v1.12.0: uploaded images (api/images.py) -- shrunk in the browser (longest
  side 2400px, JPEG), stored in Postgres named by SHA-256 (one picture, one
  row, an immutable URL), raster types only by their bytes (no SVG), served
  nosniff + CSP sandbox; 3 MB each, 200 or 100 MB per person.
- v1.13.0: your uploads in the picker (use again, delete); deleting is per
  CLAIM (`image_uploads`: the same picture from two people is one image, two
  claims) and refused while the picture is a background anywhere, saying
  where. Tiles take a picture too (`image`, under a veil of the card).
- v1.33.0: a picture is PLACED in its space -- `pos` [x, y] percent, `zoom`
  100-500, `fit` cover / contain (clean_bg; defaults not stored) -- dragged in
  a preview of the space in the picker, drawn live, saved on release
  (photo.js). ✂ crops and resizes one of your uploads into a NEW upload (the
  original stays). A free group's title takes a text style (`style`, with a
  `shadow`: soft / strong / glow / outline). Shapes gain 14 outlines drawn
  from points (clip-path fill, SVG outline with a non-scaling stroke) and a
  photo fill (`look.img`, placed like a background; a fill colour over it is
  a tint). "+ Text" in the panel makes a text block.
- v1.35.0: many at once (select.js). While arranging, a drag on empty page
  draws a box; what it touches is selected (Shift/Ctrl adds). Dragging any
  selected thing moves them all (a fixed frame carries what sits in it),
  refused as a whole where anything would overlap; Remove (or Delete) takes
  them off the page. Escape clears.
- v1.36.0: text on the page (textblocks.js). A free group of kind `text`
  (plain `text`, a text `style`, an optional `bg`): no widget. Typed where it
  is while arranging (contenteditable, plain text only), styled as a whole by
  Aa, placed like a tile (may sit in a frame; frames carry it). "+ Text" in
  the panel makes one on a free page; the rich-text widget is unchanged and
  still under New widget.
- v1.36.0 (also): collapsible groups (collapse.js). A frame or growing group
  marked `collapsible` gets ▾/▸; folded (per device) it is its title alone,
  its contents hidden, and what is below comes up into the room freed --
  as far as the most that anything above it moved, but never past what it
  would meet in any column it covers (empty space never holds it; v1.36.2).
  Drawing only; arranging shows it open.
- Dropped for now: keyboard moves. Later, maybe: free templates.

## The problem with today's grid

Every group is a **packed sequence**: tiles and widgets have an order, and the
packer places each at the first free cell (row-first with `grid-auto-flow: dense`,
or column-first in `packColumns`). Position is *derived* from order and size.
That has two costs:

- **You can't put something somewhere.** You can only put it *before* something,
  and the packer decides where that lands. A big widget leaves a gap, a small tile
  backfills it, and the result reads as random. v1.7.0 renumbers from the
  on-screen order before a drop, which stops other items jumping, but a drop is
  still "insert before", not "put here".
- **Groups are rows of the page.** A group is a heading and a grid below it,
  stacked vertically. Two groups side by side, or a group that's a fixed panel,
  can't be expressed.

## Proposal: a per-layout `mode`, `packed` (today) or `free`

`free` stores **explicit cells** instead of an order. Everything else (tiles,
widgets, sizes, hiding, templates and dashboards) is unchanged, and a layout can
switch back to `packed` (the explicit cells become the order: sorted by row then
column).

### Model

| thing | stored | notes |
|---|---|---|
| page | `cols` (e.g. 48 half-cells), `background` | one grid for the whole page |
| group | `x, y, w, h`, `kind: static \| dynamic`, `background`, `title_shown` | a rectangle on the page grid |
| item (tile / widget) | `group`, `x, y` (inside the group), size as today | `size` keeps meaning a span |

- **Static group**: a fixed rectangle; items inside keep the cells you gave
  them. Overflow is clipped and flagged in edit mode, never reflowed.
- **Dynamic group**: the rectangle's width is fixed, its height grows to fit;
  items inside are **packed** (today's behaviour), so new apps from Authentik
  appear without anyone placing them. The natural home for "Other" and for
  anything a template doesn't know about.
- New tiles a viewer gains (a new Authentik binding) go to their group if it's
  dynamic, else to a dynamic **Inbox** group created on demand. Nothing is ever
  silently dropped off the page.

Storage: `layout_groups (layout_id, name, x, y, w, h, kind, style jsonb)`,
plus `x, y` on `layout_tiles.fields` and `widget_placements`. `style` holds
colours or an image reference; no new table for images (see below).

### Editing

- Drag snaps to the page grid (a group) or the group's grid (an item), with
  the target cells outlined while dragging. A drop onto occupied cells is
  refused (outline turns red) for static groups, and pushes the others down for
  dynamic ones.
- Resizing uses today's corner handle; groups get handles too.
- Keyboard: arrow keys move the focused item one cell; shift+arrows resize.
  Required for accessibility, and the cheapest way to make precise moves.
- Phone width: free layouts don't survive 360px. Below a breakpoint the page
  falls back to `packed` order (groups by `y` then `x`, items likewise). This
  is a rendering rule, not a second stored layout.

### Backgrounds

- Page, group and tile: a colour (theme-aware: stored as a token or two values,
  light and dark) or an image.
- Images: NOT the custom-tile icon path. That shrinks an upload to a 128px
  data URL stored inline, which every viewer fetches on every page load: fine
  for an icon, wrong for a background. Backgrounds need their own small store
  (a `layout_images` table served by URL with caching headers, size-capped and
  re-encoded server side), or a URL to an image hosted elsewhere. `object-fit:
  cover`; text over an image gets a scrim so contrast holds.
- Tiles keep their own colours legible: the tile's text colour is chosen
  against its background, never left to the image.

### Shapes (v1.24)

A shape is a free group of kind `shape`: cells like a frame, plus a `look`
(`form` rect / round / ellipse / hline / vline, or one drawn from points --
triangle, rtriangle, diamond, pentagon, hexagon, octagon, star, heart, arrow,
chevron, parallelogram, trapezoid, cross, bubble; `img` a photo inside it,
`{img, pos?, zoom?, fit?}` like a background; `fill` and `line` a theme
colour, `ink` / `muted` / `card`, `#rrggbb` or none for transparent; `fill_a`
opacity 0-100; `line_w` 0-16 px; `line_s` solid / dashed / dotted) and a `z`.

Stacking, bottom to top: group frames, shapes with `z < 0`, tiles and widgets,
shapes with `z > 0`; within a layer, by `z`. The ↑/↓ on a shape step it one
place in that stack, so stepping past the tiles changes its layer. Shapes
overlap anything, hold nothing, never take a click, and are left out of the
phone (reading-order) view.

## Cost and order

1. **Free mode, static groups only, no backgrounds**: page grid, group
   rectangles, explicit item cells, drag-and-snap, keyboard moves, the phone
   fallback. The bulk of the work: the renderer, the editor, a schema change
   with a migration from `packed` (order becomes cells).
2. **Dynamic groups + Inbox**: reuse `packColumns` inside a rectangle.
3. **Backgrounds**: colours first, images second.

Decide before starting: whether a template can be free (and dashboards copied
from it inherit cells), and the page-grid column count (48 half-cells keeps
today's sizes meaningful).
