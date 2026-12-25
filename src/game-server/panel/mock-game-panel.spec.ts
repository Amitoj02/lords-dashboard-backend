import { Logger } from '@nestjs/common';
import { GameServerPowerSignal } from '../../common/enums';
import { MockGamePanel } from './mock-game-panel';
import { MOCK_CONFIG_FILES } from './mock-config-files';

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

  it('goes on without waiting when a test skips the time', async () => {
    await panel.reinstall();
    panel.skipTime(399);
    await expect(walk(0)).resolves.toEqual(['installing']);
    await expect(walk(0)).resolves.toEqual(['offline']);

    await panel.sendPowerSignal(GameServerPowerSignal.Start);
    await expect(walk(0)).resolves.toEqual(['starting']);
    panel.skipTime(1_000);
    expect((await panel.snapshot()).reading).toMatchObject({ state: 'running', uptimeMs: 1_100 });
  });

  // A change that somebody makes while it starts comes too late for this start.
  it('counts its uptime from the moment when it begins to start', async () => {
    await panel.sendPowerSignal(GameServerPowerSignal.Restart);
    panel.skipTime(150);
    expect((await panel.snapshot()).reading).toMatchObject({ state: 'starting', uptimeMs: 50 });

    panel.skipTime(850);
    await panel.sendPowerSignal(GameServerPowerSignal.Stop);
    expect((await panel.snapshot()).reading).toMatchObject({ state: 'stopping', uptimeMs: 900 });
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

  describe('its config files', () => {
    const MAIN = 'config-main.txt';
    const TEXT = Buffer.from('server_name A\r\n');
    const read = async () => (await panel.readConfigFile(MAIN)).toString();
    const NO_ANSWER = 'not responding';

    it('has a few configs, and shared files in subfolders', async () => {
      const paths = (await panel.listConfigFiles()).map(({ path }) => path);
      expect(paths.sort()).toEqual([
        'config-event-night.txt',
        'config-main.txt',
        'config-training.txt',
        'event/round-rules.txt',
        'global-settings.txt',
        'serverconfig_default.txt',
        'training/melee-rules.txt',
      ]);
      await expect(panel.startConfig()).resolves.toEqual({ file: MAIN, editable: true });
    });

    it.each(Object.entries(MOCK_CONFIG_FILES))('has a sound %s', (_path, text) => {
      const lines = text.split(/\r?\n/);
      const starts = lines.filter((line) => line === '!map_rotation start').length;
      expect(lines.filter((line) => line === '!map_rotation end')).toHaveLength(starts);
      for (const line of lines) {
        const [, name] = /^import (.*)$/.exec(line) ?? [];
        if (name) expect(Object.keys(MOCK_CONFIG_FILES)).toContain(name);
        const [, secret] = /^#?(?:server_\w*password|discord_\w+_token) (.*)$/.exec(line) ?? [];
        if (secret) expect(secret).toMatch(/^not-a-real-/);
      }
    });

    it('mixes line endings where the host has filled in a value', async () => {
      const text = await read();
      expect(text).toContain('maximum_players 150\nfriendly_fire false\r\n');
      expect(text).toContain(
        '\nserver_port 20100\nsteam_communications_port 8700\nsteam_query_port',
      );
    });

    it('keeps what is written, byte for byte', async () => {
      const content = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x0d, 0x0a]);
      await panel.writeConfigFile('config-new.txt', content);
      expect((await panel.readConfigFile('config-new.txt')).equals(content)).toBe(true);

      const files = await panel.listConfigFiles();
      const now = new Date(Math.floor(Date.now() / 1_000) * 1_000);
      expect(files).toContainEqual({ path: 'config-new.txt', size: 7, modifiedAt: now });
    });

    it('refuses what the real client refuses', async () => {
      await expect(panel.readConfigFile('../server.txt')).rejects.toThrow('Not the path');
      await expect(panel.writeConfigFile('../server.txt', TEXT)).rejects.toThrow('Not the path');
      await expect(panel.writeConfigFile(MAIN, Buffer.alloc(0))).rejects.toThrow('empty');
      await expect(panel.setStartConfig('event/round-rules.txt')).rejects.toThrow('directly');
      await expect(panel.readConfigFile('config-gone.txt')).rejects.toThrow('could not find');
    });

    it('starts with another config once told to', async () => {
      await panel.setStartConfig('config-training.txt');
      await expect(panel.startConfig()).resolves.toMatchObject({ file: 'config-training.txt' });
    });

    it('can be changed by somebody else', async () => {
      panel.changeFromOutside(MAIN, 'changed on the panel');
      await expect(read()).resolves.toBe('changed on the panel');

      panel.changeFromOutside(MAIN, null);
      const paths = (await panel.listConfigFiles()).map(({ path }) => path);
      expect(paths).not.toContain(MAIN);
    });

    it('can fail any call, as often as asked and no more', async () => {
      const before = await read();
      panel.goWrong('list', 'fails');
      panel.goWrong('read', 'fails', 'fails');
      panel.goWrong('write', 'fails');
      panel.goWrong('readStart', 'fails');
      panel.goWrong('setStart', 'fails');

      await expect(panel.listConfigFiles()).rejects.toThrow(NO_ANSWER);
      await expect(read()).rejects.toThrow(NO_ANSWER);
      await expect(read()).rejects.toThrow(NO_ANSWER);
      await expect(panel.writeConfigFile(MAIN, TEXT)).rejects.toThrow(NO_ANSWER);
      await expect(panel.startConfig()).rejects.toThrow(NO_ANSWER);
      await expect(panel.setStartConfig('config-training.txt')).rejects.toThrow(NO_ANSWER);

      await expect(read()).resolves.toBe(before);
      await expect(panel.startConfig()).resolves.toMatchObject({ file: MAIN });
    });

    it('can lose the answer to something that worked', async () => {
      panel.goWrong('write', 'answer_lost');
      panel.goWrong('setStart', 'answer_lost');
      await expect(panel.writeConfigFile(MAIN, TEXT)).rejects.toThrow(NO_ANSWER);
      await expect(panel.setStartConfig('config-training.txt')).rejects.toThrow(NO_ANSWER);

      await expect(read()).resolves.toBe(TEXT.toString());
      await expect(panel.startConfig()).resolves.toMatchObject({ file: 'config-training.txt' });
    });

    // Older hosts say yes even then, so a yes must never be taken as proof.
    it('can cut a write short and still say yes', async () => {
      panel.goWrong('write', 'cut_short');
      await panel.writeConfigFile(MAIN, TEXT);
      await expect(read()).resolves.toBe('server_');

      await panel.writeConfigFile(MAIN, TEXT);
      await expect(read()).resolves.toBe(TEXT.toString());
    });

    it('can write late, over what was put there in the meantime', async () => {
      const before = await read();
      panel.goWrong('write', { lateMs: 20_000 });
      await expect(panel.writeConfigFile(MAIN, TEXT)).rejects.toThrow(NO_ANSWER);

      jest.advanceTimersByTime(19_000);
      await expect(read()).resolves.toBe(before);
      await panel.writeConfigFile(MAIN, Buffer.from('server_name B\r\n'));

      jest.advanceTimersByTime(1_000);
      await expect(read()).resolves.toBe(TEXT.toString());
    });
  });
});
