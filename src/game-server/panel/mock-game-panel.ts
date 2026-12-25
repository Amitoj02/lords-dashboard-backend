import { Logger } from '@nestjs/common';
import { GameServerCondition, GameServerPowerSignal, GameServerState } from '../../common/enums';
import {
  assertConfigPath,
  assertNotEmpty,
  assertStartable,
  GamePanel,
  GamePanelError,
  PanelConfigFile,
  PanelServerDetails,
  PanelServerReading,
  PanelSnapshot,
  PanelStartConfig,
  readingOf,
} from './game-panel';
import { MOCK_CONFIG_FILES, MOCK_START_CONFIG } from './mock-config-files';

/** The server is in `state` (or installing) until `until`, then moves to the next. */
interface Phase {
  state: GameServerState | 'installing';
  until: number;
}

/** What a test can have go wrong with each call. */
interface Mishaps {
  list: 'fails';
  read: 'fails';
  /**
   * `answer_lost`: the file arrives, but nobody hears of it. `cut_short`: half of it
   * arrives and the panel still says yes. `lateMs`: nobody hears anything, and the
   * file arrives that much later, over whatever is there by then.
   */
  write: 'fails' | 'answer_lost' | 'cut_short' | { lateMs: number };
  readStart: 'fails';
  setStart: 'fails' | 'answer_lost';
}

interface MockFile {
  content: Buffer;
  modifiedAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const GIB = 1024 ** 3;
const DETAILS: Omit<PanelServerDetails, 'condition'> = {
  name: 'Mock Holdfast Server',
  address: '203.0.113.10:25001',
  cpuLimitPercent: 200,
  memoryLimitBytes: 6 * GIB,
  diskLimitBytes: 30 * GIB,
};

/**
 * Drop-in {@link GamePanel} that performs NO network I/O and touches no server.
 * Its files live in memory, so a restart of the API puts them back as they were.
 *
 * It walks through the same states the real one does, in the same order and at
 * about the same speed, so the page's buttons, dialogs and transitions can be
 * built and tested without taking anybody's server down. The script is worked out
 * from the clock on each read rather than run on timers, so there is nothing to
 * clean up and nothing to leak between tests.
 *
 * Wired in when `gameServer.mock` is true (see GameServerModule).
 */
export class MockGamePanel extends GamePanel {
  private readonly logger = new Logger(MockGamePanel.name);
  readonly configured = true;
  /** Phases still to come, then `settled` for good. */
  private script: Phase[] = [];
  private settled = GameServerState.Running;
  private runningSince = Date.now();
  private skippedMs = 0;

  readonly canWriteConfigs = true;
  private readonly files = new Map<string, MockFile>(
    Object.entries(MOCK_CONFIG_FILES).map(([path, text]) => [
      path,
      { content: Buffer.from(text), modifiedAt: toSecond(Date.now() - 3 * DAY_MS) },
    ]),
  );
  private lateWrites: { path: string; content: Buffer; landsAt: number }[] = [];
  private start = MOCK_START_CONFIG;
  private readonly mishaps: { [Call in keyof Mishaps]: Mishaps[Call][] } = {
    list: [],
    read: [],
    write: [],
    readStart: [],
    setStart: [],
  };

  /** `stepMs` is how long each in-between state lasts. Tests pass their own, or skip the time. */
  constructor(private readonly stepMs = 1_500) {
    super();
  }

  snapshot(): Promise<PanelSnapshot> {
    const state = this.currentState();
    if (state === 'installing') {
      return Promise.resolve({
        details: { ...DETAILS, condition: GameServerCondition.Installing },
        reading: null,
        live: true,
      });
    }
    return Promise.resolve({
      details: { ...DETAILS, condition: GameServerCondition.Ready },
      reading: this.readingFor(state),
      live: true,
    });
  }

  sendPowerSignal(signal: GameServerPowerSignal): Promise<void> {
    this.logger.log(`[MOCK] power signal: ${signal}`);
    switch (signal) {
      case GameServerPowerSignal.Start:
        this.play([GameServerState.Starting], GameServerState.Running);
        break;
      case GameServerPowerSignal.Stop:
        this.play([GameServerState.Stopping], GameServerState.Offline);
        break;
      case GameServerPowerSignal.Restart:
        this.play([GameServerState.Stopping, GameServerState.Starting], GameServerState.Running);
        break;
      case GameServerPowerSignal.Kill:
        this.play([], GameServerState.Offline);
        break;
    }
    return Promise.resolve();
  }

  reinstall(): Promise<void> {
    this.logger.log('[MOCK] reinstall');
    // The real installer leaves the server switched off when it finishes.
    this.play(['installing'], GameServerState.Offline, this.stepMs * 4);
    return Promise.resolve();
  }

  /** The mock changes state the instant it is told to, so there is no wait. */
  waitForStateChange(): Promise<void> {
    return Promise.resolve();
  }

  listConfigFiles(): Promise<PanelConfigFile[]> {
    return this.answer('list', () => {
      this.landLateWrites();
      return [...this.files].map(([path, { content, modifiedAt }]) => ({
        path,
        size: content.length,
        modifiedAt,
      }));
    });
  }

  async readConfigFile(path: string): Promise<Buffer> {
    assertConfigPath(path);
    return this.answer('read', () => {
      this.landLateWrites();
      const file = this.files.get(path);
      if (!file) {
        throw new GamePanelError(
          'unreachable',
          'The game server host could not find the file. Check the server again.',
          'HTTP 404',
        );
      }
      return Buffer.from(file.content);
    });
  }

  async writeConfigFile(path: string, content: Buffer): Promise<void> {
    assertConfigPath(path);
    assertNotEmpty(content);
    this.logger.log(`[MOCK] write ${path} (${content.length} bytes)`);
    return this.answer('write', (mishap) => {
      this.landLateWrites();
      if (typeof mishap === 'object') {
        const landsAt = Date.now() + mishap.lateMs;
        this.lateWrites.push({ path, content: Buffer.from(content), landsAt });
        throw notResponding();
      }
      const arrives = mishap === 'cut_short' ? Math.floor(content.length / 2) : content.length;
      this.changeFromOutside(path, content.subarray(0, arrives));
    });
  }

  startConfig(): Promise<PanelStartConfig> {
    return this.answer('readStart', () => ({ file: this.start, editable: true }));
  }

  async setStartConfig(file: string): Promise<void> {
    assertStartable(file);
    this.logger.log(`[MOCK] start config: ${file}`);
    return this.answer('setStart', () => {
      this.start = file;
    });
  }

  /** For tests: the server is as far with stopping, starting or installing as after this time. */
  skipTime(ms: number): void {
    this.skippedMs += ms;
  }

  /** For tests: what the next calls of one kind do instead of working, in order. */
  goWrong<Call extends keyof Mishaps>(call: Call, ...mishaps: Mishaps[Call][]): void {
    this.mishaps[call].push(...mishaps);
  }

  /** For tests: somebody changes a file without the dashboard, or takes it away. */
  changeFromOutside(path: string, content: string | Buffer | null): void {
    if (content === null) this.files.delete(path);
    else this.files.set(path, { content: Buffer.from(content), modifiedAt: toSecond(Date.now()) });
  }

  /** Do what a call asks for, unless the next mishap for it says otherwise. */
  private answer<Call extends keyof Mishaps, T>(
    call: Call,
    work: (mishap?: Mishaps[Call]) => T,
  ): Promise<T> {
    return new Promise((resolve) => {
      const mishap = this.mishaps[call].shift();
      if (mishap === 'fails') throw notResponding();
      const result = work(mishap);
      if (mishap === 'answer_lost') throw notResponding();
      resolve(result);
    });
  }

  private landLateWrites(): void {
    const now = Date.now();
    const landed = this.lateWrites.filter(({ landsAt }) => landsAt <= now);
    this.lateWrites = this.lateWrites.filter(({ landsAt }) => landsAt > now);
    for (const { path, content } of landed.sort((a, b) => a.landsAt - b.landsAt)) {
      this.changeFromOutside(path, content);
    }
  }

  private now(): number {
    return Date.now() + this.skippedMs;
  }

  private play(states: Phase['state'][], then: GameServerState, stepMs = this.stepMs): void {
    const now = this.now();
    this.script = states.map((state, i) => ({ state, until: now + stepMs * (i + 1) }));
    this.settled = then;
    // The host counts from the moment when the process is started, not from when it is ready.
    const start = states.indexOf(GameServerState.Starting);
    if (start >= 0) this.runningSince = now + stepMs * start;
  }

  private currentState(): Phase['state'] {
    const now = this.now();
    return this.script.find((phase) => now < phase.until)?.state ?? this.settled;
  }

  private readingFor(state: GameServerState): PanelServerReading {
    const uptimeMs = Math.max(0, this.now() - this.runningSince);
    return readingOf(state, {
      uptimeMs,
      // A gentle wobble, so it is obvious on the page that the figures are moving.
      cpuPercent: 6 + 2 * Math.sin(uptimeMs / 4_000),
      memoryBytes: 1.2 * GIB,
      diskBytes: 9.9 * GIB,
      networkRxBytes: 300_000 + uptimeMs * 2,
      networkTxBytes: 90_000 + uptimeMs,
    });
  }
}

function notResponding(): GamePanelError {
  return new GamePanelError(
    'unreachable',
    'The game server host is not responding. Try again in a moment.',
  );
}

/** The real host tells the time of a change to the second, not finer. */
function toSecond(ms: number): Date {
  return new Date(Math.floor(ms / 1_000) * 1_000);
}
