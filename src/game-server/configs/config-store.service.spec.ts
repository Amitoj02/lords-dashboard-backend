import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { Repository } from 'typeorm';
import { GameConfigChangeKind as Kind } from '../../common/enums';
import { AppConfig } from '../../config/configuration';
import { GameConfigChange } from '../entities/game-config-change.entity';
import { GameConfigFile } from '../entities/game-config-file.entity';
import { GameConfigVersion } from '../entities/game-config-version.entity';
import { ConfigStoreService } from './config-store.service';

// Everything that asks the database is in test/game-config-store.e2e-spec.ts.
function storeWithKey(encryptionKey: string, transaction?: jest.Mock): ConfigStoreService {
  return new ConfigStoreService(
    { manager: { transaction } } as unknown as Repository<GameConfigFile>,
    {} as Repository<GameConfigChange>,
    {} as Repository<GameConfigVersion>,
    { get: () => ({ encryptionKey }) } as unknown as ConfigService<AppConfig, true>,
  );
}

describe('ConfigStoreService hashes', () => {
  const store = storeWithKey('a'.repeat(64));
  const PASSWORD = 'not-a-real-password-1';

  it('gives equal passwords equal marks, so a comparison only shows real changes', () => {
    expect(store.markOf(PASSWORD)).toBe(storeWithKey('a'.repeat(64)).markOf(PASSWORD));
    expect(store.markOf(PASSWORD)).not.toBe(store.markOf('not-a-real-password-2'));
  });

  it('makes marks that nobody without the key can check a guess against', () => {
    expect(store.markOf(PASSWORD)).toMatch(/^KEPT-VALUE-[0-9a-f]{16}$/);
    expect(store.markOf(PASSWORD)).not.toBe(storeWithKey('b'.repeat(64)).markOf(PASSWORD));
    const plain = createHash('sha256').update(PASSWORD).digest('hex');
    expect(store.markOf(PASSWORD)).not.toContain(plain.slice(0, 16));
  });

  it('keeps marks and fingerprints apart, because marks reach the browser', () => {
    const fingerprint = store.fingerprint(Buffer.from(PASSWORD));
    expect(store.markOf(PASSWORD)).not.toContain(fingerprint.slice(0, 16));
  });

  it('sees every byte: line ends, a byte order mark, and bytes that are not text', () => {
    const texts = ['', '\n', '\r\n', '\uFEFF\n'].map((text) => Buffer.from(text));
    const broken = [Buffer.from([0xfc]), Buffer.from([0xe9])];
    const prints = [...texts, ...broken].map((bytes) => store.fingerprint(bytes));
    expect(new Set(prints).size).toBe(prints.length);
  });

  it('can hand out its mark function on its own', () => {
    const { markOf } = store;
    expect(markOf(PASSWORD)).toBe(store.markOf(PASSWORD));
  });
});

describe('ConfigStoreService transactions', () => {
  const change = { regimentId: 'r', kind: Kind.Found, configId: null, memberId: null } as const;
  const failure = (code: string) => Object.assign(new Error(code), { code });
  const add = (transaction: jest.Mock) =>
    storeWithKey('a'.repeat(64), transaction).addChange(change);

  it('start again when MySQL undid one so that another could go on', async () => {
    const transaction = jest.fn().mockRejectedValueOnce(failure('ER_LOCK_DEADLOCK'));
    await expect(add(transaction.mockResolvedValue(7))).resolves.toBe(7);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  // This passes every version of a file, and a draft of it that is being saved holds one of them.
  it('start again as well when somebody saves a draft while the look forgets what was sent', async () => {
    const transaction = jest.fn().mockRejectedValueOnce(failure('ER_LOCK_DEADLOCK'));
    await storeWithKey('a'.repeat(64), transaction).forgetSent('file');
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('give up when that does not end, and at once after any other failure', async () => {
    const stuck = jest.fn().mockRejectedValue(failure('ER_LOCK_DEADLOCK'));
    await expect(add(stuck)).rejects.toThrow('ER_LOCK_DEADLOCK');
    expect(stuck).toHaveBeenCalledTimes(3);

    const taken = jest.fn().mockRejectedValue(failure('ER_DUP_ENTRY'));
    await expect(add(taken)).rejects.toThrow('ER_DUP_ENTRY');
    expect(taken).toHaveBeenCalledTimes(1);
  });
});
