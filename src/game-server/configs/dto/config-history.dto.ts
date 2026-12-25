import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { GameConfigChangeKind, GameConfigChangeOutcome } from '../../../common/enums';
import { ConfigRefDto } from './config-detail.dto';

/** Query for GET /api/game-server/configs/:id/history. */
export class ConfigHistoryQueryDto {
  @ApiPropertyOptional({ description: 'The last change already shown. Older ones come back.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  before?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 30;
}

export class ConfigStartChangeDto {
  @ApiProperty({ nullable: true, type: String }) from: string | null;
  @ApiProperty() to: string;
}

export class ConfigChangeDto {
  @ApiProperty() id: number;
  @ApiProperty({ enum: GameConfigChangeKind }) kind: GameConfigChangeKind;
  @ApiProperty() at: string;
  @ApiProperty({ nullable: true, type: String }) by: string | null;
  @ApiProperty({ type: [String] }) files: string[];
  @ApiProperty({
    type: [String],
    description: 'Those of `files` that the server got. All of them when the outcome is `done`',
  })
  arrived: string[];
  @ApiProperty({
    enum: GameConfigChangeOutcome,
    nullable: true,
    description: 'Null while nobody knows how it ended',
  })
  outcome: GameConfigChangeOutcome | null;
  @ApiProperty() isLive: boolean;
  @ApiProperty() isWorking: boolean;
  @ApiProperty() isOpenDraft: boolean;
  @ApiProperty({
    nullable: true,
    type: Number,
    description:
      'For a put: the draft or the earlier state it came from. For a draft: the draft or ' +
      'version it was made from. Null for the first draft of a new copy.',
  })
  source: number | null;
  @ApiProperty({
    enum: ['draft', 'earlier'],
    nullable: true,
    description: 'For a put. earlier: somebody went back',
  })
  sourceKind: 'draft' | 'earlier' | null;
  @ApiProperty({
    nullable: true,
    type: ConfigRefDto,
    description: 'The other config it was done through, when both read the same file',
  })
  through: ConfigRefDto | null;
  @ApiProperty({ nullable: true, type: ConfigStartChangeDto }) start: ConfigStartChangeDto | null;
}

export class ConfigHistoryDto {
  @ApiProperty({ type: [ConfigChangeDto], description: 'Newest first' })
  changes: ConfigChangeDto[];
  @ApiProperty() more: boolean;
}
