import { auditedConfig } from './config-audit';

describe('auditedConfig', () => {
  const file = { id: 'Conf00000001', path: 'config-main.txt' };

  it('names the config and says what happened to it', () => {
    expect(auditedConfig(file, ['Draft 5.', 'config-main.txt: 2 lines changed.'])).toEqual({
      target: { type: 'game_config', id: file.id, label: file.path },
      detail: 'Draft 5. config-main.txt: 2 lines changed.',
    });
  });

  // The audit log swallows its own errors, so an entry that is too long would just be missing.
  it('is never too long for the table', () => {
    const path = `config-${'a'.repeat(140)}.txt`;
    const sentences = Array.from({ length: 1_000 }, () => `${path}: 1 line changed.`);
    const { target, detail } = auditedConfig({ ...file, path }, sentences);
    expect(target!.label).toHaveLength(120);
    expect(Buffer.byteLength(detail!)).toBeLessThan(65_535);
  });
});
