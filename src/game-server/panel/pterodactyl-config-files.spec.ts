import { randomInt } from 'crypto';
import { once } from 'events';
import { createServer, IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'http';
import { GamePanelError } from './game-panel';
import { PterodactylGamePanel } from './pterodactyl-game-panel';

const API_KEY = 'ptlc_do-not-leak-me';
const FOLDER = '/holdfastnaw-dedicated/configs';
const OTHER_VARIABLE = 'not-a-real-password-1';

interface Received {
  method: string;
  path: string;
  /** The decoded `file` or `directory`. */
  target: string | null;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

type Handler = (request: Received, response: ServerResponse) => void;

/** What the panel answers for a folder: whatever else it sends is of no interest. */
const listing = (...entries: { name: string; size?: number; folder?: boolean }[]) =>
  JSON.stringify({
    object: 'list',
    data: entries.map(({ name, size = 1, folder = false }) => ({
      object: 'file_object',
      attributes: { name, size, is_file: !folder, modified_at: '2026-12-20T18:30:05+00:00' },
    })),
  });

const startup = (over: Record<string, unknown> | null) => {
  const variable = (attributes: Record<string, unknown>) => ({
    object: 'egg_variable',
    attributes,
  });
  const data = [
    variable({ env_variable: 'ADMIN_PASS', server_value: OTHER_VARIABLE, is_editable: true }),
  ];
  if (over) data.push(variable({ env_variable: 'SERVER_CONFIG_PATH', ...over }));
  return JSON.stringify({ data, meta: { startup_command: `./server -pass ${OTHER_VARIABLE}` } });
};

/** Not at a port that the system picks: on Windows that can be one that `fetch` refuses. */
async function listen(server: Server): Promise<number> {
  const port = randomInt(20_000, 60_000);
  server.listen(port, '127.0.0.1');
  try {
    await once(server, 'listening');
    return port;
  } catch {
    // Somebody else has it.
    return listen(server);
  }
}

/**
 * Against a real HTTP server rather than a stand-in for `fetch`: what matters here is
 * which bytes travel, and what happens when a connection breaks.
 */
describe('PterodactylGamePanel and the config files', () => {
  let server: Server;
  let panelUrl: string;
  let received: Received[];
  let answer: Handler;
  let panel: PterodactylGamePanel;

  const create = (configWrites: boolean) =>
    new PterodactylGamePanel({
      panelUrl,
      serverId: 'abcd1234',
      apiKey: API_KEY,
      mock: false,
      configWrites,
      metricsUrl: '',
    });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const url = new URL(request.url!, panelUrl);
    const entry = {
      method: request.method!,
      path: url.pathname.replace('/api/client/servers/abcd1234', ''),
      target: url.searchParams.get('file') ?? url.searchParams.get('directory'),
      headers: request.headers,
      body: Buffer.concat(chunks),
    };
    received.push(entry);
    answer(entry, response);
  }

  async function failure(work: Promise<unknown>): Promise<GamePanelError> {
    const error: unknown = await work.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(GamePanelError);
    return error as GamePanelError;
  }

  beforeAll(async () => {
    server = createServer((request, response) => void handle(request, response));
    panelUrl = `http://127.0.0.1:${await listen(server)}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    received = [];
    answer = (_request, response) => response.writeHead(204).end();
    panel = create(true);
  });

  afterEach(() => {
    panel.onModuleDestroy();
    jest.restoreAllMocks();
  });

  describe('reading and writing', () => {
    it.each([
      ['Windows line endings', Buffer.from('server_name A\r\nmap_name B\r\n')],
      ['mixed line endings and none at the end', Buffer.from('a 1\r\nb 2\nc 3')],
      ['a byte order mark', Buffer.from('\ufeffserver_name A\r\n')],
      ['bytes that are not UTF-8', Buffer.from([0x61, 0xff, 0xe9, 0x00, 0x0d, 0x0a])],
      ['200 kB', Buffer.from('objects_override Crate 1 2 3 0 0 0\r\n'.repeat(5_600))],
    ])('keeps every byte of a file with %s', async (_what, content) => {
      let stored: Buffer = Buffer.alloc(0);
      answer = ({ method, body }, response) => {
        if (method === 'POST') {
          stored = body;
          response.writeHead(204).end();
        } else {
          response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(stored);
        }
      };

      await panel.writeConfigFile('config-main.txt', content);
      expect(stored.equals(content)).toBe(true);
      const back = await panel.readConfigFile('config-main.txt');
      expect(back.equals(content)).toBe(true);
    });

    // As JSON the panel would save the whole config as one quoted line.
    it('sends the text itself, to the folder the game reads', async () => {
      await panel.writeConfigFile('event/round rules.txt', Buffer.from('map_name A\r\n'));

      expect(received).toMatchObject([
        {
          method: 'POST',
          path: '/files/write',
          target: `${FOLDER}/event/round rules.txt`,
          headers: { 'content-type': 'text/plain', authorization: `Bearer ${API_KEY}` },
        },
      ]);
    });

    it('allows a file that is empty on the server, but never makes one', async () => {
      answer = (_request, response) => response.writeHead(200).end();
      await expect(panel.readConfigFile('config-main.txt')).resolves.toHaveLength(0);
      received = [];

      await expect(panel.writeConfigFile('config-main.txt', Buffer.alloc(0))).rejects.toThrow(
        'empty',
      );
      expect(received).toEqual([]);
    });
  });

  describe('the path', () => {
    it.each([
      '',
      '.txt',
      'config-main',
      'config-main.txt.bak',
      'config-main.TXT',
      '/config-main.txt',
      '../server.txt',
      '..txt',
      'event/../../secret.txt',
      'event/..txt',
      'a..b.txt',
      'one/two/three.txt',
      'event\\rules.txt',
      'event//rules.txt',
      './config-main.txt',
      '.hidden.txt',
      ' config-main.txt',
      'config-main.txt\n',
      'config\n.txt',
      'config-main.txt\0',
      'config%2e.txt',
      'config?file=x.txt',
      'C:/config.txt',
      'configé.txt',
    ])('refuses %j before asking anything', async (path) => {
      await expect(panel.readConfigFile(path)).rejects.toThrow('Not the path of a config file.');
      await expect(panel.writeConfigFile(path, Buffer.from('a'))).rejects.toThrow('Not the path');
      await expect(panel.setStartConfig(path)).rejects.toThrow('Not the path');
      expect(received).toEqual([]);
    });
  });

  describe('listing', () => {
    it('finds the .txt files in the folder and one level below it', async () => {
      answer = ({ target }, response) => {
        const folders: Record<string, string> = {
          [FOLDER]: listing(
            { name: 'config-main.txt', size: 1200 },
            { name: 'notes.md' },
            { name: 'event', folder: true },
            { name: 'old.txt', folder: true },
            { name: '.git', folder: true },
          ),
          [`${FOLDER}/event`]: listing(
            { name: 'round-rules.txt', size: 80 },
            { name: 'deeper', folder: true },
          ),
          [`${FOLDER}/old.txt`]: listing({ name: 'a.txt' }),
        };
        response.writeHead(200).end(folders[target!]);
      };

      const modifiedAt = new Date('2026-12-20T18:30:05Z');
      await expect(panel.listConfigFiles()).resolves.toEqual([
        { path: 'config-main.txt', size: 1200, modifiedAt },
        { path: 'event/round-rules.txt', size: 80, modifiedAt },
        { path: 'old.txt/a.txt', size: 1, modifiedAt },
      ]);
      expect(received).toHaveLength(3);
    });

    // Half a list would read as "the rest was deleted".
    it('fails as a whole when one folder cannot be read', async () => {
      answer = ({ target }, response) =>
        target === FOLDER
          ? response.writeHead(200).end(listing({ name: 'a.txt' }, { name: 'event', folder: true }))
          : response.writeHead(500).end();
      expect((await failure(panel.listConfigFiles())).failure).toBe('unreachable');
    });

    it.each(['{}', 'null', '{"data":null}'])(
      'does not take %s for an empty folder',
      async (body) => {
        answer = (_request, response) => response.writeHead(200).end(body);
        expect((await failure(panel.listConfigFiles())).failure).toBe('unreachable');
      },
    );
  });

  describe('the start config', () => {
    it('gives away nothing else the panel says with it', async () => {
      answer = (_request, response) =>
        response
          .writeHead(200)
          .end(
            startup({ server_value: 'config-main.txt', default_value: null, is_editable: true }),
          );

      const start = await panel.startConfig();
      expect(start).toEqual({ file: 'config-main.txt', editable: true });
    });

    it.each([
      [
        'the default while nobody has set one',
        { server_value: null, default_value: 'a.txt' },
        'a.txt',
      ],
      ['nothing when it is empty', { server_value: null, default_value: null }, null],
      ['nothing when the panel hides it', null, null],
    ])('reports %s', async (_what, variable, file) => {
      answer = (_request, response) => response.writeHead(200).end(startup(variable));
      await expect(panel.startConfig()).resolves.toEqual({ file, editable: false });
    });

    // A parser quotes the text it stumbled over, and the cause of a failure is logged.
    it('does not quote an answer it could not read', async () => {
      answer = (_request, response) =>
        response.writeHead(200).end(`${OTHER_VARIABLE} ${startup(null)}`);

      const error = await failure(panel.startConfig());
      expect(error.failure).toBe('unreachable');
      expect(error.cause).toBe('SyntaxError');
      expect(`${error.message} ${error.stack}`).not.toContain(OTHER_VARIABLE);
    });

    it('changes that one setting and no other', async () => {
      answer = (_request, response) => response.writeHead(200).end(startup(null));
      await expect(panel.setStartConfig('config-training.txt')).resolves.toBeUndefined();

      expect(received).toMatchObject([{ method: 'PUT', path: '/startup/variable' }]);
      expect(received[0].headers['content-type']).toBe('application/json');
      expect(JSON.parse(received[0].body.toString())).toEqual({
        key: 'SERVER_CONFIG_PATH',
        value: 'config-training.txt',
      });
    });

    it('refuses a name the server could not start with', async () => {
      await expect(panel.setStartConfig('event/round-rules.txt')).rejects.toThrow('directly');
      const error = await failure(panel.setStartConfig('config main.txt'));
      expect(error.message).toContain('a space in its name');
      expect(received).toEqual([]);
    });
  });

  describe('while the deployment may only read', () => {
    beforeEach(() => (panel = create(false)));

    it('refuses every write without asking the panel, and says why', async () => {
      expect(panel.canWriteConfigs).toBe(false);
      for (const work of [
        panel.writeConfigFile('config-main.txt', Buffer.from('a')),
        panel.setStartConfig('config-main.txt'),
      ]) {
        const error = await failure(work);
        expect(error.failure).toBe('forbidden');
        expect(error.message).toContain('may only read');
      }
      expect(received).toEqual([]);
    });

    it('still reads', async () => {
      answer = (_request, response) => response.writeHead(200).end('map_name A');
      await expect(panel.readConfigFile('config-main.txt')).resolves.toHaveLength(10);
    });
  });

  describe('when something goes wrong', () => {
    const calls: [string, () => Promise<unknown>][] = [
      ['listing', () => panel.listConfigFiles()],
      ['reading', () => panel.readConfigFile('config-main.txt')],
      ['writing', () => panel.writeConfigFile('config-main.txt', Buffer.from('a'))],
      ['reading the start config', () => panel.startConfig()],
      ['choosing the start config', () => panel.setStartConfig('config-main.txt')],
    ];

    it.each([
      [400, 'unreachable'],
      [401, 'rejected'],
      [403, 'forbidden'],
      [404, 'unreachable'],
      [409, 'busy'],
      [413, 'unreachable'],
      [422, 'unreachable'],
      [429, 'rate_limited'],
      [500, 'unreachable'],
      [502, 'unreachable'],
      [504, 'unreachable'],
    ])('turns HTTP %i into "%s" for every call, and asks once', async (status, kind) => {
      answer = (_request, response) => response.writeHead(status).end(OTHER_VARIABLE);
      for (const [, call] of calls) {
        received = [];
        const error = await failure(call());
        expect(error.failure).toBe(kind);
        expect(error.cause).toBe(`HTTP ${status}`);
        for (const secret of [API_KEY, OTHER_VARIABLE, panelUrl]) {
          expect(error.message).not.toContain(secret);
        }
        expect(received).toHaveLength(1);
      }
    });

    it('tells missing rights from a key that no longer works', async () => {
      answer = (_request, response) => response.writeHead(403).end();
      expect((await failure(panel.startConfig())).message).toBe(
        'The dashboard may not read or change the files on the game server. Its account on the hosting panel needs more rights.',
      );
      answer = (_request, response) => response.writeHead(401).end();
      expect((await failure(panel.startConfig())).message).toContain('API key needs replacing');
    });

    // The panel may already be writing. A second write could land on top of an undo.
    it.each(calls)('does not repeat %s after a connection that was open', async (_what, call) => {
      answer = (_request, response) => response.destroy();
      expect((await failure(call())).failure).toBe('unreachable');
      expect(received).toHaveLength(1);
    });

    it('does not pass off half a file as the whole', async () => {
      answer = (_request, response) => {
        response.writeHead(200, { 'Content-Length': '1000' });
        response.write('map_name A', () => response.destroy());
      };
      expect((await failure(panel.readConfigFile('config-main.txt'))).failure).toBe('unreachable');
      expect(received).toHaveLength(1);
    });

    it('does not go where a redirect points', async () => {
      answer = (_request, response) =>
        response.writeHead(302, { Location: `${panelUrl}/elsewhere` }).end();
      expect((await failure(panel.readConfigFile('config-main.txt'))).failure).toBe('unreachable');
      expect(received).toHaveLength(1);
    });
  });

  describe('how long it waits', () => {
    /** Every limit asked for, each of which then runs out after a moment. */
    let limits: number[];

    beforeEach(() => {
      limits = [];
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        limits.push(ms);
        return timeout(50);
      });
    });

    // The panel gives its own machine 15s. Giving up on a write before that would
    // leave it running with nobody waiting for the result.
    it.each<[string, number, () => Promise<unknown>]>([
      ['a write', 35_000, () => panel.writeConfigFile('config-main.txt', Buffer.from('a'))],
      ['a file', 15_000, () => panel.readConfigFile('config-main.txt')],
      ['the list', 6_000, () => panel.listConfigFiles()],
      ['the start config', 6_000, () => panel.startConfig()],
      ['a new start config', 6_000, () => panel.setStartConfig('config-main.txt')],
    ])('gives %s %i ms, then gives up for good', async (_what, limit, call) => {
      answer = () => undefined;
      expect((await failure(call())).failure).toBe('unreachable');
      expect(limits).toEqual([limit]);
      expect(received).toHaveLength(1);
    });

    it('counts the time a file takes to arrive', async () => {
      answer = (_request, response) => {
        response.writeHead(200, { 'Content-Length': '1000' });
        response.write('map_name A');
      };
      expect((await failure(panel.readConfigFile('config-main.txt'))).failure).toBe('unreachable');
      expect(limits).toEqual([15_000]);
    });
  });
});
