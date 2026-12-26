import { PlayerFeed, PlayersOnline } from './player-feed';

/** The feed answers within 0.1s, so this long means that the connection never opened. */
const ATTEMPT_TIMEOUT_MS = 2_000;
/**
 * From production, many new connections to the hosting panel go unanswered, while one made
 * straight afterwards usually works (see `reconnecting` in PterodactylGamePanel). The game
 * runs on another machine, where that has not been measured.
 */
const ATTEMPTS = 3;
/**
 * The feed is about 10 KB. Its port belongs to a host that rents ports out, so if it is
 * ever given up, whoever gets it next decides what is sent here.
 */
const LARGEST_ANSWER = 256 * 1024;

/**
 * The numbers the game itself publishes, in the text format of Prometheus. It does so
 * when the config it started with has a line `metrics_port_tcp <port>`.
 */
export class HoldfastPlayerFeed extends PlayerFeed {
  constructor(private readonly url: string) {
    super();
  }

  get configured(): boolean {
    return this.url !== '';
  }

  async read(): Promise<PlayersOnline> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.ask();
      } catch (error) {
        if (attempt === ATTEMPTS) throw error;
      }
    }
  }

  private async ask(): Promise<PlayersOnline> {
    const response = await fetch(this.url, {
      redirect: 'error',
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const feed = await textOf(response);
    return {
      online: figureIn(feed, 'holdfast_server_players_total'),
      max: figureIn(feed, 'holdfast_server_max_players'),
    };
  }
}

/** Not `text()`, which reads on for as long as something is sent. */
async function textOf(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString();
    size += value.length;
    if (size > LARGEST_ANSWER) {
      await reader.cancel();
      throw new Error('the answer is too long to be the feed');
    }
    chunks.push(value);
  }
}

function figureIn(feed: string, name: string): number {
  const value = new RegExp(`^${name} (\\d+)$`, 'm').exec(feed)?.[1];
  if (value === undefined) throw new Error(`no ${name} in the answer`);
  return Number(value);
}
