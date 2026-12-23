import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUser } from '../auth/types/authenticated-user.interface';
import {
  GameServerAvailability,
  GameServerCondition,
  GameServerPowerSignal,
} from '../common/enums';
import {
  acceptsCommands,
  availableSignals,
  GameServerStatusDto,
} from './dto/game-server-status.dto';
import { GamePanel, GamePanelError, GamePanelFailure, PanelSnapshot } from './panel/game-panel';

const NOT_CONFIGURED = 'Game server controls have not been set up on this deployment.';

/**
 * How long an action waits to see its effect before answering. The real server
 * reacts to every signal in well under a second; past this the caller gets the
 * status as it stands and the page's own polling catches the change.
 */
const SETTLE_MS = 2_000;

/** Finishes the sentence "The server is …". */
const CONDITION_PHRASE: Record<GameServerCondition, string> = {
  [GameServerCondition.Ready]: 'ready',
  [GameServerCondition.Installing]: 'being installed',
  [GameServerCondition.InstallFailed]: 'not installed, because its last installation failed',
  [GameServerCondition.ReinstallFailed]: 'recovering from a failed reinstall',
  [GameServerCondition.Suspended]: 'suspended by its host',
  [GameServerCondition.Maintenance]: 'on a machine that is under maintenance',
  [GameServerCondition.Transferring]: 'being moved to another machine',
  [GameServerCondition.RestoringBackup]: 'being restored from a backup',
};

const SIGNAL_PARTICIPLE: Record<GameServerPowerSignal, string> = {
  [GameServerPowerSignal.Start]: 'started',
  [GameServerPowerSignal.Stop]: 'stopped',
  [GameServerPowerSignal.Restart]: 'restarted',
  [GameServerPowerSignal.Kill]: 'forcibly stopped',
};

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
  ) {}

  /**
   * Never fails for a reason to do with the panel. This is polled, and "we cannot
   * see the server" is an answer the page has to draw, not an error.
   */
  async getStatus(): Promise<GameServerStatusDto> {
    if (!this.panel.configured) {
      return GameServerStatusDto.unseen(GameServerAvailability.NotConfigured, NOT_CONFIGURED);
    }
    try {
      const snapshot = await this.panel.snapshot();
      this.loggedFailure = null;
      return GameServerStatusDto.from(snapshot);
    } catch (error) {
      if (!(error instanceof GamePanelError)) throw error;
      if (this.loggedFailure !== error.failure) this.logger.warn(describe(error));
      this.loggedFailure = error.failure;
      return GameServerStatusDto.unseen(GameServerAvailability.Unavailable, error.message);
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
    await this.ask(() => this.panel.sendPowerSignal(signal));

    const state = before.reading?.state ?? null;
    await this.record(user, ip, before, signal, `Sent "${signal}" while the server was ${state}.`);
    await this.panel.waitForStateChange(state, SETTLE_MS);
    return this.getStatus();
  }

  async reinstall(user: AuthenticatedUser, ip: string | null): Promise<GameServerStatusDto> {
    const before = await this.ask(() => this.panel.snapshot());
    if (!acceptsCommands(before)) throw new ConflictException(refusal(before, 'reinstalled'));
    await this.ask(() => this.panel.reinstall());

    const state = before.reading?.state ?? 'in an unknown state';
    await this.record(
      user,
      ip,
      before,
      'reinstall',
      `Started the installer while the server was ${state}.`,
    );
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

/**
 * ⚠️ Never pass the panel's own status through. Its 401 is about OUR key, but the
 * SPA reads any 401 as the user's session ending and signs them out. And
 * Cloudflare replaces an origin's 502 and 504 with a page of its own, so the
 * message would be lost on the way to the person it is for. 503 arrives intact.
 */
function toHttpException(error: GamePanelError): HttpException {
  return error.failure === 'busy'
    ? new ConflictException(error.message)
    : new ServiceUnavailableException(error.message);
}

function refusal(snapshot: PanelSnapshot, participle: string): string {
  const { details, reading } = snapshot;
  if (!acceptsCommands(snapshot)) {
    return `The server is ${CONDITION_PHRASE[details.condition]} and cannot be ${participle} right now.`;
  }
  if (!reading) return "The server's state is not known yet. Try again in a moment.";
  return `The server is ${reading.state}, so it cannot be ${participle} right now.`;
}

/** For the log: the message plus the technical cause, which never holds the key. */
function describe({ failure, message, cause }: GamePanelError): string {
  const reason = cause instanceof Error ? reasonOf(cause) : cause;
  return `Game panel ${failure}: ${message}${typeof reason === 'string' ? ` (${reason})` : ''}`;
}

/** All `fetch` ever says is "fetch failed". Why is in the code of the error beneath. */
function reasonOf({ message, cause }: Error): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code ? `${message}: ${code}` : message;
}
