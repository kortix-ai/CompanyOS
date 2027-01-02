/**
 * This computer, for the app shell: the sheet a waiting request opens, the
 * gate on the chat input, and the connect both of them and `/computer` run.
 * The rules are `offer.ts`; this hook owns the polling, what was already
 * announced or answered, and each action from its key to its toast.
 */

import {
  type ComputerAccessRequest,
  defaultDeps as computerDeps,
  readAccessRequest,
  runComputerAction,
} from '@kortix/cli/src/commands/computer.ts';
import { useTunnelConnections } from '@kortix/sdk/react';
import { useRenderer } from '@opentui/react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ResolvedHost } from '../../auth/hosts.ts';
import { useAttention } from '../../lib/attention.ts';
import type { ToastKind } from '../../ui/index.ts';
import { computerHere, connectFromTui } from './connect.ts';
import { type ComputerGate, computerGate, computerRequestLine, remoteMachine, remoteRequests } from './offer.ts';

export interface ComputerShell {
  /** A session waits for this computer: the sheet over whatever is open. */
  request: ComputerAccessRequest | null;
  answerRequest(answer: 'allow' | 'deny' | 'later'): void;
  /** What blocks the chat input, and whether its action is running. */
  gate: ComputerGate;
  gateBusy: boolean;
  gatePrimary(): void;
  skipGate(): void;
  /** `/computer` connects. */
  connect(): void;
}

export function useComputer({
  host,
  hidden,
  onConnect,
  pushToast,
}: {
  host: ResolvedHost;
  /** The chat input is not on screen, so the gate has nothing to block. */
  hidden: boolean;
  /** The agent takes the terminal: the input has the keyboard when it is back. Stable. */
  onConnect: () => void;
  pushToast: (message: string, kind?: ToastKind) => void;
}): ComputerShell {
  const renderer = useRenderer();

  /** Connect: the agent gets the tty, then one toast line says how it went. */
  const connectComputer = useCallback(() => {
    onConnect();
    void connectFromTui(renderer, host.backendUrl).then((toast) => pushToast(toast.message, toast.kind));
  }, [renderer, host.backendUrl, onConnect, pushToast]);

  // "Ask each time": a session waits up to 20 s for this computer. The agent
  // writes the request to its files; the TUI answers it the way the desktop
  // app's dialog does (`access --allow-for` / `--deny`), over whatever is open.
  const [computerRequest, setComputerRequest] = useState<ComputerAccessRequest | null>(null);
  const notify = useAttention();
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const announcedRequest = useRef<string | null>(null);
  const settledRequest = useRef<string | null>(null);
  useEffect(() => {
    const deps = computerDeps();
    if (deps.inSession) return;
    const read = () => {
      let request: ComputerAccessRequest | null = null;
      try {
        request = readAccessRequest(deps);
      } catch {
        // A broken agent file asks nothing.
      }
      const next = request && request.id !== settledRequest.current ? request : null;
      // A new request also notifies, while the terminal is away (`lib/attention.ts`).
      if (next && next.id !== announcedRequest.current) {
        announcedRequest.current = next.id;
        notifyRef.current('Kortix', computerRequestLine(next));
      }
      setComputerRequest((current) => (current?.id === next?.id ? current : next));
    };
    read();
    const timer = setInterval(read, 1_000);
    return () => clearInterval(timer);
  }, []);
  const answerComputerRequest = useCallback(
    (answer: 'allow' | 'deny' | 'later') => {
      if (!computerRequest) return;
      settledRequest.current = computerRequest.id;
      setComputerRequest(null);
      if (answer === 'later') return;
      const action = answer === 'allow' ? ({ kind: 'allow', minutes: 1440 } as const) : ({ kind: 'deny' } as const);
      void runComputerAction(computerDeps(), action).then((result) =>
        pushToast(
          result.ok
            ? answer === 'allow'
              ? 'Allowed for 24 h. /computer changes it'
              : 'Refused for 10 minutes'
            : (result.error ?? 'The computer agent refused the change'),
          result.ok ? 'info' : 'error',
        ),
      );
    },
    [computerRequest, pushToast],
  );
  // The computer gate (`computerGate`): until one of this person's computers
  // is live, the chat input waits behind a deliberate choice — connect (or
  // resume) it, or skip for this run. On a PTXP box or over SSH it waits for
  // their own computer instead, and lifts by itself when that one comes online.
  const gateApplies = !computerDeps().inSession && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const [gateSkipped, setGateSkipped] = useState(false);
  const [gateBusy, setGateBusy] = useState(false);
  const [here, setHere] = useState(() => computerHere(host.backendUrl));
  const computers = useTunnelConnections({ refetchInterval: gateApplies ? 5_000 : false });
  const gate = computerGate({
    here,
    computers: gateApplies ? computers.data : undefined,
    tty: gateApplies,
    inSession: false,
    remote: remoteMachine(),
    skipped: gateSkipped || hidden,
  });
  useEffect(() => {
    if (gate === 'none') return;
    const timer = setInterval(() => setHere(computerHere(host.backendUrl)), 2_000);
    return () => clearInterval(timer);
  }, [gate, host.backendUrl]);
  // "Ask each time" on another of your computers (your Mac while the TUI runs
  // on a PTXP box): only that computer can allow it, so say where, once.
  const toldRequests = useRef(new Set<string>());
  useEffect(() => {
    const hereTunnelId = here.kind === 'connected' ? here.tunnelId : null;
    for (const request of remoteRequests(computers.data, hereTunnelId)) {
      if (toldRequests.current.has(request.key)) continue;
      toldRequests.current.add(request.key);
      pushToast(request.line);
      notify('Kortix', request.line);
    }
  }, [computers.data, here, pushToast, notify]);
  const refetchComputers = computers.refetch;
  const gatePrimary = useCallback(() => {
    if (gate === 'connect') {
      setGateBusy(true);
      onConnect();
      void connectFromTui(renderer, host.backendUrl)
        .then((toast) => pushToast(toast.message, toast.kind))
        .finally(() => {
          setHere(computerHere(host.backendUrl));
          void refetchComputers().finally(() => setGateBusy(false));
        });
      return;
    }
    if (gate === 'resume') {
      setGateBusy(true);
      void runComputerAction(computerDeps(), { kind: 'resume' })
        .then((result) => {
          if (!result.ok) pushToast(result.error ?? 'Could not resume this computer', 'error');
        })
        .finally(() => {
          setHere(computerHere(host.backendUrl));
          void refetchComputers().finally(() => setGateBusy(false));
        });
      return;
    }
    setGateBusy(true);
    void refetchComputers().finally(() => setGateBusy(false));
  }, [gate, renderer, host.backendUrl, onConnect, pushToast, refetchComputers]);
  const skipGate = useCallback(() => {
    setGateSkipped(true);
    pushToast('Skipped for this run. /computer connects it later.');
  }, [pushToast]);

  return {
    request: computerRequest,
    answerRequest: answerComputerRequest,
    gate,
    gateBusy,
    gatePrimary,
    skipGate,
    connect: connectComputer,
  };
}
