/** How full the game server is right now. */
export interface PlayersOnline {
  /** Everybody who is connected: playing, loading or waiting in the queue. */
  online: number;
  /** How many can play at the same time. */
  max: number;
}

/**
 * Where the number of players comes from. Not the hosting panel, which only knows
 * the machine. Like GamePanel, this hides whether a real server is on the other end.
 */
export abstract class PlayerFeed {
  /** False when the deployment has no address for it. {@link read} may not be called then. */
  abstract readonly configured: boolean;

  /** Rejects when the server gives no usable answer, which is also what being off looks like. */
  abstract read(): Promise<PlayersOnline>;
}
