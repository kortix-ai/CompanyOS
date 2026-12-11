---
name: kortix-canvas
description: "Make, read and change a canvas artifact: several screens or mockups side by side, a user flow, a whiteboard or brainstorm, a decision board, a diagram, a plan by owner, or a task board people and agents claim work from. Live HTML artboards with stickies, text, shapes, sections, arrows, images and tasks, built and changed with `kortix canvas`."
metadata:
  kortix-feature-flag: canvas
---

# Canvas artifacts

A canvas is an infinite plane people pan, zoom, draw and edit on in Kortix.
It holds live **artboards** (each an ordinary `.html` page in the artifact's
folder, any framework, drawn in a sandboxed frame) and **notes**: stickies,
text, titles, shapes, sections, arrows, pen lines, images and **tasks**. Its
whole state is `canvas.json` beside the artboards. People double-click an
artboard to edit its page in place (text, style, drag to move), so what you
write in a board's HTML is what they change.

Use a canvas for:

- several screens, versions or pages side by side, a user flow, a mockup set;
- a decision board: decisions, open questions, options with pros and cons;
- a plan by owner or a roadmap, with tasks people and agents claim;
- a diagram too big for a reply (architecture, a process, a funnel);
- a brainstorm or retro people will sort and vote on.

A single page is an html artifact; a document to read top to bottom is a doc.

## A good canvas

People take in a canvas before they read it, so its form carries the point.

- **Lead with a title and the answer.** A `title1` names the whole canvas; a
  `text` under it (size `l`, `w` 900) says what it is and the conclusion. Do
  the sum people would otherwise do.
- **Find the shape of the idea** and draw that: screens in reading order, a
  flow left to right, lanes by owner, a 2×2, a timeline where distance is
  time. A canvas that is the chat answer cut into matching stickies teaches
  nothing.
- **Size says what matters.** The thing the ask is about is the largest.
- **Position is meaning.** What sits together belongs together; further
  along a line comes later. A gap says the subject changes.
- **A box is one thing.** What people will move, sort, vote on or claim is a
  sticky or task each; what they only read is one `text`.
- **A colour means one thing across the canvas** (orange: decision, pink:
  open question, green: agreed, blue: note) and its first words say it
  ("Decision: …"). At most four colours. One strong colour on what matters
  most; the rest plain (`gray` or `white`).
- **Few words.** A sticky holds a short paragraph at most; a note beside a
  board says why the board matters, not what it shows.
- **Beside a recommendation stand the alternatives**, each with what speaks
  for and against it.
- **Open questions go on the canvas** (pink stickies, "Open: …") so the team
  sees them, not only your reply.

## Which element

| You need | Use | Notes |
|---|---|---|
| A screen, page, poster, dashboard, chart, prototype | `board` | Real HTML. 1440 × 900 for a web page (taller for a long one), 390 × 844 for a phone, 1080 × 1350 for a social post. `is_interactive: true` when its controls work. |
| One heading over several boards | `title1` | `maxW` = the row's width. 260 above the row. |
| A paragraph, a label, a summary | `text` | `w` 320–900, `size` s, m, l, xl, xxl. |
| An idea, a decision, a question | `sticky` | `w` 240 (a few words) or 380 (a paragraph). |
| A box in a diagram | `rect`, `oval`, `diamond` | 200 × 120; `fill` for meaning, `color` for the outline. Diamond = a decision. |
| A group, a lane, a column | `section` | Title in `text`. Moving it carries what lies inside. Keep 24 inside its edges. |
| A relation, a step, a flow | `arrow` (`line` without head) | `from` / `to` item ids; `text` = its label; `dash: true` for "maybe". |
| A mark, a circle round something | `pen` | `points` relative to `x, y`. Use sparingly. |
| A picture, logo, screenshot | `image` | `kortix canvas image` uploads and places it. |
| A unit of work someone owns | `task` | `text` title, `details`, `due`, `link`; claimed with a lease. |

## Layout recipes

Work out each place from the one before: regular rows and columns keep
arrows straight and make every place a simple sum.

**Screens and flows.** Boards in a row, 80 apart (x = 0, 1520, 3040, … for
1440-wide boards; 200 apart for 390-wide phones), rows 120 apart (plus the
board's height). Number titles in reading order: `1 · Cart`, `2 · Pay`.
A `title1` at y −400 spans the row, its summary `text` at y −290 (three
lines at most): keep 120 clear above the boards, where their names stand.
Notes about a board stand in a column left of the first board (x −460,
`w` 380) or right of the last, level with the board they explain, never on
a board. Join screens with `connect` (label = the action: "Continue").

**Decision board.** `title1` + summary `text` on top. Then three sections
side by side, 64 apart: "Decided", "Open questions", "Options". Stickies
inside in a grid (240 + 24 gap), coloured by the key.

**Plan by owner.** One section per owner (or per status: To do, Doing,
Done), 960 wide, 64 apart; tasks inside stacked 24 apart (`arrange` column).
A task's `due` shows on its card.

**Diagram.** Shapes 200 × 120 on a grid; 64 between two shapes an arrow
joins, 144 when it carries a label. Align centres of what an arrow joins so
it runs straight. Decisions are diamonds; stores are rects labelled
"(database)". Put the main path on one row, branches below.

**Timeline.** x is time: pick units per day, place bars (`rect`, `w` =
duration) on one axis, milestones as small diamonds with a `text` beside.
"Today" is a dashed vertical `line` across all rows.

## Make one

    kortix canvas new "Checkout redesign"                     # one blank artboard, Main.html; prints the id
    kortix canvas new "Checkout redesign" --board Cart.html   # start from your page

Then add everything in one `ops` call (all or none):

    kortix canvas ops <canvas> - <<'JSON'
    [
      {"op": "add", "item": {"type": "title1", "id": "t1", "x": 0, "y": -260, "text": "Checkout redesign", "maxW": 2960}},
      {"op": "add", "item": {"type": "text", "id": "s1", "x": 0, "y": -160, "w": 900, "size": "l", "text": "One page checkout: 2 screens instead of 4. Annual plans stay open."}},
      {"op": "add", "item": {"type": "board", "file": "Cart.html", "title": "1 · Cart", "html": "<!doctype html>…", "x": 0, "y": 0, "w": 1440, "h": 900}},
      {"op": "add", "item": {"type": "board", "file": "Pay.html", "title": "2 · Pay", "html": "<!doctype html>…", "near": {"of": "Cart.html"}, "is_interactive": true}},
      {"op": "connect", "from": "Cart.html", "to": "Pay.html", "label": "Continue"},
      {"op": "add", "item": {"type": "sticky", "text": "Decision: one page checkout", "fill": "orange", "x": -460, "y": 0, "w": 380}},
      {"op": "add", "item": {"type": "sticky", "text": "Open: annual plans in the cart?", "fill": "pink", "near": {"of": "Pay.html", "side": "below"}}}
    ]
    JSON

Or publish a folder with `canvas.json` and the `.html` files
(`kortix artifacts publish ./checkout-canvas`).

## Read it

    kortix canvas get <canvas>          # outline: one line per item, id first, @x,y w×h, words
    kortix canvas get <canvas> --json   # canvas.json and entry_version

Read the outline before every change to a canvas you did not just make:
people move, add and edit things while you work.

## Change it

    kortix canvas board <canvas> Pricing.html --title "3 · Pricing" --near Pay.html   # add a board
    kortix canvas board <canvas> Pricing.html                                        # same file again: replace its HTML
    kortix canvas sticky <canvas> "Open: annual plans?" --fill pink --near Pricing.html --side below
    kortix canvas image <canvas> logo.png --near t1 --side right --w 240
    kortix canvas connect <canvas> Cart.html Pricing.html --label "Compare plans"
    kortix canvas move <canvas> n3 n4 --dx 400
    kortix canvas rm <canvas> n7

Ops: `add`, `update` (`set`, `unset`; on a board `html` rewrites its page),
`move` (`dx`/`dy`, or `x`/`y` for the group's top-left), `remove` (its
arrows go too), `arrange` (`row`, `column`, `grid`; `gap`, `cols`), `align`
(`left`, `right`, `top`, `bottom`, `center`, `middle`), `order` (`front`,
`back`), `connect`, `title`, `page.add`, `page.rename`, `page.remove`,
`task.claim`, `task.renew`, `task.release`, `task.status`. An item without
`x`/`y` or `near` goes right of what the page holds; `near` steps past
anything already on that side. A refused op names itself
(`ops[2] (update): …`) and nothing is saved.

Ops apply to the newest version, so a person's edit made meanwhile stays.
`--base-version <entry_version>` refuses instead (exit 3) when your change
depends on exactly what you read.

### Being a good teammate on a canvas

- **Never rewrite canvas.json** of a canvas that exists: use ops.
- **Extend in place.** A new board goes where the order says (move its
  neighbours with `move`), not into a second copy beside the old one.
- **Carry a change through:** an old name, number or step repeated in a
  note, a title or another board changes too.
- **People's items stay theirs:** don't move, recolour or reword what a
  person placed unless the ask is about it. `locked` items cannot move.
- **Pages:** a big subject gets its own page (`page.add`), items carry
  `page`.

## Artboards

Each artboard is a complete HTML page, served as written: write the
doctype, `<meta charset>`, the viewport meta and the `<title>`.

- **Any stack.** Plain HTML and CSS; Tailwind from its CDN; React, Vue or
  Preact from esm.sh (with `htm` instead of JSX); Chart.js, D3, Three.js,
  Mermaid from jsdelivr at a pinned version. Inline everything else.
- **Size the page to its frame.** The frame shows `w × h` CSS px. A fixed
  design (poster, phone screen, slide) has a root exactly `w × h`; a web
  page is fluid (`max-width` container, percent and `fr` widths) and its
  `h` is its height at `w`.
- **Editable by people.** Write real text in the markup (not built by
  script) and inline `style` for what people may restyle; people click and
  retype it, and drag elements to reorder them. Content a script builds can
  be seen but not edited in place.
- **Real content.** No lorem ipsum or invented numbers: missing facts are
  `[YOUR PRICE]`. Real `<button>`, `<a href>`, `<label>`; text contrast
  4.5:1.
- **It runs sandboxed:** no cookies, storage may throw, no access to Kortix.
  Mark a board whose controls work `is_interactive: true`.
- **Pictures:** upload with `kortix canvas image` (then reference the same
  relative path, e.g. `media/hero.png`, from the board's HTML) or use an
  https URL.
- The design method (type, colour tokens, charts, copy) is the
  kortix-artifacts skill's `references/design.md`.

## Tasks: people and agents split the work

A task card shows its title, status (To do, In progress, Blocked, Done) and
who holds it. Claiming takes a **lease**: while it lasts no one else can
claim it; when it runs out (the agent stopped or crashed) the task is free.

    kortix canvas task add <canvas> "Migrate the billing webhooks" --details "Stripe → new handler" --near n4
    kortix canvas task ls <canvas> --open
    kortix canvas task claim <canvas> t3 --lease 20m     # exit 3: someone else holds it; take another
    kortix canvas task renew <canvas> t3                  # at half the lease, while you work
    kortix canvas task done <canvas> t3 --note "PR #812 merged"
    kortix canvas task block <canvas> t3 --note "Needs the API key"
    kortix canvas task release <canvas> t3                # give it back unfinished

**Assign or claim.** Work for a person is assigned: `task add … --owner
Mia` (or `owner` in the op), no lease, and the card shows "Mia". Work you
do yourself is claimed: `task claim` signs it `agent:<your agent>` with a
lease. Claim one task at a time, and leave a `--note` on done and blocked.

## Hand it over

Give the app link and one or two lines on what is on the canvas and what you
assumed. Never paste canvas.json into the chat. Open questions are on the
canvas, not only in your reply.
