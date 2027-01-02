Reply to files, open Drive beside chat, and clearer media previews

Reply to files, open Drive beside chat, and clearer media previews

### New
- Reply directly to a picture, video, file or link from an agent. (#15426)
- Open a Drive link beside the chat. (#15418)
- See a video's preview frame and length before opening it, and use the video player from the keyboard. (#15416, #15417)
- Link hover cards show what a link opens and its state. (#15430)
- Continue a card payment on Stripe's page when its captcha fails. (#15407)

### Improved
- Chat and channel entry points defer Drive viewers to reduce their initial JavaScript. (#15379, #15399)
- The side panel uses the agent page's message box, without a mini map. (#15424, #15420)
- Files named in sent messages appear as chips with previews. (#15428)
- Generated images retain their full shape and open in a full view. (#15414, #15415)
- The agent page fits a phone browser and includes a Thinking slider. (#15427)
- Browser tabs name the open agent, and running work names files directly. (#15423, #15422)
- A single SDK call returns a complete audit export. (#15384)
- Connector details use fewer flag reads, bounded concurrent reads and a bounded icon fallback wait. (#15392, #15393, #15405)

### Fixed
- Selecting text while scrolling no longer crashes the page. (#15382)
- Mobile sign-in callbacks complete once, and Google sign-in returns to the app rather than the website. (#15388, #15419)
- Long iOS chats scroll to the end of the last answer, and bottom sheets regain corners that follow the screen. (#15389, #15429)
- Workspace setup keeps its suggested apps when the API is busy. (#15397)
- Desktop downloads work when the latest release has no installer. (#15413)
- A new prompt removes the previous steps list, and side-panel messages no longer appear twice. (#15421, #15425)
- Errors inside the Leadfeeder tracker no longer enter application error reporting. (#15386)
- Removed accounts no longer seed trial models. (#15412)
- CLI session connector calls stay within their workspace. (#15431)

### Security
- Require a verified identity before completing web sign-in. (#15443)
- Update release dependencies to patched versions. (#15375)
- Tighten authorization approval checks and align their authorization-matrix tests. (#15408, #15411)
- Separate sandbox egress throttling and isolate its budgets by session. (#15383, #15403)

### Internal
- Simplify the web sign-in callback with early returns. (#15377)
- Separate mobile prompt decoding, Files sheets and shared secret forms. (#15387, #15398)
- Consolidate CLI session dispatch and worker pools, separate provider credential flows, and separate terminal command dispatch from rendering. (#15400, #15402, #15404)
- Distinguish App ingress refusals in logs and attribute connector-list stages. (#15395, #15406)
- Freeze the change-row test clock at the year cutoff. (#15401)
- Set the development version target to 0.18.35. (e62e62e)
- Check the CLI audit time window across calendar years. (#15436)
- Name the link timestamp renderer for React lint without changing link cards. (#15437)
- Document the Drive rows loading component and sync its embedded reference. (#15438)
- Keep shared video previews in the file-viewer layer. (#15439)
