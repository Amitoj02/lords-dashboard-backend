import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { GameConfigChangeKind, GameConfigChangeOutcome } from '../../common/enums';
import { Member } from '../../members/entities/member.entity';
import { Regiment } from '../../regiments/entities/regiment.entity';
import { GameConfigFile } from './game-config-file.entity';
import { numberId } from './number-id.transformer';

/**
 * The history of the config files, and the journal for writing them. A put is
 * stored here before its first byte goes out and closed once the result was read
 * back, so a crash in between leaves an open row and not a mystery.
 */
@Entity('game_config_changes')
@Index('IDX_game_config_changes_open', ['regimentId', 'finishedAt'])
@Index('IDX_game_config_changes_config', ['configId', 'id'])
export class GameConfigChange {
  /** The order things happened in. */
  @PrimaryColumn({ type: 'bigint', generated: 'increment', transformer: numberId })
  id: number;

  @Column({ type: 'char', length: 12 })
  regimentId: string;

  @ManyToOne(() => Regiment, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'regiment_id',
    foreignKeyConstraintName: 'FK_game_config_changes_regiment',
  })
  regiment?: Regiment;

  @Column({ type: 'enum', enum: GameConfigChangeKind })
  kind: GameConfigChangeKind;

  /** The config it was done through. Null when it was found on the server. */
  @Column({ type: 'char', length: 12, nullable: true })
  configId: string | null;

  @ManyToOne(() => GameConfigFile, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({
    name: 'config_id',
    foreignKeyConstraintName: 'FK_game_config_changes_config',
  })
  config?: GameConfigFile | null;

  @Column({ type: 'char', length: 12, nullable: true })
  memberId: string | null;

  @ManyToOne(() => Member, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'member_id',
    foreignKeyConstraintName: 'FK_game_config_changes_member',
  })
  member?: Member | null;

  /** A draft: the draft or version it was made from. A put: the draft or earlier state it sends. */
  @Column({ type: 'bigint', nullable: true, transformer: numberId })
  sourceChangeId: number | null;

  @ManyToOne(() => GameConfigChange, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'source_change_id',
    foreignKeyConstraintName: 'FK_game_config_changes_source',
  })
  sourceChange?: GameConfigChange | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  startFile: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  startFileBefore: string | null;

  @CreateDateColumn({ type: 'datetime', precision: 6 })
  createdAt: Date;

  /** Set before every attempt, so after a crash it is known how old the last one is. */
  @Column({ type: 'datetime', precision: 6, nullable: true })
  sentAt: Date | null;

  /** Null means nobody knows yet how it ended, and no other write may go out. */
  @Column({ type: 'datetime', precision: 6, nullable: true })
  finishedAt: Date | null;

  @Column({ type: 'enum', enum: GameConfigChangeOutcome, nullable: true })
  outcome: GameConfigChangeOutcome | null;
}
