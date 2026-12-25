import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, ValidateIf } from 'class-validator';
import { IsShortId } from '../../../common/ids/short-id';
import { AsSent } from './as-sent';

/** Body for PUT /api/game-server/configs/start. */
export class SetStartConfigDto {
  @ApiProperty()
  @AsSent()
  @IsShortId()
  configId: string;

  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The file the page showed as the one the server starts with',
  })
  @ValidateIf((_, value) => value !== null)
  @AsSent()
  @IsString()
  @MaxLength(200)
  insteadOf: string | null;
}

export const START_WAITING = ['nothing', 'config', 'files', 'unknown'] as const;
export type StartWaiting = (typeof START_WAITING)[number];

/** The `config` part of GET /api/game-server, for everyone who can restart the server. */
export class GameServerConfigDto {
  @ApiProperty({ nullable: true, type: String, description: 'The file the next start reads' })
  starts: string | null;
  @ApiProperty({ nullable: true, type: String }) startsTitle: string | null;
  @ApiProperty({
    enum: START_WAITING,
    description:
      'What a restart brings in that the server did not start with: another config, or new files',
  })
  waiting: StartWaiting;
  @ApiProperty({
    type: [String],
    description:
      'Files that are incomplete on the server. Also one in which a round has no start or no end, ' +
      'one with nothing in it, and the config itself when no round is left',
  })
  incomplete: string[];
  @ApiProperty({
    type: [String],
    description:
      'Files that the start config needs and that are not on the server, itself included',
  })
  missing: string[];
  @ApiProperty({
    type: [String],
    description:
      'When the newest version of the start config arrived only in part, its files that did arrive',
  })
  inPart: string[];
  @ApiProperty({
    description:
      'Another one whenever something changed that the list of configs shows. Only there to be ' +
      'compared with the one in the list',
  })
  revision: string;
}
