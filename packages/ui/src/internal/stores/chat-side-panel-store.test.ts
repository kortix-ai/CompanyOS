import { afterEach, describe, expect, test } from 'bun:test';

import { closeChatSidePanel, openInChatSidePanel, registerChatSidePanel, useChatSidePanelStore } from './chat-side-panel-store';
import { useFilePreviewStore } from './file-preview-store';
import { useSessionBrowserStore } from './session-browser-store';

const FILE = '/drives/agent/Files/notes.md';
const target = () => useChatSidePanelStore.getState().target;

afterEach(() => {
  useChatSidePanelStore.setState({ hosts: 0, target: null });
  useSessionBrowserStore.setState({ activeSessionId: null });
  useFilePreviewStore.getState().closePreview();
});

describe('the right panel of a chat with no session on screen', () => {
  test('a file opens in it, and the dialog stays closed', () => {
    registerChatSidePanel();
    useFilePreviewStore.getState().openPreview(FILE);
    expect(target()).toEqual({ kind: 'file', path: FILE });
    expect(useFilePreviewStore.getState().isOpen).toBe(false);
  });

  test('with no such chat mounted, a file opens in the dialog as before', () => {
    useFilePreviewStore.getState().openPreview(FILE);
    expect(target()).toBeNull();
    expect(useFilePreviewStore.getState().isOpen).toBe(true);
  });

  test('a session panel on screen wins', () => {
    registerChatSidePanel();
    useSessionBrowserStore.setState({ activeSessionId: 'session-1' });
    expect(openInChatSidePanel({ kind: 'file', path: FILE })).toBe(false);
    expect(target()).toBeNull();
  });

  test('a file of another session keeps its own dialog', () => {
    registerChatSidePanel();
    useFilePreviewStore.getState().openPreview(FILE, undefined, undefined, { projectId: 'p1', sessionId: 's1' });
    expect(target()).toBeNull();
    expect(useFilePreviewStore.getState().isOpen).toBe(true);
  });

  test('closing it, or leaving the chat, clears it', () => {
    const leave = registerChatSidePanel();
    openInChatSidePanel({ kind: 'artifact', url: '/workspaces/p1/artifacts/a1' });
    closeChatSidePanel();
    expect(target()).toBeNull();
    openInChatSidePanel({ kind: 'artifact', url: '/workspaces/p1/artifacts/a1' });
    leave();
    expect(target()).toBeNull();
  });
});
