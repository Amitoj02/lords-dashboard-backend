import { Logger, OnModuleDestroy } from '@nestjs/common';
import { GameServerCondition, GameServerPowerSignal, GameServerState } from '../../common/enums';
import { GameServerConfig } from '../../config/configuration';
import {
  GamePanel,
  GamePanelError,
  PanelServerDetails,
  PanelServerReading,
  PanelSnapshot,
  readingOf,
  toGameServerState,
} from './game-panel';
import { FeedCredentials, FeedSocket, PterodactylLiveFeed } from './pterodactyl-live-feed';

/** Ceiling on each call, so a hung panel cannot hold a dashboard request open. */
const FETCH_TIMEOUT_MS = 6_000;
/**
 * Connections to try within that time before saying the panel cannot be reached.
 * At worst we have seen 6 in 10 go unanswered, which this brings down to about 1
 * call in 60. It takes 4s when nobody is there at all.
 */
const CONNECT_ATTEMPTS = 8;
/**
 * How long the server's record is reused. Short, because while the installer runs
 * nothing else says it finished, and because re-reading keeps the connection open:
 * the page asks every 3s, Node hangs up after 4s of silence, and opening a new
 * connection is the part that fails (see {@link reconnecting}).
 */
const DETAILS_TTL_MS = 2_000;
/** The panel itself caches this answer for 20s, so asking faster gains nothing. */
const DELAYED_READING_TTL_MS = 5_000;

const MIB = 1024 * 1024;

/** Conditions in which the panel refuses commands and has no process to report. */
const BLOCKING = new Set<GameServerCondition>([
  GameServerCondition.Installing,
  GameServerCondition.InstallFailed,
  GameServerCondition.Suspended,
  GameServerCondition.Maintenance,
  GameServerCondition.Transferring,
  GameServerCondition.RestoringBackup,
]);

/** `GET /servers/{id}` → `attributes`, reduced to what is read from it. */
interface ServerAttributes {
  name: string;
  /** Null when all is well. The older `is_installing` is also true after a FAILED
   * install, so it cannot tell "wait" from "this needs attention". */
  status: string | null;
  is_transferring?: boolean;
  is_node_under_maintenance?: boolean;
  limits?: { memory?: number; disk?: number; cpu?: number };
  relationships?: { allocations?: { data?: { attributes: AllocationAttributes }[] } };
}

interface AllocationAttributes {
  ip: string;
  ip_alias: string | null;
  port: number;
  is_default: boolean;
}

/** `GET /servers/{id}/resources` → `attributes`. */
interface ResourceAttributes {
  current_state: string;
  resources?: {
    memory_bytes?: number;
    cpu_absolute?: number;
    disk_bytes?: number;
    network_rx_bytes?: number;
    network_tx_bytes?: number;
    uptime?: number;
  };
}

/**
 * Node's built-in WebSocket takes request headers, which is why this needs no
 * `ws` package. The browser typings the compiler has in scope do not know that.
 */
type WebSocketWithHeaders = new (
  url: string,
  options: { headers: Record<string, string> },
) => FeedSocket;

/**
 * One answer reused for a while, and one request shared between everyone who asks
 * at the same moment. Failures are not kept, so the next caller simply retries.
 */
class Remembered<T> {
  private entry: { value: Promise<T>; expiresAt: number } | null = null;

  constructor(
    private readonly load: () => Promise<T>,
    private readonly ttlMs: number,
  ) {}

  get(): Promise<T> {
    if (!this.entry || Date.now() >= this.entry.expiresAt) {
      const entry = { value: this.load(), expiresAt: Infinity };
      this.entry = entry;
      entry.value.then(
        () => (entry.expiresAt = Date.now() + this.ttlMs),
        () => this.entry === entry && this.forget(),
      );
    }
    return this.entry.value;
  }

  forget(): void {
    this.entry = null;
  }
}

/**
 * The regiment's server on a Pterodactyl panel, through its client API.
 *
 * Status comes from {@link PterodactylLiveFeed}, with the panel's slower HTTP
 * reading as the fallback; commands go over HTTP. Only one key is involved, and
 * it can do anything its owner can on that panel, so it is attached in exactly
 * one place ({@link request}) and never appears in a message or a log line.
 */
export class PterodactylGamePanel extends GamePanel implements OnModuleDestroy {
  private readonly logger = new Logger(PterodactylGamePanel.name);
  private readonly feed: PterodactylLiveFeed;
  private readonly details = new Remembered<PanelServerDetails>(
    async () => toDetails(await this.get<{ attributes: ServerAttributes }>('')),
    DETAILS_TTL_MS,
  );
  /** The panel's own cached reading, up to ~20s old. Only used without a feed. */
  private readonly delayed = new Remembered<PanelServerReading | null>(
    async () => toReading(await this.get<{ attributes: ResourceAttributes }>('/resources')),
    DELAYED_READING_TTL_MS,
  );

  constructor(private readonly settings: GameServerConfig) {
    super();
    this.feed = new PterodactylLiveFeed({
      credentials: () => this.feedCredentials(),
      connect: (url) => this.openSocket(url),
      onInstallerEvent: () => this.details.forget(),
    });

    const { panelUrl, serverId, apiKey } = settings;
    const missing = [
      ['GAME_PANEL_URL', panelUrl],
      ['GAME_PANEL_SERVER_ID', serverId],
      ['GAME_PANEL_API_KEY', apiKey],
    ].flatMap(([name, value]) => (value ? [] : [name]));
    // None set is a deployment that does not use this. Some set is a mistake, and
    // the page can only say "not set up", so name the gap here.
    if (missing.length > 0 && missing.length < 3) {
      this.logger.warn(`Game server controls are off: ${missing.join(' and ')} not set.`);
    }
  }

  get configured(): boolean {
    const { panelUrl, serverId, apiKey } = this.settings;
    return Boolean(panelUrl && serverId && apiKey);
  }

  onModuleDestroy(): void {
    this.feed.close();
  }

  async snapshot(): Promise<PanelSnapshot> {
    const details = await this.details.get();
    if (BLOCKING.has(details.condition)) return { details, reading: null, live: true };

    const reading = await this.feed.read();
    if (reading) return { details, reading, live: true };
    return { details, reading: await this.delayed.get(), live: false };
  }

  async sendPowerSignal(signal: GameServerPowerSignal): Promise<void> {
    await this.post('/power', { signal });
    this.delayed.forget();
  }

  async reinstall(): Promise<void> {
    await this.post('/settings/reinstall');
    // The panel marks the server as installing before it answers, so forgetting
    // what we knew is enough for the next read to say so.
    this.details.forget();
    this.delayed.forget();
  }

  waitForStateChange(from: GameServerState | null, timeoutMs: number): Promise<void> {
    return this.feed.waitForChange(from, timeoutMs);
  }

  /**
   * Overridable so a test can supply a scripted socket.
   *
   * ⚠️ The Origin header is not decoration. The machine running the server only
   * accepts connections that claim to come from the panel's own page, and drops
   * the handshake without a reason otherwise. Browsers send it by themselves;
   * Node has to be told.
   */
  protected openSocket(url: string): FeedSocket {
    const Socket = WebSocket as unknown as WebSocketWithHeaders;
    return new Socket(url, { headers: { Origin: new URL(this.settings.panelUrl).origin } });
  }

  private async feedCredentials(): Promise<FeedCredentials> {
    const { data } = await this.get<{ data: { socket: string; token: string } }>('/websocket');
    return { url: data.socket, token: data.token };
  }

  private async get<T>(path: string): Promise<T> {
    const response = await this.request('GET', path);
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new GamePanelError(
        'unreachable',
        'The game server host sent an answer the dashboard could not read.',
        error,
      );
    }
  }

  private async post(path: string, body?: unknown): Promise<void> {
    const response = await this.request('POST', path, body);
    // Nothing useful comes back; let go of the connection.
    await response.body?.cancel();
  }

  /** The one place that talks to the panel over HTTP, and the only user of the key. */
  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    const { panelUrl, serverId, apiKey } = this.settings;
    // One deadline for every attempt, so starting over cannot outlast the ceiling.
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await reconnecting(() =>
        fetch(`${panelUrl}/api/client/servers/${serverId}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          // The panel has no reason to send us elsewhere, and following would mean
          // taking orders about the regiment's server from wherever it pointed.
          redirect: 'error',
          signal,
        }),
      );
    } catch (error) {
      throw new GamePanelError(
        'unreachable',
        'The game server host is not responding. Try again in a moment.',
        error,
      );
    }
    if (response.ok) return response;
    await response.body?.cancel();
    throw failureFor(response.status);
  }
}

/**
 * Make a call, starting over if its connection never opened.
 *
 * Many new connections from production to the panel go unanswered, while one made
 * straight afterwards usually works. Node gives up on each after half a second,
 * before the network would even resend, and the box has no IPv6 to try instead,
 * so every one of them used to be reported as an outage.
 *
 * ⚠️ Only for that failure. Nothing is sent until the connection opens, so
 * starting over cannot restart or reinstall the server twice. Later on, it could.
 */
async function reconnecting(call: () => Promise<Response>): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= CONNECT_ATTEMPTS || !neverConnected(error)) throw error;
    }
  }
}

/** What `fetch` hangs on its error: one failure, or one for each address it tried. */
interface ConnectFailure {
  code?: string;
  syscall?: string;
  errors?: ConnectFailure[];
}

function neverConnected(error: unknown): boolean {
  const cause = (error as { cause?: ConnectFailure } | undefined)?.cause;
  return (cause?.errors ?? [cause]).every(
    // Node 26 has a code of its own for running out of time. The rest, and all of
    // Node 24's, are the system's and name the step that failed.
    (failure) => failure?.code === 'UND_ERR_CONNECT_TIMEOUT' || failure?.syscall === 'connect',
  );
}

/** Turn a refusal into something the person at the dashboard can act on. */
function failureFor(status: number): GamePanelError {
  const cause = `HTTP ${status}`;
  switch (status) {
    case 401:
    case 403:
      return new GamePanelError(
        'rejected',
        "The game server host rejected the dashboard's credentials. The API key needs replacing.",
        cause,
      );
    case 404:
      return new GamePanelError(
        'rejected',
        'The game server host has no server with the configured id, or the API key cannot see it.',
        cause,
      );
    case 409:
      return new GamePanelError(
        'busy',
        'The game server is busy and is not accepting commands right now.',
        cause,
      );
    case 429:
      return new GamePanelError(
        'rate_limited',
        'Too many requests to the game server host. Try again in a minute.',
        cause,
      );
    default:
      return new GamePanelError(
        'unreachable',
        'The game server host is having problems. Try again in a moment.',
        cause,
      );
  }
}

function toDetails({ attributes: server }: { attributes: ServerAttributes }): PanelServerDetails {
  const allocation = server.relationships?.allocations?.data
    ?.map((entry) => entry.attributes)
    .find((entry) => entry.is_default);
  return {
    name: server.name,
    address: allocation ? `${allocation.ip_alias ?? allocation.ip}:${allocation.port}` : null,
    condition: toCondition(server),
    cpuLimitPercent: limitOrNull(server.limits?.cpu),
    memoryLimitBytes: limitOrNull(server.limits?.memory, MIB),
    diskLimitBytes: limitOrNull(server.limits?.disk, MIB),
  };
}

function toCondition(server: ServerAttributes): GameServerCondition {
  switch (server.status) {
    case 'installing':
      return GameServerCondition.Installing;
    case 'install_failed':
      return GameServerCondition.InstallFailed;
    case 'reinstall_failed':
      return GameServerCondition.ReinstallFailed;
    case 'suspended':
      return GameServerCondition.Suspended;
    case 'restoring_backup':
      return GameServerCondition.RestoringBackup;
  }
  if (server.is_node_under_maintenance) return GameServerCondition.Maintenance;
  if (server.is_transferring) return GameServerCondition.Transferring;
  return GameServerCondition.Ready;
}

/** The panel writes "no limit" as 0. */
function limitOrNull(value: number | undefined, unit = 1): number | null {
  return value ? value * unit : null;
}

function toReading({
  attributes: stats,
}: {
  attributes: ResourceAttributes;
}): PanelServerReading | null {
  const state = toGameServerState(stats.current_state);
  if (!state) return null;
  return readingOf(state, {
    uptimeMs: stats.resources?.uptime ?? null,
    cpuPercent: stats.resources?.cpu_absolute ?? null,
    memoryBytes: stats.resources?.memory_bytes ?? null,
    diskBytes: stats.resources?.disk_bytes ?? null,
    networkRxBytes: stats.resources?.network_rx_bytes ?? null,
    networkTxBytes: stats.resources?.network_tx_bytes ?? null,
  });
}
