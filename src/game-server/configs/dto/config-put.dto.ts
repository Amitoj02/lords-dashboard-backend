import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsInt, IsString, Min, ValidateIf } from 'class-validator';
import { isShortId } from '../../../common/ids/short-id';
import { SecretChoice, SecretEffect } from '../config-text-secrets';
import { AsSent } from './as-sent';
import { ConfigRefDto } from './config-detail.dto';
import { MAX_FILES } from './config-edit.dto';
import { IsRecordOf } from './is-record-of';

const SECRET_EFFECTS: SecretEffect['effect'][] = ['switched_on', 'switched_off', 'changed'];

/** `old` uses the value from back then, `off` leaves the line switched off. */
const SECRET_CHOICES: SecretChoice[] = ['old', 'off'];

export const PUT_OUTCOMES = [
  'done',
  'nothing_to_do',
  'not_written',
  'cut_off',
  'replaced',
  'unknown',
] as const;
export type PutOutcome = (typeof PUT_OUTCOMES)[number];

export const PUT_FILE_STATES = [
  'on_server',
  'not_written',
  'cut_off',
  'replaced',
  'unknown',
] as const;
export type PutFileState = (typeof PUT_FILE_STATES)[number];

/** Body for POST /api/game-server/configs/:id/put/preview. */
export class PreviewPutDto {
  @ApiProperty({ description: 'The draft to send, or the change whose state to go back to' })
  @AsSent()
  @IsInt()
  @Min(1)
  change: number;

  @ApiPropertyOptional({
    type: [String],
    description: 'Only these files. The main file is always part of it. Without it: all of them.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @AsSent()
  @IsArray()
  @ArrayMaxSize(MAX_FILES)
  @IsString({ each: true })
  files?: string[];

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string', enum: SECRET_CHOICES },
    description:
      'What to do with each of `secretsToChoose`. A preview without a choice expects `old`',
  })
  @ValidateIf((_, value) => value !== undefined)
  @AsSent()
  @IsRecordOf((value) => SECRET_CHOICES.includes(value as SecretChoice))
  secrets?: Record<string, SecretChoice>;
}

/** Body for POST /api/game-server/configs/:id/put. It names stored texts and never carries one. */
export class PutConfigDto extends PreviewPutDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string', nullable: true },
    description: 'For every file the page showed: the version that was on the server then',
  })
  @AsSent()
  @IsRecordOf((value) => value === null || isShortId(value))
  expects: Record<string, string | null>;
}

export class PutPlanFileDto {
  @ApiProperty() name: string;
  @ApiProperty() linesChanged: number;
  @ApiProperty() isNew: boolean;
  @ApiProperty({ type: [ConfigRefDto], description: 'The other configs that read this file' })
  readBy: ConfigRefDto[];
  @ApiProperty({ description: 'Another config changed this file since the version being sent' })
  changedElsewhereSince: boolean;
}

export class PutPlanSecretDto {
  @ApiProperty({ example: 'server_admin_password' }) name: string;
  @ApiProperty({ enum: SECRET_EFFECTS }) effect: SecretEffect['effect'];
}

export class PutPlanDto {
  @ApiProperty({ type: [PutPlanFileDto], description: 'Only the files that would be replaced' })
  files: PutPlanFileDto[];
  @ApiProperty({
    type: [PutPlanSecretDto],
    description: 'Password settings by name, never a value',
  })
  secrets: PutPlanSecretDto[];
  @ApiProperty({ type: [String], description: 'Settings the officer has to choose a value for' })
  secretsToChoose: string[];
  @ApiProperty({
    type: [String],
    description: 'Sentences the officer should read before the put. They do not stop it.',
  })
  warnings: string[];
  @ApiProperty() isStartConfig: boolean;
  @ApiProperty({
    type: [String],
    description: 'Sentences. While there are any, a put would be refused.',
  })
  problems: string[];
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string', nullable: true },
    description: 'To send with the put, unchanged',
  })
  expects: Record<string, string | null>;
}

export class PutResultFileDto {
  @ApiProperty() name: string;
  @ApiProperty({ enum: PUT_FILE_STATES }) state: PutFileState;
}

export class PutResultDto {
  @ApiProperty({ enum: PUT_OUTCOMES }) outcome: PutOutcome;
  @ApiProperty({ nullable: true, type: Number, description: 'Null when there was nothing to do' })
  change: number | null;
  @ApiProperty({ type: [PutResultFileDto] }) files: PutResultFileDto[];
}
