---
recorded: 2026-12-23T17:05:20Z
incident_date: 2026-12-20
---
# Check editor.isDestroyed before an effect reads a Tiptap editor

**Rule:** In an effect, return early on `!editor || editor.isDestroyed` before you read `editor.commands`, `chain()`, `view` or `state`. A non-null editor from `useEditor` can be destroyed. `useEditor` renders its replacement next, so an effect with `editor` in its dependencies runs again.

**Trigger surface:** Writing a React effect that calls a Tiptap editor, above all with `immediatelyRender: true`, with a `useEditor` dependency array, or in a component loaded with `lazy()` under `Suspense`.

**Incident:** 2026-12-20. Opening a memory page replaced the whole app with "Cannot read properties of null (reading 'commands')". Tiptap destroys an editor that is not mounted 1 ms after its render, and React can hold back the commit that replaces a `Suspense` fallback for longer. The read-only agent page had the same defect: its instructions load after the page, and the changed dependency destroyed the editor that the effect still held.

**Enforcement:** `packages/ui/src/workspace/memory/memory-body.test.tsx` and `packages/ui/src/customize/agents/agent-instructions.test.tsx` mount the real components in both situations. Each fails without the guard.
