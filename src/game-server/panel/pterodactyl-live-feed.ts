import { Logger } from '@nestjs/common';
import { GameServerState } from '../../common/enums';
import { NOTHING_MEASURED, PanelServerReading, readingOf, toGameServerState } from './game-panel';

/** Where to connect and the short-lived token that opens it, from the panel. */
export interface FeedCredentials {
  url: string;
  token: string;
}

/** The part of the standard WebSocket this uses, so a test can stand in for it. */
export interface FeedSocket {
  onopen: ((event: never) => unknown) | null;
  onmessage: ((event: never) => unknown) | null;
  onerror: ((event: never) => unknown) | null;
  onclose: ((event: never) => unknown) | null;
  send(data: string): void;
  close(): void;
}

export interface LiveFeedOptions {
  /** Ask the panel for a fresh URL and token. Called once per connection. */
  credentials: () => Promise<FeedCredentials>;
  /** Open a socket to `url`. */
  connect: (url: string) => FeedSocket;
  /** The installer started or finished, so what we know of the server is stale. */
  onInstallerEvent: () => void;
}

/** Stay connected this long after the last person looked. */
const LEASE_MS = 60_000;
/** Give up on opening a connection after this, and use the slower source instead. */
const OPEN_TIMEOUT_MS = 4_000;
/** After a failed attempt, do not make every request wait through another one. */
const RETRY_DELAY_MS = 10_000;
/** A running server reports every second, so silence beyond this is worth a question. */
const SILENCE_MS = 8_000;
/** How long a connection that has gone quiet gets to prove it is still there. */
const PROBE_TIMEOUT_MS = 2_000;

/**
 * Follows the server's event stream, which is what the panel's own page does.
 *
 * ── WHY A SOCKET, WHEN THERE IS AN HTTP ENDPOINT ────────────────────────────
 * The panel caches its HTTP status for 20 seconds. Measured against the real
 * server, that endpoint still said `running` 17 seconds after a stop that had
 * taken 0.3, and a whole restart is over in 2.5. Buttons driven from it would sit
 * greyed out, or offer Stop on a server that is already down, for most of the
 * time anyone was looking at them.
 *
 * ── ON DEMAND ───────────────────────────────────────────────────────────────
 * Nothing is connected until somebody opens the page, and the connection lapses
 * {@link LEASE_MS} after they leave. Any number of viewers share one.
 *
 * ── ONE ANSWER TO EVERY PROBLEM ─────────────────────────────────────────────
 * An expiring token, a socket that closes, one that goes quiet, a message that
 * makes no sense: each is handled by dropping the connection, and the next read
 * opens a fresh one (about 0.2s). There is deliberately no in-place token refresh
 * and no background reconnect loop to get wrong.
 */
export class PterodactylLiveFeed {
  private readonly logger = new Logger(PterodactylLiveFeed.name);

  private socket: FeedSocket | null = null;
  private reading: PanelServerReading | null = null;
  private lastMessageAt = 0;
  private messagesReceived = 0;
  private retryAt = 0;
  /** Set while a connection is being checked or opened, so callers share it. */
  private refreshing: Promise<void> | null = null;
  private leaseTimer: NodeJS.Timeout | null = null;
  /** Called after every message and every drop. */
  private readonly watchers = new Set<() => void>();

  constructor(private readonly options: LiveFeedOptions) {}

  /** The latest reading, connecting first if need be. Null when there is no feed. */
  async read(): Promise<PanelServerReading | null> {
    this.renewLease();
    if (!this.isFresh()) {
      this.refreshing ??= this.refresh().finally(() => (this.refreshing = null));
      await this.refreshing;
    }
    return this.reading;
  }

  /** Resolve when the state stops being `from`, or after `timeoutMs`. */
  async waitForChange(from: GameServerState | null, timeoutMs: number): Promise<void> {
    await this.until(() => this.reading?.state !== from, timeoutMs);
  }

  /** Disconnect and forget everything. A later {@link read} starts over. */
  close(): void {
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    this.leaseTimer = null;
    this.drop();
  }

  private renewLease(): void {
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    this.leaseTimer = setTimeout(() => this.close(), LEASE_MS);
    // Never the reason a process stays alive.
    this.leaseTimer.unref();
  }

  private isFresh(): boolean {
    return this.reading !== null && Date.now() - this.lastMessageAt <= SILENCE_MS;
  }

  private async refresh(): Promise<void> {
    if (this.reading && (await this.stillAnswers())) return;
    this.drop();
    if (Date.now() >= this.retryAt) await this.open();
  }

  /**
   * A stopped server has nothing to report, so silence is normal, but it is also
   * exactly what a dead connection looks like, and that one would leave the page
   * saying "offline" for ever. Asking for the current stats tells them apart.
   */
  private async stillAnswers(): Promise<boolean> {
    const before = this.messagesReceived;
    const heardBack = () => this.messagesReceived > before;
    this.send('send stats');
    await this.until(() => !this.socket || heardBack(), PROBE_TIMEOUT_MS);
    return this.socket !== null && heardBack();
  }

  private async open(): Promise<void> {
    try {
      const { url, token } = await this.options.credentials();
      const socket = this.options.connect(url);
      this.socket = socket;
      // Each handler ignores a socket that has since been replaced, so a late
      // event from a dropped connection cannot disturb the current one.
      socket.onopen = () => this.socket === socket && this.send('auth', token);
      socket.onmessage = (event: { data: unknown }) =>
        this.socket === socket && this.receive(event.data);
      socket.onclose = () => this.socket === socket && this.drop();
      // `close` always follows, and the event carries nothing worth logging.
      socket.onerror = () => undefined;

      // Disk use only comes with the full stats, so waiting for it means the first
      // thing anyone sees has its figures. A bare state will still do if they are late.
      const complete = () => this.reading !== null && this.reading.diskBytes !== null;
      await this.until(() => this.socket !== socket || complete(), OPEN_TIMEOUT_MS);
      if (this.socket !== socket) throw new Error('the connection was refused or closed');
      if (!this.reading) throw new Error('connected, but the server never reported a state');
    } catch (error) {
      this.drop();
      this.retryAt = Date.now() + RETRY_DELAY_MS;
      this.logger.warn(`Game server live feed unavailable: ${(error as Error).message}`);
    }
  }

  private receive(data: unknown): void {
    const message = parseJson(data) as { event?: unknown; args?: unknown } | null;
    if (!message || typeof message.event !== 'string') return;
    const argument: unknown = Array.isArray(message.args) ? message.args[0] : undefined;

    this.lastMessageAt = Date.now();
    this.messagesReceived += 1;
    switch (message.event) {
      case 'auth success':
        this.send('send stats');
        break;
      case 'status':
        this.applyState(argument);
        break;
      case 'stats':
        this.applyStats(parseJson(argument));
        break;
      case 'install started':
      case 'install completed':
        this.options.onInstallerEvent();
        break;
      case 'token expiring':
      case 'token expired':
      case 'jwt error':
        this.drop();
        return;
      // Everything else is console output. It is neither kept nor logged: players'
      // names, chat and addresses can pass through it, and nothing here needs them.
    }
    this.notify();
  }

  private applyState(value: unknown): void {
    const state = toGameServerState(value);
    if (state) this.reading = readingOf(state, this.reading ?? NOTHING_MEASURED);
  }

  private applyStats(value: unknown): void {
    const stats = (value ?? {}) as Record<string, unknown>;
    const state = toGameServerState(stats.state);
    if (!state) return;
    const network = (stats.network ?? {}) as Record<string, unknown>;
    this.reading = readingOf(state, {
      uptimeMs: numberOrNull(stats.uptime),
      cpuPercent: numberOrNull(stats.cpu_absolute),
      memoryBytes: numberOrNull(stats.memory_bytes),
      diskBytes: numberOrNull(stats.disk_bytes),
      networkRxBytes: numberOrNull(network.rx_bytes),
      networkTxBytes: numberOrNull(network.tx_bytes),
    });
  }

  private send(event: string, argument: string | null = null): void {
    try {
      this.socket?.send(JSON.stringify({ event, args: [argument] }));
    } catch {
      // The socket is closing under us. Its close event, or the timeout of
      // whoever is waiting for the reply, deals with it.
    }
  }

  private drop(): void {
    const socket = this.socket;
    this.socket = null;
    this.reading = null;
    socket?.close();
    this.notify();
  }

  private notify(): void {
    for (const watcher of [...this.watchers]) watcher();
  }

  /** Resolve once `condition` holds (re-checked on every message), or on timeout. */
  private until(condition: () => boolean, timeoutMs: number): Promise<void> {
    if (condition()) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.watchers.delete(check);
        resolve();
      };
      const check = () => condition() && finish();
      const timer = setTimeout(finish, timeoutMs);
      this.watchers.add(check);
    });
  }
}

/** Parse, or null: nothing this feed is sent is worth throwing over. */
function parseJson(data: unknown): unknown {
  if (typeof data !== 'string') return null;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
