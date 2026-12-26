import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { DataSource, In } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AuditLogEntry } from '../src/audit/entities/audit-log-entry.entity';
import { DiscordIdentity } from '../src/auth/entities/discord-identity.entity';
import { AuthzService } from '../src/authz/authz.service';
import { RolePermission } from '../src/authz/entities/role-permission.entity';
import { Capability, MemberRole, MemberStatus } from '../src/common/enums';
import { GamePanel } from '../src/game-server/panel/game-panel';
import { MockGamePanel } from '../src/game-server/panel/mock-game-panel';
import { Member } from '../src/members/entities/member.entity';
import { Rank } from '../src/ranks/entities/rank.entity';
import { Regiment } from '../src/regiments/entities/regiment.entity';

/**
 * E2E for the game server controls (T-0311): who may do what, decided by the
 * permission matrix and nothing else.
 *
 * ⚠️ THE PANEL IS OVERRIDDEN, NOT CONFIGURED. A developer's `.env` may hold a real
 * GAME_PANEL_API_KEY, and this suite presses Stop and Reinstall. Relying on
 * GAME_PANEL_MOCK would leave the regiment's live server one missing variable away
 * from being shut down by a test run.
 */
const DISCORD_ID_ADMIN = '900900900900900831';
const DISCORD_ID_MODERATOR = '900900900900900832';
const DISCORD_ID_MEMBER = '900900900900900833';
const ALL_DISCORD_IDS = [DISCORD_ID_ADMIN, DISCORD_ID_MODERATOR, DISCORD_ID_MEMBER];

const GAME_SERVER_CAPABILITIES = [
  Capability.ControlGameServer,
  Capability.ReinstallGameServer,
  Capability.ConfigureGameServer,
];

/** How long the mock spends in each in-between state. No case takes that long; they skip the time. */
const STEP_MS = 10 * 60 * 1_000;
/** The mock's installer takes four steps. */
const REINSTALL_MS = 4 * STEP_MS;

describe('Game server controls (e2e, mock panel)', () => {
  let app: INestApplication;
  let panel: MockGamePanel;
  let dataSource: DataSource;
  let jwt: JwtService;
  let regimentId: string;
  let ownerToken: string;
  let adminToken: string;
  let adminMemberId: string;
  let moderatorToken: string;
  let memberToken: string;

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const server = () => app.getHttpServer();

  const status = (token: string) => request(server()).get('/api/game-server').set(bearer(token));
  const power = (token: string, signal: string) =>
    request(server()).post('/api/game-server/power').set(bearer(token)).send({ signal });
  const playersOnline = () => request(server()).get('/api/game-server/players');
  const reinstall = (token: string) =>
    request(server()).post('/api/game-server/reinstall').set(bearer(token));

  /** Change the matrix the way an admin does: through the settings API. */
  const setGrant = (role: MemberRole, capability: Capability, granted: boolean) =>
    request(server())
      .patch('/api/settings/permissions')
      .set(bearer(ownerToken))
      .send({ changes: [{ role, capability, granted }] });

  /** Put the mock back to running, from wherever the last case left it. */
  async function untilRunning(): Promise<void> {
    panel.skipTime(REINSTALL_MS);
    const { body } = await status(ownerToken).expect(200);
    if (body.state === 'running') return;
    await power(ownerToken, 'start').expect(200);
    panel.skipTime(STEP_MS);
    expect((await status(ownerToken).expect(200)).body.state).toBe('running');
  }

  async function createMember(discordUserId: string, role: MemberRole): Promise<[string, string]> {
    const identities = dataSource.getRepository(DiscordIdentity);
    const members = dataSource.getRepository(Member);
    const identity = await identities.save(
      identities.create({
        discordUserId,
        discordTag: `@gs_${discordUserId}`,
        discordUsername: `gs_${discordUserId}`,
        email: `gs_${discordUserId}@example.com`,
        accessToken: 'at',
        refreshToken: 'rt',
      }),
    );
    const rank = await dataSource.getRepository(Rank).findOneOrFail({ where: { regimentId } });
    const member = await members.save(
      members.create({
        regimentId,
        rankId: rank.id,
        discordIdentityId: identity.id,
        inGameName: `Game Server ${role}`,
        role,
        status: MemberStatus.Active,
        discordLinked: true,
      }),
    );
    return [await jwt.signAsync({ sub: identity.id }), member.id];
  }

  async function cleanup(): Promise<void> {
    const identities = await dataSource
      .getRepository(DiscordIdentity)
      .find({ where: { discordUserId: In(ALL_DISCORD_IDS) } });
    if (identities.length > 0) {
      const members = await dataSource
        .getRepository(Member)
        .find({ where: { discordIdentityId: In(identities.map(({ id }) => id)) } });
      const memberIds = members.map(({ id }) => id);
      if (memberIds.length > 0) {
        await dataSource.getRepository(AuditLogEntry).delete({ actorMemberId: In(memberIds) });
        await dataSource.getRepository(Member).delete({ id: In(memberIds) });
      }
      await dataSource
        .getRepository(DiscordIdentity)
        .delete({ id: In(identities.map(({ id }) => id)) });
    }
    // The seeded default: Owner and Admin hold all three, nobody else any.
    for (const role of Object.values(MemberRole)) {
      const granted = role === MemberRole.Owner || role === MemberRole.Admin;
      await dataSource
        .getRepository(RolePermission)
        .update({ regimentId, role, capability: In(GAME_SERVER_CAPABILITIES) }, { granted });
    }
    app.get(AuthzService).invalidate();
  }

  beforeAll(async () => {
    panel = new MockGamePanel(STEP_MS);
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GamePanel)
      .useValue(panel)
      .compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    dataSource = app.get(DataSource);
    jwt = app.get(JwtService);
    const regiment = await dataSource.getRepository(Regiment).findOneOrFail({ where: {} });
    regimentId = regiment.id;
    const owner = await dataSource
      .getRepository(Member)
      .findOneOrFail({ where: { id: regiment.ownerMemberId! } });
    ownerToken = await jwt.signAsync({ sub: owner.discordIdentityId });

    await cleanup();
    [adminToken, adminMemberId] = await createMember(DISCORD_ID_ADMIN, MemberRole.Admin);
    [moderatorToken] = await createMember(DISCORD_ID_MODERATOR, MemberRole.Moderator);
    [memberToken] = await createMember(DISCORD_ID_MEMBER, MemberRole.Member);
  });

  beforeEach(() => untilRunning());

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('is seeded for the Owner and Admins, and lists all three in the matrix', async () => {
    const { body } = await request(server())
      .get('/api/settings/permissions')
      .set(bearer(ownerToken))
      .expect(200);

    for (const capability of GAME_SERVER_CAPABILITIES) {
      expect(body.capabilities).toContain(capability);
      expect(body.matrix.Owner[capability]).toBe(true);
      expect(body.matrix.Admin[capability]).toBe(true);
      expect(body.matrix.Moderator[capability]).toBe(false);
      expect(body.matrix.Applicant[capability]).toBe(false);
    }
  });

  it('is closed to everyone else', async () => {
    await request(server()).get('/api/game-server').expect(401);
    await request(server()).post('/api/game-server/power').send({ signal: 'stop' }).expect(401);
    for (const token of [moderatorToken, memberToken]) {
      await status(token).expect(403);
      await power(token, 'stop').expect(403);
      await reinstall(token).expect(403);
    }
    // And nothing got through on the way to those refusals.
    expect((await status(ownerToken).expect(200)).body.state).toBe('running');
  });

  it('tells everybody who is signed in how many players are on it, and nothing else', async () => {
    // The member holds none of the capabilities above.
    const { body, headers } = await playersOnline().set(bearer(memberToken)).expect(200);
    // The whole answer: no address, no name, nothing of what staff see.
    expect(body).toEqual({ players: { online: 23, max: 150 } });
    // A shared cache would hand it on to guests.
    expect(headers['cache-control'] ?? '').not.toContain('public');
    expect((await status(adminToken).expect(200)).body.players).toEqual(body.players);
  });

  it('does not tell a guest how many players are on it', async () => {
    const { body } = await playersOnline().expect(401);
    expect(body).not.toHaveProperty('players');
    // Where guests could read it before T-0316.
    await request(server()).get('/api/public/game-server').expect(404);
  });

  it('lets an Admin stop and start it, offering what the panel would at each step', async () => {
    const running = await status(adminToken).expect(200);
    expect(running.body).toMatchObject({
      availability: 'available',
      condition: 'ready',
      state: 'running',
      live: true,
      availableSignals: ['restart', 'stop'],
      canReinstall: true,
    });

    const stopping = await power(adminToken, 'stop').expect(200);
    expect(stopping.body).toMatchObject({
      state: 'stopping',
      availableSignals: ['restart', 'kill'],
    });

    panel.skipTime(STEP_MS);
    const offline = await status(adminToken).expect(200);
    expect(offline.body).toMatchObject({
      state: 'offline',
      availableSignals: ['start', 'restart'],
      uptimeMs: null,
      players: null,
    });

    const starting = await power(adminToken, 'start').expect(200);
    expect(starting.body.state).toBe('starting');
    panel.skipTime(STEP_MS);
    expect((await status(adminToken).expect(200)).body.state).toBe('running');
  });

  it('refuses a signal that makes no sense right now, and one that is not a signal', async () => {
    const { body } = await power(adminToken, 'start').expect(409);
    expect(body.message).toContain('running');
    // Kill skips the clean shutdown, so it is never available on a healthy server.
    await power(adminToken, 'kill').expect(409);
    await power(adminToken, 'explode').expect(400);
  });

  it('records who did it', async () => {
    await power(adminToken, 'restart').expect(200);

    const { body } = await request(server())
      .get('/api/audit?action=game_server.restart')
      .set(bearer(adminToken))
      .expect(200);
    expect(body.data[0]).toMatchObject({
      action: 'game_server.restart',
      severity: 'warn',
      actorMemberId: adminMemberId,
      targetLabel: 'Mock Holdfast Server',
      detail: 'Sent "restart" while the server was running.',
    });
  });

  describe('handing it out through the permission matrix', () => {
    it('gives a Moderator the power buttons without the installer', async () => {
      await setGrant(MemberRole.Moderator, Capability.ControlGameServer, true).expect(200);
      try {
        await status(moderatorToken).expect(200);
        await power(moderatorToken, 'restart').expect(200);
        await reinstall(moderatorToken).expect(403);
      } finally {
        await setGrant(MemberRole.Moderator, Capability.ControlGameServer, false).expect(200);
      }
      // Revoking takes effect on the very next request.
      await status(moderatorToken).expect(403);
    });

    it('gives a config editor a view of the server and no way to stop it', async () => {
      await setGrant(MemberRole.Moderator, Capability.ConfigureGameServer, true).expect(200);
      try {
        await status(moderatorToken).expect(200);
        await power(moderatorToken, 'stop').expect(403);
        await reinstall(moderatorToken).expect(403);
      } finally {
        await setGrant(MemberRole.Moderator, Capability.ConfigureGameServer, false).expect(200);
      }
    });

    it('can be taken away from Admins, one power at a time', async () => {
      await setGrant(MemberRole.Admin, Capability.ReinstallGameServer, false).expect(200);
      try {
        await reinstall(adminToken).expect(403);
        await power(adminToken, 'restart').expect(200);
      } finally {
        await setGrant(MemberRole.Admin, Capability.ReinstallGameServer, true).expect(200);
      }
    });

    it('can never be given to Applicants, who are every signed-in Discord user', async () => {
      for (const capability of GAME_SERVER_CAPABILITIES) {
        await setGrant(MemberRole.Applicant, capability, true).expect(400);
      }
    });
  });

  it('reinstalls: nothing else works until it finishes, and it is left switched off', async () => {
    const installing = await reinstall(adminToken).expect(200);
    expect(installing.body).toMatchObject({
      condition: 'installing',
      state: null,
      availableSignals: [],
      canReinstall: false,
    });
    panel.skipTime(REINSTALL_MS - STEP_MS);
    await power(adminToken, 'start').expect(409);
    await reinstall(adminToken).expect(409);

    panel.skipTime(STEP_MS);
    const finished = await status(adminToken).expect(200);
    expect(finished.body).toMatchObject({ condition: 'ready', state: 'offline' });
  });
});
