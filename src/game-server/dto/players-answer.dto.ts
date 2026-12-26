import { ApiProperty } from '@nestjs/swagger';
import { PlayersOnlineDto } from './players-online.dto';

/** What anybody who is signed in may know about the game server. */
export class PlayersAnswerDto {
  @ApiProperty({
    nullable: true,
    type: PlayersOnlineDto,
    description: 'Null when it is not known, which includes a server that is off',
  })
  players: PlayersOnlineDto | null;
}
