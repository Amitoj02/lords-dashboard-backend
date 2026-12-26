import { Logger } from '@nestjs/common';
import { PlayersOnline } from './player-feed';
import { PlayersService } from './players.service';

const TWELVE: PlayersOnline = { online: 12, max: 150 };
const THIRTEEN: PlayersOnline = { online: 13, max: 150 };

describe('PlayersService', () => {
  let feed: { configured: boolean; read: jest.Mock<Promise<PlayersOnline>> };
  let service: PlayersService;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-26T18:00:00Z') });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    feed = { configured: true, read: jest.fn().mockResolvedValue(TWELVE) };
    service = new PlayersService(feed);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('asks the game once for everybody who wants to know within ten seconds', async () => {
    const all = await Promise.all([service.current(), service.current(), service.current()]);
    expect(all).toEqual([TWELVE, TWELVE, TWELVE]);
    jest.advanceTimersByTime(9_999);
    await service.current();
    expect(feed.read).toHaveBeenCalledTimes(1);

    feed.read.mockResolvedValue(THIRTEEN);
    jest.advanceTimersByTime(1);
    await expect(service.current()).resolves.toEqual(THIRTEEN);
    expect(feed.read).toHaveBeenCalledTimes(2);
  });

  it('asks a silent server no more often than one that answers', async () => {
    feed.read.mockRejectedValue(new Error('fetch failed'));
    await expect(service.current()).resolves.toBeNull();
    await expect(service.current()).resolves.toBeNull();
    expect(feed.read).toHaveBeenCalledTimes(1);
  });

  it('keeps the last number through a short silence, and forgets it after a minute', async () => {
    await service.current();
    feed.read.mockRejectedValue(new Error('fetch failed'));
    jest.advanceTimersByTime(59_999);
    await expect(service.current()).resolves.toEqual(TWELVE);
    jest.advanceTimersByTime(1);
    await expect(service.current()).resolves.toBeNull();
  });

  it('does not keep a caller waiting who cannot wait', async () => {
    let answer: (players: PlayersOnline) => void = () => undefined;
    feed.read.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    expect(service.latest()).toBeNull();
    expect(service.latest()).toBeNull();
    expect(feed.read).toHaveBeenCalledTimes(1);

    answer(TWELVE);
    await service.current();
    expect(service.latest()).toEqual(TWELVE);
  });

  it('logs an outage once, with the reason, and again when there is another one', async () => {
    const cause = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    const down = new TypeError('fetch failed', { cause });
    feed.read.mockRejectedValue(down);
    await service.current();
    jest.advanceTimersByTime(10_000);
    await service.current();
    expect(warn.mock.calls).toEqual([
      ['The number of players is not known: fetch failed: ECONNREFUSED'],
    ]);

    feed.read.mockResolvedValueOnce(TWELVE);
    for (let i = 0; i < 2; i++) {
      jest.advanceTimersByTime(10_000);
      await service.current();
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('never asks when there is no address to ask at', async () => {
    feed.configured = false;
    await expect(service.current()).resolves.toBeNull();
    expect(service.latest()).toBeNull();
    expect(feed.read).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
