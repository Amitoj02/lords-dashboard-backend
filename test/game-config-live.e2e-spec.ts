import { INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource, In, IsNull } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuditService } from '../src/audit/audit.service';
import { AuditLogEntry } from '../src/audit/entities/audit-log-entry.entity';
import { DiscordIdentity } from '../src/auth/entities/discord-identity.entity';
import { AuthenticatedUser } from '../src/auth/types/authenticated-user.interface';
import { AuthzService } from '../src/authz/authz.service';
import { RolePermission } from '../src/authz/entities/role-permission.entity';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import {
  Capability,
  GameConfigChangeKind as Kind,
  GameConfigChangeOutcome as Outcome,
  MemberRole,
  MemberStatus,
} from '../src/common/enums';
import { ConfigLibraryService } from '../src/game-server/configs/config-library.service';
import { ConfigLiveService } from '../src/game-server/configs/config-live.service';
import { ConfigStoreService } from '../src/game-server/configs/config-store.service';
import { hideSecrets } from '../src/game-server/configs/config-text';
import { GameConfigChange } from '../src/game-server/entities/game-config-change.entity';
import { GameConfigFile } from '../src/game-server/entities/game-config-file.entity';
import { GamePanel } from '../src/game-server/panel/game-panel';
import { MOCK_CONFIG_FILES } from '../src/game-server/panel/mock-config-files';
import { MockGamePanel } from '../src/game-server/panel/mock-game-panel';
import { Member } from '../src/members/entities/member.entity';
import { Rank } from '../src/ranks/entities/rank.entity';
import { Regiment } from '../src/regiments/entities/regiment.entity';

/**
 * E2E for putting configs on the game server, with the real database: what the
 * unit tests assume of it, how it looks after the API stopped in the middle, and
 * what the power buttons do meanwhile.
 *
 * ⚠️ The panel is overridden, for the reason given in game-server.e2e-spec.ts.
 */
const DISCORD_ID_NOLT = '900900900900900851';
const DISCORD_ID_HELPER = '900900900900900852';
const DISCORD_ID_STRANGER = '900900900900900853';
const ALL_DISCORD_IDS = [DISCORD_ID_NOLT, DISCORD_ID_HELPER, DISCORD_ID_STRANGER];

const MAIN = 'config-main.txt';
const TRAINING = 'config-training.txt';
const GLOBAL = 'global-settings.txt';
const STEP_MS = 40;

const NEW_MAIN = MOCK_CONFIG_FILES[MAIN].replace('SpanishFarm', 'Sharpton');
const NEW_GLOBAL = MOCK_CONFIG_FILES[GLOBAL].replace('europe', 'usa');

describe('Putting configs on the game server (e2e, simulated panel)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let store: ConfigStoreService;
  let panel: MockGamePanel;
  let live: ConfigLiveService;
  let regimentId: string;
  let nolt: string;
  let helper: string;
  let officer: AuthenticatedUser;

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const call = (token: string, method: 'get' | 'post' | 'put', path = '', body?: object) =>
    request(app.getHttpServer())
      [method](`/api/game-server${path}`)
      .set({ Authorization: `Bearer ${token}` })
      .send(body);
  const statusFor = async (token: string) => (await call(token, 'get').expect(200)).body;
  const onServer = async (path: string) => (await panel.readConfigFile(path)).toString();

  const idOf = async (path: string) =>
    (await store.files(regimentId)).find((file) => file.path === path)!.id;
  const newestText = async (path: string) => {
    const [version] = await store.withBytes(await store.newestLive([await idOf(path)]));
    return version.bytes.toString();
  };

  /** A draft of the main config, as the editor saves it: with marks and never a password. */
  async function saveDraft(texts: Record<string, string>): Promise<number> {
    const config = await store.file(regimentId, await idOf(MAIN));
    const entries = Object.entries(texts);
    const hidden = hideSecrets(
      entries.map(([, text]) => text),
      store.markOf,
    );
    const result = await store.saveDraft({
      regimentId,
      configId: config!.id,
      memberId: officer.memberId!,
      replaces: config!.draftChangeId,
      sourceChangeId: null,
      texts: await Promise.all(
        entries.map(async ([path], index) => ({
          fileId: await idOf(path),
          bytes: Buffer.from(hidden[index]),
        })),
      ),
    });
    if (!result.saved) throw new Error('The draft was not saved');
    return result.change.id;
  }
  const bothFiles = () => saveDraft({ [MAIN]: NEW_MAIN, [GLOBAL]: NEW_GLOBAL });

  const askFor = async (change: number) => ({
    change,
    expects: (await live.plan(await idOf(MAIN), { change })).expects,
  });
  const put = async (change: number) =>
    live.put(await idOf(MAIN), await askFor(change), officer, null);

  /** The API as it comes up again: only the database and the server are left. */
  const startApi = (over = store, to: GamePanel = panel) =>
    new ConfigLiveService(
      to,
      over,
      new ConfigLibraryService(over),
      app.get(AuditService),
      dataSource,
    );

  /** Makes the next write wait, and answers once it is on its way. */
  function holdNextWrite(): { isWriting: Promise<void>; letGo: () => void } {
    let letGo = () => {};
    const isHeld = new Promise<void>((resolve) => (letGo = resolve));
    const write = panel.writeConfigFile.bind(panel);
    const isWriting = new Promise<void>((resolve) => {
      jest.spyOn(panel, 'writeConfigFile').mockImplementationOnce(async (path, content) => {
        resolve();
        await isHeld;
        return write(path, content);
      });
    });
    return { isWriting, letGo };
  }

  async function untilState(state: string): Promise<void> {
    for (let tries = 0; tries < 50; tries++) {
      if ((await statusFor(nolt)).state === state) return;
      await pause(STEP_MS);
    }
    throw new Error(`The simulated server never was ${state}`);
  }

  async function createMember(
    discordUserId: string,
    inGameName: string,
    role: MemberRole,
    regiment = regimentId,
  ) {
    const identities = dataSource.getRepository(DiscordIdentity);
    const identity = await identities.save(
      identities.create({
        discordUserId,
        discordTag: `@gl_${discordUserId}`,
        discordUsername: `gl_${discordUserId}`,
        email: `gl_${discordUserId}@example.com`,
        accessToken: 'at',
        refreshToken: 'rt',
      }),
    );
    const rank = await dataSource
      .getRepository(Rank)
      .findOneOrFail({ where: { regimentId: regiment } });
    const members = dataSource.getRepository(Member);
    const member = await members.save(
      members.create({
        regimentId: regiment,
        rankId: rank.id,
        discordIdentityId: identity.id,
        inGameName,
        role,
        status: MemberStatus.Active,
        discordLinked: true,
      }),
    );
    const token = await app.get(JwtService).signAsync({ sub: identity.id });
    return { token, memberId: member.id, identityId: identity.id };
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

  /** The helpers may restart the server, but not see its configs. */
  const letHelpersControl = async (granted: boolean) => {
    await dataSource
      .getRepository(RolePermission)
      .update(
        { regimentId, role: MemberRole.Moderator, capability: Capability.ControlGameServer },
        { granted },
      );
    app.get(AuthzService).invalidate();
  };

  /** Puts the simulated server and the tables back to where the first look starts. */
  async function startOver(): Promise<void> {
    await forgetConfigs();
    for (const [path, text] of Object.entries(MOCK_CONFIG_FILES)) {
      panel.changeFromOutside(path, text);
    }
    await panel.setStartConfig(MAIN);
    await live.check();
  }

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    panel = new MockGamePanel(STEP_MS);
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GamePanel)
      .useValue(panel)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    dataSource = app.get(DataSource);
    store = app.get(ConfigStoreService);
    live = app.get(ConfigLiveService);
    regimentId = (await dataSource.getRepository(Regiment).findOneOrFail({ where: {} })).id;

    await removeMembers();
    const admin = await createMember(DISCORD_ID_NOLT, 'Nolt', MemberRole.Admin);
    nolt = admin.token;
    officer = {
      regimentId,
      memberId: admin.memberId,
      identityId: admin.identityId,
      role: MemberRole.Admin,
      discordUserId: DISCORD_ID_NOLT,
    };
    helper = (await createMember(DISCORD_ID_HELPER, 'Helper', MemberRole.Moderator)).token;
    await letHelpersControl(true);
  });

  beforeEach(startOver);

  afterAll(async () => {
    await forgetConfigs();
    await letHelpersControl(false);
    await removeMembers();
    await app.close();
    jest.restoreAllMocks();
  });

  it('puts a draft on the server and stores it without a readable password', async () => {
    const result = await put(await bothFiles());
    expect(result).toMatchObject({
      outcome: 'done',
      files: [
        { name: GLOBAL, state: 'on_server' },
        { name: MAIN, state: 'on_server' },
      ],
    });
    expect(await onServer(MAIN)).toBe(NEW_MAIN);
    expect(await newestText(MAIN)).toBe(NEW_MAIN);
    expect((await store.file(regimentId, await idOf(MAIN)))!.draftChangeId).toBeNull();

    const rows = JSON.stringify([
      await dataSource.query('SELECT * FROM game_config_versions'),
      await dataSource.query('SELECT * FROM game_config_changes'),
      await dataSource.query('SELECT * FROM audit_log_entries'),
    ]);
    expect(rows.length).toBeGreaterThan(1_000);
    for (const text of ['not-a-real-password', 'Sharpton', 'KEPT-VALUE']) {
      expect(rows).not.toContain(text);
      expect(rows).not.toContain(Buffer.from(text).toString('base64').slice(0, -4));
    }
  });

  it('takes one of two officers who press the button at the same moment', async () => {
    const request = await askFor(await bothFiles());
    const id = await idOf(MAIN);
    const results = await Promise.allSettled(
      [1, 2].map(() => live.put(id, request, officer, null)),
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const puts = await dataSource
      .getRepository(GameConfigChange)
      .count({ where: { regimentId, kind: Kind.Put } });
    expect(puts).toBe(1);
  });

  it('never opens a cut-off file for editing, and can repair it', async () => {
    const draft = await bothFiles();
    panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
    expect((await put(draft)).outcome).toBe('cut_off');

    await live.check();
    expect(await onServer(GLOBAL)).not.toBe(MOCK_CONFIG_FILES[GLOBAL]);
    expect(await newestText(GLOBAL)).toBe(MOCK_CONFIG_FILES[GLOBAL]);
    expect((await statusFor(helper)).config).toMatchObject({ incomplete: [GLOBAL] });

    expect((await put(draft)).outcome).toBe('done');
    expect((await statusFor(helper)).config).toMatchObject({ incomplete: [] });
    expect(await newestText(GLOBAL)).toBe(NEW_GLOBAL);
  });

  // The same as in the unit tests, but with the real tables. What a stopped API
  // leaves behind there decides whether the next one writes over something.
  it('knows how it ended, wherever the API stopped', async () => {
    const outcomes = new Set<Outcome | null>();
    for (let step = 1; ; step++) {
      await startOver();
      const draft = await bothFiles();
      const request = await askFor(draft);
      const crash = new Crash(step);
      const dying = startApi(crash.reach(store), crash.reach(panel));
      const work = dying.put(await idOf(MAIN), request, officer, null);
      const isStopped = await Promise.race([work.then(() => false), crash.happens]);
      if (!isStopped) break;

      // Nothing of it can arrive anymore. Waiting for real would take half a minute.
      const changes = dataSource.getRepository(GameConfigChange);
      await changes.update(
        { regimentId, finishedAt: IsNull() },
        { sentAt: () => 'sent_at - INTERVAL 1 MINUTE' },
      );
      const next = startApi();
      await next.check();

      expect(await store.openChange(regimentId)).toBeNull();
      for (const path of [MAIN, GLOBAL]) expect(await newestText(path)).toBe(await onServer(path));
      const sent = await changes.findOneBy({ regimentId, kind: Kind.Put });
      const isDone = sent?.outcome === Outcome.Done;
      expect(isDone).toBe((await onServer(MAIN)) === NEW_MAIN);
      const { draftChangeId } = (await store.file(regimentId, await idOf(MAIN)))!;
      expect(draftChangeId).toBe(isDone ? null : draft);
      outcomes.add(sent?.outcome ?? null);
    }
    expect(outcomes).toEqual(new Set([null, Outcome.NotWritten, Outcome.Done]));
  }, 120_000);

  describe('the power buttons', () => {
    /** Both cases leave the server switched off. */
    afterEach(async () => {
      await untilState('offline');
      await call(nolt, 'post', '/power', { signal: 'start' }).expect(200);
      await untilState('running');
    });

    it('refuse a restart and a reinstall during a put, but never a stop', async () => {
      const request = await askFor(await bothFiles());
      const id = await idOf(MAIN);
      const { isWriting, letGo } = holdNextWrite();
      const putting = live.put(id, request, officer, null);
      await isWriting;

      const restart = await call(helper, 'post', '/power', { signal: 'restart' }).expect(409);
      expect(restart.body).toMatchObject({
        code: 'busy',
        message: 'Nolt is putting Main on the server. Try again in a moment.',
      });
      await call(nolt, 'post', '/reinstall').expect(409);
      const stop = await call(helper, 'post', '/power', { signal: 'stop' }).expect(200);
      // On a slow machine it is off already by the time the answer is written.
      expect(['stopping', 'offline']).toContain(stop.body.state);

      letGo();
      expect((await putting).outcome).toBe('done');
      expect(await onServer(MAIN)).toBe(NEW_MAIN);
    });

    it('save every file before a reinstall, and write down when that was not possible', async () => {
      const entries = () =>
        dataSource.getRepository(AuditLogEntry).find({
          where: { regimentId, action: 'game_server.reinstall' },
          order: { id: 'DESC' },
        });
      panel.changeFromOutside(GLOBAL, NEW_GLOBAL);
      await call(nolt, 'post', '/reinstall').expect(200);
      expect(await newestText(GLOBAL)).toBe(NEW_GLOBAL);
      expect((await entries())[0].detail).not.toContain('could not be saved');

      await untilState('offline');
      panel.goWrong('list', 'fails', 'fails');
      await call(nolt, 'post', '/reinstall').expect(200);
      expect((await entries())[0].detail).toContain('Its config files could not be saved first.');
    });
  });

  it('tells everybody who may restart what a restart brings in', async () => {
    const waiting = async () => (await statusFor(helper)).config;
    expect(await waiting()).toMatchObject({ starts: MAIN, startsTitle: 'Main', incomplete: [] });

    await put(await bothFiles());
    expect(await waiting()).toMatchObject({ starts: MAIN, waiting: 'files' });

    await live.setStart({ configId: await idOf(TRAINING), insteadOf: MAIN }, officer, null);
    expect(await waiting()).toMatchObject({ starts: TRAINING, waiting: 'config' });

    await call(helper, 'post', '/power', { signal: 'restart' }).expect(200);
    await untilState('running');
    // The status is kept for a few seconds, because every open page asks for it.
    await pause(5_100);
    expect(await waiting()).toMatchObject({ starts: TRAINING, waiting: 'nothing' });
    await call(helper, 'get', '/configs').expect(403);
  });

  it('asks for no restart once the server has again what it started with', async () => {
    const waiting = async () => (await statusFor(helper)).config.waiting;
    const [{ changeId: first }] = await store.newestLive([await idOf(MAIN)]);
    await call(helper, 'post', '/power', { signal: 'restart' }).expect(200);
    await untilState('running');

    await put(await bothFiles());
    expect(await waiting()).toBe('files');
    await put(first);
    expect(await onServer(GLOBAL)).toBe(MOCK_CONFIG_FILES[GLOBAL]);
    expect(await waiting()).toBe('nothing');
  });

  describe('with a second regiment in the installation', () => {
    // Without an order, the database names this one first.
    const OTHER = 'Aaaa00000001';
    let stranger: string;

    beforeAll(async () => {
      const regiments = dataSource.getRepository(Regiment);
      await regiments.save(regiments.create({ id: OTHER, name: 'Another regiment' }));
      const ranks = dataSource.getRepository(Rank);
      await ranks.save(ranks.create({ regimentId: OTHER, name: 'Captain', precedence: 1 }));
      const permissions = dataSource.getRepository(RolePermission);
      await permissions.save(
        [
          Capability.ControlGameServer,
          Capability.ReinstallGameServer,
          Capability.ConfigureGameServer,
        ].map((capability) =>
          permissions.create({
            regimentId: OTHER,
            role: MemberRole.Admin,
            capability,
            granted: true,
          }),
        ),
      );
      stranger = (await createMember(DISCORD_ID_STRANGER, 'Stranger', MemberRole.Admin, OTHER))
        .token;
    });

    afterAll(async () => {
      await dataSource.getRepository(Member).delete({ regimentId: OTHER });
      await dataSource.getRepository(Regiment).delete({ id: OTHER });
    });

    it('gives its Admins no view of the server and no way to touch it', async () => {
      const config = await idOf(MAIN);
      const routes: [Parameters<typeof call>[1], string, object?][] = [
        ['get', ''],
        ['post', '/power', { signal: 'stop' }],
        ['post', '/reinstall'],
        ['get', '/configs'],
        ['post', '/configs/check'],
        ['put', '/configs/start', { configId: config, insteadOf: MAIN }],
        ['get', `/configs/${config}`],
        ['get', `/configs/${config}/history`],
      ];
      for (const [method, path, body] of routes) {
        const { body: answer } = await call(stranger, method, path, body).expect(403);
        expect(answer.message).toBe('The game server belongs to another regiment.');
      }
      expect(await statusFor(nolt)).toMatchObject({ state: 'running', config: { starts: MAIN } });
    });

    it('leaves the server and its passwords with the first one after a new start', async () => {
      expect(await startApi().regimentId()).toBe(regimentId);
    });
  });
});

/** Stops the API right after one step of its work with the database and the panel. */
class Crash {
  readonly happens: Promise<true>;
  private happen = () => {};

  constructor(private stepsLeft: number) {
    this.happens = new Promise((resolve) => (this.happen = () => resolve(true)));
  }

  reach<T extends object>(target: T): T {
    return new Proxy(target, {
      get: (_, key) => {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== 'function' || key === 'markOf' || key === 'fingerprint') return value;
        return (...args: unknown[]): unknown =>
          this.step(() => (value as (...args: unknown[]) => Promise<unknown>).apply(target, args));
      },
    });
  }

  private step(work: () => Promise<unknown>): Promise<unknown> {
    this.stepsLeft--;
    if (this.stepsLeft > 0) return work();
    // The step is taken, but nobody lives to see what came of it.
    if (this.stepsLeft === 0) void work().then(this.happen, this.happen);
    return new Promise(() => undefined);
  }
}
