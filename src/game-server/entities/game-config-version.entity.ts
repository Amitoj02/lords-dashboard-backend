import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { encryptionTransformer } from '../../common/crypto/encryption.transformer';
import { ShortIdEntity } from '../../common/ids/short-id-entity.base';
import { GameConfigChange } from './game-config-change.entity';
import { GameConfigFile } from './game-config-file.entity';
import { numberId } from './number-id.transformer';

/**
 * The exact bytes of one file in one change. Rows are only ever added; `sentAt`
 * and `liveAt` are the columns set later, with `update()`, because `save()` would
 * encrypt the text again.
 */
@Entity('game_config_versions')
@Index('UQ_game_config_versions_change_file', ['changeId', 'fileId'], { unique: true })
@Index('IDX_game_config_versions_file', ['fileId', 'changeId'])
export class GameConfigVersion extends ShortIdEntity {
  @Column({ type: 'bigint', transformer: numberId })
  changeId: number;

  @ManyToOne(() => GameConfigChange, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'change_id',
    foreignKeyConstraintName: 'FK_game_config_versions_change',
  })
  change?: GameConfigChange;

  @Column({ type: 'char', length: 12 })
  fileId: string;

  @ManyToOne(() => GameConfigFile, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'file_id',
    foreignKeyConstraintName: 'FK_game_config_versions_file',
  })
  file?: GameConfigFile;

  /** A file of a draft: the text on the server that somebody started from. Null: there was none. */
  @Column({ type: 'char', length: 12, nullable: true })
  baseVersionId: string | null;

  @ManyToOne(() => GameConfigVersion, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'base_version_id',
    foreignKeyConstraintName: 'FK_game_config_versions_base',
  })
  base?: GameConfigVersion | null;

  /**
   * Holds the server's passwords. Never selected by default, so no list can load
   * it by accident; ConfigStoreService is the only reader and writer.
   *
   * `b64:` and the bytes in base64, because a config may hold bytes that are not
   * valid text, and because the transformer would store an empty file as NULL.
   * `mediumtext`: encrypted, a 56 kB config no longer fits into `text`.
   */
  @Column({ type: 'mediumtext', select: false, transformer: encryptionTransformer })
  content: string;

  /**
   * A keyed hash of the bytes, to compare two texts without decrypting them. Not a
   * plain one: that would let a reader of the database try out passwords.
   */
  @Column({ type: 'char', length: 64 })
  fingerprint: string;

  /** In bytes. */
  @Column({ type: 'int' })
  size: number;

  /**
   * When this file last went out to the server. Taken back once it is known that
   * nothing of it arrived. So a closed change that was sent and never went live
   * left the beginning of this text there.
   */
  @Column({ type: 'datetime', precision: 6, nullable: true })
  sentAt: Date | null;

  /** Since when the server has had this text. Null: it was never seen there. */
  @Column({ type: 'datetime', precision: 6, nullable: true })
  liveAt: Date | null;
}
