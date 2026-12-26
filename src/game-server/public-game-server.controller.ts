import { Controller, Get, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { PublicGameServerDto } from './dto/public-game-server.dto';
import { PlayersService } from './players/players.service';

/**
 * The game server as every visitor of the site sees it. A controller of its own for the
 * reasons in PublicMembersController: this one can't reach the panel, the address or
 * the configs, so there is nothing here that could be shown by mistake.
 */
@ApiTags('game-server')
@Controller('public/game-server')
export class PublicGameServerController {
  constructor(private readonly players: PlayersService) {}

  @Get()
  @Public()
  // Every open landing page asks twice a minute, and until `TRUST_CF_CONNECTING_IP` is
  // switched on all visitors count as ONE client. The answer comes from memory.
  @Throttle({ default: { limit: 1_200, ttl: 60_000 } })
  @ApiOperation({ summary: 'How many players are on the game server' })
  @ApiOkResponse({ type: PublicGameServerDto })
  async show(@Res({ passthrough: true }) res: Response): Promise<PublicGameServerDto> {
    const players = await this.players.current();
    res.setHeader('Cache-Control', 'public, max-age=10');
    res.setHeader('Vary', 'Accept-Encoding');
    return { players };
  }
}
