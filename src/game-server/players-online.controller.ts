import { Controller, Get } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PlayersAnswerDto } from './dto/players-answer.dto';
import { PlayersService } from './players/players.service';

/**
 * How many players are on the game server, for everybody who is signed in and for no
 * guest (T-0316). It takes no capability, so it can't live in GameServerController, whose
 * routes are for staff. A controller of its own also can't reach the panel, the address or
 * the configs, so there is nothing here that could be shown by mistake.
 */
@ApiTags('game-server')
@ApiBearerAuth('access-token')
@Controller('game-server/players')
export class PlayersOnlineController {
  constructor(private readonly players: PlayersService) {}

  // Not cacheable, unlike the public reads: a shared cache would hand the answer to guests.
  @Get()
  // Every open landing page asks twice a minute, and until `TRUST_CF_CONNECTING_IP` is
  // switched on all visitors count as ONE client. The answer comes from memory.
  @Throttle({ default: { limit: 1_200, ttl: 60_000 } })
  @ApiOperation({ summary: 'How many players are on the game server' })
  @ApiOkResponse({ type: PlayersAnswerDto })
  @ApiUnauthorizedResponse({ description: 'Guests are not told' })
  async show(): Promise<PlayersAnswerDto> {
    return { players: await this.players.current() };
  }
}
