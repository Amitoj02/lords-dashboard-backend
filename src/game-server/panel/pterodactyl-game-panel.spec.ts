import { Logger } from '@nestjs/common';
import { GameServerCondition, GameServerPowerSignal, GameServerState } from '../../common/enums';
import { GamePanelError } from './game-panel';
import { PterodactylGamePanel } from './pterodactyl-game-panel';
import { FeedSocket } from './pterodactyl-live-feed';

const API_KEY = 'ptlc_do-not-leak-me';
const SETTINGS = {
  panelUrl: 'https://panel.example.com',
  serverId: 'abcd1234',
  apiKey: API_KEY,
  mock: false,
};
const BASE = 'https://panel.example.com/api/client/servers/abcd1234';
const GIB = 1024 ** 3;

/** The panel, by path. Each entry answers once per call with a status and a body. */
type Routes = Record<string, { status?: number; body?: unknown }>;

/** `GET /servers/{id}`, trimmed from a real answer. */
function server(over: Record<string, unknown> = {}): { body: unknown } {
  return {
    body: {
      attributes: {
        name: 'Lords Holdfast Server',
        status: null,
        is_transferring: false,
        is_node_under_maintenance: false,
        limits: { memory: 6144, disk: 30720, cpu: 200 },
        relationships: {
          allocations: {
            data: [
              { attributes: { ip: '10.0.0.9', ip_alias: null, port: 27015, is_default: false } },
              {
                attributes: {
                  ip: '10.0.0.9',
                  ip_alias: '203.0.113.7',
                  port: 25001,
                  is_default: true,
                },
              },
            ],
          },
        },
        ...over,
      },
    },
  };
}

const RESOURCES = {
  body: {
    attributes: {
      current_state: 'running',
      resources: {
        memory_bytes: 1000,
        cpu_absolute: 5,
        disk_bytes: 2000,
        network_rx_bytes: 3000,
        network_tx_bytes: 4000,
        uptime: 5000,
      },
    },
  },
};

const CREDENTIALS = { body: { data: { socket: 'wss://node.example/ws', token: 'jwt' } } };

/** A panel whose live feed either reports `state` straight away or is refused. */
class TestPanel extends PterodactylGamePanel {
  opened: string[] = [];
  feedState: string | null = 'running';

  protected override openSocket(url: string): FeedSocket {
    this.opened.push(url);
    const socket: FeedSocket = {
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: () => undefined,
      close: () => undefined,
    };
    setImmediate(() => {
      if (!this.feedState) return socket.onclose?.(undefined as never);
      const stats = JSON.stringify({ state: this.feedState, disk_bytes: 1, memory_bytes: 77 });
      return socket.onmessage?.({
        data: JSON.stringify({ event: 'stats', args: [stats] }),
      } as never);
    });
    return socket;
  }
}

describe('PterodactylGamePanel', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  let warn: jest.SpyInstance;
  let panel: TestPanel;

  function answer(routes: Routes): void {
    fetchMock.mockImplementation((url: string) => {
      const route = routes[url.replace(BASE, '')];
      if (!route) return Promise.reject(new Error(`unexpected call: ${url}`));
      const status = route.status ?? 200;
      return Promise.resolve({
        ok: status < 400,
        status,
        json: () => Promise.resolve(route.body),
      });
    });
  }

  const calls = (path: string) =>
    fetchMock.mock.calls.filter(([url]) => url === BASE + path).length;

  /** The error a call fails with, which must always be one of ours. */
  async function failure(work: Promise<unknown>): Promise<GamePanelError> {
    const error: unknown = await work.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(GamePanelError);
    return error as GamePanelError;
  }

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    fetchMock = jest.fn();
    global.fetch = fetchMock;
    panel = new TestPanel(SETTINGS);
  });

  afterEach(() => {
    panel.onModuleDestroy();
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  describe('being set up', () => {
    it('needs all three settings', () => {
      expect(panel.configured).toBe(true);
      for (const gap of ['panelUrl', 'serverId', 'apiKey']) {
        expect(new PterodactylGamePanel({ ...SETTINGS, [gap]: '' }).configured).toBe(false);
      }
    });

    it('names what is missing when only part of it is set, and nothing else', () => {
      new PterodactylGamePanel({ ...SETTINGS, serverId: '' });
      expect(warn).toHaveBeenCalledWith(
        'Game server controls are off: GAME_PANEL_SERVER_ID not set.',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(API_KEY);
    });

    it('says nothing on a deployment that simply does not use it', () => {
      new PterodactylGamePanel({ panelUrl: '', serverId: '', apiKey: '', mock: false });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('snapshot', () => {
    it('describes the server and reads its state from the live feed', async () => {
      answer({ '': server(), '/websocket': CREDENTIALS });

      await expect(panel.snapshot()).resolves.toMatchObject({
        details: {
          name: 'Lords Holdfast Server',
          address: '203.0.113.7:25001',
          condition: GameServerCondition.Ready,
          cpuLimitPercent: 200,
          memoryLimitBytes: 6 * GIB,
          diskLimitBytes: 30 * GIB,
        },
        reading: { state: GameServerState.Running, memoryBytes: 77 },
        live: true,
      });
      expect(panel.opened).toEqual(['wss://node.example/ws']);
      expect(calls('/resources')).toBe(0);
    });

    it('falls back to the slower reading, and says so, when there is no feed', async () => {
      panel.feedState = null;
      answer({ '': server(), '/websocket': CREDENTIALS, '/resources': RESOURCES });

      await expect(panel.snapshot()).resolves.toMatchObject({
        reading: {
          state: GameServerState.Running,
          uptimeMs: 5000,
          cpuPercent: 5,
          memoryBytes: 1000,
          diskBytes: 2000,
          networkRxBytes: 3000,
          networkTxBytes: 4000,
        },
        live: false,
      });
    });

    it('reads "no limit" and a missing address as null', async () => {
      answer({
        '': server({ limits: { memory: 0, disk: 0, cpu: 0 }, relationships: undefined }),
        '/websocket': CREDENTIALS,
      });
      await expect(panel.snapshot()).resolves.toMatchObject({
        details: {
          address: null,
          cpuLimitPercent: null,
          memoryLimitBytes: null,
          diskLimitBytes: null,
        },
      });
    });

    it('uses the real ip when the host has not given it an alias', async () => {
      const allocation = { ip: '198.51.100.4', ip_alias: null, port: 1, is_default: true };
      answer({
        '': server({ relationships: { allocations: { data: [{ attributes: allocation }] } } }),
        '/websocket': CREDENTIALS,
      });
      await expect(panel.snapshot()).resolves.toMatchObject({
        details: { address: '198.51.100.4:1' },
      });
    });

    it.each([
      // `is_installing` is true for a failed install as well, and must not win.
      [{ status: 'install_failed', is_installing: true }, GameServerCondition.InstallFailed],
      [{ status: 'installing', is_installing: true }, GameServerCondition.Installing],
      [{ status: 'suspended' }, GameServerCondition.Suspended],
      [{ status: 'restoring_backup' }, GameServerCondition.RestoringBackup],
      [{ is_transferring: true }, GameServerCondition.Transferring],
      [{ is_node_under_maintenance: true }, GameServerCondition.Maintenance],
    ])('reports %j as %s, without asking for a process', async (attributes, condition) => {
      answer({ '': server(attributes) });

      await expect(panel.snapshot()).resolves.toMatchObject({
        details: { condition },
        reading: null,
      });
      expect(panel.opened).toEqual([]);
    });

    it('still reads the process after a failed REinstall, which the panel lets you retry', async () => {
      answer({ '': server({ status: 'reinstall_failed' }), '/websocket': CREDENTIALS });
      await expect(panel.snapshot()).resolves.toMatchObject({
        details: { condition: GameServerCondition.ReinstallFailed },
        reading: { state: GameServerState.Running },
      });
    });

    it('asks for the record once however many people are looking', async () => {
      answer({ '': server(), '/websocket': CREDENTIALS });
      await Promise.all([panel.snapshot(), panel.snapshot(), panel.snapshot()]);
      await panel.snapshot();
      expect(calls('')).toBe(1);
    });

    it('does not remember a failure', async () => {
      fetchMock.mockRejectedValueOnce(new Error('offline'));
      await failure(panel.snapshot());

      answer({ '': server(), '/websocket': CREDENTIALS });
      await expect(panel.snapshot()).resolves.toMatchObject({ live: true });
    });
  });

  describe('commands', () => {
    it('sends a power signal the way the panel expects it', async () => {
      answer({ '/power': { status: 204 } });
      await panel.sendPowerSignal(GameServerPowerSignal.Restart);

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${BASE}/power`);
      expect(init).toMatchObject({
        method: 'POST',
        body: '{"signal":"restart"}',
        // Never carry the key to wherever a redirect points.
        redirect: 'error',
        headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
      });
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it('sees the installer running on the very next read after a reinstall', async () => {
      answer({ '': server(), '/websocket': CREDENTIALS, '/settings/reinstall': { status: 202 } });
      await panel.snapshot();
      await panel.reinstall();

      answer({ '': server({ status: 'installing' }) });
      await expect(panel.snapshot()).resolves.toMatchObject({
        details: { condition: GameServerCondition.Installing },
      });
    });
  });

  describe('when the panel refuses or fails', () => {
    it.each([
      [401, 'rejected'],
      [403, 'rejected'],
      [404, 'rejected'],
      [409, 'busy'],
      [429, 'rate_limited'],
      [500, 'unreachable'],
      [504, 'unreachable'],
    ])('turns HTTP %i into "%s"', async (status, kind) => {
      answer({ '/power': { status } });
      const error = await failure(panel.sendPowerSignal(GameServerPowerSignal.Stop));

      expect(error.failure).toBe(kind);
      expect(error.cause).toBe(`HTTP ${status}`);
    });

    it('reports a network failure as unreachable', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'));
      expect((await failure(panel.snapshot())).failure).toBe('unreachable');
    });

    it('reports an answer that is not JSON as unreachable', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      });
      expect((await failure(panel.snapshot())).failure).toBe('unreachable');
    });

    it('never puts the key, or the address of the panel, in a message people see', async () => {
      for (const status of [401, 403, 404, 409, 429, 500]) {
        answer({ '/power': { status } });
        const { message } = await failure(panel.sendPowerSignal(GameServerPowerSignal.Stop));
        expect(message).not.toContain(API_KEY);
        expect(message).not.toContain('panel.example.com');
      }
    });
  });
});
