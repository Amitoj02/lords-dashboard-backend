import { ApiProperty } from '@nestjs/swagger';
import { PlayersOnlineDto } from './players-online.dto';

/** What anybody may know about the game server. */
export class PublicGameServerDto {
  @ApiProperty({
    nullable: true,
    type: PlayersOnlineDto,
    description: 'Null when it is not known, which includes a server that is off',
  })
  players: PlayersOnlineDto | null;
}
