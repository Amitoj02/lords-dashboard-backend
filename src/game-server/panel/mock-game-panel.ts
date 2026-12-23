import { Logger } from '@nestjs/common';
import { GameServerCondition, GameServerPowerSignal, GameServerState } from '../../common/enums';
import {
  GamePanel,
  PanelServerDetails,
  PanelServerReading,
  PanelSnapshot,
  readingOf,
} from './game-panel';

/** The server is in `state` (or installing) until `until`, then moves to the next. */
interface Phase {
  state: GameServerState | 'installing';
  until: number;
}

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

  /** `stepMs` is how long each in-between state lasts; tests pass something tiny. */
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

  private play(states: Phase['state'][], then: GameServerState, stepMs = this.stepMs): void {
    const now = Date.now();
    this.script = states.map((state, i) => ({ state, until: now + stepMs * (i + 1) }));
    this.settled = then;
    this.runningSince = now + stepMs * states.length;
  }

  private currentState(): Phase['state'] {
    const now = Date.now();
    return this.script.find((phase) => now < phase.until)?.state ?? this.settled;
  }

  private readingFor(state: GameServerState): PanelServerReading {
    const uptimeMs = Math.max(0, Date.now() - this.runningSince);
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
