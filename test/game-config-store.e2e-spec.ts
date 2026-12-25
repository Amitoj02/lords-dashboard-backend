import { INestApplication, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  GameConfigChangeKind as Kind,
  GameConfigChangeOutcome as Outcome,
  MemberRole,
  MemberStatus,
} from '../src/common/enums';
import {
  ConfigStoreService,
  DraftResult,
  SeenFile,
} from '../src/game-server/configs/config-store.service';
import { valuesByMark } from '../src/game-server/configs/config-text-secrets';
import { GameConfigChange } from '../src/game-server/entities/game-config-change.entity';
import { GameConfigFile } from '../src/game-server/entities/game-config-file.entity';
import { GamePanel } from '../src/game-server/panel/game-panel';
import { MockGamePanel } from '../src/game-server/panel/mock-game-panel';
import { Member } from '../src/members/entities/member.entity';
import { Rank } from '../src/ranks/entities/rank.entity';
import { Regiment } from '../src/regiments/entities/regiment.entity';

/**
 * The store of the game server's config files against a real MySQL, because what
 * matters in it is what the database does: who wins when two officers save at
 * once, whether every byte comes back, and what a list loads.
 */
const PASSWORD = 'not-a-real-password-1';
const MIGRATION = 'GameServerConfigs1784900009000';

describe('Config store (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let store: ConfigStoreService;
  let regimentId: string;
  let nolt: string;
  let reed: string;

  const bytes = (text: string) => Buffer.from(text, 'utf8');
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 18, minute));

  const seen = (path: string, text: string | Buffer | null, size?: number): SeenFile => {
    const newText = typeof text === 'string' ? bytes(text) : text;
    return {
      path,
      size: size ?? newText?.length ?? 0,
      modifiedAt: at(0),
      isConfig: path.startsWith('config-'),
      newText,
    };
  };

  const idOf = async (path: string) =>
    (await store.files(regimentId)).find((file) => file.path === path)!.id;

  const textsOf = async (versions: { id: string; path: string }[]) =>
    Object.fromEntries(
      (await store.withBytes(versions)).map((version) => [version.path, version.bytes.toString()]),
    );

  /** A put as the server work does it: stored first, then sent, then read back. */
  async function put(configId: string, files: Record<string, string>, arrived = true) {
    const texts = await Promise.all(
      Object.entries(files).map(async ([path, text]) => ({
        fileId: await idOf(path),
        bytes: bytes(text),
      })),
    );
    const change = await store.addChange({
      regimentId,
      kind: Kind.Put,
      configId,
      memberId: nolt,
      texts,
    });
    if (arrived) {
      for (const { fileId } of texts) await store.setLive(change, fileId, new Date());
      await store.closeChange(change, Outcome.Done, new Date());
    }
    return change;
  }

  const draft = (configId: string, memberId: string, replaces: number | null, text: string) =>
    store.saveDraft({
      regimentId,
      configId,
      memberId,
      replaces,
      sourceChangeId: replaces,
      texts: [{ fileId: configId, bytes: bytes(text) }],
    });

  const numberOf = (result: DraftResult): number => {
    if (!result.saved) throw new Error('the draft was refused');
    return result.change.id;
  };

  /** The SQL that `work` sends. */
  async function queriesOf(work: () => Promise<unknown>): Promise<string[]> {
    const spy = jest.spyOn(dataSource.logger, 'logQuery');
    await work();
    const queries = spy.mock.calls.map(([query]) => query);
    spy.mockRestore();
    return queries;
  }

  async function empty(): Promise<void> {
    await dataSource.getRepository(GameConfigChange).delete({ regimentId });
    await dataSource.getRepository(GameConfigFile).delete({ regimentId });
  }

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GamePanel)
      .useValue(new MockGamePanel(40))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    dataSource = app.get(DataSource);
    store = app.get(ConfigStoreService);

    const regiment = await dataSource.getRepository(Regiment).findOneOrFail({ where: {} });
    regimentId = regiment.id;
    const rank = await dataSource.getRepository(Rank).findOneOrFail({ where: { regimentId } });
    const members = dataSource.getRepository(Member);
    [nolt, reed] = (
      await members.save(
        ['Nolt', 'Reed'].map((inGameName) =>
          members.create({
            regimentId,
            rankId: rank.id,
            inGameName,
            role: MemberRole.Admin,
            status: MemberStatus.Active,
          }),
        ),
      )
    ).map(({ id }) => id);
  });

  beforeEach(empty);

  afterAll(async () => {
    await empty();
    await dataSource.getRepository(Member).delete([nolt, reed]);
    await app.close();
  });

  describe('texts', () => {
    it.each([
      ['an empty file', Buffer.alloc(0)],
      ['a byte order mark and mixed line ends', bytes('\uFEFF# hello\r\nserver_name x\n\r')],
      ['bytes that are not UTF-8', Buffer.from([0x77, 0xfc, 0x0d, 0x0a, 0x00, 0xff])],
      ['300 kB', bytes('maps_rotation "Fausbergs Forest" 30\r\n'.repeat(8_200))],
    ])('gives back %s, byte for byte', async (_, content) => {
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', content)], []);

      const [live] = await store.newestLive([await idOf('config-main.txt')]);
      const [read] = await store.withBytes([live]);

      expect(read.bytes.equals(content)).toBe(true);
      expect(live).toMatchObject({
        size: content.length,
        fingerprint: store.fingerprint(content),
        liveAt: at(1),
      });
    });

    it('are encrypted in the table', async () => {
      const line = `server_admin_password ${PASSWORD}`;
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', line)], []);

      const [row] = await dataSource.query<{ content: string }[]>(
        'SELECT * FROM game_config_versions',
      );
      const stored = JSON.stringify(row);
      expect(stored).not.toContain(PASSWORD);
      expect(stored).not.toContain(bytes(line).toString('base64'));
    });

    it('fail one by one and in plain words when a row is damaged', async () => {
      const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      await store.saveLook(
        regimentId,
        at(1),
        [seen('config-main.txt', 'main'), seen('global-settings.txt', 'shared')],
        [],
      );
      const main = await idOf('config-main.txt');
      const shared = await idOf('global-settings.txt');
      await dataSource.query('UPDATE game_config_versions SET content = ? WHERE file_id = ?', [
        `AAAA.BBBB.${bytes(PASSWORD).toString('base64')}`,
        main,
      ]);

      const [broken] = await store.newestLive([main]);
      await expect(store.withBytes([broken])).rejects.toMatchObject({
        // The page shows the reason of a 503, but not that of a 500.
        status: 503,
        message: expect.stringContaining(
          "The stored text of config-main.txt can't be read.",
        ) as string,
      });
      const both = await store.newestLive([main, shared]);
      expect((await store.readable(both)).map(({ path }) => path)).toEqual(['global-settings.txt']);
      // The list of all configs asks for it again and again.
      expect(log).toHaveBeenCalledTimes(1);
      expect(await textsOf(await store.newestLive([shared]))).toEqual({
        'global-settings.txt': 'shared',
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(PASSWORD);
      log.mockRestore();
    });
  });

  describe('looks', () => {
    it('stores what is new as one change, and nothing when nothing is', async () => {
      await store.saveLook(
        regimentId,
        at(1),
        [seen('config-main.txt', 'one'), seen('event/round-rules.txt', 'rules')],
        [],
      );
      await store.saveLook(
        regimentId,
        at(2),
        [seen('config-main.txt', null, 3), seen('event/round-rules.txt', null, 5)],
        [],
      );

      const rows = await dataSource.getRepository(GameConfigChange).findBy({ regimentId });
      const found = rows.map(({ id }) => id);
      expect(await store.changes(regimentId, found)).toMatchObject([
        { kind: Kind.Found, by: null, outcome: Outcome.Done, finishedAt: at(1) },
      ]);
      expect((await store.versionsOf(found[0])).map(({ path }) => path)).toEqual([
        'config-main.txt',
        'event/round-rules.txt',
      ]);
      expect(await store.files(regimentId)).toMatchObject([
        { path: 'config-main.txt', isConfig: true, serverSize: 3, seenAt: at(2) },
        { path: 'event/round-rules.txt', isConfig: false, serverSize: 5, seenAt: at(2) },
      ]);
    });

    it('tells two files apart whose names differ only in case, as the server does', async () => {
      await store.saveLook(
        regimentId,
        at(1),
        [seen('config-main.txt', 'small'), seen('config-Main.txt', 'big')],
        [],
      );
      expect(await store.files(regimentId)).toHaveLength(2);
    });

    it('keeps a config a config, and its history, when the file is gone', async () => {
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', 'one')], []);
      const id = await idOf('config-main.txt');
      await store.saveLook(
        regimentId,
        at(2),
        [{ ...seen('config-main.txt', 'no round in here'), isConfig: false }],
        [],
      );
      await store.saveLook(regimentId, at(3), [], [id]);

      expect(await store.file(regimentId, id)).toMatchObject({
        isConfig: true,
        serverSize: null,
        seenAt: at(3),
      });
      expect(await textsOf(await store.newestLive([id]))).toEqual({
        'config-main.txt': 'no round in here',
      });
    });

    it('only counts as complete when every file was seen', async () => {
      expect(await store.lastCompleteLook(regimentId)).toBeNull();
      const both = [seen('config-main.txt', 'one'), seen('global-settings.txt', 'two')];
      await store.saveLook(regimentId, at(1), both, []);
      // The panel stopped answering after the first file.
      await store.saveLook(regimentId, at(5), [both[0]], []);

      expect(await store.lastCompleteLook(regimentId)).toEqual(at(1));
    });
  });

  describe('drafts', () => {
    let main: string;

    beforeEach(async () => {
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', 'live')], []);
      main = await idOf('config-main.txt');
    });

    it('lets one of two officers through who save at the same moment, every time', async () => {
      let open: number | null = null;
      for (let round = 0; round < 15; round++) {
        const results: DraftResult[] = await Promise.all([
          draft(main, nolt, open, `Nolt ${round}`),
          draft(main, reed, open, `Reed ${round}`),
        ]);
        const winners = results.flatMap((result) => (result.saved ? [result.change] : []));
        const losers = results.flatMap((result) => (result.saved ? [] : [result.newer]));

        expect(winners).toHaveLength(1);
        // The one who lost hears whose draft is there now, and when it was saved.
        expect(losers).toEqual(winners);
        expect(['Nolt', 'Reed']).toContain(winners[0].by);
        expect((await store.file(regimentId, main))?.draftChangeId).toBe(winners[0].id);
        open = winners[0].id;
      }
      // Nothing of a refused save is left behind.
      expect(await dataSource.getRepository(GameConfigChange).countBy({ configId: main })).toBe(15);
    });

    it('never saves over a draft the officer has not seen', async () => {
      const first = await draft(main, nolt, null, 'first');
      expect(first.saved).toBe(true);

      expect(await draft(main, reed, null, 'blind')).toMatchObject({
        saved: false,
        newer: { by: 'Nolt' },
      });
    });

    it('says so when the draft is gone and there is no newer one to show', async () => {
      const first = await draft(main, nolt, null, 'first');
      const id = numberOf(first);
      expect(await store.clearDraft(main, id)).toBe(true);
      expect(await store.clearDraft(main, id)).toBe(false);

      expect(await draft(main, reed, id, 'second')).toEqual({ saved: false, newer: null });
      expect(await textsOf(await store.versionsOf(id))).toEqual({ 'config-main.txt': 'first' });
    });

    it('does not close a draft that somebody saved in the meantime', async () => {
      const first = await draft(main, nolt, null, 'first');
      const old = numberOf(first);
      await draft(main, reed, old, 'second');

      expect(await store.clearDraft(main, old)).toBe(false);
      expect((await store.file(regimentId, main))?.draftChangeId).not.toBeNull();
    });

    it('survives looks and puts at the same moment', async () => {
      const both = [seen('config-main.txt', 'live'), seen('config-other.txt', 'live')];
      const shared = seen('global-settings.txt', 'shared');
      await store.saveLook(regimentId, at(1), [...both, shared], []);
      const other = await idOf('config-other.txt');
      const global = await idOf('global-settings.txt');
      const bases = new Map(
        (await store.newestLive([main, other, global])).map(({ fileId, id }) => [fileId, id]),
      );
      const withShared = (configId: string, round: number) =>
        store.saveDraft({
          regimentId,
          configId,
          memberId: nolt,
          replaces: null,
          sourceChangeId: null,
          texts: [configId, global].map((fileId) => ({
            fileId,
            bytes: bytes(`${round}`),
            baseVersionId: bases.get(fileId),
          })),
        });

      for (let round = 0; round < 15; round++) {
        const files = [shared, ...both].map((file) => ({ ...file, newText: bytes(`${round}`) }));
        const [first, second] = await Promise.all([
          withShared(main, round),
          withShared(other, round),
          store.saveLook(regimentId, at(2), files, []),
          put(main, { 'global-settings.txt': `put ${round}`, 'config-main.txt': `put ${round}` }),
          store.forgetSent(global),
        ]);
        await store.clearDraft(main, numberOf(first));
        await store.clearDraft(other, numberOf(second));
      }
    });
  });

  describe('new configs', () => {
    it('start as a draft that is not on the server', async () => {
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', 'live')], []);
      const main = await idOf('config-main.txt');
      const made = await store.createConfig({
        regimentId,
        path: 'config-friday-night.txt',
        title: 'Friday night',
        memberId: nolt,
        copiedFromId: main,
        text: bytes('a copy'),
      });

      expect(await store.file(regimentId, made!.id)).toMatchObject({
        title: 'Friday night',
        isConfig: true,
        copiedFromId: main,
        serverSize: null,
        draftChangeId: made!.change,
      });
      expect(await store.newestLive([made!.id])).toEqual([]);
      const state = await store.stateAfter({ id: made!.change, kind: Kind.Draft }, [made!.id]);
      expect(await textsOf(state)).toEqual({ 'config-friday-night.txt': 'a copy' });
    });

    it('never take over a file that is already there, not even at the same moment', async () => {
      const config = {
        regimentId,
        path: 'config-friday-night.txt',
        title: 'Friday night',
        memberId: nolt,
        copiedFromId: null,
        text: bytes('a copy'),
      };
      const made = await Promise.all([store.createConfig(config), store.createConfig(config)]);

      expect(made.filter(Boolean)).toHaveLength(1);
      expect(await store.createConfig(config)).toBeNull();
      expect(await dataSource.getRepository(GameConfigChange).countBy({ regimentId })).toBe(1);
    });
  });

  describe('earlier states', () => {
    it('are worked out from what had arrived by then, never from what had not', async () => {
      await store.saveLook(
        regimentId,
        at(1),
        [seen('config-main.txt', 'main 1'), seen('global-settings.txt', 'shared 1')],
        [],
      );
      const main = await idOf('config-main.txt');
      const shared = await idOf('global-settings.txt');
      const [{ changeId: first }] = await store.newestLive([main]);
      const second = await put(main, { 'config-main.txt': 'main 2' });
      const lost = await put(main, { 'config-main.txt': 'main 3' }, false);
      await store.closeChange(lost, Outcome.NotWritten, new Date());
      const third = await put(main, { 'global-settings.txt': 'shared 2' });

      const after = async (id: number) =>
        textsOf(await store.stateAfter({ id, kind: Kind.Put }, [main, shared]));

      expect(await after(first)).toEqual({
        'config-main.txt': 'main 1',
        'global-settings.txt': 'shared 1',
      });
      expect(await after(second)).toEqual({
        'config-main.txt': 'main 2',
        'global-settings.txt': 'shared 1',
      });
      expect(await after(lost)).toEqual(await after(second));
      expect(await after(third)).toEqual(await textsOf(await store.newestLive([main, shared])));
    });

    it('of a draft are its own files and the live ones for the rest', async () => {
      await store.saveLook(
        regimentId,
        at(1),
        [seen('config-main.txt', 'main 1'), seen('global-settings.txt', 'shared 1')],
        [],
      );
      const main = await idOf('config-main.txt');
      const shared = await idOf('global-settings.txt');
      const saved = await draft(main, nolt, null, 'main draft');
      await put(main, { 'global-settings.txt': 'shared 2' });

      const id = numberOf(saved);
      expect(
        await textsOf(await store.stateAfter({ id, kind: Kind.Draft }, [main, shared])),
      ).toEqual({ 'config-main.txt': 'main draft', 'global-settings.txt': 'shared 2' });
    });
  });

  describe('the journal', () => {
    let main: string;

    beforeEach(async () => {
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', 'a long text')], []);
      main = await idOf('config-main.txt');
    });

    it('holds a put open until somebody knows how it ended, and closes it once', async () => {
      const change = await put(main, { 'config-main.txt': 'new' }, false);
      await store.markSent(change, main, at(3));

      expect(await store.versionsOf(change)).toMatchObject([{ sentAt: at(3), liveAt: null }]);
      expect(await store.openChange(regimentId)).toMatchObject({
        id: change,
        by: 'Nolt',
        sentAt: at(3),
        finishedAt: null,
        outcome: null,
      });
      expect(await textsOf(await store.newestLive([main]))).toEqual({
        'config-main.txt': 'a long text',
      });

      await store.closeChange(change, Outcome.NotWritten, at(4));
      await store.closeChange(change, Outcome.Done, at(5));
      expect(await store.openChange(regimentId)).toBeNull();
      expect(await store.changes(regimentId, [change])).toMatchObject([
        { outcome: Outcome.NotWritten, finishedAt: at(4) },
      ]);
    });

    it('stores nothing of a change when one of its texts cannot be stored', async () => {
      await expect(
        store.addChange({
          regimentId,
          kind: Kind.Put,
          configId: main,
          memberId: nolt,
          texts: [
            { fileId: main, bytes: bytes('new') },
            { fileId: 'NoSuchFile00', bytes: bytes('new') },
          ],
        }),
      ).rejects.toThrow();
      expect(await store.openChange(regimentId)).toBeNull();
    });

    it('knows which files are incomplete, and what was meant to be in them', async () => {
      await store.saveLook(regimentId, at(2), [seen('config-late.txt', 'untouched')], []);
      const change = await put(
        main,
        { 'config-main.txt': 'the whole new text', 'config-late.txt': 'never got its turn' },
        false,
      );
      await store.markSent(change, main, at(3));
      // Nobody knows yet how it ends.
      expect(await store.cutOff(regimentId)).toEqual([]);
      await store.closeChange(change, Outcome.CutOff, new Date());
      const cut = await store.cutOff(regimentId);
      expect(await textsOf(cut)).toEqual({ 'config-main.txt': 'the whole new text' });

      // The next one never got its turn either, so the rest of the first is still there.
      const next = await put(main, { 'config-main.txt': 'the next text' }, false);
      await store.closeChange(next, Outcome.NotWritten, new Date());
      expect(await textsOf(await store.cutOff(regimentId))).toEqual({
        'config-main.txt': 'the whole new text',
      });
      await store.markSent(next, main, at(5));
      expect(await textsOf(await store.cutOff(regimentId))).toEqual({
        'config-main.txt': 'the next text',
      });
      await store.forgetSent(main, next);
      expect((await store.cutOff(regimentId)).map(({ changeId }) => changeId)).toEqual([change]);

      await put(main, { 'config-main.txt': 'a long text' });
      expect(await store.cutOff(regimentId)).toEqual([]);
    });

    it('forgets that a file is incomplete once somebody repaired it', async () => {
      for (const text of ['one', 'two']) {
        const change = await put(main, { 'config-main.txt': text }, false);
        await store.markSent(change, main, at(3));
        await store.closeChange(change, Outcome.CutOff, new Date());
      }
      expect(await store.cutOff(regimentId)).toHaveLength(1);
      await store.forgetSent(main);
      expect(await store.cutOff(regimentId)).toEqual([]);
    });

    it('remembers what the server starts with, and only believes changes that worked', async () => {
      expect(await store.lastStart(regimentId)).toBeNull();
      const start = (startFile: string, outcome?: Outcome) =>
        store.addChange({
          regimentId,
          kind: Kind.Start,
          configId: main,
          memberId: nolt,
          startFile,
          startFileBefore: null,
          outcome,
        });
      const done = await start('config-main.txt', Outcome.Done);
      await start('config-training.txt', Outcome.NotWritten);
      const open = await start('config-xmas.txt');

      expect(await store.lastStart(regimentId)).toMatchObject({
        id: done,
        startFile: 'config-main.txt',
      });
      expect((await store.openChange(regimentId))?.id).toBe(open);
    });

    it('still names somebody who has left the regiment', async () => {
      const change = await put(main, { 'config-main.txt': 'new' });
      const members = dataSource.getRepository(Member);
      await members.softDelete(nolt);
      try {
        expect((await store.changes(regimentId, [change]))[0].by).toBe('Nolt');
      } finally {
        await members.restore(nolt);
      }
    });
  });

  describe('the history', () => {
    it('comes page by page and never loads a text, however long it is', async () => {
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', 'version 0')], []);
      const main = await idOf('config-main.txt');
      for (let i = 1; i < 50; i++) await put(main, { 'config-main.txt': `version ${i}` });

      const config = (await store.file(regimentId, main))!;
      const numbers: number[] = [];
      const queries = await queriesOf(async () => {
        let before: number | undefined;
        for (let more = true; more;) {
          const page = await store.history(config, [], { before, limit: 30 });
          numbers.push(...page.changes.map(({ id }) => id));
          expect(page.changes.every(({ files }) => files.length === 1)).toBe(true);
          before = numbers.at(-1);
          more = page.more;
        }
        await store.files(regimentId);
        await store.newestLive([main]);
        await store.cutOff(regimentId);
        await store.stateAfter({ id: numbers[10], kind: Kind.Put }, [main]);
      });

      expect(numbers).toHaveLength(50);
      expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => b - a));
      expect(queries.length).toBeGreaterThan(0);
      expect(queries.filter((query) => query.includes('content'))).toEqual([]);
    });

    it("shows a shared file's changes in every config that reads it, but no foreign drafts", async () => {
      await store.saveLook(
        regimentId,
        at(1),
        [
          seen('config-main.txt', 'main'),
          seen('config-training.txt', 'training'),
          seen('global-settings.txt', 'shared'),
        ],
        [],
      );
      const main = (await store.files(regimentId)).find(({ path }) => path === 'config-main.txt')!;
      const training = await idOf('config-training.txt');
      const shared = await idOf('global-settings.txt');
      const viaTraining = await put(training, { 'global-settings.txt': 'shared 2' });
      const unrelated = await put(training, { 'config-training.txt': 'training 2' });
      const foreign = await store.saveDraft({
        regimentId,
        configId: training,
        memberId: reed,
        replaces: null,
        sourceChangeId: null,
        texts: [{ fileId: shared, bytes: bytes('shared draft') }],
      });
      const own = await draft(main.id, reed, null, 'main draft');
      const away = await store.addChange({
        regimentId,
        kind: Kind.Start,
        configId: training,
        memberId: nolt,
        startFile: 'config-training.txt',
        startFileBefore: 'config-main.txt',
        outcome: Outcome.Done,
      });

      const { changes, more } = await store.history(main, [shared], { limit: 30 });

      expect(more).toBe(false);
      expect(changes.map(({ id }) => id).slice(0, 3)).toEqual([away, numberOf(own), viaTraining]);
      expect(changes).toHaveLength(4);
      expect(changes.map(({ id }) => id)).not.toContain(unrelated);
      expect(changes.map(({ id }) => id)).not.toContain(numberOf(foreign));
      expect(changes[2]).toMatchObject({ configId: training, by: 'Nolt' });
      expect(changes[2].files.map(({ path }) => path)).toEqual(['global-settings.txt']);
    });

    it('says whether a put sent a draft or went back', async () => {
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', 'main')], []);
      const main = await idOf('config-main.txt');
      const saved = await draft(main, nolt, null, 'draft');
      const source = numberOf(saved);
      const change = await store.addChange({
        regimentId,
        kind: Kind.Put,
        configId: main,
        memberId: nolt,
        sourceChangeId: source,
      });

      expect(await store.changes(regimentId, [change])).toMatchObject([
        { sourceChangeId: source, sourceKind: Kind.Draft },
      ]);
    });
  });

  describe('marks', () => {
    const passwordIn = (text: string) => valuesByMark([text], store.markOf);

    it('lead back to their value, even when only an old text still has it', async () => {
      const old = `server_admin_password ${PASSWORD}\r\n`;
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', old)], []);
      const main = await idOf('config-main.txt');
      for (let i = 0; i < 25; i++) {
        const text = `server_admin_password not-a-real-one-${i}\r\n`;
        await put(main, { 'config-main.txt': text });
      }

      const mark = store.markOf(PASSWORD);
      expect(await store.resolveMark(regimentId, mark, [main], passwordIn)).toEqual({
        value: { value: PASSWORD, setting: 'server_admin_password', text: 0 },
        path: 'config-main.txt',
      });
      // A copied config keeps the marks of the file it was made from.
      expect(await store.resolveMark(regimentId, mark, [], passwordIn)).not.toBeNull();
    });

    it('that nothing explains stay unexplained', async () => {
      await store.saveLook(regimentId, at(1), [seen('config-main.txt', 'server_name x')], []);
      expect(
        await store.resolveMark(regimentId, store.markOf('never-stored'), [], passwordIn),
      ).toBeNull();
    });
  });

  it('counts a text once, however many files and changes have it', async () => {
    const both = [seen('config-main.txt', 'one'), seen('config-training.txt', 'one')];
    await store.saveLook(regimentId, at(1), both, []);
    const main = await idOf('config-main.txt');
    await put(main, { 'config-main.txt': 'two' });
    await put(main, { 'config-main.txt': 'one' });
    const first = numberOf(await draft(main, nolt, null, 'three'));
    await draft(main, nolt, first, 'two');

    // One that was on the server counts as that, also when a newer draft has the same text.
    const texts = await store.withBytes(await store.everyText(regimentId));
    expect(texts.map(({ bytes: text, liveAt }) => [text.toString(), liveAt !== null])).toEqual([
      ['one', true],
      ['two', true],
      ['three', false],
    ]);
  });

  // Last: it empties the tables on the way.
  it('has a migration that can be undone and run again, and matches the entities', async () => {
    const executed = async () =>
      (await dataSource.query<{ name: string }[]>('SELECT name FROM typeorm_migrations')).map(
        ({ name }) => name,
      );
    const tables = async () =>
      (await dataSource.query<unknown[]>("SHOW TABLES LIKE 'game\\_config\\_%'")).length;
    const drift = async () =>
      (await dataSource.driver.createSchemaBuilder().log()).upQueries.filter(({ query }) =>
        query.includes('game_config'),
      );

    expect(await drift()).toEqual([]);
    try {
      // A later migration has to go first, as on a real rollback.
      while ((await executed()).includes(MIGRATION)) await dataSource.undoLastMigration();
      expect(await tables()).toBe(0);
    } finally {
      await dataSource.runMigrations();
    }
    expect(await tables()).toBe(3);
    expect(await drift()).toEqual([]);
  }, 60_000);
});
