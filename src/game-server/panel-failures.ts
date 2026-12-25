import { ConflictException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { GameServerCondition } from '../common/enums';
import { GamePanelError } from './panel/game-panel';

export const NOT_CONFIGURED = 'Game server controls have not been set up on this deployment.';

/** Finishes the sentence "The server is …". */
export const CONDITION_PHRASE: Record<GameServerCondition, string> = {
  [GameServerCondition.Ready]: 'ready',
  [GameServerCondition.Installing]: 'being installed',
  [GameServerCondition.InstallFailed]: 'not installed, because its last installation failed',
  [GameServerCondition.ReinstallFailed]: 'recovering from a failed reinstall',
  [GameServerCondition.Suspended]: 'suspended by its host',
  [GameServerCondition.Maintenance]: 'on a machine that is under maintenance',
  [GameServerCondition.Transferring]: 'being moved to another machine',
  [GameServerCondition.RestoringBackup]: 'being restored from a backup',
};

/**
 * ⚠️ Never pass the panel's own status through. Its 401 is about OUR key, but the
 * SPA reads any 401 as the user's session ending and signs them out. And
 * Cloudflare replaces an origin's 502 and 504 with a page of its own, so the
 * message would be lost on the way to the person it is for. 503 arrives intact.
 */
export function toHttpException({ failure, message }: GamePanelError): HttpException {
  return failure === 'busy'
    ? new ConflictException(message)
    : new ServiceUnavailableException(message);
}

/** For the log: the message plus the technical cause, which never holds the key. */
export function describe({ failure, message, cause }: GamePanelError): string {
  const reason = cause instanceof Error ? reasonOf(cause) : cause;
  return `Game panel ${failure}: ${message}${typeof reason === 'string' ? ` (${reason})` : ''}`;
}

/** All `fetch` ever says is "fetch failed". Why is in the code of the error beneath. */
function reasonOf({ message, cause }: Error): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code ? `${message}: ${code}` : message;
}
