# Canvas artifacts

A canvas is an infinite plane people pan, zoom and draw on in Kortix. It holds
live **artboards** (each an ordinary `.html` page in the artifact's folder,
drawn in a sandboxed frame) and **notes**: stickies, text, titles, shapes,
sections, arrows, pen lines, images and **tasks**. Its whole state is
`canvas.json` beside the artboards.

Use a canvas for: several screens or page versions side by side, a user flow,
a decision board (decisions, open questions, build order), a plan by owner,
and work that people and agents split into tasks. A single page is an html
artifact; a document to read top to bottom is a doc.

## Make one

    kortix canvas new "Checkout redesign"                 # one blank artboard, Main.html; prints the id
    kortix canvas new "Checkout redesign" --board Main.html   # start from your page

Or publish a folder: `canvas.json` plus the `.html` files
(`kortix artifacts publish ./checkout-canvas`).

## Read it

    kortix canvas get <canvas>          # outline: one line per item, id first, @x,y w×h, words
    kortix canvas get <canvas> --json   # canvas.json and entry_version

Read the outline before every change to a canvas you did not just make:
people move and add things.

## Change it

Single changes:

    kortix canvas board <canvas> Pricing.html --title "Pricing" --near Main.html     # a new artboard right of Main
    kortix canvas board <canvas> Pricing.html                                      # same file again: replaces its HTML
    kortix canvas sticky <canvas> "Open: annual plans?" --fill pink --near Pricing.html --side below
    kortix canvas connect <canvas> Main.html Pricing.html --label "Upgrade"
    kortix canvas move <canvas> n3 n4 --dx 400
    kortix canvas rm <canvas> n7

Several changes at once (all or none), from a file or stdin:

    kortix canvas ops <canvas> - <<'JSON'
    [
      {"op": "add", "item": {"type": "title1", "id": "t1", "x": 0, "y": -260, "text": "Checkout redesign", "maxW": 3040}},
      {"op": "add", "item": {"type": "board", "file": "Cart.html", "title": "1 · Cart", "html": "<!doctype html>…", "x": 0, "y": 0, "w": 1440, "h": 900}},
      {"op": "add", "item": {"type": "board", "file": "Pay.html", "title": "2 · Pay", "html": "<!doctype html>…", "near": {"of": "Cart.html"}}},
      {"op": "connect", "from": "Cart.html", "to": "Pay.html", "label": "Continue"},
      {"op": "add", "item": {"type": "sticky", "text": "Decision: one page checkout", "fill": "orange", "x": -460, "y": 0, "w": 380}}
    ]
    JSON

Ops: `add`, `update` (`set`, `unset`; on a board `html` rewrites its page),
`move` (`dx`/`dy`, or `x`/`y` for the group's top-left), `remove` (its arrows
go too), `arrange` (`row`, `column`, `grid`; `gap`, `cols`), `align`
(`left`, `right`, `top`, `bottom`, `center`, `middle`), `order` (`front`,
`back`), `connect`, `title`, `page.add`, `page.rename`, `page.remove`,
`task.claim`, `task.renew`, `task.release`, `task.status`. An item without
`x`/`y` or `near` goes right of what the page holds. A refused op names
itself (`ops[2] (update): …`) and nothing is saved.

Ops apply to the newest version: a person's edit made meanwhile stays.
`--base-version <entry_version>` refuses instead (exit 3) when your change
depends on what you read.

## Items

| type | for | fields |
|---|---|---|
| `board` | a screen, a page, a poster | `file` (`Name.html`), `html`, `x y w h`, `title` (its name strip; number them `1 · Cart`), `is_interactive` (its controls work), `page` |
| `sticky` | an idea, a decision, a question | `text`, `fill`, `w` (240 default; 380 for a paragraph) |
| `title1` | one big heading over several boards | `text`, `maxW` (the row's width) |
| `text` | a label, a paragraph | `text`, `w` (wrap width), `size` s, m, l, xl, xxl or px |
| `rect`, `oval`, `diamond` | diagram boxes | `text`, `w h`, `fill`, `color` (outline) |
| `section` | a titled area that groups; moving it carries what lies on it | `text` (title), `w h`, `fill` |
| `arrow`, `line` | joins two items | `from`, `to` (ids or board files), `text` (label), `head`, `dash` |
| `pen` | a hand-drawn stroke | `points` [x0, y0, x1, y1, …] relative to `x y` |
| `image` | a picture | `src` (a file in the folder or a URL), `w h`, `alt` |
| `task` | a unit of work | `text` (title), `details`, `status`, `owner`, `lease_until`, `due`, `link` |

Fills: yellow, orange, red, pink, purple, blue, teal, green, gray, or
`#rrggbb`. Text is plain with light Markdown: `**bold**`, `*italic*`,
`` `code` ``, `[label](https://…)`, `- ` lists.

## Lay it out

- Artboards: a web page 1440 wide (900 tall, taller for a long page), a phone
  390 × 844. 80 px between boards in a row, 120 between rows.
- Number boards in reading order in their `title`; a `title1` 260 px above the
  first row names the whole canvas.
- Notes about a board sit beside it (left or right column, `w` 380), never on
  top of it.
- A colour means one thing across the canvas (orange: decision, pink: open
  question, green: plan). Four colours at most.
- Extend what is there: put a new board where the order says it goes and move
  its neighbours with `move`, instead of starting a second copy.

## Artboards

Each artboard is a complete HTML page, served as written, any framework
(plain HTML, Tailwind or React from a CDN at a pinned version). Size the page
to its frame: the frame shows `w × h` px of it. It must run sandboxed (no
cookies, no Kortix access). Mark boards with working controls
`is_interactive: true`. The page design rules are those of an html artifact
(`references/design.md`).

## Tasks: people and agents split the work

A task card shows its title, status (To do, In progress, Blocked, Done) and
who holds it. Claiming takes a **lease**: while it lasts, no one else can
claim the task; when it runs out (the agent stopped, crashed or forgot), the
task is free again.

    kortix canvas task add <canvas> "Migrate the billing webhooks" --details "Stripe → new handler" --near n4
    kortix canvas task ls <canvas> --open
    kortix canvas task claim <canvas> t3 --lease 20m     # exit 3: someone else holds it; take another
    kortix canvas task renew <canvas> t3                  # before the lease runs out, while you work
    kortix canvas task done <canvas> t3 --note "PR #812 merged"
    kortix canvas task block <canvas> t3 --note "Needs the API key"
    kortix canvas task release <canvas> t3                # give it back unfinished

In a session, claims are signed with your agent's name (`agent:<name>`);
`--by` names someone else. Claim one task at a time, renew at half its lease,
and leave a `--note` on done and blocked so people see what happened without
asking.

## Hand it over

Give the app link and one line on what is on the canvas. Ask the person to
open it; never paste canvas.json into the chat.
