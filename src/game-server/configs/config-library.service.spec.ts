import { GameConfigFile } from '../entities/game-config-file.entity';
import { ConfigLibraryService, damageOf, titleOf } from './config-library.service';
import { ConfigStoreService, VersionInfo } from './config-store.service';

const file = (id: string, path: string, more: Partial<GameConfigFile> = {}) =>
  ({ id, path, isConfig: path.startsWith('config-'), serverSize: 10, ...more }) as GameConfigFile;
const version = (id: string, fileId: string, changeId = 1) =>
  ({ id, fileId, changeId, path: fileId }) as VersionInfo;

describe('titleOf', () => {
  it.each([
    ['config-main.txt', 'Main'],
    ['config-sky-war.txt', 'Sky war'],
    ['serverconfig_default.txt', 'Default'],
    ['config.txt', 'Config'],
    ['christmas_melee.txt', 'Christmas melee'],
    ['config-.txt', 'config-.txt'],
  ])('makes a name from %s', (path, title) => {
    expect(titleOf({ title: null, path })).toBe(title);
  });

  it('is what people call it, once they do', () => {
    expect(titleOf({ title: 'Public server', path: 'config-main.txt' })).toBe('Public server');
  });
});

describe('ConfigLibraryService', () => {
  const texts: Record<string, string> = {
    v1: 'import global-settings.txt\r\nimport .\\event\\rules.txt\r\nimport global-settings.txt',
    v2: 'import ./global-settings.txt # everything shared\n#import event/rules.txt',
    v3: 'import global-settings.txt',
    // A shared file reads no other one, so this line makes it no reader.
    v4: 'server_region europe\nimport event/rules.txt',
  };
  const main = file('main', 'config-main.txt');
  const training = file('training', 'config-training.txt');
  const gone = file('gone', 'config-gone.txt', { serverSize: null });
  const shared = file('shared', 'global-settings.txt');
  function withBytes(versions: VersionInfo[]) {
    return Promise.resolve(versions.map((v) => ({ ...v, bytes: Buffer.from(texts[v.id]) })));
  }
  const store = {
    files: jest.fn().mockResolvedValue([main, training, gone, shared]),
    newestLive: jest
      .fn()
      .mockResolvedValue([
        version('v1', 'main'),
        version('v2', 'training'),
        version('v3', 'gone'),
        version('v4', 'shared'),
      ]),
    withBytes,
    readable: jest.fn(withBytes),
    everyText: jest.fn(),
  };
  const library = new ConfigLibraryService(store as unknown as ConfigStoreService);

  it('finds who else reads a shared file, however the import is written', async () => {
    const shelf = await library.shelf('regiment');

    // A config that is gone reads nothing anymore.
    expect(library.readersOf(shelf, 'global-settings.txt', main)).toEqual([training]);
    expect(library.readersOf(shelf, 'event/rules.txt', training)).toEqual([main]);
  });

  it('decrypts a text once, however often the list is asked for', async () => {
    await library.shelf('regiment');
    store.readable.mockClear();
    await library.shelf('regiment');

    expect(store.readable).toHaveBeenCalledWith([]);
  });

  // It answered every request about any config with an error, also the list.
  it('does without a text that can no longer be decrypted', async () => {
    store.readable.mockImplementationOnce((versions) =>
      withBytes(versions.filter(({ id }) => id !== 'v2')),
    );
    const shelf = await new ConfigLibraryService(store as unknown as ConfigStoreService).shelf(
      'regiment',
    );
    expect([...shelf.imports.keys()]).toEqual(['main', 'gone', 'shared']);
    expect(library.readersOf(shelf, 'global-settings.txt', main)).toEqual([]);
  });

  describe('what an upload left unfinished', () => {
    const ROUND = '!map_rotation start\nmap_name Highlands\n!map_rotation end\n';
    const NO_END = '!map_rotation start\nmap_name Highl';
    const NO_START = 'map_name Highlands\n!map_rotation end\n';
    const RULES = '# Melee\nround_time_minutes 5\n';
    const READS = 'import ./global-settings.txt\n';
    const damage = async (
      mainText: string,
      sharedText: string,
      more: Partial<typeof shared> = {},
    ) => {
      const ids = [mainText, sharedText].map((text) => {
        const id = `t${Object.keys(texts).length}`;
        texts[id] = text;
        return id;
      });
      store.files.mockResolvedValueOnce([main, { ...shared, ...more }]);
      store.newestLive.mockResolvedValueOnce([version(ids[0], 'main'), version(ids[1], 'shared')]);
      return Object.fromEntries(damageOf(await library.shelf('regiment'), main));
    };

    it.each([
      ['nothing is left of it', '', RULES, { [main.path]: 'empty' }],
      ['only blanks are left of it', ' \r\n\t\r\n', RULES, { [main.path]: 'empty' }],
      [
        'it stops above its first round',
        `server_name x\n${READS}`,
        RULES,
        { [main.path]: 'no_round' },
      ],
      ['it stops in a round', READS + ROUND + NO_END, RULES, { [main.path]: 'half_round' }],
      ['it starts in a round', NO_START, RULES, { [main.path]: 'half_round' }],
      ['a file that it reads is empty', READS + ROUND, '', { [shared.path]: 'empty' }],
      ['a file that it reads stops in a round', READS, NO_END, { [shared.path]: 'half_round' }],
    ])('is found in a config when %s', async (_, mainText, sharedText, found) => {
      expect(await damage(mainText, sharedText)).toEqual(found);
    });

    // Red for no reason is what teaches people to look away.
    it.each([
      ['its rounds stand in a file that it reads', READS, ROUND],
      ['a file that it reads has only rules', READS + ROUND, RULES],
      ['a file that it reads has only a remark', READS + ROUND, '# Nothing special tonight\n'],
      ['a file that it does not read is empty', ROUND, ''],
      ['no round can be found in UTF-16', Buffer.from(ROUND, 'utf16le').toString('latin1'), RULES],
    ])('is not seen in a config when %s', async (_, mainText, sharedText) => {
      expect(await damage(mainText, sharedText)).toEqual({});
    });

    it('is not claimed while its rounds can stand in a file that nobody can look into', async () => {
      expect(await damage(READS, ROUND, { serverSize: null })).toEqual({});
      store.readable.mockImplementationOnce((versions) =>
        withBytes(versions.filter(({ fileId }) => fileId === 'main')),
      );
      expect(await damage(READS, RULES)).toEqual({});
    });
  });

  it('knows every password there ever was, and reads each text for it only once', async () => {
    texts.old = 'server_password not-a-real-password-1 # until May';
    texts.new = 'server_password not-a-real-password-2';
    texts.draft = 'server_password not-a-real-password-3';
    const stored = (id: string, liveAt: Date | null = new Date()) => ({
      ...version(id, 'main'),
      fingerprint: id,
      liveAt,
    });
    store.everyText.mockResolvedValueOnce([stored('old')]);
    await library.formerPasswords('regiment');
    store.readable.mockClear();
    const [fresh, draft] = [stored('new'), stored('draft', null)];
    store.everyText.mockResolvedValueOnce([fresh, stored('old'), draft]);

    expect(await library.formerPasswords('regiment')).toEqual({
      onServer: new Set([
        'not-a-real-password-2',
        'not-a-real-password-1 # until May',
        'not-a-real-password-1',
      ]),
      typed: new Set(['not-a-real-password-3']),
    });
    expect(store.readable.mock.calls).toEqual([[[fresh, draft]]]);
  });

  it('puts the main file first and keeps a place for what is not there', async () => {
    const shelf = await library.shelf('regiment');
    const parts = await library.liveParts(shelf, main);

    expect(parts.map((part) => [part.name, part.file?.id, part.version?.id])).toEqual([
      ['config-main.txt', 'main', 'v1'],
      ['global-settings.txt', 'shared', 'v4'],
      ['.\\event\\rules.txt', undefined, undefined],
    ]);
    // The last text is known, but it is not on the server.
    expect(await library.liveParts(shelf, gone)).toEqual([
      { name: 'config-gone.txt', file: gone, version: null },
    ]);
  });

  it('never shows a password as the name of a file', async () => {
    const shelf = await library.shelf('regiment');
    const broken = 'import server_password not-a-real-password-1';
    const shared = library.sharedFiles(shelf, main, broken);
    expect(JSON.stringify(shared)).not.toContain('not-a-real-password-1');
  });

  it('counts a config that imports itself as one file', async () => {
    const shelf = await library.shelf('regiment');
    const text = 'import ./config-main.txt\nimport global-settings.txt';
    expect(library.sharedFiles(shelf, main, text)).toEqual([
      { name: 'global-settings.txt', file: shared },
    ]);
  });

  it('never takes a file from outside the folder, whatever a config imports', async () => {
    const shelf = await library.shelf('regiment');
    expect(library.sharedFiles(shelf, main, 'import ../bannedplayers.txt')).toEqual([
      { name: '../bannedplayers.txt', file: null },
    ]);
  });
});
