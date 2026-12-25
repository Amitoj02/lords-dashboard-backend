import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthenticatedUser } from '../auth/types/authenticated-user.interface';
import { RequireAnyCapability } from '../authz/decorators/require-any-capability.decorator';
import { RequireCapability } from '../authz/decorators/require-capability.decorator';
import { Capability } from '../common/enums';
import { GameServerStatusDto } from './dto/game-server-status.dto';
import { PowerSignalDto } from './dto/power-signal.dto';
import { GameServerOwnerGuard } from './game-server-owner.guard';
import { GameServerService } from './game-server.service';

/**
 * Status requests per minute, per tracked client.
 *
 * The page polls this up to once a second, and until `TRUST_CF_CONNECTING_IP` is
 * switched on every visitor to the site counts as ONE client (see
 * CfAwareThrottlerGuard). At the default of 120 a second person opening the page
 * would lock both out. This leaves room for twenty at full speed, and costs
 * little: the answer comes from memory and all of them share one connection.
 */
const STATUS_RATE_LIMIT = 1_200;

/**
 * The Holdfast server's controls. Three capabilities, one per kind of power:
 * operating it, reinstalling it, and (once the config editor lands) configuring
 * it. Holding any one is enough to SEE the server, because every one of those
 * jobs starts with looking at it.
 */
@ApiTags('game-server')
@ApiBearerAuth('access-token')
@UseGuards(GameServerOwnerGuard)
@Controller('game-server')
export class GameServerController {
  constructor(private readonly gameServer: GameServerService) {}

  @Get()
  @Throttle({ default: { limit: STATUS_RATE_LIMIT, ttl: 60_000 } })
  @RequireAnyCapability(
    Capability.ControlGameServer,
    Capability.ReinstallGameServer,
    Capability.ConfigureGameServer,
  )
  @ApiOperation({ summary: 'Live state, usage and the controls available right now' })
  @ApiOkResponse({ type: GameServerStatusDto })
  getStatus(): Promise<GameServerStatusDto> {
    return this.gameServer.getStatus();
  }

  @Post('power')
  @HttpCode(HttpStatus.OK)
  @RequireCapability(Capability.ControlGameServer)
  @ApiOperation({ summary: 'Start, stop, restart, or (while it is stopping) kill the server' })
  @ApiOkResponse({ type: GameServerStatusDto })
  @ApiConflictResponse({ description: 'The server cannot take that signal in its current state' })
  @ApiServiceUnavailableResponse({
    description: 'The hosting panel is not set up or not answering',
  })
  sendPowerSignal(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: PowerSignalDto,
    @Req() req: Request,
  ): Promise<GameServerStatusDto> {
    return this.gameServer.sendPowerSignal(user, dto.signal, req.ip ?? null);
  }

  @Post('reinstall')
  @HttpCode(HttpStatus.OK)
  @RequireCapability(Capability.ReinstallGameServer)
  @ApiOperation({
    summary: 'Stop the server and re-run its installer. May delete or modify its files',
  })
  @ApiOkResponse({ type: GameServerStatusDto })
  @ApiConflictResponse({ description: 'The server is not accepting commands' })
  @ApiServiceUnavailableResponse({
    description: 'The hosting panel is not set up or not answering',
  })
  reinstall(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<GameServerStatusDto> {
    return this.gameServer.reinstall(user, req.ip ?? null);
  }
}
