# Decisions

## 2026-12-05

**D1. The terminal is a passthrough with a byte ring, not an emulator.**
The daemon keeps each terminal's output as bytes with an absolute offset. A
client names the offset it has; the daemon continues from that byte. The
primary client (`kortix sessions shell`, and the TUI's full-screen terminal)
writes those bytes to the person's own terminal unchanged. The TUI side panel
stays an embedded emulator for a quick look.

- Rejected: a larger replay buffer. A replay duplicates history and cannot
  restore modes set before the buffer starts.
- Rejected: a terminal multiplexer in the sandbox. It redraws its own grid, so
  the local scrollback is no longer the program's output.

**D2. The link rides the computer agent's service, not its RPC path.**
`@kortix/agent-tunnel` keeps pairing, the machine credential, the service
lifecycle, the access file and the capability ceiling. The RPC path is
request/response JSON with a 30 s timeout, a per-minute call limit and a
database hop between API replicas, so it cannot carry a byte stream. The
computer agent dials the session through the sandbox WebSocket proxy and
multiplexes streams on that socket. The relay carries only the signal that
names the session to link.

**D3. `kortix local` is the one command in the sandbox for the person's
computer.** The standard tools (`xdg-open`, `xclip`, `wl-copy`, `wl-paste`,
`pbcopy`, `pbpaste`, `notify-send`, `$BROWSER`) are shims over it, so
programs that already call those tools work unchanged.

**D4. Ports come from real listeners.** The daemon reads the sandbox's
listening sockets and pushes changes. The computer binds the same port
number, moves to the next free port when it is taken, and moves back when it
is free.

**D5. Protocol v2 is opt-in per connection.** A client without `v=2` gets
the previous behavior (text frames, full replay), so released web, CLI, TUI
and mobile clients keep working against a new daemon. A v2 client that
meets an old daemon (no `start` frame) falls back to the previous behavior.

**D6. Control messages are WebSocket text frames, terminal bytes are binary
frames.** Resize, acknowledgement, liveness and exit travel beside the byte
stream, never inside it. Nothing the protocol sends is ever typed into the
shell or printed on the screen.
