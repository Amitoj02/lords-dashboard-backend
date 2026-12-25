import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuditLogEntry } from '../src/audit/entities/audit-log-entry.entity';
import { DiscordIdentity } from '../src/auth/entities/discord-identity.entity';
import { AuthenticatedUser } from '../src/auth/types/authenticated-user.interface';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import {
  GameConfigChangeKind as Kind,
  GameConfigChangeOutcome as Outcome,
  MemberRole,
  MemberStatus,
} from '../src/common/enums';
import { ConfigLiveService } from '../src/game-server/configs/config-live.service';
import { ConfigStoreService } from '../src/game-server/configs/config-store.service';
import { ConfigHistoryDto } from '../src/game-server/configs/dto/config-history.dto';
import { ConfigListDto, ConfigSummaryDto } from '../src/game-server/configs/dto/config-list.dto';
import { PutPlanDto, PutResultDto } from '../src/game-server/configs/dto/config-put.dto';
import { GameServerConfigDto } from '../src/game-server/configs/dto/config-start.dto';
import { GameConfigsService } from '../src/game-server/configs/game-configs.service';
import { GameConfigChange } from '../src/game-server/entities/game-config-change.entity';
import { GameConfigFile } from '../src/game-server/entities/game-config-file.entity';
import { GamePanel, GamePanelError } from '../src/game-server/panel/game-panel';
import { MOCK_CONFIG_FILES } from '../src/game-server/panel/mock-config-files';
import { MockGamePanel } from '../src/game-server/panel/mock-game-panel';
import { Member } from '../src/members/entities/member.entity';
import { Rank } from '../src/ranks/entities/rank.entity';
import { Regiment } from '../src/regiments/entities/regiment.entity';

/**
 * E2E for what the pages learn by asking again and again: what is wrong with the
 * config the server starts with, what a restart would bring in, and whether the
 * list on the screen is old. Also for two officers who press their buttons at the
 * same moment. All of it depends on what the real database has at which moment.
 *
 * The panel is overridden, for the reason given in game-server.e2e-spec.ts.
 */
const DISCORD_ID = '900900900900900861';

const MAIN = 'config-main.txt';
const TRAINING = 'config-training.txt';
const GLOBAL = 'global-settings.txt';
const STEP_MS = 40;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** A file as the page gets it. */
interface OpenedFile {
  name: string;
  content: string | null;
  change?: number | null;
}

describe('What the pages hear of the game server configs (e2e, simulated panel)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let store: ConfigStoreService;
  let live: ConfigLiveService;
  let configs: GameConfigsService;
  let panel: MockGamePanel;
  let regimentId: string;
  let nolt: AuthenticatedUser;
  let token: string;
  /** Ends the wait that {@link holdNext} began. */
  let letGo = () => {};

  const call = (method: Method, path: string, body?: object) =>
    request(app.getHttpServer())
      [method](`/api/game-server${path}`)
      .set({ Authorization: `Bearer ${token}` })
      .send(body);

  const status = async (): Promise<GameServerConfigDto> =>
    (await call('get', '').expect(200)).body.config;
  const list = async (): Promise<ConfigListDto> => (await call('get', '/configs').expect(200)).body;
  const summary = async (file: string): Promise<ConfigSummaryDto> =>
    (await list()).configs.find((config) => config.file === file)!;
  const idOf = async (file: string) => (await summary(file)).id;
  const check = () => call('post', '/configs/check').expect(200);
  const onServer = async (file: string) => (await panel.readConfigFile(file)).toString();

  /** The text that the first look found, for going back to it. */
  async function firstChangeOf(file: string): Promise<number> {
    const { body } = await call('get', `/configs/${await idOf(file)}/history`).expect(200);
    const { changes } = body as ConfigHistoryDto;
    return changes[changes.length - 1].id;
  }

  /** Saves a draft as the editor does, with a note at the end of every file. */
  async function save(file: string, note: string): Promise<number> {
    const { id, draft } = await summary(file);
    const { body } = await call('get', `/configs/${id}`).expect(200);
    const files = (body.files as OpenedFile[])
      .filter(({ content }) => content !== null)
      .map(({ name, content, change }) => ({
        name,
        content: `${content}# ${note}\n`,
        from: change,
      }));
    const saved = await call('put', `/configs/${id}/draft`, {
      basedOn: draft?.change ?? null,
      files,
    }).expect(200);
    return saved.body.change;
  }

  async function planOf(id: string, change: number): Promise<PutPlanDto> {
    return (await call('post', `/configs/${id}/put/preview`, { change }).expect(200)).body;
  }
  async function put(file: string, change: number): Promise<PutResultDto> {
    const id = await idOf(file);
    const { expects, secretsToChoose } = await planOf(id, change);
    const secrets = Object.fromEntries(secretsToChoose.map((name) => [name, 'old']));
    return (await call('post', `/configs/${id}/put`, { change, secrets, expects }).expect(200))
      .body;
  }
  async function switchTo(file: string, answer = 200) {
    const { start } = await list();
    const body = { configId: await idOf(file), insteadOf: start.file };
    return call('put', '/configs/start', body).expect(answer);
  }

  /** Makes the next call of this kind wait. Answers once somebody made it. */
  function holdNext(
    step: 'startConfig' | 'setStartConfig' | 'writeConfigFile',
    work = panel[step].bind(panel) as (...args: unknown[]) => Promise<never>,
  ): Promise<void> {
    const isFree = new Promise<void>((resolve) => (letGo = resolve));
    return new Promise<void>((resolve) => {
      jest.spyOn(panel, step).mockImplementationOnce(async (...args: unknown[]) => {
        resolve();
        await isFree;
        return work(...args);
      });
    });
  }

  async function restart(): Promise<void> {
    await call('post', '/power', { signal: 'restart' }).expect(200);
    for (let tries = 0; tries < 50; tries++) {
      await new Promise((resolve) => setTimeout(resolve, STEP_MS));
      if ((await call('get', '').expect(200)).body.state === 'running') return;
    }
    throw new Error('The simulated server never came back');
  }

  async function forgetConfigs(): Promise<void> {
    await dataSource.getRepository(GameConfigChange).delete({ regimentId });
    await dataSource.getRepository(GameConfigFile).delete({ regimentId });
    const entries = dataSource.getRepository(AuditLogEntry);
    await entries.delete({ regimentId, targetType: 'game_config' });
  }

  async function removeNolt(): Promise<void> {
    const identities = dataSource.getRepository(DiscordIdentity);
    const identity = await identities.findOneBy({ discordUserId: DISCORD_ID });
    if (!identity) return;
    await dataSource.getRepository(Member).delete({ discordIdentityId: identity.id });
    await identities.delete({ id: identity.id });
  }

  async function createNolt(): Promise<void> {
    const identities = dataSource.getRepository(DiscordIdentity);
    const identity = await identities.save(
      identities.create({
        discordUserId: DISCORD_ID,
        discordTag: `@gs_${DISCORD_ID}`,
        discordUsername: `gs_${DISCORD_ID}`,
        email: `gs_${DISCORD_ID}@example.com`,
        accessToken: 'at',
        refreshToken: 'rt',
      }),
    );
    const rank = await dataSource.getRepository(Rank).findOneOrFail({ where: { regimentId } });
    const members = dataSource.getRepository(Member);
    const member = await members.save(
      members.create({
        regimentId,
        rankId: rank.id,
        discordIdentityId: identity.id,
        inGameName: 'Nolt',
        role: MemberRole.Admin,
        status: MemberStatus.Active,
        discordLinked: true,
      }),
    );
    token = await app.get(JwtService).signAsync({ sub: identity.id });
    nolt = {
      regimentId,
      memberId: member.id,
      identityId: identity.id,
      role: MemberRole.Admin,
      discordUserId: DISCORD_ID,
    };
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
    live = app.get(ConfigLiveService);
    configs = app.get(GameConfigsService);
    regimentId = (await dataSource.getRepository(Regiment).findOneOrFail({ where: {} })).id;
    await removeNolt();
    await createNolt();
  });

  beforeEach(async () => {
    await forgetConfigs();
    for (const [path, text] of Object.entries(MOCK_CONFIG_FILES)) {
      panel.changeFromOutside(path, text);
    }
    await panel.setStartConfig(MAIN);
    await check();
  });

  // Also after a test that failed, or every one after it would wait as well.
  afterEach(() => letGo());

  afterAll(async () => {
    await forgetConfigs();
    await removeNolt();
    await app.close();
    jest.restoreAllMocks();
  });

  describe('what is wrong with the config that the server starts with', () => {
    it('is that somebody emptied it, until an earlier version is back', async () => {
      const first = await firstChangeOf(MAIN);
      expect(await status()).toMatchObject({ incomplete: [], missing: [], inPart: [] });

      panel.changeFromOutside(MAIN, '');
      await check();
      expect(await status()).toMatchObject({ starts: MAIN, incomplete: [MAIN], missing: [] });
      expect((await summary(MAIN)).health).toBe('broken');

      expect((await put(MAIN, first)).outcome).toBe('done');
      expect(await onServer(MAIN)).toBe(MOCK_CONFIG_FILES[MAIN]);
      expect(await status()).toMatchObject({ incomplete: [] });
      expect((await summary(MAIN)).health).toBe('ok');
    });

    it('is that files are gone', async () => {
      panel.changeFromOutside(GLOBAL, null);
      await check();
      expect(await status()).toMatchObject({ missing: [GLOBAL], incomplete: [] });

      panel.changeFromOutside(MAIN, null);
      await check();
      expect(await status()).toMatchObject({ starts: MAIN, missing: [MAIN, GLOBAL] });
    });

    it('is that only some files of a put arrived, until the others did', async () => {
      const draft = await save(MAIN, 'half');
      const write = panel.writeConfigFile.bind(panel);
      const refusal = new GamePanelError('forbidden', 'The hosting panel said no.');
      const writes = jest
        .spyOn(panel, 'writeConfigFile')
        .mockImplementation((path, content) =>
          path === MAIN ? Promise.reject(refusal) : write(path, content),
        );
      expect(await put(MAIN, draft)).toMatchObject({
        files: [
          { name: GLOBAL, state: 'on_server' },
          { name: MAIN, state: 'not_written' },
        ],
      });
      expect(await status()).toMatchObject({ inPart: [GLOBAL] });

      writes.mockRestore();
      expect((await put(MAIN, draft)).outcome).toBe('done');
      expect(await status()).toMatchObject({ inPart: [] });
    });

    it('keeps the server from starting with an emptied one', async () => {
      panel.changeFromOutside(TRAINING, '');
      await check();
      const { body } = await switchTo(TRAINING, 422);
      expect(body).toMatchObject({
        code: 'not_ready',
        details: {
          problems: [
            'config-training.txt is empty on the server. Repair it in the editor first, or go back to an earlier version.',
          ],
        },
      });
      expect((await panel.startConfig()).file).toBe(MAIN);
    });

    it('is nothing to talk about before the first look is over', async () => {
      await forgetConfigs();
      const isWaiting = holdNext('startConfig');
      const looking = live.check();
      await isWaiting;
      expect(await store.files(regimentId)).not.toHaveLength(0);
      expect(await status()).toBeNull();

      letGo();
      await looking;
      expect(await status()).toMatchObject({ starts: MAIN });
    });
  });

  describe('what a restart would bring in', () => {
    it('is another config, however much happens after the switch', async () => {
      await restart();
      expect(await status()).toMatchObject({ starts: MAIN, waiting: 'nothing' });
      await switchTo(TRAINING);
      expect(await status()).toMatchObject({ starts: TRAINING, waiting: 'config' });

      const change = {
        regimentId,
        kind: Kind.Draft,
        configId: await idOf(TRAINING),
        memberId: nolt.memberId,
        outcome: Outcome.Done,
        finishedAt: new Date(),
      };
      await dataSource.getRepository(GameConfigChange).insert(Array(120).fill(change));
      expect((await put(TRAINING, await save(TRAINING, 'one more'))).outcome).toBe('done');
      expect(await status()).toMatchObject({ starts: TRAINING, waiting: 'config' });

      await switchTo(MAIN);
      expect(await status()).toMatchObject({ starts: MAIN, waiting: 'nothing' });
    });

    // The first look can come long after the start. The host still knows how old the files are.
    it('is not what the server had already when it started, before anybody looked', async () => {
      await forgetConfigs();
      await restart();
      await check();
      const { waiting } = await status();
      expect(waiting).not.toBe('files');

      const first = await firstChangeOf(MAIN);
      await put(MAIN, await save(MAIN, 'new'));
      expect(await status()).toMatchObject({ waiting: 'files' });
      await put(MAIN, first);
      expect(await onServer(GLOBAL)).toBe(MOCK_CONFIG_FILES[GLOBAL]);
      expect(await status()).toMatchObject({ waiting });
    });
  });

  it('gives the list another revision after everything that it shows', async () => {
    const id = await idOf(TRAINING);
    const first = await firstChangeOf(TRAINING);
    const change = (body: object) => call('patch', `/configs/${id}`, body).expect(200);
    const steps: [string, () => Promise<unknown>][] = [
      ['a draft', () => save(TRAINING, 'one')],
      [
        'no draft anymore',
        async () => {
          const { draft } = await summary(TRAINING);
          await call('delete', `/configs/${id}/draft?change=${draft!.change}`).expect(204);
        },
      ],
      [
        'a new config',
        () =>
          call('post', '/configs', {
            title: 'Friday',
            file: 'config-friday.txt',
            copyOf: id,
          }).expect(201),
      ],
      ['a name', () => change({ title: 'Drill' })],
      ['another name in the same second', () => change({ title: 'Drill 2' })],
      ['the archive', () => change({ archived: true })],
      ['the way back out of it', () => change({ archived: false })],
      ['the mark that it works', () => change({ works: first })],
      ['a second draft', () => save(TRAINING, 'two')],
      ['a put', async () => put(TRAINING, (await summary(TRAINING)).draft!.change)],
      ['a switch', () => switchTo(TRAINING)],
      [
        'a text from somebody else',
        () => {
          panel.changeFromOutside(GLOBAL, 'server_region usa\n');
          return check();
        },
      ],
      [
        'a file that is gone',
        () => {
          panel.changeFromOutside(GLOBAL, null);
          return check();
        },
      ],
    ];

    let before = (await list()).revision;
    for (const [what, happens] of steps) {
      await happens();
      const { revision } = await list();
      expect({ what, isNew: revision !== before }).toEqual({ what, isNew: true });
      expect((await list()).revision).toBe(revision);
      before = revision;
    }
    expect((await status()).revision).toBe(before);
  });

  it('gives the list another revision once a put is over that somebody saw running', async () => {
    const id = await idOf(MAIN);
    const change = await save(MAIN, 'never there');
    const { expects } = await planOf(id, change);
    // The panel says yes and nothing arrives, so its end is all that is new.
    const isWaiting = holdNext('writeConfigFile', () => Promise.resolve() as Promise<never>);
    const putting = live.put(id, { change, expects }, nolt, null);
    await isWaiting;
    const { busy, revision } = await list();
    expect(busy).toMatchObject({ kind: 'put', configId: id });

    letGo();
    expect((await putting).outcome).toBe('not_written');
    const after = await list();
    expect(after.busy).toBeNull();
    expect(after.revision).not.toBe(revision);
  });

  describe('two officers at the same moment', () => {
    it('cannot archive a config while the server is switched to it', async () => {
      const id = await idOf(TRAINING);
      const isWaiting = holdNext('setStartConfig');
      const switching = live.setStart({ configId: id, insteadOf: MAIN }, nolt, null);
      await isWaiting;
      const { body } = await call('patch', `/configs/${id}`, { archived: true }).expect(409);
      expect(body).toMatchObject({
        code: 'busy',
        message: "Nolt is switching the server to this config, so it can't be archived.",
      });

      letGo();
      await switching;
      expect(await summary(TRAINING)).toMatchObject({ archived: false });
    });

    it('cannot delete a draft while it is put on the server', async () => {
      const id = await idOf(MAIN);
      const change = await save(MAIN, 'on its way');
      const { expects } = await planOf(id, change);
      const isWaiting = holdNext('writeConfigFile');
      const putting = live.put(id, { change, expects }, nolt, null);
      await isWaiting;
      const { body } = await call('delete', `/configs/${id}/draft?change=${change}`).expect(409);
      expect(body).toMatchObject({
        code: 'busy',
        message: "Nolt is putting this draft on the server, so it can't be deleted.",
      });

      letGo();
      expect((await putting).outcome).toBe('done');
    });

    describe('never both hear that it worked', () => {
      const worked = (work: Promise<unknown>) =>
        work.then(
          () => true,
          () => false,
        );
      /** Runs both, `distance` milliseconds apart. Below 0 the second one comes first. */
      const both = (
        distance: number,
        first: () => Promise<unknown>,
        second: () => Promise<unknown>,
      ) =>
        Promise.all(
          [first, second].map(async (press, index) => {
            const wait = Math.max(0, index === 0 ? -distance : distance);
            await new Promise((resolve) => setTimeout(resolve, wait));
            return worked(press());
          }),
        );
      const DISTANCES = Array.from({ length: 25 }, (_, index) => (index - 12) * 3);

      it('when one archives a config and one switches the server to it', async () => {
        const id = await idOf(TRAINING);
        for (const distance of DISTANCES) {
          const [isArchived, isSwitched] = await both(
            distance,
            () => configs.update(nolt, id, { archived: true }, null),
            () => configs.setStart(nolt, { configId: id, insteadOf: MAIN }, null),
          );
          const { archivedAt } = (await store.file(regimentId, id))!;
          const starts = (await panel.startConfig()).file;
          expect({ distance, isArchived, inArchive: archivedAt !== null, starts }).toEqual({
            distance,
            isArchived: !isSwitched,
            inArchive: !isSwitched,
            starts: isSwitched ? TRAINING : MAIN,
          });
          await configs.update(nolt, id, { archived: false }, null);
          await panel.setStartConfig(MAIN);
          await live.check();
        }
      });

      it('when one deletes a draft and one puts it on the server', async () => {
        const id = await idOf(TRAINING);
        for (const distance of DISTANCES) {
          const note = `${distance} ms apart`;
          const change = await save(TRAINING, note);
          const { expects } = await planOf(id, change);
          const [isDeleted, isPut] = await both(
            distance,
            () => configs.deleteDraft(nolt, id, change, null),
            () => configs.put(nolt, id, { change, expects }, null),
          );
          const { draftChangeId } = (await store.file(regimentId, id))!;
          const isThere = (await onServer(TRAINING)).includes(`# ${note}\n`);
          expect({ distance, isDeleted, isThere, draftChangeId }).toEqual({
            distance,
            isDeleted: !isPut,
            isThere: isPut,
            draftChangeId: null,
          });
        }
      });
    });
  });
});
