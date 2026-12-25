import { ApiExtraModels, ApiProperty, ApiPropertyOptional, getSchemaPath } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Min } from 'class-validator';
import { ConfigSummaryDto } from './config-list.dto';

export const CONFIG_STATES = ['live', 'draft', 'earlier'] as const;
export type ConfigState = (typeof CONFIG_STATES)[number];

/** Query for GET /api/game-server/configs/:id. */
export class ConfigDetailQueryDto {
  @ApiPropertyOptional({
    description:
      'The state after this change, or this draft. Without it: the open draft if there is one, ' +
      'else what is on the server.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  change?: number;
}

export class ConfigRefDto {
  @ApiProperty() id: string;
  @ApiProperty() title: string;
}

export class ConfigFileTextDto {
  @ApiProperty({ description: 'As written after `import`, or the name of the main file' })
  name: string;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The version on the server, for `expects`. Null when the file is not there.',
  })
  version: string | null;
  @ApiProperty({
    nullable: true,
    type: Number,
    description:
      'The change that the text comes from: the draft that holds the file, or the one that ' +
      'brought it to the server. Null when missing.',
  })
  change: number | null;
  @ApiProperty({
    nullable: true,
    type: Number,
    description:
      'For a file that the shown draft holds: the change with the text of the server that it was ' +
      'made from. Null for all others, and when the server had none.',
  })
  base: number | null;
  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'The text, with a mark in place of every password. Null when missing or unreadable.',
  })
  content: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'The same text with the marks of the passwords that a put would keep today, if somebody ' +
      'has replaced one since. Else null.',
  })
  today: string | null;
  @ApiProperty() missing: boolean;
  @ApiProperty({ description: 'False: not valid UTF-8, so it can only be downloaded or replaced' })
  readable: boolean;
}

@ApiExtraModels(ConfigRefDto)
export class ConfigDetailDto {
  @ApiProperty({ type: ConfigSummaryDto }) config: ConfigSummaryDto;
  @ApiProperty({ enum: CONFIG_STATES, description: 'What `files` is' }) shows: ConfigState;
  @ApiProperty({ nullable: true, type: Number }) change: number | null;
  @ApiProperty({ nullable: true, type: String }) at: string | null;
  @ApiProperty({ nullable: true, type: String }) by: string | null;
  @ApiProperty({
    type: [ConfigFileTextDto],
    description: 'The main file first, then every file it imports, in that order',
  })
  files: ConfigFileTextDto[];
  @ApiProperty({
    type: [ConfigFileTextDto],
    description: 'The same config as it is on the server now. Empty when it is not there.',
  })
  live: ConfigFileTextDto[];
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'array', items: { $ref: getSchemaPath(ConfigRefDto) } },
    description: 'For every shared file: the other configs that read it',
  })
  readBy: Record<string, ConfigRefDto[]>;
  @ApiProperty({
    type: [String],
    description:
      'The marks of the passwords that a put brings along, because somebody typed them into the ' +
      'shown draft. All others are those of the day of the put.',
  })
  typed: string[];
  @ApiProperty({
    description:
      'Putting the shown draft on the server would take back something that was changed there ' +
      'without the draft knowing',
  })
  outdated: boolean;
}
