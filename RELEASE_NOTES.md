Visual answers in every chat, no subagent limit, and steadier sessions

### New
- Agents answer visually in every chat when that is clearer. Schedules, budgets, comparisons and places show as cards, tables and charts, on web and mobile. (#15116)
- Subagents and workflows have no fixed count limit any more. Launches wait for free capacity and retry, and the run card shows how many are working and waiting. (#15064)
- The Routing tab in Models shows the backup models of every agent in one place, and you edit them there. A change saves at once and offers Undo. (#15118, #15121)
- The sidebar shows new features as a stack of cards, and a session shows one tip at a time. (#15119)
- A new account with no model is offered its free 7-day trial, on the web and in the CLI. (#15115)
- Early work on an agent-first workspace is included: an agent page with chat, memory and approval cards, and reviews of agent outputs. It is behind flags that are off by default. (#14987, #15061, #15071)
- A workspace that moves to the new config storage brings every repository file, converts an older manifest itself, and gives running sessions their files without a restart. (#15122, #15126, #15129)

### Improved
- Review opens the first item that waits for you, with its list beside it, and the sidebar shows the same count as the page. (#15071)
- The chat says Thinking only while the model thinks, and an agent reads as working only once a model runs. (#15091, #15102)
- Sessions, connectors, approvals and Drive pages wait for the database fewer times, so they answer sooner. (#15032, #15039, #15067, #15120, #15125, #15128)
- The session page loads about half as much added JavaScript. (#15086)
- A ChatGPT account that refused a model is not asked again on every call. (#15135)
- A fallback answer says why another model replied. (#15124)
- `kortix sessions log` reads only the main thread in its text view. (#15072)
- Booking a working session asks for a company email. (#15133, #15136)

### Fixed
- The chat stays still when you open a row or an answer streams. (#15073)
- An existing session that hit a sandbox error resumes when you open it, instead of stopping at an error card. (#15123)
- A session that GitHub refuses once tries again by itself. If access is really lost, the message names the repository and links to Git settings. (#15127, #15130)
- The model you pick in the composer is saved to the session, so other browsers and devices show the same one. (#15117)
- On mobile, a saved chat with several subagents opens instead of crashing. (#15132)
- A failed model save in an agent chat shows one clear message, and the My Kortix model picker is read-only instead of failing. (#15076, #15082)
- Marketing pages stay up in browsers with incomplete WebGL, and error pages show Kortix text in your language. (#15085, #15088, #15097, #15100)
- The trial card form loads when the web build has no payment key. (#15131)
- A keydown without a key no longer breaks the composer, and `/working-session` loads without a hydration error. (#15066, #15084)
- `kortix config push` reads each file once, so an edit during the push cannot mix two versions. (#15036)
- Released desktop apps report native crashes. (#15000)

### Security
- Signing in to the mobile app through the web uses a one-time code instead of session tokens in a link. SSO sign-in on mobile needs this app version. (#15074, #15107)
- The mobile app keeps your session in the secure storage of the device. (#15058)
- Sign-in, session embeds, setup links, connections and mobile web views have stricter checks. (#15040, #15041, #15043, #15052, #15056)
- The macOS app no longer asks for two broad system exceptions. (#15044)
- Self-hosted API and migration containers run as a non-root user, and white-label wrapper login needs `DEMO_PASSWORD`. (#15046, #15057)
- Debug pages are left out of production builds, and vulnerable or unpinned dependencies are updated and pinned. (#15053, #15054, #15055)

### Internal
- CI and deploy workflows pin their tools and keep staging credentials out of pull request jobs. (#15042, #15045, #15048, #15063)
- Monitoring and audit policies cover the Frankfurt region. (#14754, #15029)
- API unit tests run in about half the time, and ten worktrees can run at once on one Mac. (#14934, #15114)
- A trial setup flow for new workspaces is included and off. (#15083)
- Tests, generated files, internal exports and the README are up to date. (#15075, #15079, #15092, #15093, #15095, #15096, #15104, #15108, #15109, #15134, #15137, #15139, #15140, #15145)
