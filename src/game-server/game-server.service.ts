import { ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUser } from '../auth/types/authenticated-user.interface';
import { GameServerAvailability, GameServerPowerSignal } from '../common/enums';
import { ConfigLiveService } from './configs/config-live.service';
import {
  acceptsCommands,
  availableSignals,
  GameServerStatusDto,
} from './dto/game-server-status.dto';
import { CONDITION_PHRASE, describe, NOT_CONFIGURED, toHttpException } from './panel-failures';
import { GamePanel, GamePanelError, GamePanelFailure, PanelSnapshot } from './panel/game-panel';
import { PlayersService } from './players/players.service';

/**
 * How long an action waits to see its effect before answering. The real server
 * reacts to every signal in well under a second; past this the caller gets the
 * status as it stands and the page's own polling catches the change.
 */
const SETTLE_MS = 2_000;

const SIGNAL_PARTICIPLE: Record<GameServerPowerSignal, string> = {
  [GameServerPowerSignal.Start]: 'started',
  [GameServerPowerSignal.Stop]: 'stopped',
  [GameServerPowerSignal.Restart]: 'restarted',
  [GameServerPowerSignal.Kill]: 'forcibly stopped',
};

/** The signals after which the server reads its configs again. */
const READS_CONFIGS = new Set([GameServerPowerSignal.Start, GameServerPowerSignal.Restart]);

/**
 * The regiment's Holdfast server, as staff operate it from the dashboard
 * (T-0311). Knows the rules and keeps the ledger; {@link GamePanel} knows how to
 * reach the machine.
 */
@Injectable()
export class GameServerService {
  private readonly logger = new Logger(GameServerService.name);
  /** The failure already logged, so an outage is one line and not one per poll. */
  private loggedFailure: GamePanelFailure | null = null;

  constructor(
    private readonly panel: GamePanel,
    private readonly audit: AuditService,
    private readonly configs: ConfigLiveService,
    private readonly players: PlayersService,
  ) {}

  /**
   * Never fails for a reason to do with the panel. This is polled, and "we cannot
   * see the server" is an answer the page has to draw, not an error.
   */
  async getStatus(): Promise<GameServerStatusDto> {
    if (!this.panel.configured) {
      return GameServerStatusDto.unseen(GameServerAvailability.NotConfigured, NOT_CONFIGURED, null);
    }
    try {
      const snapshot = await this.panel.snapshot();
      this.loggedFailure = null;
      const uptimeMs = snapshot.reading?.uptimeMs ?? null;
      const startedAt = uptimeMs === null ? null : new Date(Date.now() - uptimeMs);
      const config = await this.configs.statusPart(startedAt);
      return GameServerStatusDto.from(snapshot, config, this.players.latest());
    } catch (error) {
      if (!(error instanceof GamePanelError)) throw error;
      if (this.loggedFailure !== error.failure) this.logger.warn(describe(error));
      this.loggedFailure = error.failure;
      const config = await this.configs.statusPart(null);
      return GameServerStatusDto.unseen(GameServerAvailability.Unavailable, error.message, config);
    }
  }

  async sendPowerSignal(
    user: AuthenticatedUser,
    signal: GameServerPowerSignal,
    ip: string | null,
  ): Promise<GameServerStatusDto> {
    const before = await this.ask(() => this.panel.snapshot());
    if (!availableSignals(before).includes(signal)) {
      throw new ConflictException(refusal(before, SIGNAL_PARTICIPLE[signal]));
    }
    const send = async () => {
      await this.ask(() => this.panel.sendPowerSignal(signal));

      const state = before.reading?.state ?? null;
      const detail = `Sent "${signal}" while the server was ${state}.`;
      await this.record(user, ip, before, signal, detail);
      await this.panel.waitForStateChange(state, SETTLE_MS);
    };
    // Whatever is being done to its files, stopping the server always works.
    await (READS_CONFIGS.has(signal) ? this.configs.whileNobodyWrites(send) : send());
    return this.getStatus();
  }

  async reinstall(user: AuthenticatedUser, ip: string | null): Promise<GameServerStatusDto> {
    const before = await this.ask(() => this.panel.snapshot());
    if (!acceptsCommands(before)) throw new ConflictException(refusal(before, 'reinstalled'));
    const isSaved = await this.configs.saveBeforeReinstall();
    await this.configs.whileNobodyWrites(() => this.ask(() => this.panel.reinstall()));

    const state = before.reading?.state ?? 'in an unknown state';
    const started = `Started the installer while the server was ${state}.`;
    const detail = isSaved ? started : `${started} Its config files could not be saved first.`;
    await this.record(user, ip, before, 'reinstall', detail);
    return this.getStatus();
  }

  private record(
    user: AuthenticatedUser,
    ip: string | null,
    { details }: PanelSnapshot,
    action: string,
    detail: string,
  ): Promise<void> {
    return this.audit.record({
      regimentId: user.regimentId,
      action: `game_server.${action}`,
      actor: AuditService.actorFromUser(user, ip),
      target: { type: 'game_server', label: details.name },
      detail,
    });
  }

  /** Run something the caller is waiting on, turning a panel failure into a response. */
  private async ask<T>(work: () => Promise<T>): Promise<T> {
    if (!this.panel.configured) throw new ServiceUnavailableException(NOT_CONFIGURED);
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof GamePanelError)) throw error;
      this.logger.warn(describe(error));
      throw toHttpException(error);
    }
  }
}

function refusal(snapshot: PanelSnapshot, participle: string): string {
  const { details, reading } = snapshot;
  if (!acceptsCommands(snapshot)) {
    return `The server is ${CONDITION_PHRASE[details.condition]} and cannot be ${participle} right now.`;
  }
  if (!reading) return "The server's state is not known yet. Try again in a moment.";
  return `The server is ${reading.state}, so it cannot be ${participle} right now.`;
}
