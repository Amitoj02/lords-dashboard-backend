import {
  ConflictException,
  HttpException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUser } from '../auth/types/authenticated-user.interface';
import {
  GameServerAvailability,
  GameServerCondition,
  GameServerPowerSignal,
  GameServerState,
  MemberRole,
} from '../common/enums';
import { ConfigLiveService } from './configs/config-live.service';
import { GameServerConfigDto } from './configs/dto/config-start.dto';
import { GameServerService } from './game-server.service';
import {
  GamePanel,
  GamePanelError,
  NOTHING_MEASURED,
  PanelSnapshot,
  readingOf,
} from './panel/game-panel';
import { PlayersService } from './players/players.service';

const { Start, Stop, Restart, Kill } = GameServerPowerSignal;
const { Offline, Starting, Running, Stopping } = GameServerState;

const USER = {
  regimentId: 'Rgmt00000001',
  memberId: 'Mmbr00000001',
  role: MemberRole.Admin,
} as AuthenticatedUser;
const IP = '203.0.113.50';
const CONFIG: GameServerConfigDto = {
  starts: 'config-main.txt',
  startsTitle: 'Main',
  waiting: 'files',
  incomplete: [],
  missing: [],
  inPart: [],
  revision: 'a-revision',
};

function snapshot(
  state: GameServerState | null,
  condition = GameServerCondition.Ready,
): PanelSnapshot {
  return {
    details: {
      name: 'Lords Holdfast Server',
      address: '203.0.113.7:25001',
      condition,
      cpuLimitPercent: 200,
      memoryLimitBytes: 6,
      diskLimitBytes: 30,
    },
    reading: state && readingOf(state, NOTHING_MEASURED),
    live: true,
  };
}

describe('GameServerService', () => {
  let panel: jest.Mocked<GamePanel>;
  let audit: { record: jest.Mock };
  let configs: jest.Mocked<
    Pick<ConfigLiveService, 'statusPart' | 'whileNobodyWrites' | 'saveBeforeReinstall'>
  >;
  let players: { latest: jest.Mock };
  let service: GameServerService;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    panel = {
      configured: true,
      snapshot: jest.fn().mockResolvedValue(snapshot(Running)),
      sendPowerSignal: jest.fn().mockResolvedValue(undefined),
      reinstall: jest.fn().mockResolvedValue(undefined),
      waitForStateChange: jest.fn().mockResolvedValue(undefined),
      canWriteConfigs: true,
      listConfigFiles: jest.fn(),
      readConfigFile: jest.fn(),
      writeConfigFile: jest.fn(),
      startConfig: jest.fn(),
      setStartConfig: jest.fn(),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    configs = {
      statusPart: jest.fn().mockResolvedValue(CONFIG),
      whileNobodyWrites: jest.fn().mockImplementation((work: () => Promise<unknown>) => work()),
      saveBeforeReinstall: jest.fn().mockResolvedValue(true),
    };
    players = { latest: jest.fn().mockReturnValue({ online: 12, max: 150 }) };
    service = new GameServerService(
      panel,
      audit as unknown as AuditService,
      configs as unknown as ConfigLiveService,
      players as unknown as PlayersService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  /** What the caller is told when an action does not go through. */
  async function refusal(work: Promise<unknown>): Promise<HttpException> {
    const error: unknown = await work.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(HttpException);
    return error as HttpException;
  }

  describe('getStatus', () => {
    // The panel's own page, state by state. Kill replaces Stop, and only while the
    // server is already stopping.
    it.each([
      [Offline, [Start, Restart]],
      [Starting, [Restart, Stop]],
      [Running, [Restart, Stop]],
      [Stopping, [Restart, Kill]],
    ])('offers the panel’s own buttons when the server is %s', async (state, signals) => {
      panel.snapshot.mockResolvedValue(snapshot(state));
      await expect(service.getStatus()).resolves.toMatchObject({
        availability: GameServerAvailability.Available,
        state,
        availableSignals: signals,
        canReinstall: true,
      });
    });

    it.each([
      GameServerCondition.Installing,
      GameServerCondition.InstallFailed,
      GameServerCondition.Suspended,
      GameServerCondition.Maintenance,
      GameServerCondition.Transferring,
      GameServerCondition.RestoringBackup,
    ])('offers nothing at all while the server is "%s"', async (condition) => {
      panel.snapshot.mockResolvedValue(snapshot(null, condition));
      await expect(service.getStatus()).resolves.toMatchObject({
        condition,
        availableSignals: [],
        canReinstall: false,
      });
    });

    it('lets a failed reinstall be tried again', async () => {
      panel.snapshot.mockResolvedValue(snapshot(Offline, GameServerCondition.ReinstallFailed));
      await expect(service.getStatus()).resolves.toMatchObject({
        availableSignals: [Start, Restart],
        canReinstall: true,
      });
    });

    it('says it is not set up, without calling the panel', async () => {
      Object.assign(panel, { configured: false });
      await expect(service.getStatus()).resolves.toMatchObject({
        availability: GameServerAvailability.NotConfigured,
        availableSignals: [],
        canReinstall: false,
      });
      expect(panel.snapshot).not.toHaveBeenCalled();
    });

    it('reports an unreachable panel as an answer rather than an error', async () => {
      panel.snapshot.mockRejectedValue(new GamePanelError('unreachable', 'Not responding.'));
      await expect(service.getStatus()).resolves.toMatchObject({
        availability: GameServerAvailability.Unavailable,
        problem: 'Not responding.',
        state: null,
        availableSignals: [],
        canReinstall: false,
      });
    });

    it('logs an outage once, not once per poll, and again if it comes back', async () => {
      const down = new GamePanelError('unreachable', 'Not responding.', new Error('ECONNREFUSED'));
      panel.snapshot.mockRejectedValue(down);
      await service.getStatus();
      await service.getStatus();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));

      panel.snapshot.mockResolvedValueOnce(snapshot(Running));
      await service.getStatus();
      await service.getStatus();
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('logs why, which fetch keeps in the error beneath its own', async () => {
      const cause = Object.assign(new Error('Timed out'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
      const error = new TypeError('fetch failed', { cause });
      panel.snapshot.mockRejectedValue(new GamePanelError('unreachable', 'No answer.', error));
      await service.getStatus();
      expect(warn).toHaveBeenCalledWith(
        'Game panel unreachable: No answer. (fetch failed: UND_ERR_CONNECT_TIMEOUT)',
      );
    });

    it('counts players only while the server runs, because the number can be older', async () => {
      await expect(service.getStatus()).resolves.toMatchObject({
        players: { online: 12, max: 150 },
      });
      for (const state of [Offline, Starting, Stopping]) {
        panel.snapshot.mockResolvedValue(snapshot(state));
        await expect(service.getStatus()).resolves.toMatchObject({ players: null });
      }
      panel.snapshot.mockRejectedValue(new GamePanelError('unreachable', 'Not responding.'));
      await expect(service.getStatus()).resolves.toMatchObject({ players: null });
    });

    it('says what the next start reads, counted from when this one began', async () => {
      const at = new Date('2026-12-22T18:00:00Z');
      jest.spyOn(Date, 'now').mockReturnValue(at.getTime());
      const reading = readingOf(Running, { ...NOTHING_MEASURED, uptimeMs: 60_000 });
      panel.snapshot.mockResolvedValue({ ...snapshot(Running), reading });
      await expect(service.getStatus()).resolves.toMatchObject({ config: CONFIG });
      expect(configs.statusPart).toHaveBeenCalledWith(new Date('2026-12-22T17:59:00Z'));
    });

    it('still knows the config when nobody can tell since when the server runs', async () => {
      panel.snapshot.mockResolvedValue(snapshot(Offline));
      await expect(service.getStatus()).resolves.toMatchObject({ config: CONFIG });
      panel.snapshot.mockRejectedValue(new GamePanelError('unreachable', 'Not responding.'));
      await expect(service.getStatus()).resolves.toMatchObject({ config: CONFIG });
      expect(configs.statusPart.mock.calls).toEqual([[null], [null]]);
    });

    it('does not hide a bug behind "unavailable"', async () => {
      panel.snapshot.mockRejectedValue(new TypeError('oops'));
      await expect(service.getStatus()).rejects.toThrow(TypeError);
    });
  });

  describe('sendPowerSignal', () => {
    it('sends it, records who did it, and answers with the state it led to', async () => {
      panel.waitForStateChange.mockImplementation(() => {
        panel.snapshot.mockResolvedValue(snapshot(Stopping));
        return Promise.resolve();
      });

      await expect(service.sendPowerSignal(USER, Stop, IP)).resolves.toMatchObject({
        state: Stopping,
        availableSignals: [Restart, Kill],
      });
      expect(panel.sendPowerSignal).toHaveBeenCalledWith(Stop);
      expect(panel.waitForStateChange).toHaveBeenCalledWith(Running, expect.any(Number));
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith({
        regimentId: USER.regimentId,
        action: 'game_server.stop',
        actor: expect.objectContaining({ memberId: USER.memberId, ip: IP }),
        target: { type: 'game_server', label: 'Lords Holdfast Server' },
        detail: 'Sent "stop" while the server was running.',
      });
    });

    it.each([
      [Start, Running],
      [Start, Starting],
      [Stop, Offline],
      [Stop, Stopping],
      // Killing is for a server that was asked to stop and has not. Anywhere else
      // it would skip the clean shutdown, which the panel warns can corrupt data.
      [Kill, Running],
      [Kill, Starting],
      [Kill, Offline],
    ])('refuses to %s a server that is %s', async (signal, state) => {
      panel.snapshot.mockResolvedValue(snapshot(state));
      const error = await refusal(service.sendPowerSignal(USER, signal, IP));

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain(state);
      expect(panel.sendPowerSignal).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('refuses while the server is being installed, and says why', async () => {
      panel.snapshot.mockResolvedValue(snapshot(null, GameServerCondition.Installing));
      const error = await refusal(service.sendPowerSignal(USER, Start, IP));

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain('being installed');
      expect(panel.sendPowerSignal).not.toHaveBeenCalled();
    });

    it('records nothing when the panel does not accept the signal', async () => {
      panel.sendPowerSignal.mockRejectedValue(new GamePanelError('unreachable', 'Down.'));
      await refusal(service.sendPowerSignal(USER, Stop, IP));
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('reinstall', () => {
    it('starts the installer, records it, and shows it running', async () => {
      panel.reinstall.mockImplementation(() => {
        panel.snapshot.mockResolvedValue(snapshot(null, GameServerCondition.Installing));
        return Promise.resolve();
      });

      await expect(service.reinstall(USER, IP)).resolves.toMatchObject({
        condition: GameServerCondition.Installing,
        canReinstall: false,
      });
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'game_server.reinstall',
          detail: 'Started the installer while the server was running.',
        }),
      );
    });

    it('refuses to start a second one on top of the first', async () => {
      panel.snapshot.mockResolvedValue(snapshot(null, GameServerCondition.Installing));
      expect(await refusal(service.reinstall(USER, IP))).toBeInstanceOf(ConflictException);
      expect(panel.reinstall).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('while config files are being replaced', () => {
    const busy = new ConflictException('Nolt is putting Main on the server.');
    beforeEach(() => configs.whileNobodyWrites.mockRejectedValue(busy));

    // The server would start with half of the new files and keep them until the next start.
    it.each([
      [Start, Offline],
      [Restart, Running],
    ])('refuses to %s, because that reads them', async (signal, state) => {
      panel.snapshot.mockResolvedValue(snapshot(state));
      expect(await refusal(service.sendPowerSignal(USER, signal, IP))).toBe(busy);
      expect(panel.sendPowerSignal).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it.each([
      [Stop, Running],
      [Stop, Starting],
      [Kill, Stopping],
    ])('still lets somebody %s a server that is %s', async (signal, state) => {
      panel.snapshot.mockResolvedValue(snapshot(state));
      await service.sendPowerSignal(USER, signal, IP);
      expect(panel.sendPowerSignal).toHaveBeenCalledWith(signal);
      expect(configs.whileNobodyWrites).not.toHaveBeenCalled();
    });

    it('refuses to reinstall', async () => {
      expect(await refusal(service.reinstall(USER, IP))).toBe(busy);
      expect(panel.reinstall).not.toHaveBeenCalled();
    });
  });

  it('reinstalls a server whose config files cannot be read, and keeps that on record', async () => {
    configs.saveBeforeReinstall.mockResolvedValue(false);
    await service.reinstall(USER, IP);
    expect(panel.reinstall).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        detail:
          'Started the installer while the server was running. Its config files could not be saved first.',
      }),
    );
  });

  it('does not reinstall while a file may still be on its way to the server', async () => {
    const reason = new ServiceUnavailableException('Nothing was reinstalled.');
    configs.saveBeforeReinstall.mockRejectedValue(reason);
    expect(await refusal(service.reinstall(USER, IP))).toBe(reason);
    expect(panel.reinstall).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  describe('turning a panel failure into a response', () => {
    /**
     * Two ways to get this wrong, both invisible until production: a 401 signs the
     * admin out of the dashboard, and Cloudflare swaps a 502 or 504 for its own
     * page, so the message never arrives.
     */
    it.each(['unreachable', 'rejected', 'rate_limited'] as const)(
      'answers 503 when the panel is "%s"',
      async (failure) => {
        panel.sendPowerSignal.mockRejectedValue(new GamePanelError(failure, 'Explained.'));
        panel.reinstall.mockRejectedValue(new GamePanelError(failure, 'Explained.'));

        for (const work of [service.sendPowerSignal(USER, Stop, IP), service.reinstall(USER, IP)]) {
          const error = await refusal(work);
          expect(error.getStatus()).toBe(503);
          expect(error.message).toBe('Explained.');
        }
      },
    );

    it('answers 409 when the panel is busy', async () => {
      panel.sendPowerSignal.mockRejectedValue(new GamePanelError('busy', 'Busy.'));
      expect((await refusal(service.sendPowerSignal(USER, Stop, IP))).getStatus()).toBe(409);
    });

    it('answers 503 when the controls were never set up', async () => {
      Object.assign(panel, { configured: false });
      const error = await refusal(service.sendPowerSignal(USER, Stop, IP));
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(panel.snapshot).not.toHaveBeenCalled();
    });
  });
});
