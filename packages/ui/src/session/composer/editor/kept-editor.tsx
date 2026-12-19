'use client';

import { Editor, type EditorOptions } from '@tiptap/core';
import { createContentComponent } from '@tiptap/react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLatestRef } from '../hooks/use-latest-ref';

type ContentComponent = ReturnType<typeof createContentComponent>;

/**
 * Editors whose component cleaned up: a hidden view's (kept) or an unmounted
 * one's (destroyed once its element has left the document). React runs no
 * cleanup when a hidden tree unmounts later (a kept session view the layout
 * drops), so every composer editor's mount, show and hide checks them all; a
 * view is dropped only when another view mounts, whose composer runs the check.
 */
const released = new Set<Editor>();

function destroyDetached() {
  for (const editor of released) {
    if (editor.view.dom.isConnected) continue;
    released.delete(editor);
    editor.destroy();
  }
}

/**
 * The composer's TipTap editor, kept through an `<Activity>` hide (KRTX-5864).
 *
 * `@tiptap/react` destroys `useEditor`'s editor when its effects clean up, and
 * `EditorContent` moves the editor's DOM out in `componentWillUnmount` and back,
 * with a `forceUpdate`, in `componentDidMount`. A kept session view runs both on
 * every hide and show: each show built a new editor, and its updates while React
 * committed the show made React run every passive effect of the switch before
 * the first paint. This editor is built once, in `hostRef`'s element, with the
 * options of the first render (`onUpdate` reads the latest), and destroyed only
 * when that element has left the document: a hidden view keeps its DOM, an
 * unmount removes it. As `useEditor` does, it takes the latest options after
 * every render.
 */
export function useKeptEditor(options: Partial<EditorOptions>) {
  const optionsRef = useLatestRef(options);
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [contentComponent] = useState(createContentComponent);

  useEffect(() => {
    let current = editorRef.current;
    if (!current) {
      current = new Editor({
        ...optionsRef.current,
        element: hostRef.current,
        onUpdate: (props) => optionsRef.current.onUpdate?.(props),
      });
      // What `EditorContent` sets up: `ReactRenderer` (the `@` and `/` menus) renders through it.
      Object.assign(current, { contentComponent, isEditorContentInitialized: true });
      editorRef.current = current;
      setEditor(current);
    }
    released.delete(current);
    destroyDetached();
    const kept = current;
    return () => {
      // React has removed an unmounted tree's DOM by now; a hidden tree keeps it.
      released.add(kept);
      destroyDetached();
    };
  }, [contentComponent, optionsRef]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.setOptions({ ...optionsRef.current, editable: editor.isEditable });
  });

  return { editor, hostRef, contentComponent };
}

/** The editor's React renderers, as `EditorContent` renders them. */
export function EditorPortals({ contentComponent }: { contentComponent: ContentComponent }) {
  const renderers = useSyncExternalStore(
    contentComponent.subscribe,
    contentComponent.getSnapshot,
    contentComponent.getServerSnapshot,
  );
  return <>{Object.values(renderers)}</>;
}
