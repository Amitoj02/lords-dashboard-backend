import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  UpdateDateColumn,
} from 'typeorm';
import { ShortIdEntity } from '../../common/ids/short-id-entity.base';
import { Regiment } from '../../regiments/entities/regiment.entity';
import { GameConfigChange } from './game-config-change.entity';
import { numberId } from './number-id.transformer';

/**
 * One file in the game server's configs folder. A row stays when its file is
 * gone, because its history does.
 *
 * What the server has now is not a column here: it is the newest version with a
 * `liveAt`, so the two can never disagree.
 */
@Entity('game_config_files')
@Index('UQ_game_config_files_path', ['regimentId', 'path'], { unique: true })
export class GameConfigFile extends ShortIdEntity {
  @Column({ type: 'char', length: 12 })
  regimentId: string;

  @ManyToOne(() => Regiment, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'regiment_id',
    foreignKeyConstraintName: 'FK_game_config_files_regiment',
  })
  regiment?: Regiment;

  /**
   * Relative to the configs folder, with `/` between folders. Binary collation,
   * unlike every other column: `Main.txt` and `main.txt` are two files on the server.
   */
  @Column({ type: 'varchar', length: 160, collation: 'utf8mb4_bin' })
  path: string;

  /** A server can start with this file. Other files are shared: configs import them. */
  @Column({ default: false })
  isConfig: boolean;

  /** What people call it. Without one, the name is made from the file name. */
  @Column({ type: 'varchar', length: 80, nullable: true })
  title: string | null;

  /**
   * For a config made in the dashboard: the one it started as. Until it is on the
   * server itself, that one tells which passwords are right today.
   */
  @Column({ type: 'char', length: 12, nullable: true })
  copiedFromId: string | null;

  @ManyToOne(() => GameConfigFile, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'copied_from_id',
    foreignKeyConstraintName: 'FK_game_config_files_copied_from',
  })
  copiedFrom?: GameConfigFile | null;

  @Column({ type: 'datetime', precision: 6, nullable: true })
  archivedAt: Date | null;

  /**
   * The one open draft, and the lock between two officers: a save only goes
   * through while this still names the draft that it takes the place of.
   */
  @Column({ type: 'bigint', nullable: true, transformer: numberId })
  draftChangeId: number | null;

  @ManyToOne(() => GameConfigChange, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'draft_change_id',
    foreignKeyConstraintName: 'FK_game_config_files_draft',
  })
  draftChange?: GameConfigChange | null;

  /** The state somebody marked as working. */
  @Column({ type: 'bigint', nullable: true, transformer: numberId })
  worksChangeId: number | null;

  @ManyToOne(() => GameConfigChange, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'works_change_id',
    foreignKeyConstraintName: 'FK_game_config_files_works',
  })
  worksChange?: GameConfigChange | null;

  /** In bytes, from the folder list. Null means the file is not on the server. */
  @Column({ type: 'int', nullable: true })
  serverSize: number | null;

  @Column({ type: 'datetime', precision: 6, nullable: true })
  serverModifiedAt: Date | null;

  @Column({ type: 'datetime', precision: 6, nullable: true })
  seenAt: Date | null;

  @CreateDateColumn({ type: 'datetime', precision: 6 })
  createdAt: Date;

  @UpdateDateColumn({ type: 'datetime', precision: 6 })
  updatedAt: Date;
}
