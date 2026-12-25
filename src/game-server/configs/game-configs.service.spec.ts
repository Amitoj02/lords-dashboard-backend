import { AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/types/authenticated-user.interface';
import {
  GameConfigChangeKind as Kind,
  GameConfigChangeOutcome as Outcome,
  MemberRole,
} from '../../common/enums';
import { GameConfigFile } from '../entities/game-config-file.entity';
import { ConfigLibraryService } from './config-library.service';
import { ConfigLiveService } from './config-live.service';
import { ChangeInfo, ConfigStoreService, VersionInfo } from './config-store.service';
import { GameConfigsService } from './game-configs.service';

const PASSWORD = 'not-a-real-password-1';
const user = { regimentId: 'regiment', memberId: 'nolt', role: MemberRole.Admin };

/** What needs a moment that is hard to catch from outside. The rest is in the e2e suite. */
describe('GameConfigsService', () => {
  const file = (id: string, path: string) =>
    ({
      id,
      path,
      regimentId: 'regiment',
      isConfig: path.startsWith('config-'),
      title: null,
      archivedAt: null,
      draftChangeId: null,
      worksChangeId: null,
      serverSize: 10,
    }) as GameConfigFile;
  const main = file('main', 'config-main.txt');
  const training = file('training', 'config-training.txt');
  const shared = file('shared', 'global-settings.txt');
  const ROUND = '!map_rotation start\nmap_name Highlands\n!map_rotation end\n';
  const texts: Record<string, string> = {
    main: `# ${PASSWORD} is the one for admins\nimport global-settings.txt\n${ROUND}`,
    training: `server_name Training\n${ROUND}`,
    shared: `server_admin_password ${PASSWORD}`,
  };
  const version = (fileId: string): VersionInfo =>
    ({
      id: `v-${fileId}`,
      fileId,
      path: `${fileId}.txt`,
      changeId: 1,
      fingerprint: `text of ${fileId}`,
    }) as VersionInfo;
  const found = {
    id: 1,
    kind: Kind.Found,
    by: null,
    createdAt: new Date('2026-12-22T18:00:00Z'),
    outcome: Outcome.Done,
  } as ChangeInfo;

  function withBytes(versions: VersionInfo[]) {
    return Promise.resolve(versions.map((v) => ({ ...v, bytes: Buffer.from(texts[v.fileId]) })));
  }
  const store = {
    markOf: () => 'KEPT-VALUE-0123456789abcdef',
    files: jest.fn().mockResolvedValue([main, training, shared]),
    newestLive: jest.fn().mockResolvedValue(['main', 'training', 'shared'].map(version)),
    stateAfter: jest.fn().mockResolvedValue(['main', 'training', 'shared'].map(version)),
    withBytes,
    readable: jest.fn(withBytes),
    everyText: jest.fn().mockResolvedValue([]),
    changes: jest.fn().mockResolvedValue([found]),
    cutOff: jest.fn().mockResolvedValue([]),
    replaced: jest.fn().mockResolvedValue(new Set()),
    openChange: jest.fn().mockResolvedValue(null),
    versionsOf: jest.fn().mockResolvedValue([]),
    history: jest.fn().mockResolvedValue({
      changes: [{ ...found, files: [version('main')] }],
      more: false,
    }),
    saveDraft: jest.fn(),
    createConfig: jest.fn(),
  };
  const live = {
    canWrite: true,
    revision: jest.fn().mockResolvedValue('newest'),
    start: () => Promise.resolve({ file: null, editable: false }),
    running: () => Promise.resolve(null),
    seenAt: () => null,
    problem: () => null,
  };
  const configs = new GameConfigsService(
    store as unknown as ConfigStoreService,
    new ConfigLibraryService(store as unknown as ConfigStoreService),
    live as unknown as ConfigLiveService,
    { record: jest.fn() } as unknown as AuditService,
  );

  const healths = async () =>
    Object.fromEntries(
      (await configs.list(user as AuthenticatedUser)).configs.map(({ id, health }) => [id, health]),
    );

  it('never gives an old list a new revision', async () => {
    let newest = 'from before';
    live.revision.mockImplementation(() => Promise.resolve(newest));
    store.files.mockImplementationOnce(() => {
      // Somebody changes something now, and nobody can tell whether this list has it.
      newest = 'newest';
      return Promise.resolve([main, training, shared]);
    });
    expect((await configs.list(user as AuthenticatedUser)).revision).toBe('from before');
    expect((await configs.list(user as AuthenticatedUser)).revision).toBe('newest');
  });

  it('does not call a config fine while a put of one of its files is open', async () => {
    store.openChange.mockResolvedValueOnce({ id: 2 });
    store.versionsOf.mockResolvedValueOnce([version('shared')]);

    expect(await healths()).toEqual({ main: 'unknown', training: 'ok' });
  });

  it('calls no version live while nobody knows what the server has', async () => {
    const isLive = async () => {
      const { changes } = await configs.history(user as AuthenticatedUser, 'main', { limit: 30 });
      return changes.map((change) => change.isLive);
    };
    expect(await isLive()).toEqual([true]);
    store.openChange.mockResolvedValueOnce({ id: 2 });
    store.versionsOf.mockResolvedValueOnce([version('main')]);
    expect(await isLive()).toEqual([false]);
  });

  it('says that the server has the version that works only when that is certain', async () => {
    const worked = { ...main, worksChangeId: 1 };
    const isLive = async (...files: GameConfigFile[]) => {
      store.files.mockResolvedValueOnce(files);
      const { configs: rows } = await configs.list(user as AuthenticatedUser);
      return rows[0].works?.isLive;
    };
    expect(await isLive(worked, shared)).toBe(true);
    expect(await isLive(worked, { ...shared, serverSize: null })).toBe(false);
    store.cutOff.mockResolvedValueOnce([version('shared')]);
    expect(await isLive(worked, shared)).toBe(false);
    store.openChange.mockResolvedValueOnce({ id: 2 });
    store.versionsOf.mockResolvedValueOnce([version('main')]);
    expect(await isLive(worked, shared)).toBe(false);
  });

  it('calls every config incomplete that reads a shared file which was cut off', async () => {
    store.cutOff.mockResolvedValueOnce([version('shared')]);
    expect(await healths()).toEqual({ main: 'cut_off', training: 'ok' });
  });

  it('names what is worst about a config whose upload stopped in the middle of a round', async () => {
    texts.half = '!map_rotation start\nimport gone.txt';
    const half = file('half', 'config-half.txt');
    const look = async () => {
      store.files.mockResolvedValueOnce([half]);
      store.newestLive.mockResolvedValueOnce([version('half')]);
      return healths();
    };
    expect(await look()).toEqual({ half: 'broken' });
    store.cutOff.mockResolvedValue([version('half')]);
    expect(await look()).toEqual({ half: 'cut_off' });
    // While somebody puts it on the server again, nobody knows.
    store.openChange.mockResolvedValueOnce({ id: 2 });
    store.versionsOf.mockResolvedValueOnce([version('half')]);
    expect(await look()).toEqual({ half: 'unknown' });
    store.cutOff.mockResolvedValue([]);
  });

  it.each([
    ['is empty', 'empty', ''],
    ['has no round left', 'above', 'server_name x\nimport global-settings.txt\n'],
  ])('calls a config incomplete that %s', async (_, id, text) => {
    texts[id] = text;
    store.files.mockResolvedValueOnce([file(id, 'config-x.txt'), shared]);
    store.newestLive.mockResolvedValueOnce([id, 'shared'].map(version));
    expect(await healths()).toEqual({ [id]: 'broken' });
  });

  it('calls every config incomplete that reads an empty file', async () => {
    texts.nothing = '';
    const empty = { ...shared, id: 'nothing' };
    store.files.mockResolvedValueOnce([main, training, empty]);
    store.newestLive.mockResolvedValueOnce(['main', 'training', 'nothing'].map(version));
    expect(await healths()).toEqual({ main: 'broken', training: 'ok' });
  });

  it('hides a password that only a shared file names, also in a remark of the main file', async () => {
    const { files, live: now } = await configs.detail(user as AuthenticatedUser, 'main');
    expect(JSON.stringify([files, now])).not.toContain(PASSWORD);
    expect(files[0].content).toContain('# KEPT-VALUE-0123456789abcdef is the one for admins');
  });

  it('stores nothing for somebody who is not a member', async () => {
    const guest = { ...user, memberId: null } as AuthenticatedUser;
    const copy = { title: 'x', file: 'config-x.txt', copyOf: 'main' };
    await expect(configs.create(guest, copy, null)).rejects.toThrow('Only enrolled members');
    await expect(
      configs.saveDraft(guest, 'main', { basedOn: null, files: [] }, null),
    ).rejects.toThrow('Only enrolled members');
    expect(store.createConfig).not.toHaveBeenCalled();
    expect(store.saveDraft).not.toHaveBeenCalled();
  });
});
