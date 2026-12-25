import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { IsShortId } from '../../../common/ids/short-id';
import { AsSent } from './as-sent';

/** As wide as `game_config_files.path`. */
export const MAX_FILE_NAME = 160;
/** More than any config imports; keeps one request from asking for endless work. */
export const MAX_FILES = 100;

const TITLE = { message: 'Give the config a name of 1 to 80 characters.' };

function Trimmed(): PropertyDecorator {
  return Transform(({ obj, key }: { obj: Record<string, unknown>; key: string }) => {
    const sent = obj[key];
    return typeof sent === 'string' ? sent.trim() : sent;
  });
}

/** Body for POST /api/game-server/configs. */
export class CreateConfigDto {
  @ApiProperty({ minLength: 1, maxLength: 80 })
  @Trimmed()
  @IsString(TITLE)
  @Length(1, 80, TITLE)
  title: string;

  @ApiProperty({ example: 'config-friday-night.txt', maxLength: 60 })
  @AsSent()
  @MaxLength(60, { message: 'The file name can have at most 60 characters.' })
  @Matches(/^config-[a-z0-9]+(-[a-z0-9]+)*\.txt$/, {
    message:
      'The file name has to look like config-friday-night.txt, with small letters, numbers and dashes.',
  })
  file: string;

  @ApiProperty({ description: 'The config to start from' })
  @AsSent()
  @IsShortId()
  copyOf: string;
}

export class CreatedConfigDto {
  @ApiProperty() id: string;
}

/** Body for PATCH /api/game-server/configs/:id. What is left out stays as it is. */
export class UpdateConfigDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 80 })
  @ValidateIf((_, value) => value !== undefined)
  @Trimmed()
  @IsString(TITLE)
  @Length(1, 80, TITLE)
  title?: string;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @AsSent()
  @IsBoolean()
  archived?: boolean;

  @ApiPropertyOptional({
    nullable: true,
    type: Number,
    description: 'The change after which the config is known to work. Null takes the mark away.',
  })
  @IsOptional()
  @AsSent()
  @IsInt()
  @Min(1)
  works?: number | null;
}

export class DraftFileDto {
  @ApiProperty({ maxLength: MAX_FILE_NAME })
  @AsSent()
  @IsString()
  @MaxLength(MAX_FILE_NAME)
  name: string;

  @ApiProperty({ description: 'The whole text, with the marks it came with' })
  @AsSent()
  @IsString()
  content: string;

  @ApiProperty({
    nullable: true,
    type: Number,
    description:
      "The change that the page's text was made from, as `change` said it. After a put from the " +
      'same page it is that put, for a file that arrived. Null when the page had no text of it.',
  })
  @ValidateIf((_, value) => value !== null)
  @AsSent()
  @IsInt()
  @Min(1)
  from: number | null;
}

/** Body for PUT /api/game-server/configs/:id/draft. */
export class SaveDraftDto {
  @ApiProperty({
    nullable: true,
    type: Number,
    description:
      'The draft whose text the page was made from, also when it is not open anymore. ' +
      'Null when there was none.',
  })
  @ValidateIf((_, value) => value !== null)
  @AsSent()
  @IsInt()
  @Min(1)
  basedOn: number | null;

  @ApiPropertyOptional({
    description:
      "The change whose text the page showed when there was no draft. Without it, the server's newest one counts.",
  })
  @IsOptional()
  @AsSent()
  @IsInt()
  @Min(1)
  startedFrom?: number;

  @ApiPropertyOptional({
    nullable: true,
    type: Number,
    description:
      'The open draft that this one takes the place of. Without it: `basedOn`. ' +
      'Null when none is open anymore.',
  })
  @IsOptional()
  @AsSent()
  @IsInt()
  @Min(1)
  replace?: number | null;

  @ApiProperty({
    type: [DraftFileDto],
    description:
      'The main file, the shared files that the draft in `basedOn` holds, and any other one ' +
      'whose text was changed. A file that is left out stays as the server has it.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_FILES)
  @ArrayUnique((file: DraftFileDto | null) => file?.name, {
    message: 'The same file was sent twice.',
  })
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => DraftFileDto)
  files: DraftFileDto[];
}

export class SavedDraftDto {
  @ApiProperty() change: number;
  @ApiProperty() savedAt: string;
  @ApiProperty() savedBy: string;
}

/** Query for DELETE /api/game-server/configs/:id/draft. */
export class DeleteDraftQueryDto {
  @ApiProperty({ description: 'The draft the officer was looking at' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  change: number;
}
