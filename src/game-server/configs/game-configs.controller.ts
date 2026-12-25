import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../auth/types/authenticated-user.interface';
import { RequireCapability } from '../../authz/decorators/require-capability.decorator';
import { Capability } from '../../common/enums';
import { ParseShortIdPipe } from '../../common/ids/parse-short-id.pipe';
import { GameServerOwnerGuard } from '../game-server-owner.guard';
import { ConfigDetailDto, ConfigDetailQueryDto } from './dto/config-detail.dto';
import {
  CreateConfigDto,
  CreatedConfigDto,
  DeleteDraftQueryDto,
  SaveDraftDto,
  SavedDraftDto,
  UpdateConfigDto,
} from './dto/config-edit.dto';
import { ConfigHistoryDto, ConfigHistoryQueryDto } from './dto/config-history.dto';
import { ConfigListDto, ConfigSummaryDto } from './dto/config-list.dto';
import { PreviewPutDto, PutConfigDto, PutPlanDto, PutResultDto } from './dto/config-put.dto';
import {
  DownloadConfigFileDto,
  DownloadedConfigFileDto,
  RevealedSecretDto,
  RevealSecretDto,
} from './dto/config-secrets.dto';
import { SetStartConfigDto } from './dto/config-start.dto';
import { GameConfigsService } from './game-configs.service';

/** Per minute. Each of these sends the hosting panel several requests, one after another. */
const PANEL_RATE_LIMIT = { default: { limit: 20, ttl: 60_000 } };

/**
 * The game server's config files. Everything here is behind one capability, also
 * reading: a config holds the server's passwords, and its `rc` lines are commands
 * the server runs.
 *
 * Only `check`, `put` and `start` talk to the hosting panel.
 */
@ApiTags('game-server')
@ApiBearerAuth('access-token')
@UseGuards(GameServerOwnerGuard)
@RequireCapability(Capability.ConfigureGameServer)
@Controller('game-server/configs')
export class GameConfigsController {
  constructor(private readonly configs: GameConfigsService) {}

  @Get()
  @ApiOperation({ summary: 'All configs as last seen. Never asks the hosting panel' })
  @ApiOkResponse({ type: ConfigListDto })
  list(@CurrentUser() user: AuthenticatedUser): Promise<ConfigListDto> {
    return this.configs.list(user);
  }

  @Post('check')
  @HttpCode(HttpStatus.OK)
  @Throttle(PANEL_RATE_LIMIT)
  @ApiOperation({ summary: 'Compare all files with the server first, then answer like the list' })
  @ApiOkResponse({
    type: ConfigListDto,
    description: 'Also when the hosting panel is silent. `serverProblem` then says why.',
  })
  check(@CurrentUser() user: AuthenticatedUser): Promise<ConfigListDto> {
    return this.configs.check(user);
  }

  @Post()
  @ApiOperation({ summary: 'Start a new config as a draft, from a copy of another one' })
  @ApiCreatedResponse({ type: CreatedConfigDto })
  @ApiNotFoundResponse({ description: 'There is no config to copy with that id' })
  @ApiConflictResponse({ description: 'There is a file of that name already' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateConfigDto,
    @Req() req: Request,
  ): Promise<CreatedConfigDto> {
    return this.configs.create(user, dto, req.ip ?? null);
  }

  @Put('start')
  @ApiOperation({ summary: 'Choose the config that the server reads at its next start' })
  @ApiOkResponse({ type: ConfigListDto })
  @ApiConflictResponse({
    description:
      'Another change is running (`busy`), the server is about to start (`server_changing`), it ' +
      'starts with another config by now (`start_changed`), or the config is in the archive',
  })
  @ApiUnprocessableEntityResponse({
    description: '`not_ready`: one of its files is missing, incomplete or broken on the server',
  })
  @ApiServiceUnavailableResponse({
    description: 'The hosting panel is not answering, or it refused the change',
  })
  setStart(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SetStartConfigDto,
    @Req() req: Request,
  ): Promise<ConfigListDto> {
    return this.configs.setStart(user, dto, req.ip ?? null);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One config with the text of its files, passwords as marks' })
  @ApiOkResponse({
    type: ConfigDetailDto,
    description:
      'Also for a change from before the config was there. Its main file is then `missing`.',
  })
  @ApiNotFoundResponse({ description: 'No such config or change, or the draft of another config' })
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Query() query: ConfigDetailQueryDto,
  ): Promise<ConfigDetailDto> {
    return this.configs.detail(user, id, query.change);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Rename or archive a config, or mark the version that works' })
  @ApiOkResponse({ type: ConfigSummaryDto })
  @ApiConflictResponse({
    description:
      'The server starts with it, is being switched to it (`busy`), or never had that version',
  })
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Body() dto: UpdateConfigDto,
    @Req() req: Request,
  ): Promise<ConfigSummaryDto> {
    return this.configs.update(user, id, dto, req.ip ?? null);
  }

  @Put(':id/draft')
  @ApiOperation({ summary: 'Save a draft. The game server is not affected' })
  @ApiOkResponse({ type: SavedDraftDto })
  @ApiBadRequestResponse({
    description:
      'A file that is not part of this config, a mark where it may not stand, or more than 200 ' +
      'lines with a password or webhook',
  })
  @ApiConflictResponse({
    description:
      '`newer_draft`: somebody saved another one. `details` has `change`, `savedAt` and ' +
      '`savedBy`, or nothing when the draft was deleted or put on the server',
  })
  @ApiPayloadTooLargeResponse({ description: 'More than 1 MB' })
  saveDraft(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Body() dto: SaveDraftDto,
    @Req() req: Request,
  ): Promise<SavedDraftDto> {
    return this.configs.saveDraft(user, id, dto, req.ip ?? null);
  }

  @Delete(':id/draft')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Close the open draft. Its text stays in the history' })
  @ApiNoContentResponse({ description: 'The draft was closed.' })
  @ApiConflictResponse({
    description:
      '`newer_draft`: another draft is open by now, or none. `busy`: it is being put on the server',
  })
  deleteDraft(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Query() query: DeleteDraftQueryDto,
    @Req() req: Request,
  ): Promise<void> {
    return this.configs.deleteDraft(user, id, query.change, req.ip ?? null);
  }

  @Post(':id/put/preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'What a put would do. Never asks the hosting panel' })
  @ApiOkResponse({ type: PutPlanDto })
  @ApiNotFoundResponse({ description: 'No such config, or no such version of it' })
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Body() dto: PreviewPutDto,
  ): Promise<PutPlanDto> {
    return this.configs.preview(user, id, dto);
  }

  @Post(':id/put')
  @HttpCode(HttpStatus.OK)
  @Throttle(PANEL_RATE_LIMIT)
  @ApiOperation({
    summary: 'Write a stored version to the server and read it back. Can take 100 seconds',
  })
  @ApiOkResponse({ type: PutResultDto, description: 'Only `done` means that every file arrived.' })
  @ApiForbiddenResponse({
    description:
      'Requires capability: configure_game_server. `read_only`: this deployment may only read',
  })
  @ApiConflictResponse({
    description:
      '`busy`, `server_changing`, `changed_on_server` (`details.files`), `choose_secrets` ' +
      '(`details.names`), or `newer_draft` when that draft is gone. Nothing was written',
  })
  @ApiUnprocessableEntityResponse({ description: '`not_ready`: see `details.problems`' })
  @ApiServiceUnavailableResponse({
    description: 'The hosting panel is not answering, or it refused. Nothing was written',
  })
  put(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Body() dto: PutConfigDto,
    @Req() req: Request,
  ): Promise<PutResultDto> {
    return this.configs.put(user, id, dto, req.ip ?? null);
  }

  @Get(':id/history')
  @ApiOperation({ summary: 'Everything that happened to a config, newest first' })
  @ApiOkResponse({ type: ConfigHistoryDto })
  history(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Query() query: ConfigHistoryQueryDto,
  ): Promise<ConfigHistoryDto> {
    return this.configs.history(user, id, query);
  }

  @Post(':id/reveal')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'The value behind one mark. Goes into the audit log' })
  @ApiOkResponse({ type: RevealedSecretDto })
  @ApiNotFoundResponse({ description: 'No stored text has a value for this mark' })
  reveal(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Body() dto: RevealSecretDto,
    @Req() req: Request,
  ): Promise<RevealedSecretDto> {
    return this.configs.reveal(user, id, dto.mark, req.ip ?? null);
  }

  @Post(':id/download')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'One file with its passwords. Goes into the audit log' })
  @ApiOkResponse({ type: DownloadedConfigFileDto })
  @ApiNotFoundResponse({ description: 'That version had no such file' })
  download(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseShortIdPipe) id: string,
    @Body() dto: DownloadConfigFileDto,
    @Req() req: Request,
  ): Promise<DownloadedConfigFileDto> {
    return this.configs.download(user, id, dto, req.ip ?? null);
  }
}
