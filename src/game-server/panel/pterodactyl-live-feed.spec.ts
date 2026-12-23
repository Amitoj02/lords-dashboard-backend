import { Logger } from '@nestjs/common';
import { GameServerState } from '../../common/enums';
import { FeedSocket, PterodactylLiveFeed } from './pterodactyl-live-feed';

/** A socket the test plays the server's side of. */
class FakeSocket implements FeedSocket {
  onopen: FeedSocket['onopen'] = null;
  onmessage: FeedSocket['onmessage'] = null;
  onerror: FeedSocket['onerror'] = null;
  onclose: FeedSocket['onclose'] = null;
  readonly sent: { event: string; args: unknown[] }[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { event: string; args: unknown[] });
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.(undefined as never);
  }

  say(event: string, ...args: unknown[]): void {
    this.onmessage?.({ data: JSON.stringify({ event, args }) } as never);
  }

  saySomethingRaw(data: unknown): void {
    this.onmessage?.({ data } as never);
  }

  hangUp(): void {
    this.onclose?.(undefined as never);
  }

  /** What the real server sends once a connection is accepted. */
  greet(state = 'running'): void {
    this.open();
    this.say('auth success');
    this.say('status', state);
    this.say('stats', stats(state));
  }

  asked(event: string): number {
    return this.sent.filter((message) => message.event === event).length;
  }
}

function stats(state: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    memory_bytes: 1_287_569_408,
    memory_limit_bytes: 6_764_572_672,
    cpu_absolute: 5.904,
    network: { rx_bytes: 318_422, tx_bytes: 93_100 },
    uptime: 106_142,
    state,
    disk_bytes: 10_649_813_625,
    ...over,
  });
}

describe('PterodactylLiveFeed', () => {
  let sockets: FakeSocket[];
  let credentials: jest.Mock;
  let onInstallerEvent: jest.Mock;
  let feed: PterodactylLiveFeed;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    sockets = [];
    let issued = 0;
    credentials = jest.fn(() =>
      Promise.resolve({ url: 'wss://node.example/ws', token: `token-${++issued}` }),
    );
    onInstallerEvent = jest.fn();
    feed = new PterodactylLiveFeed({
      credentials,
      connect: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onInstallerEvent,
    });
  });

  afterEach(() => {
    feed.close();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** Let everything already resolved run, without moving the clock. */
  const settle = () => jest.advanceTimersByTimeAsync(0);

  /** Read, with the newest socket greeting as `state` if one had to be opened. */
  async function connected(state = 'running'): Promise<FakeSocket> {
    const reading = feed.read();
    await settle();
    const socket = sockets[sockets.length - 1];
    socket.greet(state);
    await reading;
    return socket;
  }

  describe('connecting', () => {
    it('signs in with the token and reports the state together with its figures', async () => {
      const socket = await connected();

      expect(socket.sent[0]).toEqual({ event: 'auth', args: ['token-1'] });
      await expect(feed.read()).resolves.toEqual({
        state: GameServerState.Running,
        uptimeMs: 106_142,
        cpuPercent: 5.904,
        memoryBytes: 1_287_569_408,
        diskBytes: 10_649_813_625,
        networkRxBytes: 318_422,
        networkTxBytes: 93_100,
      });
    });

    it('opens one connection however many people are looking', async () => {
      const readings = [feed.read(), feed.read(), feed.read()];
      await settle();
      sockets[0].greet();
      await Promise.all(readings);
      await feed.read();

      expect(sockets).toHaveLength(1);
      expect(credentials).toHaveBeenCalledTimes(1);
    });

    it('settles for a bare state when the figures do not come', async () => {
      const reading = feed.read();
      await settle();
      sockets[0].open();
      sockets[0].say('auth success');
      sockets[0].say('status', 'starting');
      await jest.advanceTimersByTimeAsync(4_000);

      await expect(reading).resolves.toMatchObject({ state: 'starting', memoryBytes: null });
    });

    it('answers null when refused, and does not make every reader wait for another refusal', async () => {
      const refused = feed.read();
      await settle();
      sockets[0].hangUp();
      await expect(refused).resolves.toBeNull();

      await expect(feed.read()).resolves.toBeNull();
      expect(sockets).toHaveLength(1);

      await jest.advanceTimersByTimeAsync(10_000);
      await connected();
      expect(sockets).toHaveLength(2);
    });

    it('answers null when the panel will not hand out credentials', async () => {
      credentials.mockRejectedValueOnce(new Error('nope'));
      await expect(feed.read()).resolves.toBeNull();
      expect(sockets).toHaveLength(0);
    });

    it('gives up on a server that accepts the connection and then says nothing', async () => {
      const reading = feed.read();
      await settle();
      sockets[0].open();
      await jest.advanceTimersByTimeAsync(4_000);

      await expect(reading).resolves.toBeNull();
      expect(sockets[0].closed).toBe(true);
    });

    it('never writes the token to the log', async () => {
      const reading = feed.read();
      await settle();
      sockets[0].hangUp();
      await reading;

      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('token-1');
    });
  });

  describe('following the server', () => {
    it('tracks a restart through every state it passes through', async () => {
      const socket = await connected();
      const seen: (string | undefined)[] = [];
      for (const state of ['stopping', 'offline', 'starting', 'running']) {
        socket.say('status', state);
        seen.push((await feed.read())?.state);
      }
      expect(seen).toEqual(['stopping', 'offline', 'starting', 'running']);
    });

    it('drops the figures of a process that has ended, but keeps its disk use', async () => {
      const socket = await connected();
      socket.say('status', 'offline');

      await expect(feed.read()).resolves.toEqual({
        state: GameServerState.Offline,
        uptimeMs: null,
        cpuPercent: null,
        memoryBytes: null,
        diskBytes: 10_649_813_625,
        networkRxBytes: null,
        networkTxBytes: null,
      });

      // The server also sends zeroed stats for it. They must not become "0 B".
      socket.say('stats', stats('offline', { memory_bytes: 0, uptime: 0, cpu_absolute: 0 }));
      await expect(feed.read()).resolves.toMatchObject({ memoryBytes: null, uptimeMs: null });
    });

    it('ignores what it does not understand', async () => {
      const socket = await connected();
      socket.say('status', 'on fire');
      socket.say('stats', 'not json');
      socket.say('stats', stats('on fire'));
      socket.say('console output', 'Player joined: someone');
      socket.saySomethingRaw('{');
      socket.saySomethingRaw(new ArrayBuffer(2));
      socket.saySomethingRaw('null');

      await expect(feed.read()).resolves.toMatchObject({ state: 'running' });
    });

    it.each(['install started', 'install completed'])('passes on "%s"', async (event) => {
      const socket = await connected();
      socket.say(event);
      expect(onInstallerEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe('waitForChange', () => {
    it('resolves as soon as the state moves on', async () => {
      const socket = await connected();
      const changed = jest.fn();
      void feed.waitForChange(GameServerState.Running, 2_000).then(changed);

      socket.say('stats', stats('running'));
      await settle();
      expect(changed).not.toHaveBeenCalled();

      socket.say('status', 'stopping');
      await settle();
      expect(changed).toHaveBeenCalled();
    });

    it('stops waiting after the timeout', async () => {
      await connected();
      const done = jest.fn();
      void feed.waitForChange(GameServerState.Running, 2_000).then(done);

      await jest.advanceTimersByTimeAsync(1_999);
      expect(done).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalled();
    });

    it('does not wait at all without a connection to hear it on', async () => {
      await expect(feed.waitForChange(GameServerState.Running, 2_000)).resolves.toBeUndefined();
    });
  });

  describe('a connection gone quiet', () => {
    it('keeps it when the server answers, which is what a stopped server does', async () => {
      const socket = await connected('offline');
      const askedBefore = socket.asked('send stats');
      await jest.advanceTimersByTimeAsync(9_000);

      const reading = feed.read();
      await settle();
      expect(socket.asked('send stats')).toBe(askedBefore + 1);
      socket.say('stats', stats('offline'));

      await expect(reading).resolves.toMatchObject({ state: 'offline' });
      expect(sockets).toHaveLength(1);
    });

    /**
     * The failure this prevents: the network drops the connection without telling
     * us while the server is off, and the page says "offline" for ever after,
     * even once somebody has started it from the panel.
     */
    it('replaces it when the server does not answer', async () => {
      const dead = await connected('offline');
      await jest.advanceTimersByTimeAsync(9_000);

      const reading = feed.read();
      await jest.advanceTimersByTimeAsync(2_000);
      expect(dead.closed).toBe(true);
      expect(sockets).toHaveLength(2);
      sockets[1].greet('running');

      await expect(reading).resolves.toMatchObject({ state: 'running' });
    });
  });

  describe('losing the connection', () => {
    it.each(['token expiring', 'token expired', 'jwt error'])(
      'starts over with a fresh token on "%s"',
      async (event) => {
        const first = await connected();
        first.say(event);
        expect(first.closed).toBe(true);

        const second = await connected();
        expect(second).not.toBe(first);
        expect(second.sent[0]).toEqual({ event: 'auth', args: ['token-2'] });
      },
    );

    it('reconnects straight away after a connection that had been working', async () => {
      const first = await connected();
      first.hangUp();

      await connected('starting');
      expect(sockets).toHaveLength(2);
      await expect(feed.read()).resolves.toMatchObject({ state: 'starting' });
    });

    it('pays no attention to a connection it has replaced', async () => {
      const old = await connected();
      old.hangUp();
      await connected('running');

      old.say('status', 'offline');
      old.hangUp();

      await expect(feed.read()).resolves.toMatchObject({ state: 'running' });
      expect(sockets).toHaveLength(2);
    });
  });

  describe('when nobody is looking', () => {
    it('hangs up a minute after the last read, and not before', async () => {
      const socket = await connected();
      await jest.advanceTimersByTimeAsync(59_000);
      expect(socket.closed).toBe(false);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(socket.closed).toBe(true);
    });

    it('starts the minute again on every read', async () => {
      const socket = await connected();
      await jest.advanceTimersByTimeAsync(50_000);
      socket.say('stats', stats('running'));
      await feed.read();
      await jest.advanceTimersByTimeAsync(50_000);
      expect(socket.closed).toBe(false);
    });
  });
});
