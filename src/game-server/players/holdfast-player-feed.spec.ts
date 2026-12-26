import { HoldfastPlayerFeed } from './holdfast-player-feed';

const URL = 'http://203.0.113.7:25002/metrics';

/** From a real server (version 5.30, 2026-12-26), shortened. */
const FEED = `# HELP holdfast_server_up 1 when the server is running and serving metrics.
# TYPE holdfast_server_up gauge
holdfast_server_up 1
holdfast_server_info{version="5.30.9839.30150",server_name="A Server",region="USA"} 1
holdfast_server_fps 4.02
# HELP holdfast_server_players_total Total players connected to the server (queue + loading + playing).
# TYPE holdfast_server_players_total gauge
holdfast_server_players_total 12
# TYPE holdfast_server_players_ingame gauge
holdfast_server_players_ingame 9
# TYPE holdfast_server_max_players gauge
holdfast_server_max_players 150
`;

describe('HoldfastPlayerFeed', () => {
  let fetchMock: jest.SpyInstance;
  const feed = new HoldfastPlayerFeed(URL);
  const answers = (body: string, status = 200) =>
    fetchMock.mockImplementation(() => Promise.resolve(new Response(body, { status })));

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => jest.restoreAllMocks());

  it('reads everybody who is connected, not only those who are playing yet', async () => {
    answers(FEED);
    await expect(feed.read()).resolves.toEqual({ online: 12, max: 150 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(URL, expect.objectContaining({ redirect: 'error' }));
  });

  it('knows an empty server from an unknown one', async () => {
    answers(FEED.replace('players_total 12', 'players_total 0'));
    await expect(feed.read()).resolves.toEqual({ online: 0, max: 150 });
  });

  it('tries again when a connection goes unanswered, and gives up after the third', async () => {
    answers(FEED);
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    fetchMock.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));
    await expect(feed.read()).resolves.toEqual({ online: 12, max: 150 });

    fetchMock.mockReset().mockRejectedValue(new TypeError('fetch failed'));
    await expect(feed.read()).rejects.toThrow('fetch failed');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['a refusal', '', 404, 'HTTP 404'],
    ['the page of something else on that port', '<h1>Hello</h1>', 200, 'no holdfast_server'],
    ['a feed without the limit', 'holdfast_server_players_total 3\n', 200, 'max_players'],
    ['a number that is none', FEED.replace('_total 12', '_total NaN'), 200, 'players_total'],
    ['far more than the feed would be', FEED + '#'.repeat(300_000), 200, 'too long'],
  ])('does not make a number out of %s', async (_what, body, status, reason) => {
    answers(body, status);
    await expect(feed.read()).rejects.toThrow(reason);
  });

  it('is not set up without an address', () => {
    expect(new HoldfastPlayerFeed('').configured).toBe(false);
    expect(feed.configured).toBe(true);
  });
});
