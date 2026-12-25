import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource, In } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuditAction } from '../src/audit/entities/audit-action.entity';
import { AuditLogEntry } from '../src/audit/entities/audit-log-entry.entity';
import { DiscordIdentity } from '../src/auth/entities/discord-identity.entity';
import { AuthzService } from '../src/authz/authz.service';
import { RolePermission } from '../src/authz/entities/role-permission.entity';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import {
  Capability,
  GameConfigChangeKind as Kind,
  MemberRole,
  MemberStatus,
} from '../src/common/enums';
import { ConfigLibraryService } from '../src/game-server/configs/config-library.service';
import { ConfigStoreService } from '../src/game-server/configs/config-store.service';
import { valuesByMark } from '../src/game-server/configs/config-text';
import {
  ConfigDetailDto,
  ConfigFileTextDto,
} from '../src/game-server/configs/dto/config-detail.dto';
import { DraftFileDto, SavedDraftDto } from '../src/game-server/configs/dto/config-edit.dto';
import { ConfigHistoryDto } from '../src/game-server/configs/dto/config-history.dto';
import { ConfigListDto, ConfigSummaryDto } from '../src/game-server/configs/dto/config-list.dto';
import { PutPlanDto } from '../src/game-server/configs/dto/config-put.dto';
import { GameConfigsController } from '../src/game-server/configs/game-configs.controller';
import { acceptLargeDrafts } from '../src/game-server/configs/large-drafts';
import { GameConfigChange } from '../src/game-server/entities/game-config-change.entity';
import { GameConfigFile } from '../src/game-server/entities/game-config-file.entity';
import { GamePanel, GamePanelError } from '../src/game-server/panel/game-panel';
import { MOCK_CONFIG_FILES } from '../src/game-server/panel/mock-config-files';
import { MockGamePanel } from '../src/game-server/panel/mock-game-panel';
import { Member } from '../src/members/entities/member.entity';
import { Rank } from '../src/ranks/entities/rank.entity';
import { Regiment } from '../src/regiments/entities/regiment.entity';

/**
 * E2E for the game server's configs as staff edit them: who may do it, what
 * happens to two officers with the same draft, and where a password can and can't
 * turn up. The filter, the strict pipe and the body limit are those of `main.ts`,
 * because the pages depend on what they answer.
 *
 * ⚠️ The panel is overridden, for the reason given in game-server.e2e-spec.ts.
 */
const DISCORD_ID_NOLT = '900900900900900841';
const DISCORD_ID_REED = '900900900900900842';
const DISCORD_ID_HELPER = '900900900900900843';
const ALL_DISCORD_IDS = [DISCORD_ID_NOLT, DISCORD_ID_REED, DISCORD_ID_HELPER];

const TYPED_PASSWORD = 'not-a-real-password-1';
const MARK = /KEPT-VALUE-[0-9a-f]{16}/g;
const TAKES_BACK =
  'This config was changed on the server after the draft was started. ' +
  'Putting the draft there takes that change back.';

/** Everything a request can do to the game server. */
const PANEL_CALLS = [
  'snapshot',
  'sendPowerSignal',
  'reinstall',
  'listConfigFiles',
  'readConfigFile',
  'writeConfigFile',
  'startConfig',
  'setStartConfig',
] as const;

describe('Game server configs (e2e, simulated panel)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let store: ConfigStoreService;
  let panel: MockGamePanel;
  let panelCalls: jest.SpyInstance[];
  let regimentId: string;
  let nolt: string;
  let reed: string;
  let helper: string;
  /** What Moderators may do in the seeded database. The suites that run next count on it. */
  let seededPermissions: RolePermission[];

  type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
  const call = (token: string, method: Method, path: string, body?: object) => {
    const sent = request(app.getHttpServer())
      [method](`/api/game-server/configs${path}`)
      .set({ Authorization: `Bearer ${token}` });
    return body ? sent.send(body) : sent;
  };

  const list = async (token = nolt): Promise<ConfigListDto> =>
    (await call(token, 'get', '').expect(200)).body;
  const summary = async (file: string): Promise<ConfigSummaryDto> => {
    const found = (await list()).configs.find((config) => config.file === file);
    if (!found) throw new Error(`${file} is not in the list`);
    return found;
  };
  const idOf = async (file: string) => (await summary(file)).id;
  const open = async (id: string, change?: number): Promise<ConfigDetailDto> =>
    (await call(nolt, 'get', `/${id}${change ? `?change=${change}` : ''}`).expect(200)).body;
  const historyOf = async (id: string, query = ''): Promise<ConfigHistoryDto> =>
    (await call(nolt, 'get', `/${id}/history${query}`).expect(200)).body;

  type Edit = [string | RegExp, string];
  /** Every file that was shown, with some of the text replaced. */
  const edited = (files: ConfigFileTextDto[], ...edits: Edit[]): DraftFileDto[] =>
    files
      .filter(({ content }) => content !== null)
      .map(({ name, content, change }) => ({
        name,
        content: edits.reduce((text, [from, to]) => text.replace(from, to), content!),
        from: change,
      }));
  const save = (
    token: string,
    id: string,
    basedOn: number | null,
    files: DraftFileDto[],
    replace?: number | null,
  ) => call(token, 'put', `/${id}/draft`, { basedOn, files, replace });
  /** What the editor sends of it: the main file, what its draft holds, and what was changed. */
  const saveFrom = (
    token: string,
    { config, shows, change, files }: ConfigDetailDto,
    edits: Edit[],
    replace?: number | null,
  ) => {
    const isDraft = shows === 'draft';
    const sent = edited(files, ...edits).filter(
      ({ name, content, from }, index) =>
        index === 0 || (isDraft && from === change) || content !== contentOf(files, name),
    );
    return call(token, 'put', `/${config.id}/draft`, {
      basedOn: isDraft ? change : null,
      ...(!isDraft && { startedFrom: change }),
      files: sent,
      replace,
    });
  };

  const contentOf = (files: ConfigFileTextDto[], name: string): string =>
    files.find((file) => file.name === name)!.content!;
  /** The mark that stands behind a setting, on a line that is switched on. */
  const markBehind = (text: string, setting: string): string =>
    new RegExp(`^${setting} (${MARK.source})`, 'm').exec(text)![1];

  /** What is stored, decrypted: file name and text. */
  const storedTexts = async (change: number): Promise<Record<string, string>> => {
    const versions = await store.withBytes(await store.versionsOf(change));
    return Object.fromEntries(versions.map(({ path, bytes }) => [path, bytes.toString('utf8')]));
  };
  const planOf = async (id: string, change: number, token = nolt): Promise<PutPlanDto> =>
    (await call(token, 'post', `/${id}/put/preview`, { change }).expect(200)).body;
  const put = async (token: string, id: string, change: number) => {
    const { expects } = await planOf(id, change, token);
    return call(token, 'post', `/${id}/put`, { change, expects });
  };
  const audits = (action: string) =>
    dataSource.getRepository(AuditLogEntry).find({
      where: { regimentId, action: `game_server.${action}` },
      order: { id: 'DESC' },
    });

  /** Every password and webhook in the simulated files. */
  const secrets = [
    ...valuesByMark(Object.values(MOCK_CONFIG_FILES), (value) => value).values(),
  ].map(({ value }) => value);
  const expectNoSecretIn = (answer: unknown) => {
    const text = JSON.stringify(answer);
    for (const secret of [...secrets, TYPED_PASSWORD]) expect(text).not.toContain(secret);
  };

  const grant = async (capabilities: Capability[]) => {
    const permissions = dataSource.getRepository(RolePermission);
    const role = MemberRole.Moderator;
    for (const capability of Object.values(Capability)) {
      await permissions.update(
        { regimentId, role, capability },
        { granted: capabilities.includes(capability) },
      );
    }
    app.get(AuthzService).invalidate();
  };

  async function createMember(
    discordUserId: string,
    inGameName: string,
    role: MemberRole,
  ): Promise<string> {
    const identities = dataSource.getRepository(DiscordIdentity);
    const identity = await identities.save(
      identities.create({
        discordUserId,
        discordTag: `@gc_${discordUserId}`,
        discordUsername: `gc_${discordUserId}`,
        email: `gc_${discordUserId}@example.com`,
        accessToken: 'at',
        refreshToken: 'rt',
      }),
    );
    const rank = await dataSource.getRepository(Rank).findOneOrFail({ where: { regimentId } });
    const members = dataSource.getRepository(Member);
    await members.save(
      members.create({
        regimentId,
        rankId: rank.id,
        discordIdentityId: identity.id,
        inGameName,
        role,
        status: MemberStatus.Active,
        discordLinked: true,
      }),
    );
    return app.get(JwtService).signAsync({ sub: identity.id });
  }

  async function forgetConfigs(): Promise<void> {
    await dataSource.getRepository(GameConfigChange).delete({ regimentId });
    await dataSource.getRepository(GameConfigFile).delete({ regimentId });
    const entries = dataSource.getRepository(AuditLogEntry);
    await entries.delete({ regimentId, targetType: 'game_config' });
  }

  async function removeMembers(): Promise<void> {
    const identities = await dataSource
      .getRepository(DiscordIdentity)
      .find({ where: { discordUserId: In(ALL_DISCORD_IDS) } });
    const ids = identities.map(({ id }) => id);
    if (ids.length === 0) return;
    await dataSource.getRepository(Member).delete({ discordIdentityId: In(ids) });
    await dataSource.getRepository(DiscordIdentity).delete({ id: In(ids) });
  }

  beforeAll(async () => {
    panel = new MockGamePanel(40);
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GamePanel)
      .useValue(panel)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    acceptLargeDrafts(app, 'api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    dataSource = app.get(DataSource);
    store = app.get(ConfigStoreService);
    regimentId = (await dataSource.getRepository(Regiment).findOneOrFail({ where: {} })).id;
    seededPermissions = await dataSource
      .getRepository(RolePermission)
      .find({ where: { regimentId, role: MemberRole.Moderator } });

    await removeMembers();
    nolt = await createMember(DISCORD_ID_NOLT, 'Nolt', MemberRole.Admin);
    reed = await createMember(DISCORD_ID_REED, 'Reed', MemberRole.Admin);
    helper = await createMember(DISCORD_ID_HELPER, 'Helper', MemberRole.Moderator);
  });

  beforeEach(async () => {
    await forgetConfigs();
    for (const { path } of await panel.listConfigFiles()) panel.changeFromOutside(path, null);
    for (const [path, text] of Object.entries(MOCK_CONFIG_FILES)) {
      panel.changeFromOutside(path, text);
    }
    await panel.setStartConfig('config-main.txt');
    await call(nolt, 'post', '/check').expect(200);
    panelCalls = PANEL_CALLS.map((name) => jest.spyOn(panel, name));
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await forgetConfigs();
    await dataSource.getRepository(RolePermission).save(seededPermissions);
    await removeMembers();
    await app.close();
  });

  const expectNoPanelCall = () => {
    for (const spy of panelCalls) expect(spy).not.toHaveBeenCalled();
  };

  describe('who may use it', () => {
    const ID = 'NoSuchConfig';
    const ROUTES: [Method, string, object | undefined][] = [
      ['get', '', undefined],
      ['post', '/check', {}],
      ['post', '', { title: 'Friday', file: 'config-friday.txt', copyOf: ID }],
      ['patch', `/${ID}`, { title: 'Friday' }],
      ['get', `/${ID}`, undefined],
      [
        'put',
        `/${ID}/draft`,
        { basedOn: null, files: [{ name: 'config-a.txt', content: 'x', from: null }] },
      ],
      ['delete', `/${ID}/draft?change=1`, undefined],
      ['post', `/${ID}/put/preview`, { change: 1 }],
      ['post', `/${ID}/put`, { change: 1, expects: {} }],
      ['get', `/${ID}/history`, undefined],
      ['put', '/start', { configId: ID, insteadOf: null }],
      ['post', `/${ID}/reveal`, { mark: 'KEPT-VALUE-0123456789abcdef' }],
      ['post', `/${ID}/download`, { change: 1, file: 'config-a.txt' }],
    ];

    it('names every route there is', () => {
      const handlers = Object.getOwnPropertyNames(GameConfigsController.prototype);
      expect(ROUTES).toHaveLength(handlers.filter((name) => name !== 'constructor').length);
    });

    it.each(ROUTES)('%s %s needs configure_game_server', async (method, path, body) => {
      await request(app.getHttpServer())[method](`/api/game-server/configs${path}`).expect(401);

      // Every other right together, those over the server's power buttons included.
      await grant(
        Object.values(Capability).filter((right) => right !== Capability.ConfigureGameServer),
      );
      await call(helper, method, path, body).expect(403);
      expectNoPanelCall();

      await grant([Capability.ConfigureGameServer]);
      const { status } = await call(helper, method, path, body);
      expect([200, 404]).toContain(status);
    });
  });

  describe('the list', () => {
    it('has the start config first and the rest by name, and says what each is doing', async () => {
      const answer = await list();

      expect(answer.configs.map(({ title }) => title)).toEqual([
        'Main',
        'Default',
        'Event night',
        'Training',
      ]);
      expect(answer.configs[0]).toMatchObject({
        file: 'config-main.txt',
        archived: false,
        onServer: true,
        health: 'ok',
        missingFiles: [],
        changedOutside: true,
        firstSeen: true,
        changedBy: null,
        draft: null,
        works: null,
      });
      expect(answer).toMatchObject({
        start: { file: 'config-main.txt', configId: answer.configs[0].id, editable: true },
        canWrite: true,
        serverProblem: null,
        busy: null,
      });
      expect(answer.seenAt).not.toBeNull();
    });

    it('tells a config that was changed elsewhere from one it has only just met', async () => {
      const shared = 'event/round-rules.txt';
      panel.changeFromOutside(shared, `${MOCK_CONFIG_FILES[shared]}\n# Changed on the panel`);
      const { body } = await call(nolt, 'post', '/check').expect(200);

      const seen = body.configs.map(({ title, changedOutside, firstSeen }: ConfigSummaryDto) => [
        title,
        changedOutside,
        firstSeen,
      ]);
      expect(seen).toEqual([
        ['Main', true, true],
        ['Default', true, true],
        ['Event night', true, false],
        ['Training', true, true],
      ]);
    });

    it('says when a config reads a shared file that is not there', async () => {
      panel.changeFromOutside('event/round-rules.txt', null);
      const { body } = await call(nolt, 'post', '/check').expect(200);

      const event = body.configs.find(
        ({ file }: ConfigSummaryDto) => file === 'config-event-night.txt',
      );
      expect(event).toMatchObject({
        health: 'missing_file',
        missingFiles: ['event/round-rules.txt'],
      });
      const { files, live } = await open(event.id);
      expect(files[2]).toEqual({
        name: 'event/round-rules.txt',
        version: null,
        change: null,
        base: null,
        content: null,
        today: null,
        missing: true,
        readable: true,
      });
      expect(live[2]).toEqual(files[2]);
      // Nor does a draft pretend that the last known text is still there.
      await save(nolt, event.id, null, edited(files)).expect(200);
      expect((await open(event.id)).files[2]).toEqual(files[2]);
    });

    it('says when a config stops in the middle of a round, and lets somebody repair it', async () => {
      const file = 'config-training.txt';
      const text = MOCK_CONFIG_FILES[file];
      panel.changeFromOutside(file, text.slice(0, text.lastIndexOf('!map_rotation end')));
      await call(nolt, 'post', '/check').expect(200);
      const { id, health } = await summary(file);
      expect(health).toBe('broken');

      const start = { configId: id, insteadOf: 'config-main.txt' };
      const { body: refused } = await call(nolt, 'put', '/start', start).expect(422);
      expect(refused).toMatchObject({
        code: 'not_ready',
        details: { problems: [expect.stringContaining('Repair it in the editor first')] },
      });

      const { files } = await open(id);
      const whole = files.map((each) =>
        each.name === file ? { ...each, content: `${each.content}!map_rotation end\r\n` } : each,
      );
      const { body: draft } = await save(nolt, id, null, edited(whole)).expect(200);
      await put(nolt, id, draft.change);
      expect(await summary(file)).toMatchObject({ health: 'ok' });
      await call(nolt, 'put', '/start', start).expect(200);
    });

    it('still opens a config whose file is gone, and keeps its history', async () => {
      const id = await idOf('config-training.txt');
      panel.changeFromOutside('config-training.txt', null);
      await call(nolt, 'post', '/check').expect(200);

      expect(await summary('config-training.txt')).toMatchObject({ onServer: false });
      expect(await open(id)).toMatchObject({
        shows: 'live',
        change: null,
        files: [{ name: 'config-training.txt', missing: true, version: null, content: null }],
        live: [],
      });
      const { changes } = await historyOf(id);
      expect(changes).toHaveLength(1);
      expect(changes[0].isLive).toBe(false);
      expect((await open(id, changes[0].id)).files[0].missing).toBe(false);
    });
  });

  describe('drafts', () => {
    it('work from start to end while the hosting panel is silent, and never ask it', async () => {
      const silent = new Error('nothing may ask the panel here');
      for (const spy of panelCalls) spy.mockRejectedValue(silent);
      const id = await idOf('config-main.txt');
      const { files } = await open(id);

      const { body: saved } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm2'])).expect(
        200,
      );
      expect(saved).toEqual({
        change: expect.any(Number),
        savedAt: expect.any(String),
        savedBy: 'Nolt',
      });
      const again = await open(id);
      expect(again).toMatchObject({ shows: 'draft', change: saved.change, by: 'Nolt' });
      expect(contentOf(again.files, 'config-main.txt')).toContain('SpanishFarm2');
      await call(nolt, 'post', `/${id}/put/preview`, { change: saved.change }).expect(200);
      await historyOf(id);
      const file = 'config-main.txt';
      await call(nolt, 'post', `/${id}/download`, { change: saved.change, file }).expect(200);
      const mark = contentOf(files, file).match(MARK)![0];
      await call(nolt, 'post', `/${id}/reveal`, { mark }).expect(200);
      await call(nolt, 'patch', `/${id}`, { title: 'Weekly' }).expect(200);
      await call(nolt, 'post', '', {
        title: 'Friday night',
        file: 'config-friday-night.txt',
        copyOf: id,
      }).expect(201);
      await call(nolt, 'delete', `/${id}/draft?change=${saved.change}`).expect(204);

      expect((await open(id)).shows).toBe('live');
      expectNoPanelCall();
    });

    it('are stored as the text of the files that were changed', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);

      const { body } = await save(
        nolt,
        id,
        null,
        edited(files, ['server_region europe', 'server_region usa']),
      ).expect(200);

      const stored = await storedTexts(body.change);
      expect(Object.keys(stored)).toEqual(['config-main.txt', 'global-settings.txt']);
      expect(stored['config-main.txt']).toBe(contentOf(files, 'config-main.txt'));
      expect(stored['global-settings.txt']).toBe(
        contentOf(files, 'global-settings.txt').replace('europe', 'usa'),
      );
    });

    it('leave out a shared file nobody touched, so later changes to it are not undone', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm2'])).expect(200);
      expect(Object.keys(await storedTexts(body.change))).toEqual(['config-main.txt']);

      const shared = MOCK_CONFIG_FILES['global-settings.txt'];
      panel.changeFromOutside('global-settings.txt', shared.replace('europe', 'asia'));
      await call(nolt, 'post', '/check').expect(200);

      const later = await open(id);
      expect(contentOf(later.files, 'global-settings.txt')).toContain('server_region asia');
      // Putting the draft there does nothing to that file.
      expect(later.outdated).toBe(false);
    });

    it('are not outdated just because they were saved often', async () => {
      const id = await idOf('config-main.txt');
      let change: number | null = null;
      for (const name of ['One', 'Two', 'Three']) {
        const { files, outdated } = await open(id);
        expect(outdated).toBe(false);
        const next = edited(files, [/^map_name \S+/m, `map_name ${name}`]);
        const saved: SavedDraftDto = (await save(nolt, id, change, next).expect(200)).body;
        change = saved.change;
      }
      expect((await open(id)).outdated).toBe(false);

      // And saving once more does not hide that the server has something else by now.
      const text = MOCK_CONFIG_FILES['config-main.txt'];
      panel.changeFromOutside('config-main.txt', text.replace('Farm', 'Farm2'));
      await call(nolt, 'post', '/check').expect(200);
      for (let i = 0; i < 2; i++) {
        const { files } = await open(id);
        const saved: SavedDraftDto = (await save(nolt, id, change, edited(files)).expect(200)).body;
        change = saved.change;
      }
      expect((await open(id)).outdated).toBe(true);
      expect((await planOf(id, change!)).warnings).toEqual([TAKES_BACK]);
    });

    // The page can be open for hours before somebody saves for the first time.
    it('are outdated when the server changed between opening the page and the first save', async () => {
      const page = await open(await idOf('config-main.txt'));
      const { id } = page.config;
      const text = MOCK_CONFIG_FILES['config-main.txt'];
      panel.changeFromOutside('config-main.txt', text.replace('Highlands', 'Sharpton'));
      await call(nolt, 'post', '/check').expect(200);

      const { body: saved } = await saveFrom(nolt, page, [[/Farm/, 'Farm2']]).expect(200);
      expect((await open(id)).outdated).toBe(true);
      expect((await planOf(id, saved.change)).warnings).toEqual([TAKES_BACK]);
    });

    it('refuse a save over a newer draft, say whose it is, and lose neither', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body: first } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm1'])).expect(
        200,
      );
      const mine = edited(files, [/Farm/, 'Farm2']);

      const { body: refused } = await save(reed, id, null, mine).expect(409);
      expect(refused).toMatchObject({
        message: 'Nolt saved a newer draft.',
        code: 'newer_draft',
        details: { change: first.change, savedAt: first.savedAt, savedBy: 'Nolt' },
      });
      expect((await open(id)).change).toBe(first.change);

      // Only the draft that Reed was shown may be saved over, not one after that.
      const { body: second } = await save(
        nolt,
        id,
        first.change,
        edited(files, [/Farm/, 'Farm3']),
      ).expect(200);
      const again = await save(reed, id, null, mine, first.change).expect(409);
      expect(again.body.details.change).toBe(second.change);

      const { body: third } = await save(reed, id, null, mine, second.change).expect(200);
      expect(third.savedBy).toBe('Reed');
      expect(contentOf((await open(id)).files, 'config-main.txt')).toContain('SpanishFarm2');
      expect(contentOf((await open(id, second.change)).files, 'config-main.txt')).toContain(
        'SpanishFarm3',
      );
    });

    it('let exactly one of two officers through who save at the same moment', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const answers = await Promise.all([
        save(nolt, id, null, edited(files)),
        save(reed, id, null, edited(files)),
      ]);
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    });

    it('can be deleted by whoever sees them, and stay in the history', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body: first } = await save(nolt, id, null, edited(files)).expect(200);
      const { body: second } = await save(reed, id, first.change, edited(files)).expect(200);

      const refused = await call(nolt, 'delete', `/${id}/draft?change=${first.change}`).expect(409);
      expect(refused.body).toMatchObject({
        code: 'newer_draft',
        details: { change: second.change, savedBy: 'Reed' },
      });
      await call(nolt, 'delete', `/${id}/draft?change=${second.change}`).expect(204);

      const gone = await call(nolt, 'delete', `/${id}/draft?change=${second.change}`).expect(409);
      expect(gone.body).toMatchObject({ code: 'newer_draft', details: {} });
      // An officer who still has it open hears that it is gone, and can start a new one.
      const late = await save(reed, id, second.change, edited(files)).expect(409);
      expect(late.body.details).toEqual({});
      await save(reed, id, second.change, edited(files), null).expect(200);

      const { changes } = await historyOf(id);
      expect(changes.map(({ kind, isOpenDraft }) => [kind, isOpenDraft])).toEqual([
        ['draft', true],
        ['draft', false],
        ['draft', false],
        // The first look also notes which config the server starts with.
        ['start', false],
        ['found', false],
      ]);
    });

    it('take only files of this config', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const foreign = {
        name: 'training/melee-rules.txt',
        content: 'round_time_minutes 5',
        from: null,
      };
      const outside = { name: '../bannedplayers.txt', content: 'nobody', from: null };

      const { body } = await save(nolt, id, null, [...edited(files), foreign]).expect(400);
      expect(body.message).toBe(
        'config-main.txt does not read a file called training/melee-rules.txt.',
      );
      const withImport = edited(files, [/^import /m, `import ${outside.name}\r\nimport `]);
      await save(nolt, id, null, [...withImport, outside]).expect(400);
      await save(nolt, id, null, edited(files).slice(1)).expect(400);
      const odd = { name: 'config-main.txt', content: {} as string, from: null };
      await save(nolt, id, null, [odd]).expect(400);

      // A shared file that this config starts to read is one of its files from then on.
      const reading = edited(files, [/^import /m, `import ${foreign.name}\r\nimport `]);
      await save(nolt, id, null, [...reading, foreign]).expect(200);
      expect((await open(id)).files.map(({ name }) => name)).toEqual([
        'config-main.txt',
        'training/melee-rules.txt',
        'global-settings.txt',
      ]);
    });

    it('belong to one config and can not be opened or sent through another', async () => {
      const id = await idOf('config-main.txt');
      const other = await idOf('config-training.txt');
      const { files } = await open(id);
      const { body } = await save(nolt, id, null, edited(files)).expect(200);
      const { change } = body;

      await call(nolt, 'get', `/${other}?change=${change}`).expect(404);
      await call(nolt, 'post', `/${other}/put/preview`, { change }).expect(404);
      await call(nolt, 'post', `/${other}/put`, { change, expects: {} }).expect(404);
      await call(nolt, 'delete', `/${other}/draft?change=${change}`).expect(409);
      const file = 'config-main.txt';
      await call(nolt, 'post', `/${other}/download`, { change, file }).expect(404);
      expect((await open(id)).change).toBe(change);
    });

    it('may read a shared file that is called like a password setting', async () => {
      panel.changeFromOutside('server_password.txt', 'round_time_minutes 5');
      await call(nolt, 'post', '/check').expect(200);
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const reading = edited(files, [/^import /m, 'import server_password.txt\r\nimport ']);
      await save(nolt, id, null, reading).expect(200);
      const { files: saved } = await open(id);
      expect(saved.map(({ name }) => name)).toEqual([
        'config-main.txt',
        'server_password.txt',
        'global-settings.txt',
      ]);
      expect(contentOf(saved, 'server_password.txt')).toBe('round_time_minutes 5');
    });

    it('that read their own main file can be saved, but not put on the server', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const reading = edited(files, [/^import /m, 'import config-main.txt\r\nimport ']);
      const { body } = await save(nolt, id, null, reading).expect(200);
      expect((await open(id)).files).toHaveLength(2);
      const { body: plan } = await call(nolt, 'post', `/${id}/put/preview`, {
        change: body.change,
      }).expect(200);
      expect(plan.problems).toEqual(['config-main.txt reads itself. Take that import line out.']);
    });

    it('are refused with a zero byte in them, because nobody could open them again', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body } = await save(nolt, id, null, edited(files, [/^/, '\0'])).expect(400);
      expect(body.message).toBe("config-main.txt isn't a plain text file.");
      expect((await open(id)).shows).toBe('live');
    });

    // Equal passwords have equal marks, so each line would be a guess with an answer.
    it('can not be used to try out thousands of passwords', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const guesses = Array.from({ length: 201 }, (_, i) => `guess-${i}`);
      const settings = guesses.map((guess) => `#server_password ${guess}`).join('\r\n');
      const addresses = guesses.map((guess) => `discord.com/api/webhooks/1/${guess}`).join(' ');
      for (const lines of [settings, `# ${addresses}`]) {
        const { body } = await save(nolt, id, null, edited(files, [/^/, `${lines}\r\n`])).expect(
          400,
        );
        expect(body.message).toBe('A draft can have at most 200 lines with a password or webhook.');
      }
    });

    it('are in the audit log, however long somebody writes the name of a file', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const long = `${'./'.repeat(40_000)}training/melee-rules.txt`;
      const reading = edited(files, [/^import /m, `import ${long}\r\nimport `]);
      const rules = MOCK_CONFIG_FILES['training/melee-rules.txt'];
      const shared = {
        name: 'training/melee-rules.txt',
        content: `${rules}# a remark\r\n`,
        from: null,
      };
      const { body } = await save(nolt, id, null, [...reading, shared]).expect(200);
      const [entry] = await audits('config_draft_saved');
      expect(entry.detail).toContain(`Draft ${body.change}.`);
      expect(entry.detail).toContain('training/melee-rules.txt: 1 line changed.');
    });

    // Whoever reads the log wants to know what this officer did, not everybody before them.
    it('count in the audit log what changed since the draft before', async () => {
      const id = await idOf('config-main.txt');
      const { files: first } = await open(id);
      let basedOn: number | null = null;
      const lastEntry = async () => (await audits('config_draft_saved'))[0].detail;
      const changedBy = async (...edits: [string | RegExp, string][]) => {
        const { files } = await open(id);
        const { body } = await save(reed, id, basedOn, edited(files, ...edits)).expect(200);
        basedOn = body.change;
        return (await lastEntry())!.replace(`Draft ${body.change}. `, '');
      };

      expect(
        await changedBy(
          [/^server_admin_password \S+/m, `server_admin_password ${TYPED_PASSWORD}`],
          ['map_name SpanishFarm', 'map_name Sharpton'],
          ['server_region europe', 'server_region usa'],
        ),
      ).toBe('config-main.txt: 2 lines changed. global-settings.txt: 1 line changed.');
      expect(await changedBy(['map_name Sharpton', 'map_name GrassyPlains'])).toBe(
        'config-main.txt: 1 line changed.',
      );
      expect(await changedBy(['server_region usa', 'server_region europe'])).toBe(
        'config-main.txt: 0 lines changed. global-settings.txt: 1 line changed.',
      );
      // Nolt never saw Reed's drafts, and saves over the last one.
      const { body } = await save(nolt, id, null, edited(first), basedOn).expect(200);
      expect(await lastEntry()).toBe(`Draft ${body.change}. config-main.txt: 2 lines changed.`);
    });

    it('can be up to 1 MB, and more gets a sentence. Other routes keep their limit', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const padded = (bytes: number) =>
        edited(files, [/^# Public/, `${'# a long comment\r\n'.repeat(bytes / 20)}# Public`]);

      await save(nolt, id, null, padded(900_000)).expect(200);
      const { body } = await save(nolt, id, null, padded(1_100_000)).expect(413);
      expect(body.message).toBe('This is too large to save.');
      const title = 'x'.repeat(110_000);
      const small = await call(nolt, 'patch', `/${id}`, { title }).expect(413);
      expect(small.body.message).toBe('This is too large to save.');
    });
  });

  describe('what a draft was made from', () => {
    const MAIN = 'config-main.txt';
    const EVENT = 'config-event-night.txt';
    const TRAINING = 'config-training.txt';
    const GLOBAL = 'global-settings.txt';
    const MELEE = 'training/melee-rules.txt';
    let main: string;

    beforeEach(async () => (main = await idOf(MAIN)));

    const saved = async (work: request.Test): Promise<number> =>
      (await work.expect(200)).body.change;
    const putAll = async (token: string, id: string, change: number): Promise<number> => {
      const { body } = await put(token, id, change);
      expect(body.outcome).toBe('done');
      return body.change;
    };
    /** Another officer changes a file through one of the configs that read it. */
    const putThrough = async (file: string, ...edits: Edit[]): Promise<number> => {
      const page = await open(await idOf(file));
      return putAll(reed, page.config.id, await saved(saveFrom(reed, page, edits)));
    };
    /** What the page and the put dialog say about a draft that is open. */
    const isWarned = async (id: string) => {
      const { change, outdated } = await open(id);
      const { warnings } = await planOf(id, change!);
      return { outdated, takesBack: warnings.includes(TAKES_BACK) };
    };
    const FINE = { outdated: false, takesBack: false };
    const WARNED = { outdated: true, takesBack: true };
    /** The main file is refused, so only the shared file before it arrives. */
    const putHalf = async (change: number) => {
      const write = MockGamePanel.prototype.writeConfigFile.bind(panel);
      const spy = jest.spyOn(panel, 'writeConfigFile').mockImplementation((path, content) => {
        if (path !== MAIN) return write(path, content);
        return Promise.reject(new GamePanelError('forbidden', 'It needs more rights.'));
      });
      expect((await put(nolt, main, change)).body.outcome).toBe('not_written');
      spy.mockRestore();
    };

    it('is known for each text on the page: the draft that holds it, or what brought it to the server', async () => {
      const { files, change: found } = await open(main);
      expect(files.map(({ change }) => change)).toEqual([found, found]);
      expect(files.map(({ base }) => base)).toEqual([null, null]);

      const region = await putThrough(EVENT, ['server_region europe', 'server_region usa']);
      const draft = await saved(saveFrom(nolt, await open(main), [[/Farm/, 'Farm2']]));
      const page = await open(main);
      expect(page.files.map(({ change }) => change)).toEqual([draft, region]);
      expect(page.live.map(({ change }) => change)).toEqual([found, region]);
      expect(page.files.map(({ base }) => base)).toEqual([found, null]);
    });

    it('does not make it take back a shared file that only somebody else has changed', async () => {
      const page = await open(main);
      await putThrough(EVENT, ['server_region europe', 'server_region usa']);
      const change = await saved(saveFrom(nolt, page, [[/Farm/, 'Farm2']]));

      expect(await isWarned(main)).toEqual(FINE);
      expect((await planOf(main, change)).files.map(({ name }) => name)).toEqual([MAIN]);
      await putAll(nolt, main, change);
      expect((await panel.readConfigFile(GLOBAL)).toString()).toContain('server_region usa');
    });

    it('makes it say so when both have changed the shared file', async () => {
      const page = await open(main);
      await putThrough(EVENT, ['server_region europe', 'server_region usa']);
      const change = await saved(saveFrom(nolt, page, [['duration 15', 'duration 25']]));

      expect(await isWarned(main)).toEqual(WARNED);
      expect((await planOf(main, change)).files).toMatchObject([
        { name: GLOBAL, changedElsewhereSince: true },
      ]);
    });

    it('is no reason to warn of a password that was changed there, as every put keeps it', async () => {
      const setTo = (value: string): Edit => [/^(server_admin_password) \S+/m, `$1 ${value}`];
      await saved(saveFrom(nolt, await open(main), [[/Farm/, 'Farm2']]));
      const [from, to] = setTo('not-a-real-password-8');
      panel.changeFromOutside(MAIN, MOCK_CONFIG_FILES[MAIN].replace(from, to));
      await call(nolt, 'post', '/check').expect(200);
      expect(await isWarned(main)).toEqual(FINE);

      const page = await open(main);
      await saved(saveFrom(nolt, page, [setTo(TYPED_PASSWORD)]));
      expect(await isWarned(main)).toEqual(WARNED);
    });

    it('is no reason to warn of a change that the draft has as well', async () => {
      const page = await open(main);
      await putThrough(MAIN, ['Highlands', 'Sharpton']);
      await saved(saveFrom(nolt, page, [[/Farm/, 'Farm2']]));
      expect(await isWarned(main)).toEqual(WARNED);
      await saved(saveFrom(nolt, await open(main), [['Highlands', 'Sharpton']]));
      expect(await isWarned(main)).toEqual(FINE);
    });

    it('is compared round by round, wherever the rounds stand by now', async () => {
      const timeOf = (map: string, from: number, to: number): Edit => [
        new RegExp(`(?<=map_name ${map}\\s[^!]*round_time_minutes )${from}`),
        `${to}`,
      ];
      const [farm, highlands] = MOCK_CONFIG_FILES[MAIN].match(
        /^# Round \d[^!]*!map_rotation start[^!]*!map_rotation end\r\n/gm,
      )!;
      const page = await open(main);
      // Spanish Farm has 20 minutes too, so that line is in both texts as often as before.
      await putThrough(MAIN, timeOf('Highlands', 25, 20));
      const moved: Edit[] = [
        [farm, ''],
        [highlands, highlands + farm],
        timeOf('FortChristiana', 25, 30),
      ];
      await saved(saveFrom(nolt, page, moved));
      expect(await isWarned(main)).toEqual(WARNED);
      await saved(saveFrom(nolt, await open(main), [timeOf('Highlands', 25, 20)]));
      expect(await isWarned(main)).toEqual(FINE);
    });

    it('is the text that the page showed of each file, however old the draft is', async () => {
      await saved(saveFrom(nolt, await open(main), [[/Farm/, 'Farm2']]));
      await putThrough(EVENT, ['server_region europe', 'server_region usa']);
      const page = await open(main);
      const change = await saved(saveFrom(nolt, page, [['duration 15', 'duration 25']]));

      expect(await isWarned(main)).toEqual(FINE);
      expect((await planOf(main, change)).files).toMatchObject([
        { name: MAIN, changedElsewhereSince: false },
        { name: GLOBAL, changedElsewhereSince: false },
      ]);

      // One file that somebody changed since is enough, and saving again doesn't hide it.
      await putThrough(EVENT, ['server_region usa', 'server_region asia']);
      for (const name of ['One', 'Two']) {
        expect(await isWarned(main)).toEqual(WARNED);
        const next = await open(main);
        await saved(saveFrom(nolt, next, [[/^map_name \S+/m, `map_name ${name}`]]));
      }
      expect(await isWarned(main)).toEqual(WARNED);
    });

    it('is not outdated by what arrived of the draft itself, also after saving it again', async () => {
      const page = await open(main);
      const both: Edit[] = [
        [/Farm/, 'Farm2'],
        ['duration 15', 'duration 25'],
      ];
      await putHalf(await saved(saveFrom(nolt, page, both)));
      expect(await isWarned(main)).toEqual(FINE);

      for (const [before, after] of [
        [25, 35],
        [35, 45],
      ]) {
        const edit: Edit = [`duration ${before}`, `duration ${after}`];
        await saved(saveFrom(nolt, await open(main), [edit]));
        expect(await isWarned(main)).toEqual(FINE);
      }
    });

    it('is not outdated by the part of the draft that somebody chose to send first', async () => {
      const edits: Edit[] = [
        [/Farm/, 'Farm2'],
        ['duration 15', 'duration 25'],
      ];
      const change = await saved(saveFrom(nolt, await open(main), edits));
      const { expects } = await planOf(main, change);
      const only = { change, expects, files: [MAIN] };
      await call(nolt, 'post', `/${main}/put`, only).expect(200);
      expect(await isWarned(main)).toEqual(FINE);

      await saved(saveFrom(nolt, await open(main), [[/Farm2/, 'Farm3']]));
      expect(await isWarned(main)).toEqual(FINE);
    });

    it('counts a file that it only reads now from the text that came with it', async () => {
      const event = await idOf(EVENT);
      const page = await open(event);
      await putThrough(TRAINING, ['amount_of_rounds 10', 'amount_of_rounds 11']);
      await saved(saveFrom(nolt, page, [[/^import /m, `import ${MELEE}\r\nimport `]]));
      expect(await isWarned(event)).toEqual(FINE);

      const reading = await open(event);
      const more: Edit = ['amount_of_rounds 11', 'amount_of_rounds 12'];
      const change = await saved(saveFrom(nolt, reading, [more]));
      expect(await isWarned(event)).toEqual(FINE);
      expect((await planOf(event, change)).files).toContainEqual(
        expect.objectContaining({ name: MELEE, changedElsewhereSince: false }),
      );
    });

    it('is not outdated when somebody puts a draft there that this one was made from', async () => {
      const first = await saved(saveFrom(nolt, await open(main), [[/Farm/, 'Farm2']]));
      const { expects } = await planOf(main, first);
      for (const [before, after] of [
        ['Highlands', 'Sharpton'],
        ['Causeways', 'Linburg'],
      ]) {
        await saved(saveFrom(reed, await open(main), [[before, after]]));
      }
      const asked = { change: first, expects };
      await call(nolt, 'post', `/${main}/put`, asked).expect(200);
      expect(await isWarned(main)).toEqual(FINE);

      panel.changeFromOutside(MAIN, `${MOCK_CONFIG_FILES[MAIN]}# by hand`);
      await call(nolt, 'post', '/check').expect(200);
      expect(await isWarned(main)).toEqual(WARNED);
    });

    it('is the put, for a page that stays open after it', async () => {
      const page = await open(main);
      const first = await saved(saveFrom(nolt, page, [[/Farm/, 'Farm2']]));
      const arrived = await putAll(nolt, main, first);
      const [text] = edited(page.files, [/Farm/, 'Farm3']);
      const next = { basedOn: null, startedFrom: arrived, files: [{ ...text, from: arrived }] };
      await saved(call(nolt, 'put', `/${main}/draft`, next));
      expect(await isWarned(main)).toEqual(FINE);
    });

    describe('stays known when that draft is not open anymore', () => {
      let page: ConfigDetailDto;
      let first: number;
      const mine: Edit[] = [['Highlands', 'Sharpton']];

      beforeEach(async () => {
        first = await saved(saveFrom(nolt, await open(main), [[/Farm/, 'Farm2']]));
        page = await open(main);
      });

      const saveMine = async () => {
        const { body: refused } = await saveFrom(nolt, page, mine).expect(409);
        expect(refused).toMatchObject({ code: 'newer_draft', details: {} });
        return saved(saveFrom(nolt, page, mine, null));
      };

      it('because a newer one took its place and went on the server', async () => {
        const second = await saved(saveFrom(reed, page, [['Causeways', 'Linburg']]));
        await putAll(reed, main, second);
        await saveMine();
        expect(await isWarned(main)).toEqual(WARNED);
      });

      it('because exactly that one went on the server', async () => {
        await putAll(reed, main, first);
        await saveMine();
        expect(await isWarned(main)).toEqual(FINE);
      });

      it('because somebody put it there, saw trouble and went back', async () => {
        await putAll(reed, main, first);
        await putAll(reed, main, page.live[0].change!);
        await saveMine();
        expect(await isWarned(main)).toEqual(WARNED);

        // Whoever takes that back in the draft as well has done what the warning is for.
        await saved(saveFrom(nolt, await open(main), [[/Farm2/, 'Farm']]));
        expect(await isWarned(main)).toEqual(FINE);
      });

      it('because somebody deleted it', async () => {
        await call(reed, 'delete', `/${main}/draft?change=${first}`).expect(204);
        await saveMine();
        expect(await isWarned(main)).toEqual(FINE);
        await putThrough(MAIN, ['Causeways', 'Linburg']);
        await saved(saveFrom(nolt, page, mine, null));
        expect(await isWarned(main)).toEqual(WARNED);
      });
    });

    it('is in the history for each of them', async () => {
      const sources = async (id = main) =>
        Object.fromEntries(
          (await historyOf(id)).changes
            .filter(({ kind }) => kind === Kind.Draft)
            .map(({ id: draft, source, sourceKind }) => [draft, [source, sourceKind]]),
        );
      const page = await open(main);
      const region = await putThrough(EVENT, ['server_region europe', 'server_region usa']);

      // The version on the page, and not the newest one.
      const first = await saved(saveFrom(nolt, page, [[/Farm/, 'Farm1']]));
      const hers = await open(main);
      const second = await saved(saveFrom(nolt, hers, [[/Farm1/, 'Farm2']]));
      // Saved over the second one, whose text was never in it.
      const over = await saved(saveFrom(reed, hers, [[/Farm1/, 'Farm3']], second));
      await call(nolt, 'delete', `/${main}/draft?change=${over}`).expect(204);
      const fresh = await saved(saveFrom(nolt, await open(main), [[/Farm/, 'Farm4']]));
      const arrived = await putAll(nolt, main, fresh);
      const next = await saved(saveFrom(nolt, await open(main), [[/Farm4/, 'Farm5']]));
      expect(await sources()).toEqual({
        [first]: [page.change, null],
        [second]: [first, null],
        [over]: [first, null],
        [fresh]: [region, null],
        [next]: [arrived, null],
      });

      const copy = { title: 'Friday', file: 'config-friday.txt', copyOf: main };
      const { body: made } = await call(nolt, 'post', '', copy).expect(201);
      const { change } = await open(made.id);
      expect(await sources(made.id)).toEqual({ [change!]: [null, null] });
    });

    // Without a number of its own, the page had what the server has now.
    it('is the draft before the version, and that before the newest one', async () => {
      const { files, change: live } = await open(main);
      const sourceOf = async (body: object) => {
        const change = await saved(call(nolt, 'put', `/${main}/draft`, body));
        const [draft] = (await historyOf(main)).changes;
        await call(nolt, 'delete', `/${main}/draft?change=${change}`).expect(204);
        expect(draft.id).toBe(change);
        return { change, source: draft.source };
      };
      const sent = edited(files);
      const first = await sourceOf({ basedOn: null, files: sent });
      expect(first.source).toBe(live);
      const both = { basedOn: first.change, startedFrom: live, replace: null, files: sent };
      expect((await sourceOf(both)).source).toBe(first.change);
    });

    it('is a change of this config and nothing else', async () => {
      const training = await idOf(TRAINING);
      const foreign = await saved(saveFrom(nolt, await open(training), [[/drill/, 'drills']]));
      const { files, change: live } = await open(main);
      const [text, ...shared] = edited(files);
      const good = { basedOn: null, startedFrom: live, files: [text, ...shared] };
      const own = await saved(call(nolt, 'put', `/${main}/draft`, good));
      await call(nolt, 'delete', `/${main}/draft?change=${own}`).expect(204);

      for (const change of [foreign, 999_999]) {
        const wrong = [
          { ...good, basedOn: change, replace: null },
          { ...good, startedFrom: change },
          { ...good, basedOn: own, startedFrom: change, replace: null },
          { ...good, files: [{ ...text, from: change }, ...shared] },
        ];
        for (const body of wrong) {
          const { body: refused } = await call(nolt, 'put', `/${main}/draft`, body).expect(404);
          expect(refused.message).toBe('This version does not exist.');
        }
        const replacing = { ...good, replace: change };
        await call(nolt, 'put', `/${main}/draft`, replacing).expect(409);
      }
      const noDraft = { ...good, basedOn: live, replace: null };
      const { body } = await call(nolt, 'put', `/${main}/draft`, noDraft).expect(404);
      expect(body.message).toBe('This draft does not exist.');
      expect((await open(main)).shows).toBe('live');
    });

    it('is found with as few questions after a hundred drafts as after two', async () => {
      const queriesFor = async () => {
        const spy = jest.spyOn(dataSource.logger, 'logQuery');
        expect((await open(main)).outdated).toBe(false);
        const count = spy.mock.calls.length;
        spy.mockRestore();
        return count;
      };
      const first = await saved(saveFrom(nolt, await open(main), [[/Farm/, 'Farm2']]));
      const next = async () => {
        const [draft] = await store.versionsOf(
          (await store.file(regimentId, main))!.draftChangeId!,
        );
        const { changeId, base } = draft;
        await store.saveDraft({
          regimentId,
          configId: main,
          memberId: (await store.changes(regimentId, [changeId]))[0].memberId!,
          replaces: changeId,
          sourceChangeId: changeId,
          texts: [{ fileId: main, bytes: Buffer.from('server_name x'), baseVersionId: base!.id }],
        });
      };
      await next();
      await putAll(nolt, main, first);
      const few = await queriesFor();
      for (let i = 0; i < 100; i++) await next();
      expect(await queriesFor()).toBeLessThanOrEqual(few);
    });
  });

  describe('passwords', () => {
    it('are in no answer except the one that was asked for', async () => {
      const id = await idOf('config-main.txt');
      const { files, live } = await open(id);
      const typed = edited(files, [
        /^server_admin_password \S+/m,
        `server_admin_password ${TYPED_PASSWORD}`,
      ]);
      const { body: saved } = await save(nolt, id, null, typed).expect(200);
      const draft = await open(id);
      const { changes } = await historyOf(id);
      const { body: preview } = await call(nolt, 'post', `/${id}/put/preview`, {
        change: saved.change,
      }).expect(200);

      expectNoSecretIn([files, live, saved, draft, changes, preview, await list()]);
      for (const { file, id: other } of (await list()).configs) {
        expect(file).toMatch(/\.txt$/);
        const detail = await open(other);
        expectNoSecretIn(detail);
        expect(contentOf(detail.files, file)).toMatch(MARK);
      }
      expect(preview.secrets).toEqual([{ name: 'server_admin_password', effect: 'changed' }]);
      expect(Object.keys(preview).sort()).toEqual([
        'expects',
        'files',
        'isStartConfig',
        'problems',
        'secrets',
        'secretsToChoose',
        'warnings',
      ]);
    });

    it('and webhooks stay hidden when the whole address stands in a line', async () => {
      const id = await idOf('config-main.txt');
      const address = `https://discord.com/api/webhooks/990000000000000001/${TYPED_PASSWORD}`;
      const text = `discord_webhook_url ${address}\r\n${MOCK_CONFIG_FILES['config-main.txt']}`;
      panel.changeFromOutside('config-main.txt', text);
      await call(nolt, 'post', '/check').expect(200);

      const { files, live } = await open(id);
      expectNoSecretIn([files, live]);
      expect(JSON.stringify([files, live])).not.toContain('990000000000000001');
      const { body } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm2'])).expect(200);
      expectNoSecretIn(await storedTexts(body.change));
      await put(nolt, id, body.change);
      expect((await panel.readConfigFile('config-main.txt')).toString()).toBe(
        text.replace('Farm', 'Farm2'),
      );
    });

    describe('that were replaced', () => {
      const OLD = 'not-a-real-password';
      const remark = `# ${OLD} was handed out on Friday\r\n`;
      const main = MOCK_CONFIG_FILES['config-main.txt'];
      const replaced = main.replaceAll(OLD, TYPED_PASSWORD);

      it('stay hidden in a remark that somebody forgot', async () => {
        const id = await idOf('config-main.txt');
        panel.changeFromOutside('config-main.txt', remark + main);
        await call(nolt, 'post', '/check').expect(200);
        const mark = contentOf((await open(id)).files, 'config-main.txt').match(MARK)![0];
        panel.changeFromOutside('config-main.txt', remark + replaced);
        await call(nolt, 'post', '/check').expect(200);

        const { files, live } = await open(id);
        expectNoSecretIn([files, live]);
        expect(contentOf(files, 'config-main.txt')).toMatch(new RegExp(`^# ${mark} was handed`));
        // The page can go on working with it like with any other mark.
        const { body } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm2'])).expect(200);
        expectNoSecretIn(await open(id));
        await put(nolt, id, body.change);
        expect((await panel.readConfigFile('config-main.txt')).toString()).toBe(
          remark + replaced.replace('Farm', 'Farm2'),
        );
        const { body: shown } = await call(nolt, 'post', `/${id}/reveal`, { mark }).expect(200);
        expect(shown.value).toBe(OLD);
      });

      it('stay hidden in a remark when only a draft ever had them', async () => {
        const id = await idOf('config-main.txt');
        const { files } = await open(id);
        const [setting, value] = ['server_admin_password', /^server_admin_password \S+/m];
        const { body: first } = await save(
          nolt,
          id,
          null,
          edited(files, [value, `${setting} ${TYPED_PASSWORD}`]),
        ).expect(200);
        const typedRemark = `# ${TYPED_PASSWORD} is for Friday\r\n${setting} not-a-real-password-9`;
        await save(nolt, id, first.change, edited(files, [value, typedRemark])).expect(200);
        const shown = await open(id);
        expectNoSecretIn(shown);
        expect(contentOf(shown.files, 'config-main.txt')).toMatch(/^# KEPT-VALUE-\w+ is for/m);
      });

      it('stay hidden in a shared file, whichever config shows it', async () => {
        const shared = MOCK_CONFIG_FILES['global-settings.txt'];
        const secret = 'server_password not-a-real-password-8';
        panel.changeFromOutside('config-main.txt', `${main}\r\n${secret}`);
        panel.changeFromOutside('global-settings.txt', `${shared}\r\n# not-a-real-password-8`);
        await call(nolt, 'post', '/check').expect(200);
        const { files } = await open(await idOf('config-event-night.txt'));
        expect(JSON.stringify(files)).not.toContain('not-a-real-password-8');
      });
    });

    // Some editors save an umlaut as another byte than everybody else.
    it.each([
      ['an old encoding', Buffer.from('server_password not-a-real-Gr\xfcn-9\r\n', 'latin1')],
      ['a zero byte in it', Buffer.from('server_password not-a-real-Gr\xfcn-9\r\n\0')],
    ])('stay hidden in a remark when the file that sets them has %s', async (_, shared) => {
      const id = await idOf('config-main.txt');
      const main = `# not-a-real-Gr\xfcn-9 is new\r\n${MOCK_CONFIG_FILES['config-main.txt']}`;
      panel.changeFromOutside('global-settings.txt', shared);
      panel.changeFromOutside('config-main.txt', main);
      await call(nolt, 'post', '/check').expect(200);

      const { files, live } = await open(id);
      expect(contentOf(files, 'config-main.txt')).toMatch(/^# KEPT-VALUE-[\w-]{16} is new/);
      expect(JSON.stringify([files, live])).not.toContain('Gr\xfcn');
      const { body } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm2'])).expect(200);
      await put(nolt, id, body.change);
      expect((await panel.readConfigFile('config-main.txt')).toString()).toBe(
        main.replace('Farm', 'Farm2'),
      );
    });

    it.each([
      ['one of another config', 'config-main.txt'],
      ['a shared file', 'global-settings.txt'],
    ])('are written down with the file they are from, such as %s', async (_, from) => {
      const event = await idOf('config-event-night.txt');
      const secret = 'server_password not-a-real-password-8';
      panel.changeFromOutside(from, `${MOCK_CONFIG_FILES[from]}\r\n${secret}`);
      await call(nolt, 'post', '/check').expect(200);
      const { files } = await open(await idOf('config-main.txt'));
      const mark = markBehind(contentOf(files, from), 'server_password');
      await call(nolt, 'post', `/${event}/reveal`, { mark }).expect(200);
      expect((await audits('config_revealed'))[0]).toMatchObject({
        targetLabel: 'config-event-night.txt',
        detail: `Setting: server_password, in ${from}.`,
      });
    });

    it('are shown one at a time, and each time is written down', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const mark = markBehind(contentOf(files, 'config-main.txt'), 'server_admin_password');

      const { body } = await call(nolt, 'post', `/${id}/reveal`, { mark }).expect(200);
      expect(body).toEqual({ value: 'not-a-real-password' });
      const [entry] = await audits('config_revealed');
      expect(entry).toMatchObject({
        targetLabel: 'config-main.txt',
        detail: 'Setting: server_admin_password, in config-main.txt.',
      });

      await call(nolt, 'post', `/${id}/reveal`, { mark: 'KEPT-VALUE-0123456789abcdef' }).expect(
        404,
      );
      await call(nolt, 'post', `/${id}/reveal`, { mark: [mark] }).expect(400);
      expect(await audits('config_revealed')).toHaveLength(1);
    });

    it('are encrypted in the database, also one that is only in a draft', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body } = await save(
        nolt,
        id,
        null,
        edited(files, [/^server_admin_password \S+/m, `server_admin_password ${TYPED_PASSWORD}`]),
      ).expect(200);
      expect((await storedTexts(body.change))['config-main.txt']).toContain(TYPED_PASSWORD);

      const rows: object[] = [
        ...(await dataSource.query('SELECT * FROM game_config_versions')),
        ...(await dataSource.query('SELECT * FROM game_config_changes')),
        ...(await dataSource.query('SELECT * FROM game_config_files')),
      ];
      const raw = JSON.stringify(rows);
      // Base64 alone would look like it too.
      const plain = Buffer.from(MOCK_CONFIG_FILES['config-main.txt']).toString('base64');
      expect(raw).not.toContain(plain.slice(0, 60));
      for (const secret of [...secrets, TYPED_PASSWORD]) {
        expect(raw).not.toContain(secret);
      }
    });

    it('that were typed survive a second save, which only has the mark', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body: first } = await save(
        nolt,
        id,
        null,
        edited(files, [/^server_admin_password \S+/m, `server_admin_password ${TYPED_PASSWORD}`]),
      ).expect(200);
      const reopened = await open(id);
      const mark = markBehind(
        contentOf(reopened.files, 'config-main.txt'),
        'server_admin_password',
      );
      expect(mark).not.toBe(
        markBehind(contentOf(reopened.live, 'config-main.txt'), 'server_admin_password'),
      );

      const { body: second } = await save(
        reed,
        id,
        first.change,
        edited(reopened.files, [/Farm/, 'Farm2']),
      ).expect(200);

      const stored = (await storedTexts(second.change))['config-main.txt'];
      expect(stored).toContain(`server_admin_password ${TYPED_PASSWORD}`);
      expect(stored).toContain('SpanishFarm2');
      const { body } = await call(nolt, 'post', `/${id}/reveal`, { mark }).expect(200);
      expect(body.value).toBe(TYPED_PASSWORD);
    });

    it('that nobody touched are stored as marks, so a draft never brings an old one back', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm2'])).expect(200);
      expectNoSecretIn(await storedTexts(body.change));
    });

    it('are those of today in an older text, wherever somebody goes on with it', async () => {
      const id = await idOf('config-main.txt');
      const setting = 'server_admin_password';
      const page = await open(id);
      const { body } = await save(nolt, id, null, edited(page.files, [/Farm/, 'Farm2'])).expect(
        200,
      );
      expect((await open(id)).files.map(({ today }) => today)).toEqual([null, null]);

      const other = MOCK_CONFIG_FILES['config-main.txt'].replace(
        /^server_admin_password \S+/m,
        `${setting} ${TYPED_PASSWORD}`,
      );
      panel.changeFromOutside('config-main.txt', other);
      await call(nolt, 'post', '/check').expect(200);
      for (const change of [body.change, page.change!]) {
        const { files, live } = await open(id, change);
        expectNoSecretIn([files, live]);
        const [{ content, today }, shared] = files;
        const mark = markBehind(contentOf(live, 'config-main.txt'), setting);
        const old = markBehind(content!, setting);
        expect(old).not.toBe(mark);
        expect(today).toBe(content!.replace(old, mark));
        expect(shared.today).toBeNull();
        expect(live.map((file) => file.today)).toEqual([null, null]);
      }

      // The page goes on with the new one, and nobody has changed that line in the draft.
      const { files } = await open(id);
      const onPage = files.map((file) => ({ ...file, content: file.today ?? file.content }));
      const renamed = edited(onPage, [/Farm2/, 'Farm3']);
      const { body: next } = await save(nolt, id, body.change, renamed).expect(200);
      expect((await audits('config_draft_saved'))[0].detail).toBe(
        `Draft ${next.change}. config-main.txt: 1 line changed.`,
      );

      // What somebody types is not kept, so it is the same on every day.
      const typed = edited(onPage, [/^server_admin_password \S+/m, `${setting} typed-by-nolt`]);
      await save(nolt, id, next.change, typed).expect(200);
      const [main] = (await open(id)).files;
      expect(main.today).toBeNull();
      const mark = markBehind(main.content!, setting);
      const { body: shown } = await call(nolt, 'post', `/${id}/reveal`, { mark }).expect(200);
      expect(shown).toEqual({ value: 'typed-by-nolt' });
    });

    it('are named when somebody typed them into the draft, also after it was put there', async () => {
      const id = await idOf('config-main.txt');
      const setting = 'server_admin_password';
      const page = await open(id);
      expect(page.typed).toEqual([]);
      const first = await save(nolt, id, null, edited(page.files, [/Farm/, 'Farm2'])).expect(200);
      expect((await open(id)).typed).toEqual([]);

      const typed: Edit = [/^server_admin_password \S+/m, `${setting} ${TYPED_PASSWORD}`];
      const { files } = await open(id);
      const { body } = await save(nolt, id, first.body.change, edited(files, typed)).expect(200);
      const draft = await open(id);
      const mark = markBehind(contentOf(draft.files, 'config-main.txt'), setting);
      expect(draft.typed).toEqual([mark]);

      // Someone else goes on with it, and gets the mark. It is still not the server's password.
      const next = await saveFrom(reed, draft, [[/Farm2/, 'Farm3']]).expect(200);
      expect((await open(id)).typed).toEqual([mark]);
      expect((await put(reed, id, next.body.change)).body.outcome).toBe('done');
      expect((await open(id)).typed).toEqual([]);
      for (const change of [body.change, next.body.change]) {
        expect((await open(id, change)).typed).toEqual([mark]);
      }
      expect((await open(id, first.body.change)).typed).toEqual([]);
    });

    it('can not be moved into a line that players or officers read', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const mark = markBehind(contentOf(files, 'config-main.txt'), 'server_admin_password');

      for (const line of [`server_welcome_message Hello ${mark}`, `# the password is ${mark}`]) {
        const moved = edited(files, [/^server_welcome_message .*$/m, line]);
        const { body } = await save(nolt, id, null, moved).expect(400);
        expect(body.message).toBe(
          "A hidden password can't be moved into another line. Type it there instead.",
        );
      }
      expect((await open(id)).config.draft).toBeNull();
    });

    it('stay where they are hidden, also within a line that they were in', async () => {
      const id = await idOf('config-main.txt');
      const text = MOCK_CONFIG_FILES['config-main.txt'];
      const note = 'import global-settings.txt # not-a-real-password';
      const remark = '# Tonight it is not-a-real-password';
      panel.changeFromOutside('config-main.txt', `${remark}\r\n${note}\r\n${text}`);
      await call(nolt, 'post', '/check').expect(200);
      const { files } = await open(id);

      for (const edit of [
        [/import global-settings\.txt # (\S+)/, 'import $1'],
        [/^# Tonight/, 'Tonight'],
      ] satisfies Edit[]) {
        const { body } = await save(nolt, id, null, edited(files, edit)).expect(400);
        expect(body.message).toMatch(/^A hidden password can't be moved/);
      }
      await save(nolt, id, null, edited(files, [/# Tonight it is/, '# Tonight we use'])).expect(
        200,
      );
    });

    it('look the same whatever somebody types into a draft', async () => {
      const id = await idOf('config-main.txt');
      const remark = '# it is not-a-real-password\r\n';
      const text = MOCK_CONFIG_FILES['config-main.txt'];
      panel.changeFromOutside('config-main.txt', remark + text);
      await call(nolt, 'post', '/check').expect(200);
      const before = await open(id);

      const guess: Edit = [/^/, '# rc login it is n\r\n'];
      await save(nolt, id, null, edited(before.files, guess)).expect(200);
      expect((await open(id)).live).toEqual(before.live);
    });

    it('that somebody types into another line are noted in the audit log', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const typed: Edit = [/^server_welcome_message .*$/m, '# is it not-a-real-password?'];
      const { body } = await save(nolt, id, null, edited(files, typed)).expect(200);
      const sentence = 'A known password was typed outside of its setting.';
      expect((await audits('config_draft_saved'))[0].detail).toBe(
        `Draft ${body.change}. config-main.txt: 1 line changed. ${sentence}`,
      );

      // Whoever goes on with it only leaves the mark where it is.
      await saveFrom(reed, await open(id), [[/Farm/, 'Farm2']]).expect(200);
      expect((await audits('config_draft_saved'))[0].detail).not.toContain(sentence);
    });

    it('that nobody can find anymore are named by their line, not by their mark', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const unknown = 'KEPT-VALUE-0123456789abcdef';
      const { body } = await save(
        nolt,
        id,
        null,
        edited(files, [/^server_admin_password \S+/m, `server_admin_password ${unknown}`]),
      ).expect(400);
      expect(body.message).toMatch(
        /^The hidden password in line \d+ of config-main\.txt can't be found anymore\. Type it again\.$/,
      );
    });

    it('in a remark of an earlier version may come along when somebody opens that one', async () => {
      const id = await idOf('config-main.txt');
      const text = MOCK_CONFIG_FILES['config-main.txt'];
      const remark = '# not-a-real-password was handed out on Friday\r\n';
      panel.changeFromOutside('config-main.txt', remark + text);
      await call(nolt, 'post', '/check').expect(200);
      const [{ id: withRemark }] = (await historyOf(id)).changes;
      const replaced = text.replaceAll('not-a-real-password', TYPED_PASSWORD);
      panel.changeFromOutside('config-main.txt', replaced);
      await call(nolt, 'post', '/check').expect(200);

      const { files } = await open(id, withRemark);
      expect(contentOf(files, 'config-main.txt')).toMatch(/^# KEPT-VALUE-\w+ was handed out/);
      const { body } = await save(nolt, id, null, edited(files)).expect(200);
      expectNoSecretIn(await open(id, body.change));
    });
  });

  describe('new configs', () => {
    const friday = { title: ' Friday night ', file: 'config-friday-night.txt' };

    it('start as a draft with marks in it, from a copy of another one', async () => {
      const copyOf = await idOf('config-event-night.txt');
      const { body } = await call(nolt, 'post', '', { ...friday, copyOf }).expect(201);
      expectNoPanelCall();

      expect(await summary(friday.file)).toMatchObject({
        id: body.id,
        title: 'Friday night',
        onServer: false,
        health: 'unknown',
        changedAt: null,
        draft: { savedBy: 'Nolt' },
      });
      const made = await open(body.id);
      const original = await open(copyOf);
      expect(made).toMatchObject({ shows: 'draft', live: [], outdated: false });
      expect(made.files.map(({ name }) => name)).toEqual([
        friday.file,
        'global-settings.txt',
        'event/round-rules.txt',
      ]);
      expect(contentOf(made.files, friday.file)).toBe(
        contentOf(original.files, 'config-event-night.txt'),
      );
      const stored = await storedTexts(made.change!);
      expect(Object.keys(stored)).toEqual([friday.file]);
      expectNoSecretIn(stored);
      expect(made.readBy['global-settings.txt'].map(({ title }) => title)).toEqual([
        'Event night',
        'Main',
      ]);

      // The passwords are found through the marks, also after a second save.
      const { body: saved } = await save(nolt, body.id, made.change, edited(made.files)).expect(
        200,
      );
      const { body: file } = await call(nolt, 'post', `/${body.id}/download`, {
        change: saved.change,
        file: friday.file,
      }).expect(200);
      expect(Buffer.from(file.base64, 'base64').toString()).toBe(
        MOCK_CONFIG_FILES['config-event-night.txt'],
      );
    });

    it('count only the lines that somebody changed, although none is on the server', async () => {
      const copyOf = await idOf('config-main.txt');
      const { body } = await call(nolt, 'post', '', { ...friday, copyOf }).expect(201);
      const { files, change } = await open(body.id);
      const edit = edited(files, ['map_name SpanishFarm', 'map_name Sharpton']);
      const { body: saved } = await save(reed, body.id, change, edit).expect(200);
      expect((await audits('config_draft_saved'))[0].detail).toBe(
        `Draft ${saved.change}. ${friday.file}: 1 line changed.`,
      );
    });

    it('go on the server with the password that the original has by then', async () => {
      const original = 'config-event-night.txt';
      const { body } = await call(nolt, 'post', '', {
        ...friday,
        copyOf: await idOf(original),
      }).expect(201);
      const replaced = MOCK_CONFIG_FILES[original].replace(
        'not-a-real-event-password',
        TYPED_PASSWORD,
      );
      expect(replaced).toContain(TYPED_PASSWORD);
      panel.changeFromOutside(original, replaced);
      await call(nolt, 'post', '/check').expect(200);

      const { change } = await open(body.id);
      const { body: result } = await put(nolt, body.id, change!);
      expect(result.outcome).toBe('done');
      expect((await panel.readConfigFile(friday.file)).toString()).toBe(replaced);
    });

    it('can be made from one that is only a draft, with what was typed into it', async () => {
      const copyOf = await idOf('config-event-night.txt');
      const { body: first } = await call(nolt, 'post', '', { ...friday, copyOf }).expect(201);
      const made = await open(first.id);
      const typed = edited(made.files, [
        /^server_admin_password .*$/m,
        `server_admin_password ${TYPED_PASSWORD}`,
      ]);
      await save(nolt, first.id, made.change, typed).expect(200);

      const second = { ...friday, file: 'config-saturday.txt', copyOf: first.id };
      const { body: copy } = await call(nolt, 'post', '', second).expect(201);
      const shown = await open(copy.id);
      expectNoSecretIn(shown);
      const { body: result } = await put(nolt, copy.id, shown.change!);
      expect(result.outcome).toBe('done');
      expect((await panel.readConfigFile(second.file)).toString()).toContain(
        `server_admin_password ${TYPED_PASSWORD}`,
      );
    });

    it('take what is on the server and not somebody else’s unfinished draft', async () => {
      const copyOf = await idOf('config-main.txt');
      const { files } = await open(copyOf);
      await save(reed, copyOf, null, edited(files, [/Farm/, 'Farm2'])).expect(200);

      const { body } = await call(nolt, 'post', '', { ...friday, copyOf }).expect(201);
      expect(contentOf((await open(body.id)).files, friday.file)).not.toContain('Farm2');
    });

    it('get a name that the server can start with and nobody has yet', async () => {
      const copyOf = await idOf('config-main.txt');
      for (const file of [
        'config-Friday.txt',
        'config-friday night.txt',
        '../config-friday.txt',
        'friday.txt',
        `config-${'x'.repeat(60)}.txt`,
      ]) {
        await call(nolt, 'post', '', { ...friday, file, copyOf }).expect(400);
      }
      await call(nolt, 'post', '', { ...friday, title: '  ', copyOf }).expect(400);
      await call(nolt, 'post', '', { ...friday, copyOf: 'NoSuchConfig' }).expect(404);
      const taken = { ...friday, file: 'config-training.txt', copyOf };
      const { body } = await call(nolt, 'post', '', taken).expect(409);
      expect(body.message).toBe('There is already a config-training.txt.');
      expect((await list()).configs).toHaveLength(4);
    });
  });

  describe('what people set on a config', () => {
    it('is its name, and whether it is in the archive', async () => {
      const id = await idOf('config-training.txt');
      const { body } = await call(nolt, 'patch', `/${id}`, { title: 'Drill' }).expect(200);
      expect(body).toMatchObject({ id, title: 'Drill', archived: false });
      // The name it has already is no news.
      await call(nolt, 'patch', `/${id}`, { title: ' Drill ' }).expect(200);
      expect(await audits('config_renamed')).toMatchObject([
        { targetLabel: 'config-training.txt', detail: 'Renamed from "Training" to "Drill".' },
      ]);

      await call(nolt, 'patch', `/${id}`, { archived: true }).expect(200);
      // Archived ones stay in the list. The page folds them away.
      expect(await summary('config-training.txt')).toMatchObject({
        title: 'Drill',
        archived: true,
      });
      await call(nolt, 'patch', `/${id}`, { archived: false }).expect(200);
      expect(await summary('config-training.txt')).toMatchObject({ archived: false });
      expect((await audits('config_archived')).map(({ detail }) => detail)).toEqual([
        'Taken back out of the archive.',
        'Moved to the archive.',
      ]);
    });

    it('is never that the config the server starts with is archived', async () => {
      const id = await idOf('config-main.txt');
      const { body } = await call(nolt, 'patch', `/${id}`, { archived: true }).expect(409);
      expect(body.message).toBe("The server starts with this config, so it can't be archived.");
      expect(await summary('config-main.txt')).toMatchObject({ archived: false });
    });

    it('is which version works, and only one that was on the server', async () => {
      const id = await idOf('config-main.txt');
      const { files, change: live } = await open(id);
      const { body: draft } = await save(nolt, id, null, edited(files)).expect(200);

      await call(nolt, 'patch', `/${id}`, { works: draft.change }).expect(409);
      await call(nolt, 'patch', `/${id}`, { works: 999_999 }).expect(404);
      const { body } = await call(nolt, 'patch', `/${id}`, { works: live }).expect(200);
      expect(body.works).toMatchObject({ change: live });
      const { changes } = await historyOf(id);
      expect(changes.map(({ isWorking }) => isWorking)).toEqual([false, false, true]);

      await call(nolt, 'patch', `/${id}`, { works: live }).expect(200);
      const cleared = await call(nolt, 'patch', `/${id}`, { works: null }).expect(200);
      expect(cleared.body.works).toBeNull();
      expect((await audits('config_marked')).map(({ detail }) => detail)).toEqual([
        `Change ${live} is no longer marked as working.`,
        `Change ${live} is marked as working.`,
      ]);
    });

    it('says whether the server has the version that works, also after going back to it', async () => {
      const id = await idOf('config-main.txt');
      const event = await idOf('config-event-night.txt');
      const { change: first } = await open(id);
      const isLive = async () => (await summary('config-main.txt')).works!.isLive;
      const change = async (config: string, ...edits: [string, string][]) => {
        const { body } = await save(
          nolt,
          config,
          null,
          edited((await open(config)).files, ...edits),
        );
        return (await put(nolt, config, body.change)).body.change as number;
      };

      const { body } = await call(nolt, 'patch', `/${id}`, { works: first }).expect(200);
      expect(body.works).toMatchObject({ change: first, isLive: true });
      const second = await change(id, ['map_name SpanishFarm', 'map_name Sharpton']);
      expect(await isLive()).toBe(false);
      await put(nolt, id, first!);
      expect(await isLive()).toBe(true);

      // A file that it shares is a part of that version, whoever changes it.
      await change(event, ['server_region europe', 'server_region usa']);
      expect(await isLive()).toBe(false);

      await call(nolt, 'patch', `/${id}`, { works: second }).expect(200);
      expect((await audits('config_marked'))[0].detail).toBe(
        `Change ${first} is no longer marked as working. Change ${second} is marked as working.`,
      );
    });

    it('does not exist for a shared file or a made-up id', async () => {
      const shared = (await store.files(regimentId)).find(({ isConfig }) => !isConfig)!;
      await call(nolt, 'get', `/${shared.id}`).expect(404);
      await call(nolt, 'patch', `/${shared.id}`, { title: 'x' }).expect(404);
      await call(nolt, 'get', '/not-an-id').expect(400);
    });
  });

  describe('history', () => {
    it('comes in pages, newest first, with nothing twice and nothing left out', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      let basedOn: number | null = null;
      for (let i = 0; i < 6; i++) {
        const saved: SavedDraftDto = (await save(nolt, id, basedOn, edited(files)).expect(200))
          .body;
        basedOn = saved.change;
      }

      const all = await historyOf(id);
      expect(all.more).toBe(false);
      const ids = all.changes.map((change) => change.id);
      expect(ids).toHaveLength(8);
      expect(ids).toEqual([...ids].sort((a, b) => b - a));

      const paged: number[] = [];
      let more = true;
      while (more) {
        const before = paged.length ? `&before=${paged.at(-1)}` : '';
        const page = await historyOf(id, `?limit=3${before}`);
        paged.push(...page.changes.map((change) => change.id));
        more = page.more;
      }
      expect(paged).toEqual(ids);
    });

    it('shows a change to a shared file in every config that reads it', async () => {
      const main = await idOf('config-main.txt');
      const event = await idOf('config-event-night.txt');
      const training = await idOf('config-training.txt');
      const { files } = await open(main);
      const { body: draft } = await save(
        nolt,
        main,
        null,
        edited(files, ['server_region europe', 'server_region usa']),
      ).expect(200);
      await put(nolt, main, draft.change);

      const [change] = (await historyOf(event)).changes;
      expect(change).toMatchObject({
        kind: Kind.Put,
        by: 'Nolt',
        files: ['global-settings.txt'],
        outcome: 'done',
        isLive: true,
        source: draft.change,
        sourceKind: 'draft',
        through: { id: main, title: 'Main' },
      });
      expect((await historyOf(main)).changes[0]).toMatchObject({ id: change.id, through: null });
      expect((await historyOf(training)).changes.map(({ kind }) => kind)).toEqual(['found']);
      expect(await summary('config-event-night.txt')).toMatchObject({
        changedBy: 'Nolt',
        changedOutside: false,
        firstSeen: false,
      });
    });

    it('tells each config what arrived of its own files when a put only got halfway', async () => {
      const main = await idOf('config-main.txt');
      const event = await idOf('config-event-night.txt');
      const { files } = await open(main);
      const { body: draft } = await save(
        nolt,
        main,
        null,
        edited(files, ['server_region europe', 'server_region usa'], [/Farm/, 'Farm2']),
      ).expect(200);
      const works = MockGamePanel.prototype.writeConfigFile.bind(panel);
      jest.spyOn(panel, 'writeConfigFile').mockImplementation((path, content) => {
        if (path !== 'config-main.txt') return works(path, content);
        return Promise.reject(new GamePanelError('forbidden', 'It needs more rights.'));
      });
      const { body: result } = await put(nolt, main, draft.change);
      expect(result.outcome).toBe('not_written');

      expect((await historyOf(main)).changes[0]).toMatchObject({
        files: ['config-main.txt', 'global-settings.txt'],
        arrived: ['global-settings.txt'],
        outcome: 'not_written',
      });
      // For the other one it is the version it has now, and it can be marked as working.
      expect((await historyOf(event)).changes[0]).toMatchObject({
        id: result.change,
        files: ['global-settings.txt'],
        arrived: ['global-settings.txt'],
        outcome: 'done',
        isLive: true,
      });
      await call(nolt, 'patch', `/${event}`, { works: result.change }).expect(200);
      await call(nolt, 'patch', `/${main}`, { works: result.change }).expect(409);
      expect((await audits('config_put'))[0].detail).toContain(
        `Change ${result.change} arrived only in part.`,
      );
    });

    it('has the changes to a shared file that only the draft stopped reading', async () => {
      const main = await idOf('config-main.txt');
      const event = await idOf('config-event-night.txt');
      const { files } = await open(main);
      const without = edited(files.slice(0, 1), [/^import .*$/gm, '']);
      await save(nolt, main, null, without).expect(200);
      const { files: shared } = await open(event);
      const { body } = await save(
        nolt,
        event,
        null,
        edited(shared, ['server_region europe', 'server_region usa']),
      ).expect(200);
      const { body: result } = await put(nolt, event, body.change);
      expect((await historyOf(main)).changes[0]).toMatchObject({
        id: result.change,
        through: { id: event },
      });
    });

    it('can be opened at a time before the config was there', async () => {
      const [{ id: early }] = (await historyOf(await idOf('config-main.txt'))).changes.slice(-1);
      panel.changeFromOutside('config-late.txt', MOCK_CONFIG_FILES['config-training.txt']);
      await call(nolt, 'post', '/check').expect(200);
      expect(await open(await idOf('config-late.txt'), early)).toMatchObject({
        shows: 'earlier',
        files: [{ name: 'config-late.txt', missing: true, content: null }],
      });
    });
  });

  it('goes on without a stored text that can no longer be decrypted', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const id = await idOf('config-main.txt');
    const [version] = await store.newestLive([id]);
    await dataSource.query('UPDATE game_config_versions SET content = ? WHERE id = ?', [
      'AAAA.BBBB.CCCC',
      version.id,
    ]);
    // A restart of the API: nothing about the text is known from before.
    Object.assign(app.get(ConfigLibraryService), {
      factsByVersion: new Map(),
      passwordsByText: new Map(),
    });

    expect((await list()).configs.map(({ health }) => health)).toEqual([
      'unknown',
      'ok',
      'ok',
      'ok',
    ]);
    await open(await idOf('config-training.txt'));
    const { body } = await call(nolt, 'get', `/${id}`).expect(503);
    expect(body.message).toContain('Check the server again');

    await call(nolt, 'post', '/check').expect(200);
    expect((await open(id)).files[0].readable).toBe(true);
    expect(await summary('config-main.txt')).toMatchObject({ health: 'ok' });
  });

  describe('downloads', () => {
    it('give the exact bytes that were on the server, passwords included', async () => {
      const id = await idOf('config-main.txt');
      const odd = Buffer.concat([
        Buffer.from(`\uFEFFserver_admin_password ${TYPED_PASSWORD}\r\n!map_rotation start\n`),
        Buffer.from([0xfc, 0x00, 0xff]),
        Buffer.from('\r!map_rotation end'),
      ]);
      panel.changeFromOutside('config-main.txt', odd);
      await call(nolt, 'post', '/check').expect(200);
      const [now, before] = (await historyOf(id)).changes;
      const download = async (change: number, file: string) =>
        (await call(nolt, 'post', `/${id}/download`, { change, file }).expect(200)).body;

      const latest = await download(now.id, 'config-main.txt');
      expect(latest.name).toBe('config-main.txt');
      expect(Buffer.from(latest.base64, 'base64').equals(odd)).toBe(true);
      const earlier = await download(before.id, 'config-main.txt');
      expect(Buffer.from(earlier.base64, 'base64').toString()).toBe(
        MOCK_CONFIG_FILES['config-main.txt'],
      );

      // The editor can't show such a file, and says so instead of showing half of it.
      expect((await open(id)).files[0]).toMatchObject({ readable: false, content: null });
      expectNoSecretIn(await open(id));
      const [entry] = await audits('config_downloaded');
      expect(entry.detail).toBe(`config-main.txt as of change ${before.id}.`);
      await call(nolt, 'post', `/${id}/download`, {
        change: now.id,
        file: 'training/melee-rules.txt',
      }).expect(404);
    });

    it('never have a mark in them, also when it is a draft', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm2'])).expect(200);
      const { body: file } = await call(nolt, 'post', `/${id}/download`, {
        change: body.change,
        file: 'config-main.txt',
      }).expect(200);
      expect(Buffer.from(file.base64, 'base64').toString()).toBe(
        MOCK_CONFIG_FILES['config-main.txt'].replace('Farm', 'Farm2'),
      );
    });
  });

  describe('on the server', () => {
    it('is where a draft goes when somebody puts it there, with the real passwords', async () => {
      const id = await idOf('config-main.txt');
      const { files } = await open(id);
      const { body: draft } = await save(nolt, id, null, edited(files, [/Farm/, 'Farm2'])).expect(
        200,
      );

      const { body: result } = await put(nolt, id, draft.change);

      expect(result).toMatchObject({
        outcome: 'done',
        files: [{ name: 'config-main.txt', state: 'on_server' }],
      });
      expect((await panel.readConfigFile('config-main.txt')).toString()).toBe(
        MOCK_CONFIG_FILES['config-main.txt'].replace('Farm', 'Farm2'),
      );
      expect(await summary('config-main.txt')).toMatchObject({ draft: null, changedBy: 'Nolt' });
      const { changes } = await historyOf(id);
      expect(changes.map(({ kind, isLive }) => [kind, isLive])).toEqual([
        ['put', true],
        ['draft', false],
        ['start', false],
        ['found', false],
      ]);
    });

    it('is not where a config is that arrived incomplete, and the editor never opens the rest', async () => {
      const id = await idOf('config-main.txt');
      const before = await open(id);
      const { body: draft } = await save(
        nolt,
        id,
        null,
        edited(before.files, [/Farm/, 'Farm2']),
      ).expect(200);
      panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');

      const { body: result } = await put(nolt, id, draft.change);
      expect(result.outcome).toBe('cut_off');
      expect(await summary('config-main.txt')).toMatchObject({
        health: 'cut_off',
        draft: { change: draft.change },
      });
      expect((await historyOf(id)).changes.some(({ isLive }) => isLive)).toBe(false);
      expect((await open(id)).live).toEqual(before.live);

      // Going back to the last whole version repairs it.
      const { body: repaired } = await put(nolt, id, before.change!);
      expect(repaired.outcome).toBe('done');
      expect((await panel.readConfigFile('config-main.txt')).toString()).toBe(
        MOCK_CONFIG_FILES['config-main.txt'],
      );
      expect((await historyOf(id)).changes[0]).toMatchObject({
        sourceKind: 'earlier',
        source: before.change,
        isLive: true,
      });
      expect(await summary('config-main.txt')).toMatchObject({ health: 'ok' });
    });

    it('is where a restart finds another config once somebody chose it', async () => {
      const id = await idOf('config-training.txt');
      const { body } = await call(nolt, 'put', '/start', {
        configId: id,
        insteadOf: 'config-main.txt',
      }).expect(200);
      expect(body.start).toMatchObject({ file: 'config-training.txt', configId: id });
      expect(body.configs[0].id).toBe(id);
      expect((await historyOf(id)).changes[0]).toMatchObject({
        kind: 'start',
        by: 'Nolt',
        start: { from: 'config-main.txt', to: 'config-training.txt' },
      });
    });
  });

  it('the audit log has every step and not one word from a file', async () => {
    const id = await idOf('config-main.txt');
    const { files, change: live } = await open(id);
    const typed = `server_admin_password ${TYPED_PASSWORD}`;
    const { body: first } = await save(
      nolt,
      id,
      null,
      edited(files, [/^server_admin_password \S+/m, typed], [/Farm/, 'Farm2']),
    ).expect(200);
    const mark = contentOf(files, 'config-main.txt').match(MARK)![0];
    await call(nolt, 'post', `/${id}/reveal`, { mark }).expect(200);
    await call(nolt, 'post', `/${id}/download`, {
      change: first.change,
      file: 'config-main.txt',
    }).expect(200);
    await call(nolt, 'post', '', {
      title: 'Friday night',
      file: 'config-friday-night.txt',
      copyOf: id,
    }).expect(201);
    await put(nolt, id, first.change);
    await put(nolt, id, live!);
    const { body: second } = await save(nolt, id, null, edited(files)).expect(200);
    await call(nolt, 'delete', `/${id}/draft?change=${second.change}`).expect(204);
    const training = MOCK_CONFIG_FILES['config-training.txt'];
    panel.changeFromOutside('config-training.txt', training.replace('europe', 'asia'));
    await call(nolt, 'post', '/check').expect(200);
    await call(nolt, 'put', '/start', {
      configId: await idOf('config-training.txt'),
      insteadOf: 'config-main.txt',
    }).expect(200);
    await call(nolt, 'patch', `/${id}`, { archived: true }).expect(200);
    await call(nolt, 'patch', `/${id}`, { title: 'Weekly', works: live }).expect(200);

    const saved = await audits('config_draft_saved');
    expect(saved.at(-1)).toMatchObject({
      targetId: id,
      targetLabel: 'config-main.txt',
      detail: `Draft ${first.change}. config-main.txt: 2 lines changed.`,
    });
    const entries = await dataSource
      .getRepository(AuditLogEntry)
      .find({ where: { regimentId, targetType: 'game_config' } });
    const actions = [...new Set(entries.map(({ action }) => action))].sort();
    expect(actions).toEqual([
      'game_server.config_archived',
      'game_server.config_created',
      'game_server.config_downloaded',
      'game_server.config_draft_deleted',
      'game_server.config_draft_saved',
      'game_server.config_found',
      'game_server.config_marked',
      'game_server.config_put',
      'game_server.config_renamed',
      'game_server.config_revealed',
      'game_server.config_start',
      'game_server.config_went_back',
    ]);
    // Each has a name for people. The database gets those from the seed.
    const named = await dataSource.getRepository(AuditAction).findBy({ code: In(actions) });
    expect(named.map(({ code }) => code).sort()).toEqual(actions);
    expectNoSecretIn(entries);
    const written = JSON.stringify(entries);
    expect(written).not.toContain('KEPT-VALUE');
    for (const text of [...Object.values(MOCK_CONFIG_FILES), typed, 'map_name SpanishFarm2']) {
      for (const line of text.split(/\r?\n/).filter((line) => line.length > 8)) {
        expect(written).not.toContain(line);
      }
    }
  });
});
