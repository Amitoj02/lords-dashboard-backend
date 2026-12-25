import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsString, Matches, MaxLength, Min } from 'class-validator';
import { AsSent } from './as-sent';
import { MAX_FILE_NAME } from './config-edit.dto';

/** Body for POST /api/game-server/configs/:id/reveal. */
export class RevealSecretDto {
  @ApiProperty({ example: 'KEPT-VALUE-0123456789abcdef' })
  @AsSent()
  @Matches(/^KEPT-VALUE-[0-9a-f]{16}$/, { message: 'This is not a hidden password.' })
  mark: string;
}

export class RevealedSecretDto {
  @ApiProperty() value: string;
}

/** Body for POST /api/game-server/configs/:id/download. */
export class DownloadConfigFileDto {
  @ApiProperty()
  @AsSent()
  @IsInt()
  @Min(1)
  change: number;

  @ApiProperty({ maxLength: MAX_FILE_NAME })
  @AsSent()
  @IsString()
  @MaxLength(MAX_FILE_NAME)
  file: string;
}

export class DownloadedConfigFileDto {
  @ApiProperty() name: string;
  @ApiProperty({ description: 'The exact bytes, passwords included' }) base64: string;
}
