import { AuditRecordInput } from '../../audit/audit.service';
import { GameConfigFile } from '../entities/game-config-file.entity';

/** As wide as `audit_log_entries.target_label`. */
const LONGEST_LABEL = 120;
/** The column holds 64 kB, and an entry that doesn't fit would be lost without a word. */
const LONGEST_DETAIL = 10_000;

/**
 * What the audit log keeps about a config.
 *
 * ⚠️ It can be copied to Discord. Names of files and configs, numbers and counts
 * only, never a word of a text.
 */
export function auditedConfig(
  config: Pick<GameConfigFile, 'id' | 'path'> | null,
  sentences: string[],
): Pick<AuditRecordInput, 'target' | 'detail'> {
  return {
    target: {
      type: 'game_config',
      id: config?.id,
      label: config?.path.slice(0, LONGEST_LABEL),
    },
    detail: sentences.join(' ').slice(0, LONGEST_DETAIL),
  };
}
