import { ApiProperty } from '@nestjs/swagger';
import { PlayersOnline } from '../players/player-feed';

export class PlayersOnlineDto implements PlayersOnline {
  @ApiProperty({ description: 'Everybody connected: playing, loading or waiting in the queue' })
  online: number;
  @ApiProperty({ description: 'How many can play at the same time' }) max: number;
}
