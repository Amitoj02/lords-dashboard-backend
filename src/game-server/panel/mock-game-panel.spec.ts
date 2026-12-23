import { Logger } from '@nestjs/common';
import { GameServerPowerSignal } from '../../common/enums';
import { MockGamePanel } from './mock-game-panel';

describe('MockGamePanel', () => {
  let panel: MockGamePanel;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    panel = new MockGamePanel(100);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** The state (or `installing`) now, and after each further step. */
  async function walk(steps: number): Promise<string[]> {
    const seen: string[] = [];
    for (let step = 0; step <= steps; step++) {
      const { details, reading } = await panel.snapshot();
      seen.push(reading?.state ?? details.condition);
      jest.advanceTimersByTime(100);
    }
    return seen;
  }

  it('starts out running, so the page has something to show', async () => {
    await expect(walk(0)).resolves.toEqual(['running']);
  });

  it('passes through the same states as the real server', async () => {
    await panel.sendPowerSignal(GameServerPowerSignal.Restart);
    await expect(walk(2)).resolves.toEqual(['stopping', 'starting', 'running']);

    await panel.sendPowerSignal(GameServerPowerSignal.Stop);
    await expect(walk(1)).resolves.toEqual(['stopping', 'offline']);

    await panel.sendPowerSignal(GameServerPowerSignal.Start);
    await expect(walk(1)).resolves.toEqual(['starting', 'running']);
  });

  it('ends at once when killed', async () => {
    await panel.sendPowerSignal(GameServerPowerSignal.Stop);
    await panel.sendPowerSignal(GameServerPowerSignal.Kill);
    await expect(walk(0)).resolves.toEqual(['offline']);
  });

  it('is left switched off by a reinstall, as the real one is', async () => {
    await panel.reinstall();
    await expect(walk(4)).resolves.toEqual([
      'installing',
      'installing',
      'installing',
      'installing',
      'offline',
    ]);
  });
});
