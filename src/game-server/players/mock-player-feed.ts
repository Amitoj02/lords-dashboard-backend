import { GameServerState } from '../../common/enums';
import { GamePanel } from '../panel/game-panel';
import { PlayerFeed, PlayersOnline } from './player-feed';

/** Performs NO network I/O. The simulated server has players for as long as it runs. */
export class MockPlayerFeed extends PlayerFeed {
  readonly configured = true;

  constructor(private readonly panel: GamePanel) {
    super();
  }

  async read(): Promise<PlayersOnline> {
    const { reading } = await this.panel.snapshot();
    if (reading?.state !== GameServerState.Running) throw new Error('the server is not running');
    return { online: 23, max: 150 };
  }
}
