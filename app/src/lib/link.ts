/**
 * The app's connection to its PC: one WebSocket to the relay, end-to-end encrypted messages
 * to the agent, and a small observable state the screens render from.
 */
import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import * as Crypto from 'expo-crypto';
import {
  PROTOCOL_VERSION, decodeFrame, seal, open, setRandomSource,
  type AgentMessage, type AppMessage, type Answer, type ClientFrame, type PairingLink, type RelayFrame, type TimelineEvent, type WaiterView,
} from '@tether/protocol';
import { clearIdentity, loadIdentity, saveIdentity, type Identity } from './identity';

// React Native has no crypto.getRandomValues for tweetnacl; use the OS generator.
setRandomSource((n) => Crypto.getRandomBytes(n));

export type Snapshot = Extract<AgentMessage, { type: 'snapshot' }>;
export type LinkStatus = 'loading' | 'unpaired' | 'connecting' | 'online' | 'offline';

export interface LinkState {
  status: LinkStatus;
  /** The PC, and whether it's connected to the relay right now. */
  agent?: { name: string; publicKey: string; online: boolean };
  snapshot?: Snapshot;
  /** What chats are waiting on you, newest last. */
  waiters: WaiterView[];
  /** Live view of watched chats (by session id), oldest first. */
  timelines: Record<string, TimelineEvent[]>;
  /** Last thing that went wrong, for a banner. */
  error?: string;
  /** Relay URL; a Tailscale address (ws://100.x…) means the phone needs Tailscale switched on. */
  relay?: string;
}

type Result = { ok: boolean; message: string };

class Link {
  private state: LinkState = { status: 'loading', waiters: [], timelines: {} };
  /** The chat whose live view is open, re-requested after every reconnect. */
  private watching?: string;
  private listeners = new Set<() => void>();
  private id!: Identity;
  private ws?: WebSocket;
  private backoff = 1000;
  private retry?: ReturnType<typeof setTimeout>;
  /** In the background on purpose: don't reconnect until the app is opened again. */
  private paused = false;
  private requests = new Map<string, (r: Result) => void>();
  private pairing?: { link: PairingLink; resolve: () => void; reject: (e: Error) => void };
  /** Answers from notification buttons, sent once we're connected. */
  private queued: AppMessage[] = [];
  private pushToken?: { token: string; fcmToken?: string };

  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  };
  getState = () => this.state;

  private set(patch: Partial<LinkState>) {
    this.state = { ...this.state, ...patch };
    for (const f of this.listeners) f();
  }

  async init() {
    this.id = await loadIdentity();
    AppState.addEventListener('change', (s) => {
      if (!this.id.agent || this.pairing) return;
      // In the background, disconnect on purpose: the relay then knows the app is closed and sends
      // push notifications instead of messages nobody would see. (Android can keep a socket open
      // for minutes after you switch apps, which would swallow the pushes.)
      if (s === 'background') {
        this.paused = true;
        clearTimeout(this.retry);
        const ws = this.ws;
        this.ws = undefined;
        ws?.close();
        // Not "online" any more: anything sent before we're back (e.g. a notification's Allow
        // button reopening the app) must wait in the queue, not go into a socket that isn't open.
        this.set({ status: 'connecting' });
        return;
      }
      // Back in the foreground: reconnect, or refresh if the socket survived.
      if (s !== 'active') return;
      this.paused = false;
      if (!this.ws || this.ws.readyState > WebSocket.OPEN) this.connect();
      else this.send({ type: 'sync' });
    });
    if (!this.id.agent || !this.id.relay) return this.set({ status: 'unpaired' });
    this.set({ status: 'connecting', relay: this.id.relay, agent: { name: this.id.agent.name, publicKey: this.id.agent.publicKey, online: false } });
    this.connect();
  }

  // ---------- connection ----------

  private connect() {
    if (!this.id.relay) return;
    clearTimeout(this.retry);
    this.ws?.close();
    const ws = new WebSocket(this.id.relay);
    this.ws = ws;
    if (this.state.status !== 'unpaired') this.set({ status: 'connecting' });
    ws.onopen = () => {
      this.backoff = 1000;
      if (this.id.deviceId && this.id.token) this.frame({ t: 'hello', v: PROTOCOL_VERSION, deviceId: this.id.deviceId, token: this.id.token });
      else this.frame({ t: 'register', v: PROTOCOL_VERSION, role: 'app', name: 'Phone', publicKey: this.id.keys.publicKey });
    };
    ws.onmessage = (e) => {
      const f = decodeFrame<RelayFrame>(e.data);
      if (f) void this.onFrame(f);
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.paused) return;
      if (this.id.agent) this.set({ status: 'offline' });
      this.retry = setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30_000);
    };
  }

  private frame(f: ClientFrame) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(f));
  }

  private async onFrame(f: RelayFrame) {
    switch (f.t) {
      case 'registered':
        this.id.deviceId = f.deviceId;
        this.id.token = f.token;
        await saveIdentity(this.id);
        return;
      case 'ready': {
        if (this.pairing) {
          this.frame({ t: 'pair.claim', code: this.pairing.link.code });
          return;
        }
        const a = this.id.agent && f.peers.find((p) => p.deviceId === this.id.agent!.deviceId);
        if (this.id.agent && !a) return this.forget('This PC unpaired the phone. Pair again.');
        this.set({ status: 'online', agent: a ? { name: a.name, publicKey: a.publicKey, online: !!a.online } : undefined, error: undefined });
        if (this.pushToken) this.frame({ t: 'push.token', ...this.pushToken });
        this.send({ type: 'sync' });
        for (const m of this.queued.splice(0)) this.send(m);
        if (this.watching) this.send({ type: 'session.watch', sessionId: this.watching });
        return;
      }
      case 'paired': {
        const p = this.pairing;
        if (!p) return;
        // The relay must pair us with the key from the QR code; anything else is a man in the middle.
        if (f.peer.publicKey !== p.link.key) {
          this.frame({ t: 'unpair', peer: f.peer.deviceId });
          return p.reject(new Error("The relay paired you with a different PC than the QR code. Don't trust this relay."));
        }
        this.id.agent = { deviceId: f.peer.deviceId, publicKey: f.peer.publicKey, name: f.peer.name };
        await saveIdentity(this.id);
        this.set({ relay: this.id.relay });
        this.send({ type: 'pair.proof', secret: p.link.secret, name: 'Phone' });
        this.set({ agent: { name: f.peer.name, publicKey: f.peer.publicKey, online: !!f.peer.online } });
        return;
      }
      case 'unpaired':
        if (f.peer === this.id.agent?.deviceId) {
          this.pairing?.reject(new Error('The PC rejected the pairing. Make a new QR code and try again.'));
          return this.forget('This PC unpaired the phone.');
        }
        return;
      case 'presence':
        if (f.peer === this.id.agent?.deviceId && this.state.agent) {
          this.set({ agent: { ...this.state.agent, online: f.online } });
          if (f.online) this.send({ type: 'sync' });
        }
        return;
      case 'msg': {
        const a = this.id.agent;
        if (!a || f.from !== a.deviceId) return;
        const m = open<AgentMessage>(f.box, a.publicKey, this.id.keys.secretKey);
        if (m) this.onAgent(m);
        return;
      }
      case 'error':
        if (this.pairing && (f.code === 'bad_code' || f.code === 'rate_limited')) return this.pairing.reject(new Error(f.message));
        if (f.code === 'unauthorized') {
          // The relay forgot this phone: register again on the next connect.
          delete this.id.deviceId;
          delete this.id.token;
          await saveIdentity(this.id);
        }
        this.set({ error: f.message });
        return;
    }
  }

  private onAgent(m: AgentMessage) {
    switch (m.type) {
      case 'snapshot':
        if (this.pairing) {
          this.pairing.resolve();
          this.pairing = undefined;
        }
        return this.set({ status: 'online', snapshot: m, waiters: m.waiters });
      case 'waiter.new':
        return this.set({ waiters: [...this.state.waiters.filter((w) => w.id !== m.waiter.id), m.waiter] });
      case 'waiter.end':
        return this.set({ waiters: this.state.waiters.filter((w) => w.id !== m.id) });
      case 'timeline': {
        // Upsert by id: a finished tool call updates its running event.
        const list = m.reset ? [] : [...(this.state.timelines[m.sessionId] ?? [])];
        const index = new Map(list.map((e, i) => [e.id, i]));
        for (const ev of m.events) {
          const i = index.get(ev.id);
          if (i === undefined) {
            index.set(ev.id, list.length);
            list.push(ev);
          } else list[i] = { ...list[i], ...ev };
        }
        return this.set({ timelines: { ...this.state.timelines, [m.sessionId]: list.slice(-300) } });
      }
      case 'away':
        if (this.state.snapshot) this.set({ snapshot: { ...this.state.snapshot, away: m.on } });
        return;
      case 'result':
        this.requests.get(m.req)?.({ ok: m.ok, message: m.message });
        this.requests.delete(m.req);
        return;
      case 'session': {
        const s = this.state.snapshot;
        if (s) this.set({ snapshot: { ...s, sessions: [m.session, ...s.sessions.filter((x) => x.id !== m.session.id)] } });
        return;
      }
    }
  }

  private async forget(error?: string) {
    this.pairing = undefined;
    this.id = { keys: this.id.keys, relay: this.id.relay, deviceId: this.id.deviceId, token: this.id.token };
    await saveIdentity(this.id);
    this.set({ status: 'unpaired', agent: undefined, snapshot: undefined, waiters: [], timelines: {}, error });
  }

  // ---------- API for screens ----------

  /** Pair with the PC from a scanned QR link. Resolves once the PC accepted us and sent its state. */
  pair(link: PairingLink): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error("The PC didn't answer. Is the agent running and connected to the relay?")), 20_000);
      const done = () => (clearTimeout(timer), resolve());
      const fail = (e: Error) => {
        clearTimeout(timer);
        this.pairing = undefined;
        reject(e);
      };
      this.pairing = { link, resolve: done, reject: fail };
      if (this.id.relay !== link.relay) {
        // New relay: new registration there.
        this.id = { keys: this.id.keys, relay: link.relay };
        void saveIdentity(this.id);
      }
      this.id.agent = undefined;
      this.connect();
    });
  }

  async unpair() {
    if (this.id.agent) this.frame({ t: 'unpair', peer: this.id.agent.deviceId });
    await this.forget();
  }

  /** Wipe keys and registration (e.g. a lost phone was found again: start fresh). */
  async reset() {
    await this.unpair();
    this.ws?.close();
    await clearIdentity();
    this.id = await loadIdentity();
  }

  send(m: AppMessage) {
    const a = this.id.agent;
    if (!a) return;
    this.frame({ t: 'send', to: a.deviceId, box: seal(m, a.publicKey, this.id.keys.secretKey) });
  }

  /** Send and wait for the agent's `result`. */
  request(m: Extract<AppMessage, { req?: string }>): Promise<Result> {
    if (this.state.status !== 'online') return Promise.resolve({ ok: false, message: 'Not connected to your PC right now.' });
    const req = Crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.requests.delete(req);
        resolve({ ok: false, message: "The PC didn't answer in time." });
      }, 20_000);
      this.requests.set(req, (r) => (clearTimeout(timer), resolve(r)));
      this.send({ ...m, req });
    });
  }

  /** Open the live view of a chat (one at a time). */
  watch(sessionId: string) {
    this.watching = sessionId;
    if (this.state.status === 'online') this.send({ type: 'session.watch', sessionId });
  }

  unwatch(sessionId: string) {
    if (this.watching !== sessionId) return;
    this.watching = undefined;
    if (this.state.status === 'online') this.send({ type: 'session.unwatch', sessionId });
  }

  answer(waiterId: string, answer: Answer) {
    return this.request({ type: 'answer', waiterId, answer });
  }

  /** From a notification button: answer as soon as we're connected. */
  answerWhenReady(waiterId: string, answer: Answer) {
    const m: AppMessage = { type: 'answer', waiterId, answer };
    // Only send right away on a socket that is really open and authenticated; otherwise queue,
    // and the queue is flushed as soon as the relay says `ready`.
    if (this.state.status === 'online' && this.ws?.readyState === WebSocket.OPEN) this.send(m);
    else this.queued.push(m);
  }

  /** `fcmToken`: the raw Firebase token (Android), so the relay can send with action buttons. */
  setPushToken(token: string, fcmToken?: string) {
    this.pushToken = { token, fcmToken };
    this.frame({ t: 'push.token', token, fcmToken });
  }

  get fingerprintKey() {
    return this.id?.agent?.publicKey;
  }
}

export const link = new Link();

export function useLink(): LinkState {
  return useSyncExternalStore(link.subscribe, link.getState);
}
