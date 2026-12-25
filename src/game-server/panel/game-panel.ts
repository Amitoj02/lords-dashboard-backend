import { GameServerCondition, GameServerPowerSignal, GameServerState } from '../../common/enums';

/** The server's record on the panel: what it is, not what it is doing. */
export interface PanelServerDetails {
  name: string;
  /** `ip:port` as players would type it, or null when the panel lists none. */
  address: string | null;
  condition: GameServerCondition;
  /** The hosting plan's ceilings. Null means the plan sets no limit. */
  cpuLimitPercent: number | null;
  memoryLimitBytes: number | null;
  diskLimitBytes: number | null;
}

/** What the server's process is using. Each is null until it has been measured. */
export interface PanelServerMetrics {
  uptimeMs: number | null;
  /** 100 per core, so a two-core plan tops out at 200. */
  cpuPercent: number | null;
  memoryBytes: number | null;
  diskBytes: number | null;
  networkRxBytes: number | null;
  networkTxBytes: number | null;
}

export interface PanelServerReading extends PanelServerMetrics {
  state: GameServerState;
}

export const NOTHING_MEASURED: PanelServerMetrics = {
  uptimeMs: null,
  cpuPercent: null,
  memoryBytes: null,
  diskBytes: null,
  networkRxBytes: null,
  networkTxBytes: null,
};

/**
 * A process that has ended has no uptime or memory use, whatever was last reported
 * for it. Its files are still there, so disk use is the one figure that survives.
 */
export function readingOf(state: GameServerState, metrics: PanelServerMetrics): PanelServerReading {
  return state === GameServerState.Offline
    ? { ...NOTHING_MEASURED, diskBytes: metrics.diskBytes, state }
    : { ...metrics, state };
}

/** The panel's word for a state, or null for one this app does not know. */
export function toGameServerState(value: unknown): GameServerState | null {
  return Object.values(GameServerState).find((state) => String(state) === value) ?? null;
}

export interface PanelSnapshot {
  details: PanelServerDetails;
  /** Null when there is no process to read, e.g. while the installer runs. */
  reading: PanelServerReading | null;
  /** False when `reading` came from a source that lags behind the server. */
  live: boolean;
}

/** One `.txt` in the folder that holds the server's configs, or one folder below it. */
export interface PanelConfigFile {
  /** Relative to that folder, with `/` between a subfolder and the name. */
  path: string;
  size: number;
  /** Exact to the second, so two changes in one second can look like one. */
  modifiedAt: Date;
}

/** The setting that names the config the server reads when it starts. */
export interface PanelStartConfig {
  /** Null when the panel does not show it. */
  file: string | null;
  editable: boolean;
}

const CONFIG_PATH = /^(?:[A-Za-z0-9][A-Za-z0-9 _.-]*\/)?[A-Za-z0-9][A-Za-z0-9 _.-]*\.txt$/;

/**
 * Whether this names a file the dashboard may touch. The key reaches every file on
 * the server, so nothing else keeps a path inside the configs folder.
 */
export function isConfigPath(path: string): boolean {
  return CONFIG_PATH.test(path) && !path.includes('..');
}

export function assertConfigPath(path: string): void {
  if (!isConfigPath(path)) throw new Error('Not the path of a config file.');
}

/** The panel takes an empty text as "empty this file" and says it went well. */
export function assertNotEmpty(content: Buffer): void {
  if (content.length === 0) throw new Error('An empty config file must not be written.');
}

/**
 * The host puts the name into its start command without quotes, so a space would
 * cut it in two and the server would look for a file that does not exist.
 */
export function assertStartable(file: string): void {
  assertConfigPath(file);
  if (file.includes('/')) throw new Error('The start config must be directly in the folder.');
  if (file.includes(' ')) {
    throw new GamePanelError(
      'forbidden',
      'The game server cannot start with a file that has a space in its name. Make a copy with another name and use that.',
    );
  }
}

export type GamePanelFailure =
  /** No usable answer: network failure, timeout, or the panel is erroring. */
  | 'unreachable'
  /** The panel does not accept our key, or the key cannot see this server. */
  | 'rejected'
  /** The key works, but may not touch the files, or this deployment may only read them. */
  | 'forbidden'
  /** The panel is refusing commands for now, e.g. while the installer runs. */
  | 'busy'
  /** We have asked too much, too quickly. */
  | 'rate_limited';

/**
 * The panel could not do what was asked. `message` is written for the person
 * looking at the dashboard, so it must never carry the key, a URL or a raw
 * upstream body; technical detail goes in `cause`, which is only ever logged.
 */
export class GamePanelError extends Error {
  constructor(
    readonly failure: GamePanelFailure,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'GamePanelError';
  }

  /** Whether nobody answered at all. An answer leaves its status as the cause. */
  get isSilence(): boolean {
    return this.failure === 'unreachable' && typeof this.cause !== 'string';
  }
}

/**
 * The hosting panel, reduced to what the dashboard does with it.
 *
 * Everything that knows about Pterodactyl (its routes, its JSON, its socket, its
 * key) lives behind this in one folder, the way discord.js is confined to
 * RealDiscordGateway. Moving to another host means writing another
 * implementation, not editing the service, the controller or the SPA.
 */
export abstract class GamePanel {
  /** False when the deployment has no credentials. Nothing below may be called. */
  abstract readonly configured: boolean;

  /** @throws GamePanelError */
  abstract snapshot(): Promise<PanelSnapshot>;

  /** Resolves once the panel ACCEPTS the signal, not once it has taken effect. */
  abstract sendPowerSignal(signal: GameServerPowerSignal): Promise<void>;

  /** Resolves once the installer has been told to start. */
  abstract reinstall(): Promise<void>;

  /**
   * Resolve as soon as the server is seen in any state other than `from`, or
   * after `timeoutMs`, whichever is first. Never rejects: it is a courtesy that
   * lets an action answer with its result, not a confirmation that it worked.
   */
  abstract waitForStateChange(from: GameServerState | null, timeoutMs: number): Promise<void>;

  /** False while this deployment may only read the server's files. */
  abstract readonly canWriteConfigs: boolean;

  /**
   * Every config file on the server. The only way to learn whether one exists:
   * a read can fail for many reasons, and a missing file does not stand out.
   */
  abstract listConfigFiles(): Promise<PanelConfigFile[]>;

  /** The exact bytes, whatever their encoding and line endings. */
  abstract readConfigFile(path: string): Promise<Buffer>;

  /**
   * Resolves when the panel says yes, which proves nothing: the file is emptied
   * before it is filled, and either step can go wrong unnoticed. After a failure it
   * may also have been written, or still be on its way. Only reading it back tells.
   */
  abstract writeConfigFile(path: string, content: Buffer): Promise<void>;

  abstract startConfig(): Promise<PanelStartConfig>;

  /** Takes effect the next time the server starts, for whatever reason it does. */
  abstract setStartConfig(file: string): Promise<void>;
}
