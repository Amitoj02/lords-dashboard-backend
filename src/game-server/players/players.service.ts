import { Injectable, Logger } from '@nestjs/common';
import { PlayerFeed, PlayersOnline } from './player-feed';

/** However many people look at the site, the game is asked no more often than this. */
const ASK_EVERY_MS = 10_000;
/** How long a number still counts as "now" when the server has stopped answering. */
const KEEP_MS = 60_000;

/** Who is on the game server, for everybody who wants to know, from one request to the game. */
@Injectable()
export class PlayersService {
  private readonly logger = new Logger(PlayersService.name);
  private last: { players: PlayersOnline; at: number } | null = null;
  private asking: Promise<void> | null = null;
  private askedAt = 0;
  /** So that an outage is one line in the log, and not one every ten seconds. */
  private isSilent = false;

  constructor(private readonly feed: PlayerFeed) {}

  /** Null when nobody knows: the server is off, does not answer, or publishes no numbers. */
  async current(): Promise<PlayersOnline | null> {
    await this.refresh();
    return this.known();
  }

  /**
   * What was heard last, for a caller that must not wait for a silent server. The
   * answer to this question is there the next time somebody asks.
   */
  latest(): PlayersOnline | null {
    void this.refresh();
    return this.known();
  }

  private known(): PlayersOnline | null {
    return this.last && Date.now() - this.last.at < KEEP_MS ? this.last.players : null;
  }

  /** Never rejects. */
  private refresh(): Promise<void> {
    if (!this.feed.configured || Date.now() - this.askedAt < ASK_EVERY_MS) return Promise.resolve();
    this.asking ??= this.ask().finally(() => {
      this.askedAt = Date.now();
      this.asking = null;
    });
    return this.asking;
  }

  private async ask(): Promise<void> {
    try {
      this.last = { players: await this.feed.read(), at: Date.now() };
      this.isSilent = false;
    } catch (error) {
      if (!this.isSilent)
        this.logger.warn(`The number of players is not known: ${reasonOf(error)}`);
      this.isSilent = true;
    }
  }
}

/** All `fetch` ever says is "fetch failed". Why is in the code of the error beneath. */
function reasonOf(error: unknown): string {
  const { message, cause } = error as Error;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code ? `${message}: ${code}` : message;
}
