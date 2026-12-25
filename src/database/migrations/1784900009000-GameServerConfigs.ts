import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The game server's config files: what is on the server, the drafts, and every
 * text either of them ever had.
 *
 * - `game_config_files` is one row per file seen in the server's configs folder.
 *   `draft_change_id` doubles as the lock between two officers: a save only goes
 *   through while it still names the draft that this save takes the place of.
 *   `path` is the one column in this schema with a collation of its own, because
 *   file names on the server are case-sensitive and the default collation is not.
 * - `game_config_changes` is the history and the journal for writes. A put is
 *   stored here before its first byte goes out, and stays open until the result
 *   was read back. The audit log cannot do that job: it swallows its own failures.
 * - `game_config_versions` holds the exact bytes of one file in one change,
 *   encrypted. `mediumtext`, because a `text` column ends at 64 kB and a 56 kB
 *   config is longer than that once it is encrypted. For a file of a draft,
 *   `base_version_id` is the server's text that somebody started from. Without it
 *   nobody could tell whether the draft takes back what others did since.
 *
 * Files point at changes and changes point at files, so the two constraints from
 * files to changes are added last and dropped first.
 *
 * Additive only. `down()` is a true inverse, which here means that it DELETES the
 * config history and every draft. The files on the game server are not touched.
 */
export class GameServerConfigs1784900009000 implements MigrationInterface {
  name = 'GameServerConfigs1784900009000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'CREATE TABLE `game_config_files` (' +
        '`id` char(12) NOT NULL, ' +
        '`regiment_id` char(12) NOT NULL, ' +
        '`path` varchar(160) COLLATE utf8mb4_bin NOT NULL, ' +
        '`is_config` tinyint NOT NULL DEFAULT 0, ' +
        '`title` varchar(80) NULL, ' +
        '`copied_from_id` char(12) NULL, ' +
        '`archived_at` datetime(6) NULL, ' +
        '`draft_change_id` bigint NULL, ' +
        '`works_change_id` bigint NULL, ' +
        '`server_size` int NULL, ' +
        '`server_modified_at` datetime(6) NULL, ' +
        '`seen_at` datetime(6) NULL, ' +
        '`created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), ' +
        '`updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ' +
        'ON UPDATE CURRENT_TIMESTAMP(6), ' +
        'UNIQUE INDEX `UQ_game_config_files_path` (`regiment_id`, `path`), ' +
        'PRIMARY KEY (`id`)' +
        ') ENGINE=InnoDB',
    );
    await queryRunner.query(
      'CREATE TABLE `game_config_changes` (' +
        '`id` bigint NOT NULL AUTO_INCREMENT, ' +
        '`regiment_id` char(12) NOT NULL, ' +
        "`kind` enum ('found', 'draft', 'put', 'start') NOT NULL, " +
        '`config_id` char(12) NULL, ' +
        '`member_id` char(12) NULL, ' +
        '`source_change_id` bigint NULL, ' +
        '`start_file` varchar(200) NULL, ' +
        '`start_file_before` varchar(200) NULL, ' +
        '`created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), ' +
        '`sent_at` datetime(6) NULL, ' +
        '`finished_at` datetime(6) NULL, ' +
        "`outcome` enum ('done', 'not_written', 'cut_off', 'replaced') NULL, " +
        'INDEX `IDX_game_config_changes_open` (`regiment_id`, `finished_at`), ' +
        'INDEX `IDX_game_config_changes_config` (`config_id`, `id`), ' +
        'PRIMARY KEY (`id`)' +
        ') ENGINE=InnoDB',
    );
    await queryRunner.query(
      'CREATE TABLE `game_config_versions` (' +
        '`id` char(12) NOT NULL, ' +
        '`change_id` bigint NOT NULL, ' +
        '`file_id` char(12) NOT NULL, ' +
        '`base_version_id` char(12) NULL, ' +
        '`content` mediumtext NOT NULL, ' +
        '`fingerprint` char(64) NOT NULL, ' +
        '`size` int NOT NULL, ' +
        '`sent_at` datetime(6) NULL, ' +
        '`live_at` datetime(6) NULL, ' +
        'UNIQUE INDEX `UQ_game_config_versions_change_file` (`change_id`, `file_id`), ' +
        'INDEX `IDX_game_config_versions_file` (`file_id`, `change_id`), ' +
        'PRIMARY KEY (`id`)' +
        ') ENGINE=InnoDB',
    );

    await queryRunner.query(
      'ALTER TABLE `game_config_changes` ' +
        'ADD CONSTRAINT `FK_game_config_changes_regiment` FOREIGN KEY (`regiment_id`) ' +
        'REFERENCES `regiments`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION, ' +
        'ADD CONSTRAINT `FK_game_config_changes_config` FOREIGN KEY (`config_id`) ' +
        'REFERENCES `game_config_files`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION, ' +
        'ADD CONSTRAINT `FK_game_config_changes_member` FOREIGN KEY (`member_id`) ' +
        'REFERENCES `members`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION, ' +
        'ADD CONSTRAINT `FK_game_config_changes_source` FOREIGN KEY (`source_change_id`) ' +
        'REFERENCES `game_config_changes`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION',
    );
    await queryRunner.query(
      'ALTER TABLE `game_config_versions` ' +
        'ADD CONSTRAINT `FK_game_config_versions_change` FOREIGN KEY (`change_id`) ' +
        'REFERENCES `game_config_changes`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION, ' +
        'ADD CONSTRAINT `FK_game_config_versions_file` FOREIGN KEY (`file_id`) ' +
        'REFERENCES `game_config_files`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION, ' +
        'ADD CONSTRAINT `FK_game_config_versions_base` FOREIGN KEY (`base_version_id`) ' +
        'REFERENCES `game_config_versions`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION',
    );
    await queryRunner.query(
      'ALTER TABLE `game_config_files` ' +
        'ADD CONSTRAINT `FK_game_config_files_regiment` FOREIGN KEY (`regiment_id`) ' +
        'REFERENCES `regiments`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION, ' +
        'ADD CONSTRAINT `FK_game_config_files_copied_from` FOREIGN KEY (`copied_from_id`) ' +
        'REFERENCES `game_config_files`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION, ' +
        'ADD CONSTRAINT `FK_game_config_files_draft` FOREIGN KEY (`draft_change_id`) ' +
        'REFERENCES `game_config_changes`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION, ' +
        'ADD CONSTRAINT `FK_game_config_files_works` FOREIGN KEY (`works_change_id`) ' +
        'REFERENCES `game_config_changes`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE `game_config_files` ' +
        'DROP FOREIGN KEY `FK_game_config_files_draft`, ' +
        'DROP FOREIGN KEY `FK_game_config_files_works`',
    );
    await queryRunner.query('DROP TABLE `game_config_versions`');
    await queryRunner.query('DROP TABLE `game_config_changes`');
    await queryRunner.query('DROP TABLE `game_config_files`');
  }
}
