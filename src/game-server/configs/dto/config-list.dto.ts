import { ApiProperty } from '@nestjs/swagger';

/**
 * The worst thing about it. `cut_off`: a put left only the beginning of a file on the server.
 * `broken`: it is not whole, as after an upload that stopped too early. A round has no start or
 * no end, no round is left, or there is nothing in a file that it reads. `missing_file`: a shared
 * file is not there.
 */
export const CONFIG_HEALTHS = ['ok', 'cut_off', 'broken', 'missing_file', 'unknown'] as const;
export type ConfigHealth = (typeof CONFIG_HEALTHS)[number];

export class ConfigDraftDto {
  @ApiProperty() change: number;
  @ApiProperty() savedAt: string;
  @ApiProperty({ nullable: true, type: String }) savedBy: string | null;
}

export class WorkingConfigDto {
  @ApiProperty() change: number;
  @ApiProperty() at: string;
  @ApiProperty({ description: 'The server has exactly that version now' }) isLive: boolean;
}

export class ConfigSummaryDto {
  @ApiProperty() id: string;
  @ApiProperty({ description: 'Made from the file name until somebody gives it another one' })
  title: string;
  @ApiProperty({ example: 'config-main.txt' }) file: string;
  @ApiProperty() archived: boolean;
  @ApiProperty() onServer: boolean;
  @ApiProperty({ enum: CONFIG_HEALTHS }) health: ConfigHealth;
  @ApiProperty({ type: [String], description: 'Shared files it reads that are not on the server' })
  missingFiles: string[];

  @ApiProperty({ nullable: true, type: String, description: 'When the text on the server is from' })
  changedAt: string | null;
  @ApiProperty({ nullable: true, type: String }) changedBy: string | null;
  @ApiProperty() changedOutside: boolean;
  @ApiProperty({
    description: 'No earlier text is known, so nobody can say since when the server has this one',
  })
  firstSeen: boolean;

  @ApiProperty({ nullable: true, type: ConfigDraftDto }) draft: ConfigDraftDto | null;
  @ApiProperty({
    nullable: true,
    type: WorkingConfigDto,
    description: 'The version somebody marked as working',
  })
  works: WorkingConfigDto | null;
}

/** A put or a start change that is running, or that nobody knows the end of yet. */
export class OpenChangeDto {
  @ApiProperty() id: number;
  @ApiProperty({ enum: ['put', 'start'] }) kind: 'put' | 'start';
  @ApiProperty() configId: string;
  @ApiProperty() title: string;
  @ApiProperty({ nullable: true, type: String }) by: string | null;
  @ApiProperty() since: string;
}

export class ConfigListStartDto {
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The file the server starts with. Null when the panel does not show it.',
  })
  file: string | null;
  @ApiProperty({ nullable: true, type: String }) configId: string | null;
  @ApiProperty({ description: 'False when the panel does not let the dashboard change it' })
  editable: boolean;
}

export class ConfigListDto {
  @ApiProperty({
    type: [ConfigSummaryDto],
    description: 'Archived ones too. The one the server starts with comes first, then by title.',
  })
  configs: ConfigSummaryDto[];
  @ApiProperty({ type: ConfigListStartDto }) start: ConfigListStartDto;
  @ApiProperty({ description: 'False when this deployment only reads the server' })
  canWrite: boolean;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'When all files were last compared with the server',
  })
  seenAt: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Why the last look failed, worded for the reader',
  })
  serverProblem: string | null;
  @ApiProperty({ nullable: true, type: OpenChangeDto }) busy: OpenChangeDto | null;
  @ApiProperty({
    description:
      'Another one whenever something in here changed. The status of the server has the newest',
  })
  revision: string;
}
