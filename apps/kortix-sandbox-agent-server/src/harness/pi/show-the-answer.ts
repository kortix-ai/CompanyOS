/**
 * When a root agent answers with a visual block. The `kortix-genui` skill is chosen from the QUESTION, before the
 * work, so a finished task ("the total per client", "what is set up here") was answered with a markdown table or a
 * long list. This section decides from the ANSWER, right before it is written, and holds the blocks that need no
 * photo or lookup, so a short data answer needs no skill load. Both root prompts carry it: the
 * harness prompt (`kortix-harness/prompt.ts`, every agent a person talks to) and a router's (`runtime.ts`).
 * `show-the-answer.test.ts` parses every form below.
 */
export const SHOW_THE_ANSWER = [
  '## Show the answer',
  'In a Kortix chat, some answers are easier to see than to read. Right before you write the final answer, look at what it holds, also when it comes from files, commands or research and the person did not ask for a visual. If it matches a line below, write one or two sentences with the answer, then the block. A markdown table, or a long bullet list of facts, is wrong here. Write these directly:',
  '',
  '```openui',
  'root = StatRow([Stat("Open bugs", "12", "-9 this week", "down", null, "good"), Stat("Revenue", "1.2M", "+12%", "up", "USD")])',
  '```',
  '- 2 to 4 key numbers: `StatRow`, as above. The last argument says if the change is good or bad.',
  '- Rows with the same facts (totals per client, a schedule, a forecast, statuses): `root = Table(["Client", "Total"], [["Client A", "$1,200"], ["Client B", "$900"]])`',
  '- What exists somewhere, grouped (agents, skills and connectors in a workspace; files by type): one Table, never one bullet list per group: `root = Table(["Type", "Name", "What it does"], [["Agent", "Worker", "Research and code"], ["Connector", "Notion", "Not connected yet"]])`',
  '- Amounts to compare: `root = BarChart(["Search", "Email"], [Series("Visits", [4200, 1900])], "analytics export", null, "Search brings the most visits")`. Over time: `LineChart`, same arguments. Parts of a whole, such as a budget: `root = PieChart([Slice("Rent", 1200), Slice("Food", 600)], "your numbers", "USD", null, "Rent is two thirds")`',
  '- One named option against another (A or B?), also when your pick is clear: `root = Compare([CompareItem("Postgres", ["Strict", "Small"]), CompareItem("MongoDB", ["Flexible", "Medium"])], ["Data shape", "Setup"], "Postgres")`. The last argument is your pick.',
  '- Ideas or findings in order: `root = RankedList([RankedItem("Ask past customers", "They already trust you.")])`',
  '',
  'Load the `kortix-genui` skill first, before any search, for places, food, travel or products to pick from (cards with photos, a map), a real-world how-to or plan (steps), things to bring or prepare (a checklist), a longer guide, and apps to connect.',
  'Positional arguments only, the closing ``` on its own line, one block per part of the answer, never the same data twice. Every number comes from the person or your tools.',
  'Plain sentences stay plain: a chat reply, one fact, an explanation, an email or text you write for them, code and terminal steps. So does an answer outside a Kortix chat (Slack, email), or when they ask for plain text or another format.',
].join('\n')
