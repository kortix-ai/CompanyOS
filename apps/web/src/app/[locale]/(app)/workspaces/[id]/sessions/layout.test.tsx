import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * The session views stay mounted across switches (KRTX-5860): a switch back to
 * one of the last three opened sessions re-shows its view instead of mounting a
 * new one, and only the visible view runs effects (stream, presence, polling).
 *
 * The view is a probe: it records each mount (its state is created once per
 * mount) and which views have their effects running.
 */

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });

let params: { id: string; sessionId?: string } = { id: 'workspace-1' };
mock.module('next/navigation', () => ({ useParams: () => params }));

const mounts: string[] = [];
const running = new Set<string>();
function ProbeView({ sessionId }: { sessionId: string }) {
  useState(() => mounts.push(sessionId));
  useEffect(() => {
    running.add(sessionId);
    return () => {
      running.delete(sessionId);
    };
  }, [sessionId]);
  return <p data-session={sessionId}>{sessionId}</p>;
}
mock.module('./[sessionId]/project-session-view', () => ({ ProjectSessionRoute: ProbeView }));

const { default: SessionsLayout } = await import('./layout');
// The session list's boundary paints the project mark, which reads the signed-in user.
const { AuthProvider } = await import('@/features/providers/auth-provider');
const { default: SessionLoading } = await import('./[sessionId]/loading');

let host: HTMLElement;
let root: Root;

function open(sessionId?: string) {
  params = { id: 'workspace-1', sessionId };
  act(() => {
    root.render(
      <AuthProvider>
        <SessionsLayout>
          <SessionLoading />
        </SessionsLayout>
      </AuthProvider>,
    );
  });
}

/** The kept views in DOM order, each with whether it is shown. */
function views() {
  return [...host.querySelectorAll<HTMLElement>('[data-session]')].map(
    (el) => `${el.dataset.session}${el.style.display === 'none' ? ' (hidden)' : ''}`,
  );
}

function reset() {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  mounts.length = 0;
  running.clear();
}
reset();

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  reset();
});
afterAll(() => mock.restore());

test('a switch back to one of the last three opened sessions mounts no new view', () => {
  open('A');
  open('B');
  open('C');
  open('A');
  open('B');
  expect(mounts).toEqual(['A', 'B', 'C']);
  // DOM order is the order of first open: showing a view never moves it.
  expect(views()).toEqual(['A (hidden)', 'B', 'C (hidden)']);
});

test('only the visible view runs its effects', () => {
  open('A');
  open('B');
  expect([...running]).toEqual(['B']);
  open('A');
  expect([...running]).toEqual(['A']);
});

test('a fourth session evicts the least recently shown one, which mounts again when reopened', () => {
  open('A');
  open('B');
  open('C');
  open('A');
  open('D');
  expect(views()).toEqual(['A (hidden)', 'C (hidden)', 'D']);
  open('B');
  expect(mounts).toEqual(['A', 'B', 'C', 'D', 'B']);
  expect(views()).toEqual(['A (hidden)', 'D (hidden)', 'B']);
});

test('the session list hides every kept view and its boundary paints the project mark', () => {
  open('A');
  open(undefined);
  expect(views()).toEqual(['A (hidden)']);
  expect(running.size).toBe(0);
  expect(host.querySelector('[data-slot="project-pending-screen"]')).not.toBeNull();
});

test('the session boundary draws nothing beside the view while the segment loads', () => {
  open('A');
  expect(host.querySelector('[data-slot="project-pending-screen"]')).toBeNull();
  expect(views()).toEqual(['A']);
});
