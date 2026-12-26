import { HttpException, Logger } from '@nestjs/common';
import { createHmac } from 'crypto';
import { DataSource } from 'typeorm';
import { AuditRecordInput, AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/types/authenticated-user.interface';
import {
  GameConfigChangeKind as Kind,
  GameConfigChangeOutcome as Outcome,
  GameServerPowerSignal,
  MemberRole,
} from '../../common/enums';
import { Member } from '../../members/entities/member.entity';
import { GameConfigFile } from '../entities/game-config-file.entity';
import { GamePanelError } from '../panel/game-panel';
import { MOCK_CONFIG_FILES } from '../panel/mock-config-files';
import { MockGamePanel } from '../panel/mock-game-panel';
import { ConfigLibraryService } from './config-library.service';
import { ConfigLiveService } from './config-live.service';
import {
  ChangeInfo,
  ConfigStoreService,
  NewChange,
  SeenFile,
  VersionInfo,
  WithBytes,
} from './config-store.service';
import { hideSecrets } from './config-text';
import { PutConfigDto, PutResultDto } from './dto/config-put.dto';

const REGIMENT = 'Rgmt00000001';
const IP = '203.0.113.50';
const NOLT = user('Mmbr00000001');
const REED = user('Mmbr00000002');
const NAMES: Record<string, string> = { Mmbr00000001: 'Nolt', Mmbr00000002: 'Reed' };

const MAIN = 'config-main.txt';
const TRAINING = 'config-training.txt';
const EVENT = 'config-event-night.txt';
const GLOBAL = 'global-settings.txt';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

function user(memberId: string): AuthenticatedUser {
  return {
    regimentId: REGIMENT,
    memberId,
    role: MemberRole.Admin,
    identityId: 'Idnt00000001',
    discordUserId: '900900900900900001',
  };
}

type StoredVersion = VersionInfo & { bytes: Buffer };

/** All that putting files on the server needs of the store. */
type LiveStore = Omit<ConfigStoreService, 'updateFile' | 'createConfig' | 'replaced' | 'saveDraft'>;

/** The rules of ConfigStoreService without a database, so that time can be faked. */
class MemoryStore implements LiveStore {
  rows: GameConfigFile[] = [];
  log: ChangeInfo[] = [];
  versions: StoredVersion[] = [];
  private nextId = 1;

  readonly markOf = (value: string): string => `KEPT-VALUE-${hash('mark', Buffer.from(value))}`;
  readonly fingerprint = (bytes: Buffer): string => hash('fingerprint', bytes);

  files = () => Promise.resolve(this.rows.map((row) => ({ ...row })));
  file = async (_: string, id: string) => (await this.files()).find((row) => row.id === id) ?? null;

  saveLook(_: string, at: Date, seen: SeenFile[], missing: string[]): Promise<void> {
    const texts = seen.flatMap(({ path, newText }) =>
      newText ? [{ fileId: this.rowOf(path).id, bytes: newText }] : [],
    );
    if (texts.length) {
      const liveSince = new Map(seen.map(({ path, liveAt }) => [this.rowOf(path).id, liveAt]));
      this.add({ kind: Kind.Found, configId: null, memberId: null, texts, at, liveSince });
    }
    for (const { path, size, modifiedAt, isConfig } of seen) {
      const row = this.rowOf(path);
      Object.assign(row, { serverSize: size, serverModifiedAt: modifiedAt, seenAt: at });
      if (isConfig) row.isConfig = true;
    }
    for (const row of this.rows.filter(({ id }) => missing.includes(id))) {
      Object.assign(row, { serverSize: null, serverModifiedAt: null, seenAt: at });
    }
    return Promise.resolve();
  }

  lastCompleteLook = () => Promise.resolve(null);

  newestLive = (fileIds: string[], change = Infinity) =>
    Promise.resolve(this.liveUpTo(fileIds, change));

  newestPut(fileIds: string[], drafts: number[]): Promise<VersionInfo[]> {
    const isMeant = ({ changeId }: VersionInfo) =>
      this.log.some(
        ({ id, sourceChangeId }) => id === changeId && drafts.includes(sourceChangeId!),
      );
    return Promise.resolve(this.newestOf(this.versions.filter(isMeant), fileIds));
  }

  stateAfter({ id, kind }: Pick<ChangeInfo, 'id' | 'kind'>, fileIds: string[]) {
    if (kind !== Kind.Draft) return Promise.resolve(this.liveUpTo(fileIds, id));
    const own = this.versions.filter((v) => v.changeId === id && fileIds.includes(v.fileId));
    const rest = fileIds.filter((fileId) => !own.some((version) => version.fileId === fileId));
    return Promise.resolve([...own, ...this.liveUpTo(rest, Infinity)]);
  }

  versionsOf = (change: number) =>
    Promise.resolve(
      this.versions
        .filter(({ changeId }) => changeId === change)
        .sort((a, b) => a.path.localeCompare(b.path)),
    );

  sentOrFound = (fileIds: string[]) =>
    Promise.resolve(
      this.versions
        .filter(({ fileId, sentAt, liveAt }) => fileIds.includes(fileId) && (sentAt ?? liveAt))
        .sort((a, b) => b.changeId - a.changeId),
    );

  cutOff(): Promise<VersionInfo[]> {
    const newest = new Map<string, StoredVersion>();
    for (const version of this.versions) {
      const change = this.log.find(({ id }) => id === version.changeId)!;
      if (change.finishedAt && version.sentAt && !version.liveAt) {
        newest.set(version.fileId, version);
      }
    }
    const isIncomplete = ({ fileId, changeId }: VersionInfo) => {
      const [live] = this.liveUpTo([fileId], Infinity);
      const { serverSize } = this.rows.find(({ id }) => id === fileId)!;
      return serverSize !== null && (live?.changeId ?? 0) < changeId;
    };
    return Promise.resolve([...newest.values()].filter(isIncomplete));
  }

  everyText = () => Promise.resolve([...this.versions].reverse());

  /** Ids of versions that the encryption key doesn't fit anymore. */
  damaged = new Set<string>();

  readable<T extends { id: string; path: string }>(versions: T[]): Promise<WithBytes<T>[]> {
    const bytesOf = ({ id }: T) => this.versions.find((version) => version.id === id)!.bytes;
    return Promise.resolve(
      versions
        .filter(({ id }) => !this.damaged.has(id))
        .map((version) => ({ ...version, bytes: bytesOf(version) })),
    );
  }

  async withBytes<T extends { id: string; path: string }>(versions: T[]): Promise<WithBytes<T>[]> {
    const readable = await this.readable(versions);
    if (readable.length < versions.length) throw new Error("A stored text can't be read.");
    return readable;
  }

  addChange = (change: NewChange) => Promise.resolve(this.add(change));
  changes = (_: string, ids: number[]) =>
    Promise.resolve(this.log.filter(({ id }) => ids.includes(id)).reverse());
  openChange = () =>
    Promise.resolve(this.log.filter(({ finishedAt }) => !finishedAt).at(-1) ?? null);
  finishedChanges = () =>
    Promise.resolve(this.log.filter(({ finishedAt }) => finishedAt !== null).length);
  lastStart = () => Promise.resolve(this.starts().at(-1) ?? null);
  firstStartAfter = (_: string, moment: Date) =>
    Promise.resolve(this.starts().find(({ finishedAt }) => finishedAt! > moment) ?? null);

  markSent(change: number, fileId: string | null, at: Date): Promise<void> {
    this.log.find(({ id }) => id === change)!.sentAt = at;
    if (fileId) this.versionOf(change, fileId).sentAt = at;
    return Promise.resolve();
  }

  forgetSent(fileId: string, change?: number): Promise<void> {
    for (const version of this.versions) {
      const isMeant = change === undefined || version.changeId === change;
      if (isMeant && version.fileId === fileId && !version.liveAt) version.sentAt = null;
    }
    return Promise.resolve();
  }

  setLive(change: number, fileId: string, at: Date): Promise<void> {
    this.versionOf(change, fileId).liveAt ??= at;
    return Promise.resolve();
  }

  closeChange(change: number, outcome: Outcome, at: Date): Promise<void> {
    const row = this.log.find(({ id }) => id === change)!;
    if (!row.finishedAt) Object.assign(row, { outcome, finishedAt: at });
    return Promise.resolve();
  }

  clearDraft(configId: string, change: number): Promise<boolean> {
    const row = this.rows.find(({ id }) => id === configId)!;
    const isOpen = row.draftChangeId === change;
    if (isOpen) row.draftChangeId = null;
    return Promise.resolve(isOpen);
  }

  draftSources = (configId: string) =>
    Promise.resolve(
      new Map(
        this.log
          .filter((change) => change.kind === Kind.Draft && change.configId === configId)
          .map(({ id, sourceChangeId }) => [id, sourceChangeId]),
      ),
    );

  history(
    config: Pick<GameConfigFile, 'id' | 'path'>,
    fileIds: string[],
    { before = Infinity, limit }: { before?: number; limit: number },
  ) {
    const touches = (change: ChangeInfo) =>
      change.configId === config.id ||
      [change.startFile, change.startFileBefore].includes(config.path) ||
      (change.kind !== Kind.Draft &&
        this.versions.some(
          ({ changeId, fileId }) =>
            changeId === change.id && [config.id, ...fileIds].includes(fileId),
        ));
    const all = this.log.filter((change) => change.id < before && touches(change)).reverse();
    const changes = all.slice(0, limit).map((change) => ({
      ...change,
      files: this.versions.filter(({ changeId }) => changeId === change.id),
    }));
    return Promise.resolve({ changes, more: all.length > limit });
  }

  resolveMark<V>(
    _: string,
    mark: string,
    __: string[],
    valuesIn: (text: string) => ReadonlyMap<string, V>,
  ): Promise<{ value: V; path: string } | null> {
    for (const { bytes, path } of [...this.versions].reverse()) {
      const value = valuesIn(bytes.toString()).get(mark);
      if (value) return Promise.resolve({ value, path });
    }
    return Promise.resolve(null);
  }

  // What GameConfigsService does, reduced to the result. `from` is what the page showed.
  draft(path: string, texts: Record<string, string>, by = NOLT, from?: number): number {
    const row = this.rowOf(path);
    row.isConfig = true;
    const isShown = ({ kind, configId }: ChangeInfo) => kind !== Kind.Draft || configId === row.id;
    const source = from ?? this.log.filter(isShown).at(-1)!.id;
    row.draftChangeId = this.add({
      kind: Kind.Draft,
      configId: row.id,
      memberId: by.memberId,
      sourceChangeId: source,
      texts: Object.entries(texts).map(([file, text]) => ({
        fileId: this.rowOf(file).id,
        bytes: Buffer.from(text),
        baseVersionId: this.baseOf(this.rowOf(file).id, source)?.id,
      })),
    });
    return row.draftChangeId;
  }

  private baseOf(fileId: string, change: number): VersionInfo['base'] {
    const isDraft = this.log.find(({ id }) => id === change)!.kind === Kind.Draft;
    const own = isDraft && this.versionOf(change, fileId);
    return own ? own.base : (this.liveUpTo([fileId], change)[0] ?? null);
  }

  rowOf(path: string): GameConfigFile {
    const known = this.rows.find((row) => row.path === path);
    if (known) return known;
    const row = {
      id: `File${String(this.rows.length).padStart(8, '0')}`,
      regimentId: REGIMENT,
      path,
      isConfig: false,
      title: null,
      copiedFromId: null,
      archivedAt: null,
      draftChangeId: null,
      serverSize: null,
      serverModifiedAt: null,
      seenAt: null,
    } as unknown as GameConfigFile;
    this.rows.push(row);
    return row;
  }

  private starts = () =>
    this.log.filter(({ kind, outcome }) => kind === Kind.Start && outcome === Outcome.Done);

  private versionOf(change: number, fileId: string): StoredVersion {
    return this.versions.find((v) => v.changeId === change && v.fileId === fileId)!;
  }

  private add(
    change: Omit<NewChange, 'regimentId' | 'kind'> & {
      kind: Kind;
      at?: Date;
      liveSince?: ReadonlyMap<string, Date | undefined>;
    },
  ): number {
    const {
      texts = [],
      at = new Date(),
      liveSince,
      kind,
      sourceChangeId = null,
      ...values
    } = change;
    const isOver = kind === Kind.Found || kind === Kind.Draft;
    const outcome = isOver ? Outcome.Done : (change.outcome ?? null);
    const id = this.nextId++;
    this.log.push({
      startFile: null,
      startFileBefore: null,
      ...values,
      id,
      kind,
      by: NAMES[change.memberId ?? ''] ?? null,
      sourceChangeId,
      sourceKind: this.log.find((other) => other.id === sourceChangeId)?.kind ?? null,
      createdAt: at,
      sentAt: null,
      finishedAt: outcome ? at : null,
      outcome,
    });
    for (const { fileId, bytes, baseVersionId } of texts) {
      this.versions.push({
        id: `Vers${String(this.versions.length).padStart(8, '0')}`,
        changeId: id,
        fileId,
        path: this.rows.find((row) => row.id === fileId)!.path,
        base: this.versions.find((version) => version.id === baseVersionId) ?? null,
        fingerprint: this.fingerprint(bytes),
        size: bytes.length,
        sentAt: null,
        liveAt: kind === Kind.Found ? (liveSince?.get(fileId) ?? at) : null,
        bytes,
      });
    }
    return id;
  }

  private liveUpTo(fileIds: string[], change: number): VersionInfo[] {
    return this.newestOf(
      this.versions.filter(({ changeId }) => changeId <= change),
      fileIds,
    );
  }

  private newestOf(versions: VersionInfo[], fileIds: string[]): VersionInfo[] {
    return fileIds.flatMap((fileId) => {
      const live = versions.filter((version) => version.fileId === fileId && version.liveAt);
      return live.sort((a, b) => a.changeId - b.changeId).at(-1) ?? [];
    });
  }
}

function hash(label: string, bytes: Buffer): string {
  return createHmac('sha256', label).update(bytes).digest('hex').slice(0, 16);
}

describe('ConfigLiveService', () => {
  let panel: MockGamePanel;
  let store: MemoryStore;
  let audit: jest.Mock<Promise<void>, [AuditRecordInput]>;
  let live: ConfigLiveService;
  let logged: string[];
  let writes: jest.SpyInstance<Promise<void>, [string, Buffer]>;

  /** The API as it comes up after a restart: everything but the database and the server is gone. */
  function startApi(over: LiveStore = store, to: MockGamePanel = panel): ConfigLiveService {
    const typed = over as ConfigStoreService;
    const dataSource = {
      getRepository: (entity: unknown) => ({
        findOneOrFail: () => Promise.resolve({ id: REGIMENT }),
        findOneBy: ({ id }: { id: string }) =>
          Promise.resolve(entity === Member ? { inGameName: NAMES[id] } : null),
      }),
    } as unknown as DataSource;
    return new ConfigLiveService(
      to,
      typed,
      new ConfigLibraryService(typed),
      { record: audit } as unknown as AuditService,
      dataSource,
    );
  }

  /** Lets the time pass that a piece of work waits for, until it is over or the API crashed. */
  async function run<T>(work: Promise<T>, crash?: Crash): Promise<T> {
    let isOver = false;
    work.then(
      () => (isOver = true),
      () => (isOver = true),
    );
    await jest.advanceTimersByTimeAsync(0);
    while (!isOver && !crash?.hasHappened) {
      if (jest.getTimerCount() === 0) throw new Error('This waits for something that never comes.');
      await jest.advanceTimersToNextTimerAsync();
    }
    return isOver ? work : new Promise<never>(() => undefined);
  }

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  const look = async () => {
    await run(live.check());
  };

  async function refusal(work: Promise<unknown>) {
    const error: unknown = await run(work).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(HttpException);
    const body = (error as HttpException).getResponse() as Record<string, unknown>;
    return { status: (error as HttpException).getStatus(), ...body } as {
      status: number;
      message: string;
      code?: string;
      details?: Record<string, unknown>;
    };
  }

  const onServer = async (path: string) => (await panel.readConfigFile(path)).toString();
  const idOf = (path: string) => store.rowOf(path).id;
  const textOf = (path: string) => MOCK_CONFIG_FILES[path];
  const lastChange = () => store.log.at(-1)!;
  const newestText = async (path: string) => {
    const [version] = await store.newestLive([idOf(path)]);
    return store.versions.find(({ id }) => id === version?.id)?.bytes.toString();
  };
  const incomplete = async () => (await store.cutOff()).map(({ path }) => path);

  /** What the page sends after the officer looked at the plan. */
  async function ask(path: string, change: number, more: Partial<PutConfigDto> = {}) {
    const { expects } = await live.plan(idOf(path), { change, files: more.files });
    return { change, expects, ...more };
  }

  async function put(path: string, change: number, by = NOLT): Promise<PutResultDto> {
    return run(live.put(idOf(path), await ask(path, change), by, IP));
  }

  const statesOf = ({ outcome, files }: PutResultDto) => ({
    outcome,
    files: Object.fromEntries(files.map(({ name, state }) => [name, state])),
  });

  /** An edit an officer could make, in a text that still has its passwords. */
  const renamed = (text: string, name = 'Lords | Tonight') =>
    text.replace(/^server_name .*?(\r?)$/m, `server_name ${name}$1`);

  const hidden = (text: string) => hideSecrets([text], store.markOf)[0];
  /** What an upload leaves there that stopped in the middle of the last round. */
  const half = (text: string) => text.slice(0, text.lastIndexOf('!map_rotation end'));
  const aboveRounds = (text: string) => text.slice(0, text.indexOf('!map_rotation start'));

  beforeEach(async () => {
    jest.useFakeTimers({ now: new Date('2026-12-22T18:00:00Z') });
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...message: unknown[]) => {
        logged.push(message.map(String).join(' '));
      });
    }
    panel = new MockGamePanel();
    writes = jest.spyOn(panel, 'writeConfigFile');
    store = new MemoryStore();
    audit = jest.fn<Promise<void>, [AuditRecordInput]>().mockResolvedValue(undefined);
    live = startApi();
    await look();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('looking', () => {
    it('takes stock the first time, which is no news for the audit log', async () => {
      expect(store.rows.map(({ path }) => path).sort()).toEqual(
        Object.keys(MOCK_CONFIG_FILES).sort(),
      );
      for (const path of Object.keys(MOCK_CONFIG_FILES)) {
        expect(await newestText(path)).toBe(textOf(path));
      }
      expect(store.log.map(({ kind }) => kind)).toEqual([Kind.Found, Kind.Start]);
      expect(audit).not.toHaveBeenCalled();
      expect(live.seenAt()).toEqual(new Date('2026-12-22T18:00:00Z'));
      expect(live.problem()).toBeNull();
      expect(await live.start()).toEqual({ file: MAIN, editable: true });
    });

    it('knows a config by the round in it, and a shared file by its folder or the lack of one', () => {
      const configs = store.rows.filter(({ isConfig }) => isConfig).map(({ path }) => path);
      expect(configs.sort()).toEqual([EVENT, MAIN, TRAINING, 'serverconfig_default.txt'].sort());
    });

    it('reads only what changed since the last look', async () => {
      const read = jest.spyOn(panel, 'readConfigFile');
      await pass(5 * MINUTE);
      await look();
      expect(read).not.toHaveBeenCalled();

      panel.changeFromOutside(GLOBAL, 'server_region usa');
      await look();
      expect(read.mock.calls).toEqual([[GLOBAL]]);
    });

    it('stores a change from outside as such, without blaming whoever looked', async () => {
      panel.changeFromOutside(GLOBAL, 'server_region usa');
      panel.changeFromOutside(MAIN, renamed(textOf(MAIN)));
      await look();

      expect(lastChange()).toMatchObject({ kind: Kind.Found, memberId: null, outcome: 'done' });
      expect(await newestText(GLOBAL)).toBe('server_region usa');
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'game_server.config_found',
          actor: undefined,
          detail: `New on the server: ${MAIN}, ${GLOBAL}.`,
        }),
      );
    });

    // The host tells times to the second, so the folder list looks the same for both.
    it('notices a second change of the same size in the same second', async () => {
      panel.changeFromOutside(GLOBAL, 'server_region usa');
      await look();
      panel.changeFromOutside(GLOBAL, 'server_region sau');
      await pass(2 * SECOND);
      await look();
      expect(await newestText(GLOBAL)).toBe('server_region sau');
    });

    it('knows that a file is gone, and that it came back', async () => {
      panel.changeFromOutside(GLOBAL, null);
      await look();
      expect(store.rowOf(GLOBAL).serverSize).toBeNull();
      expect(await newestText(GLOBAL)).toBe(textOf(GLOBAL));

      const changes = store.log.length;
      panel.changeFromOutside(GLOBAL, textOf(GLOBAL));
      await look();
      expect(store.rowOf(GLOBAL).serverSize).toBe(textOf(GLOBAL).length);
      expect(store.log).toHaveLength(changes);
    });

    it('does not take a failed read for a missing file', async () => {
      panel.changeFromOutside(GLOBAL, 'server_region usa');
      panel.goWrong('read', 'fails');
      await look();
      expect(store.rowOf(GLOBAL).serverSize).toBe(textOf(GLOBAL).length);
      expect(live.problem()).toContain('not responding');

      await look();
      expect(await newestText(GLOBAL)).toBe('server_region usa');
      expect(live.problem()).toBeNull();
    });

    it('keeps what it read before the panel went silent, and reads the rest next time', async () => {
      const seenAt = live.seenAt();
      await pass(5 * MINUTE);
      const paths = [MAIN, TRAINING, EVENT, GLOBAL];
      for (const path of paths) panel.changeFromOutside(path, `# new ${path}`);
      const read = jest.spyOn(panel, 'readConfigFile');
      const answered = new Set<string>();
      const works = MockGamePanel.prototype.readConfigFile.bind(panel);
      read.mockImplementation((path) => {
        if (answered.size === 1) return Promise.reject(silent());
        answered.add(path);
        return works(path);
      });
      await look();

      // Two in a row are enough to give up: each of them can take 15 seconds.
      expect(read).toHaveBeenCalledTimes(3);
      const [first] = answered;
      expect(await newestText(first)).toBe(`# new ${first}`);
      expect(live.seenAt()).toEqual(seenAt);
      expect(live.problem()).toContain('not responding');

      read.mockRestore();
      await look();
      for (const path of paths) expect(await newestText(path)).toBe(`# new ${path}`);
      expect(live.seenAt()).toEqual(new Date());
    });

    // The host answers "no" for them, so the files behind them can still be read.
    it('reads the other files and the start config when two files cannot be read', async () => {
      await pass(5 * MINUTE);
      const seenAt = live.seenAt();
      for (const path of [MAIN, TRAINING, EVENT, GLOBAL]) {
        panel.changeFromOutside(path, `# new ${path}`);
      }
      await panel.setStartConfig(TRAINING);
      const works = MockGamePanel.prototype.readConfigFile.bind(panel);
      const read = jest.spyOn(panel, 'readConfigFile').mockImplementation((path) => {
        if (path !== TRAINING && path !== EVENT) return works(path);
        return Promise.reject(new GamePanelError('unreachable', 'Not this one.', 'HTTP 500'));
      });
      await look();

      expect(await newestText(MAIN)).toBe(`# new ${MAIN}`);
      expect(await newestText(GLOBAL)).toBe(`# new ${GLOBAL}`);
      expect((await live.start()).file).toBe(TRAINING);
      // It is still no complete look, and it says why.
      expect(live.seenAt()).toEqual(seenAt);
      expect(live.problem()).toBe('Not this one.');

      read.mockRestore();
      await look();
      expect(await newestText(EVENT)).toBe(`# new ${EVENT}`);
      expect(live.problem()).toBeNull();
    });

    it('stops asking when the host says that it was asked too much', async () => {
      await pass(5 * MINUTE);
      for (const path of [MAIN, TRAINING, EVENT]) panel.changeFromOutside(path, `# new ${path}`);
      const enough = new GamePanelError('rate_limited', 'Too many requests.', 'HTTP 429');
      const read = jest.spyOn(panel, 'readConfigFile').mockRejectedValue(enough);
      const start = jest.spyOn(panel, 'startConfig');
      await look();
      expect(read).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
      expect(live.problem()).toBe('Too many requests.');
    });

    describe('when a stored text can no longer be decrypted', () => {
      beforeEach(async () => {
        await pass(5 * MINUTE);
        for (const { id } of await store.newestLive([idOf(GLOBAL), idOf(MAIN)])) {
          store.damaged.add(id);
        }
      });

      it('stores what the server has once more, which is no news', async () => {
        const read = jest.spyOn(panel, 'readConfigFile');
        await look();
        expect(read.mock.calls.flat().sort()).toEqual([MAIN, GLOBAL]);
        const again = await store.newestLive([idOf(GLOBAL), idOf(MAIN)]);
        expect(await store.withBytes(again)).toHaveLength(2);
        expect(audit).not.toHaveBeenCalled();

        await pass(5 * MINUTE);
        await look();
        expect(read).toHaveBeenCalledTimes(2);
      });

      it('can still put another config on the server', async () => {
        const text = renamed(textOf(TRAINING));
        const change = store.draft(TRAINING, { [TRAINING]: hidden(text) });
        expect((await put(TRAINING, change)).outcome).toBe('done');
      });

      it('can still find out how a put ended', async () => {
        const change = await store.addChange({
          regimentId: REGIMENT,
          kind: Kind.Put,
          configId: idOf(MAIN),
          memberId: NOLT.memberId,
          texts: [{ fileId: idOf(MAIN), bytes: Buffer.from('# lost') }],
        });
        await store.markSent(change, idOf(MAIN), new Date());
        store.damaged.add((await store.versionsOf(change))[0].id);
        await pass(MINUTE);
        await look();
        expect(await store.openChange()).toBeNull();
        expect(await newestText(MAIN)).toBe(textOf(MAIN));
      });
    });

    it('is shared by everybody who asks at the same moment', async () => {
      const list = jest.spyOn(panel, 'listConfigFiles');
      await run(Promise.all([live.check(), live.check(), live.check()]));
      expect(list).toHaveBeenCalledTimes(1);
      await look();
      expect(list).toHaveBeenCalledTimes(2);
    });

    it('happens once an hour without anybody asking', async () => {
      await live.onModuleInit();
      panel.changeFromOutside(MAIN, renamed(textOf(MAIN)));
      await pass(59 * MINUTE);
      expect(await newestText(MAIN)).toBe(textOf(MAIN));
      await pass(2 * MINUTE);
      expect(await newestText(MAIN)).toBe(renamed(textOf(MAIN)));

      live.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('notices that somebody chose another start config on the hosting panel', async () => {
      await panel.setStartConfig(TRAINING);
      await look();
      expect(lastChange()).toMatchObject({
        kind: Kind.Start,
        memberId: null,
        startFile: TRAINING,
        startFileBefore: MAIN,
        outcome: 'done',
      });
      expect((await live.start()).file).toBe(TRAINING);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ detail: `The server now starts with ${TRAINING}.` }),
      );
    });

    it('says that nothing is set up instead of asking a panel that is not there', async () => {
      const list = jest.spyOn(panel, 'listConfigFiles');
      Object.assign(panel, { configured: false });
      await live.check();
      expect(live.problem()).toContain('not been set up');
      expect(live.canWrite).toBe(false);
      expect(list).not.toHaveBeenCalled();
    });
  });

  describe('planning a put', () => {
    it('shows what would change, and where else a shared file is read', async () => {
      const change = store.draft(MAIN, {
        [MAIN]: hidden(renamed(textOf(MAIN))),
        [GLOBAL]: hidden(textOf(GLOBAL).replace('europe', 'usa')),
      });
      const asked = jest.spyOn(panel, 'listConfigFiles');

      const plan = await live.plan(idOf(MAIN), { change });

      expect(plan.files).toEqual([
        { name: MAIN, linesChanged: 1, isNew: false, readBy: [], changedElsewhereSince: false },
        {
          name: GLOBAL,
          linesChanged: 1,
          isNew: false,
          readBy: [{ id: idOf(EVENT), title: 'Event night' }],
          changedElsewhereSince: false,
        },
      ]);
      expect(plan).toMatchObject({ secrets: [], secretsToChoose: [], problems: [] });
      expect(plan.isStartConfig).toBe(true);
      const newest = await store.newestLive([idOf(MAIN), idOf(GLOBAL)]);
      expect(plan.expects).toEqual({ [MAIN]: newest[0].id, [GLOBAL]: newest[1].id });
      expect(asked).not.toHaveBeenCalled();
    });

    it('never answers with a text or a value', async () => {
      const change = store.draft(MAIN, { [MAIN]: `${hidden(textOf(MAIN))}\nrc login x-secret-x` });
      const plan = JSON.stringify(await live.plan(idOf(MAIN), { change }));
      for (const word of ['not-a-real', 'x-secret-x', 'KEPT-VALUE', 'SpanishFarm']) {
        expect(plan).not.toContain(word);
      }
    });

    it('takes a file that was unticked as it is on the server today', async () => {
      const change = store.draft(MAIN, {
        [MAIN]: hidden(renamed(textOf(MAIN))),
        [GLOBAL]: hidden(textOf(GLOBAL).replace('europe', 'usa')),
      });
      const plan = await live.plan(idOf(MAIN), { change, files: [MAIN] });
      expect(plan.files.map(({ name }) => name)).toEqual([MAIN]);
      // Its version still counts: somebody may have changed what this config reads.
      expect(Object.keys(plan.expects)).toEqual([MAIN, GLOBAL]);
    });

    it('says that another config changed a shared file since the state to go back to', async () => {
      const before = lastChange().id;
      await put(EVENT, store.draft(EVENT, { [GLOBAL]: 'server_region usa\n' }));
      const plan = await live.plan(idOf(MAIN), { change: before });
      expect(plan.files).toEqual([
        expect.objectContaining({ name: GLOBAL, changedElsewhereSince: true }),
      ]);
    });

    it('says so for a draft that was started before that, and only for that one', async () => {
      const start = lastChange().id;
      await put(EVENT, store.draft(EVENT, { [GLOBAL]: 'server_region usa\n' }));
      for (const [from, changedElsewhereSince] of [
        [start, true],
        [lastChange().id, false],
      ] as const) {
        const change = store.draft(MAIN, { [GLOBAL]: 'server_region sau\n' }, NOLT, from);
        const plan = await live.plan(idOf(MAIN), { change });
        expect(plan.files).toEqual([
          expect.objectContaining({ name: GLOBAL, changedElsewhereSince }),
        ]);
      }
    });

    it('says so however often this config was saved since', async () => {
      const before = lastChange().id;
      await put(EVENT, store.draft(EVENT, { [GLOBAL]: 'server_region usa\n' }));
      for (let count = 0; count < 100; count++) store.draft(MAIN, { [MAIN]: '# a try' });
      const plan = await live.plan(idOf(MAIN), { change: before });
      expect(plan.files).toEqual([
        expect.objectContaining({ name: GLOBAL, changedElsewhereSince: true }),
      ]);
    });

    it('does not say so when somebody changed the shared file by hand', async () => {
      const before = lastChange().id;
      panel.changeFromOutside(GLOBAL, 'server_region usa\n');
      await look();
      const plan = await live.plan(idOf(MAIN), { change: before });
      expect(plan.files).toEqual([
        expect.objectContaining({ name: GLOBAL, changedElsewhereSince: false }),
      ]);
    });

    // The server would get another password than the officers have.
    it("stops an old text format that can't hold a letter of today's password", async () => {
      const old = Buffer.concat([Buffer.from('# caf\xe9\n', 'latin1'), Buffer.from(textOf(MAIN))]);
      panel.changeFromOutside(MAIN, old);
      await look();
      const change = lastChange().id;
      const today = textOf(MAIN).replace('not-a-real-password', 'not-a-real-password-\u20ac');
      panel.changeFromOutside(MAIN, today);
      await look();
      expect((await live.plan(idOf(MAIN), { change })).problems).toEqual([
        `${MAIN} was saved in an old text format, which can't hold one of the passwords.`,
      ]);
    });

    describe('says that a draft takes back what somebody changed on the server since', () => {
      const TAKES_BACK =
        'This config was changed on the server after the draft was started. ' +
        'Putting the draft there takes that change back.';
      const warnings = async (change: number) => (await live.plan(idOf(MAIN), { change })).warnings;
      const named = (name: string) => ({ [MAIN]: hidden(renamed(textOf(MAIN), name)) });

      it('in a file that the draft holds', async () => {
        const start = lastChange().id;
        const change = store.draft(MAIN, named('One'));

        // The draft doesn't hold this file, so the server keeps it as it is.
        panel.changeFromOutside(GLOBAL, 'server_region usa\n');
        await look();
        expect(await warnings(change)).toEqual([]);

        panel.changeFromOutside(MAIN, `${textOf(MAIN)}\n# by hand`);
        await look();
        expect(await warnings(change)).toEqual([TAKES_BACK]);
        // Whoever goes back to an earlier version wants just that.
        expect(await warnings(start)).not.toContain(TAKES_BACK);
      });

      it('but not once it was changed back', async () => {
        const change = store.draft(MAIN, named('One'));
        for (const text of [`${textOf(MAIN)}\n# by hand`, textOf(MAIN)]) {
          panel.changeFromOutside(MAIN, text);
          await look();
        }
        expect(await warnings(change)).toEqual([]);
      });

      it('but not when it was the same change, which a put leaves alone', async () => {
        const region = { [GLOBAL]: 'server_region usa\n' };
        const change = store.draft(MAIN, { ...named('One'), ...region });
        await put(EVENT, store.draft(EVENT, region, REED));
        expect(await warnings(change)).toEqual([]);
      });

      it('but not when it was a draft that this one was made from', async () => {
        const first = store.draft(MAIN, named('One'));
        const second = store.draft(MAIN, named('Two'), REED, first);
        const third = store.draft(MAIN, named('Three'), NOLT, second);
        const other = store.draft(MAIN, named('Four'), REED, second);
        const newer = store.draft(MAIN, named('Five'), NOLT, third);

        await put(MAIN, first);
        expect(await warnings(newer)).toEqual([]);
        await put(MAIN, third);
        expect(await warnings(newer)).toEqual([]);
        // The two were made from the same draft, and neither from the other.
        expect(await warnings(other)).toEqual([TAKES_BACK]);
        await put(MAIN, other);
        expect(await warnings(newer)).toEqual([TAKES_BACK]);
      });

      // Somebody saw trouble and went back, while another officer had the same draft open.
      it('also when it was going back after a put of the draft, or of one before it', async () => {
        const start = lastChange().id;
        const first = store.draft(MAIN, named('One'));
        const second = store.draft(MAIN, named('Two'), REED, first);
        await put(MAIN, first);
        expect(await warnings(second)).toEqual([]);

        await put(MAIN, start, REED);
        expect(await onServer(MAIN)).toBe(textOf(MAIN));
        expect(await warnings(second)).toEqual([TAKES_BACK]);
        // Whoever starts now knows the version that the server has.
        const fresh = store.draft(MAIN, named('Three'), NOLT, lastChange().id);
        expect(await warnings(fresh)).toEqual([]);
      });

      it('but not when it has the same change besides its own', async () => {
        const time = (text: string) =>
          text.replace('round_time_minutes 20', 'round_time_minutes 33');
        const change = store.draft(MAIN, { [MAIN]: time(named('One')[MAIN]) });
        const without = store.draft(MAIN, named('One'), NOLT, change - 1);
        expect(time(textOf(MAIN))).not.toBe(textOf(MAIN));
        panel.changeFromOutside(MAIN, time(textOf(MAIN)));
        await look();
        expect(await warnings(change)).toEqual([]);
        expect(await warnings(without)).toEqual([TAKES_BACK]);
      });

      it('but not when it was a password, unless the draft brings one of its own', async () => {
        const password = (value: string) =>
          textOf(MAIN).replace(/^(server_admin_password) \S+/m, `$1 ${value}`);
        const kept = store.draft(MAIN, named('One'));
        const typed = store.draft(
          MAIN,
          { [MAIN]: renamed(password('not-a-real-password-7')) },
          NOLT,
          kept - 1,
        );
        expect(password('x')).not.toBe(textOf(MAIN));
        panel.changeFromOutside(MAIN, password('not-a-real-password-8'));
        await look();
        expect(await warnings(kept)).toEqual([]);
        expect(await warnings(typed)).toEqual([TAKES_BACK]);
      });

      it('also when the old text can no longer be read', async () => {
        const change = store.draft(MAIN, named('One'));
        const { base } = store.versions.at(-1)!;
        panel.changeFromOutside(MAIN, `${textOf(MAIN)}\n# by hand`);
        await look();
        store.damaged.add(base!.id);
        expect(await warnings(change)).toEqual([TAKES_BACK]);
      });

      it('and only asks for the drafts before it once the server has a later text', async () => {
        const asked = jest.spyOn(store, 'draftSources');
        const first = store.draft(MAIN, named('One'));
        const second = store.draft(MAIN, named('Two'), REED, first);
        await warnings(second);
        expect(asked).not.toHaveBeenCalled();

        await put(MAIN, first);
        await warnings(second);
        expect(asked).toHaveBeenCalledTimes(1);
      });
    });

    // Nobody who puts one config on the server looks at the others.
    it('says what it does to the passwords of the other configs that read a file', async () => {
      const shared = `${textOf(GLOBAL)}\nserver_password not-a-real-join-word\n`;
      panel.changeFromOutside(GLOBAL, shared);
      await look();
      const change = store.draft(MAIN, { [GLOBAL]: hidden(textOf(GLOBAL)) });
      const plan = await live.plan(idOf(MAIN), { change });
      expect(plan.secrets).toEqual([{ name: 'server_password', effect: 'switched_off' }]);
      expect(plan.warnings).toEqual(['This also switches the join password of Event night off.']);
      expect(plan.problems).toEqual([]);

      const harmless = store.draft(MAIN, { [GLOBAL]: hidden(`${shared}# a remark`) });
      expect((await live.plan(idOf(MAIN), { change: harmless })).warnings).toEqual([]);
    });

    it('takes a warning back when the officer chooses to leave the password off', async () => {
      panel.changeFromOutside(GLOBAL, `${textOf(GLOBAL)}\nserver_password not-a-real-join-word\n`);
      await look();
      const change = lastChange().id;
      panel.changeFromOutside(GLOBAL, textOf(GLOBAL));
      await look();

      const plan = await live.plan(idOf(MAIN), { change });
      expect(plan.secretsToChoose).toEqual(['server_password']);
      expect(plan.warnings).toEqual(['This also switches the join password of Event night on.']);
      const secrets = { server_password: 'off' as const };
      expect((await live.plan(idOf(MAIN), { change, secrets })).warnings).toEqual([]);
    });

    it('says so when going back brings an old password into a line that is not a setting', async () => {
      const name = (password: string) => `Lords, the password is ${password}`;
      const text = (password: string, shown = password) =>
        `${renamed(textOf(MAIN), name(shown))}\nserver_password ${password}`;
      panel.changeFromOutside(MAIN, text('not-a-real-join-1'));
      await look();
      const first = lastChange().id;
      panel.changeFromOutside(MAIN, text('not-a-real-join-2'));
      await look();

      const plan = await live.plan(idOf(MAIN), { change: first });
      const line =
        textOf(MAIN)
          .split('\n')
          .findIndex((each) => each.startsWith('server_name ')) + 1;
      expect(plan.warnings).toEqual([
        `Line ${line} of ${MAIN} gets an earlier password, not today's.`,
      ]);
      await put(MAIN, first);
      expect(await onServer(MAIN)).toBe(text('not-a-real-join-2', 'not-a-real-join-1'));
    });

    it("does not open another config's draft or a config that was not there yet", async () => {
      const change = store.draft(TRAINING, { [TRAINING]: hidden(textOf(TRAINING)) });
      expect(await refusal(live.plan(idOf(MAIN), { change }))).toMatchObject({ status: 404 });
      expect(await refusal(live.plan(idOf(MAIN), { change: 999 }))).toMatchObject({ status: 404 });

      const early = lastChange().id;
      store.draft('config-new.txt', { 'config-new.txt': 'server_name New\n' });
      const plan = live.plan(idOf('config-new.txt'), { change: early - 1 });
      expect(await refusal(plan)).toMatchObject({ status: 404 });
    });
  });

  describe('putting files on the server', () => {
    const bothFiles = () => ({
      [MAIN]: hidden(renamed(textOf(MAIN))),
      [GLOBAL]: hidden(textOf(GLOBAL).replace('europe', 'usa')),
    });
    const NEW_MAIN = renamed(textOf(MAIN));
    const NEW_GLOBAL = textOf(GLOBAL).replace('europe', 'usa');

    /** The server has what the database says it has, and nothing is left open. */
    async function expectAgreement() {
      expect(await store.openChange()).toBeNull();
      const stumps = await incomplete();
      for (const { path } of await panel.listConfigFiles()) {
        if (!stumps.includes(path)) expect(await onServer(path)).toBe(await newestText(path));
      }
    }

    it('writes the shared files first, then the main file, with the passwords filled in', async () => {
      const change = store.draft(MAIN, bothFiles());
      const result = await put(MAIN, change);

      expect(statesOf(result)).toEqual({
        outcome: 'done',
        files: { [GLOBAL]: 'on_server', [MAIN]: 'on_server' },
      });
      // A main file must never point to a shared file that is still on its way.
      expect(writes.mock.calls.map(([path]) => path)).toEqual([GLOBAL, MAIN]);
      expect(await onServer(MAIN)).toBe(NEW_MAIN);
      expect(await onServer(GLOBAL)).toBe(NEW_GLOBAL);
      expect(NEW_MAIN).toContain('server_admin_password not-a-real-password');
      expect(lastChange()).toMatchObject({
        id: result.change,
        kind: Kind.Put,
        memberId: NOLT.memberId,
        sourceChangeId: change,
        outcome: 'done',
      });
      expect(store.rowOf(MAIN).draftChangeId).toBeNull();
      await expectAgreement();
    });

    it('records it with the officer, the files and the number of lines, and no word of a text', async () => {
      const { change } = await put(MAIN, store.draft(MAIN, bothFiles()));
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith({
        regimentId: REGIMENT,
        action: 'game_server.config_put',
        actor: expect.objectContaining({ memberId: NOLT.memberId, ip: IP }) as object,
        target: { type: 'game_config', id: idOf(MAIN), label: MAIN },
        detail:
          `Change ${change} is on the server. ` +
          `${GLOBAL}: on the server, 1 line. ${MAIN}: on the server, 1 line.`,
      });
    });

    it('replaces only the files that are different', async () => {
      const result = await put(
        MAIN,
        store.draft(MAIN, { ...bothFiles(), [GLOBAL]: hidden(textOf(GLOBAL)) }),
      );
      expect(statesOf(result)).toEqual({ outcome: 'done', files: { [MAIN]: 'on_server' } });
      expect(writes.mock.calls.map(([path]) => path)).toEqual([MAIN]);
    });

    it('has nothing to do when the server has it all already, and closes the draft', async () => {
      const change = store.draft(MAIN, { [MAIN]: hidden(textOf(MAIN)) });
      const changes = store.log.length;
      expect(await put(MAIN, change)).toEqual({
        outcome: 'nothing_to_do',
        change: null,
        files: [],
      });
      expect(store.log).toHaveLength(changes);
      expect(store.rowOf(MAIN).draftChangeId).toBeNull();
      expect(writes).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it('keeps the draft when a file of it was left out', async () => {
      const change = store.draft(MAIN, bothFiles());
      const result = await run(
        live.put(idOf(MAIN), await ask(MAIN, change, { files: [MAIN] }), NOLT, IP),
      );
      expect(statesOf(result)).toEqual({ outcome: 'done', files: { [MAIN]: 'on_server' } });
      expect(await onServer(GLOBAL)).toBe(textOf(GLOBAL));
      expect(store.rowOf(MAIN).draftChangeId).toBe(change);
    });

    it('keeps a draft that somebody saved while this one was on its way', async () => {
      const change = store.draft(MAIN, bothFiles());
      const request = await ask(MAIN, change);
      const working = live.put(idOf(MAIN), request, NOLT, IP);
      const newer = store.draft(MAIN, { [MAIN]: hidden(textOf(MAIN)) }, REED);
      await run(working);
      expect(store.rowOf(MAIN).draftChangeId).toBe(newer);
    });

    describe('a copy that was never on the server', () => {
      const COPY = 'config-friday.txt';
      let change: number;
      beforeEach(() => {
        change = store.draft(COPY, { [COPY]: hidden(textOf(EVENT)) });
        store.rowOf(COPY).copiedFromId = idOf(EVENT);
      });

      it('becomes a file of its own', async () => {
        expect(statesOf(await put(COPY, change)).outcome).toBe('done');
        expect(await onServer(COPY)).toBe(textOf(EVENT));
        await expectAgreement();
      });

      it('gets the password that its original has by now, also if nobody looked since', async () => {
        const today = textOf(EVENT).replace('not-a-real-event-password', 'not-a-real-password-2');
        const request = await ask(COPY, change);
        panel.changeFromOutside(EVENT, today);
        await run(live.put(idOf(COPY), request, NOLT, IP));
        expect(await onServer(COPY)).toBe(today);
      });

      it('asks for a password when its original is gone', async () => {
        panel.changeFromOutside(EVENT, null);
        await look();
        expect((await live.plan(idOf(COPY), { change })).secretsToChoose).toEqual([
          'server_admin_password',
        ]);
      });
    });

    it('goes back to an earlier state, but keeps the password of today', async () => {
      const first = lastChange().id;
      const today = renamed(textOf(MAIN)).replace('not-a-real-password', 'not-a-real-password-2');
      panel.changeFromOutside(MAIN, today);
      await look();
      audit.mockClear();

      const result = await put(MAIN, first);
      expect(result.outcome).toBe('done');
      expect(await onServer(MAIN)).toBe(
        textOf(MAIN).replace('not-a-real-password', 'not-a-real-password-2'),
      );
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'game_server.config_went_back' }),
      );
    });

    it('puts back a file that is not UTF-8 without losing a byte', async () => {
      const old = Buffer.concat([
        Buffer.from('# caf'),
        Buffer.from([0xe9]),
        Buffer.from(`\r\n${textOf(MAIN)}`),
      ]);
      panel.changeFromOutside(MAIN, old);
      await look();
      const change = lastChange().id;
      panel.changeFromOutside(MAIN, textOf(MAIN));
      await look();

      expect((await put(MAIN, change)).outcome).toBe('done');
      expect((await panel.readConfigFile(MAIN)).equals(old)).toBe(true);
    });

    describe('before anything is sent', () => {
      afterEach(() => expect(writes).not.toHaveBeenCalled());

      it('stops when a file is not the version the page showed', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        panel.changeFromOutside(GLOBAL, 'server_region sau');

        expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
          status: 409,
          code: 'changed_on_server',
          details: { files: [GLOBAL] },
        });
        expect(await onServer(GLOBAL)).toBe('server_region sau');
        expect(await newestText(GLOBAL)).toBe('server_region sau');
        expect(lastChange().kind).toBe(Kind.Found);
      });

      it('stops when a file is gone', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        panel.changeFromOutside(MAIN, null);
        expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
          code: 'changed_on_server',
          details: { files: [MAIN] },
        });
      });

      it('stops when the page did not say which version it showed', async () => {
        const change = store.draft(MAIN, bothFiles());
        const working = live.put(idOf(MAIN), { change, expects: {} }, NOLT, IP);
        expect(await refusal(working)).toMatchObject({ details: { files: [MAIN, GLOBAL] } });
      });

      it('stops while a text has a fault, and says which', async () => {
        const change = store.draft(MAIN, {
          [MAIN]: hidden(textOf(MAIN).replace(GLOBAL, 'gone.txt')),
        });
        expect(
          await refusal(live.put(idOf(MAIN), await ask(MAIN, change), NOLT, IP)),
        ).toMatchObject({
          status: 422,
          code: 'not_ready',
          details: { problems: [`${MAIN} reads the file gone.txt, which is not on the server.`] },
        });
      });

      it('stops for a password with no clear value today, until the officer has chosen', async () => {
        const first = lastChange().id;
        const today = textOf(MAIN).replace(/^server_admin_password .*$/m, '');
        panel.changeFromOutside(MAIN, today);
        await look();
        const request = await ask(MAIN, first);
        const error = await refusal(live.put(idOf(MAIN), request, NOLT, IP));
        expect(error).toMatchObject({
          status: 409,
          code: 'choose_secrets',
          details: { names: ['server_admin_password'] },
        });
        expect(error.message).not.toContain('not-a-real');
      });

      it.each([
        [GameServerPowerSignal.Restart, 'stopping'],
        [GameServerPowerSignal.Start, 'starting'],
      ])('stops after a %s, while the server is %s', async (signal, state) => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        await panel.sendPowerSignal(signal);
        const error = await refusal(live.put(idOf(MAIN), request, NOLT, IP));
        expect(error).toMatchObject({ status: 409, code: 'server_changing' });
        expect(error.message).toContain(state);
      });

      it('stops while the server is being installed', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        await panel.reinstall();
        expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
          code: 'server_changing',
          message: expect.stringContaining('being installed') as string,
        });
      });

      it('stops when this deployment may only read', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        Object.assign(panel, { canWriteConfigs: false });
        const start = jest.spyOn(panel, 'setStartConfig');
        expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
          status: 403,
          code: 'read_only',
        });
        const change = { configId: idOf(TRAINING), insteadOf: MAIN };
        expect(await refusal(live.setStart(change, NOLT, IP))).toMatchObject({ code: 'read_only' });
        expect(start).not.toHaveBeenCalled();
      });

      // Without its live feed the panel goes on saying "running" for a while.
      it('stops for a minute after a restart that the panel may not show yet', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        const running = await panel.snapshot();
        await live.whileNobodyWrites(() => Promise.resolve());
        jest.spyOn(panel, 'snapshot').mockResolvedValue({ ...running, live: false });
        await pass(30 * SECOND);
        expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
          status: 409,
          code: 'server_changing',
        });
      });

      it.each(['list', 'read'] as const)('stops when the panel is silent (%s)', async (call) => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        panel.goWrong(call, 'fails');
        expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
          status: 503,
        });
        expect(await store.openChange()).toBeNull();
      });

      it('stops while a restart is on its way that shows no effect yet', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        let arrive = () => {};
        const restart = live.whileNobodyWrites(() => new Promise<void>((done) => (arrive = done)));
        expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
          code: 'server_changing',
        });
        arrive();
        await restart;
      });
    });

    it('does not wait after a restart when the panel tells the state live, or later on', async () => {
      const running = await panel.snapshot();
      await live.whileNobodyWrites(() => Promise.resolve());
      expect((await put(MAIN, store.draft(MAIN, bothFiles()))).outcome).toBe('done');
      jest.spyOn(panel, 'snapshot').mockResolvedValue({ ...running, live: false });
      await pass(MINUTE);
      const back = store.draft(MAIN, { [MAIN]: hidden(textOf(MAIN)) });
      expect((await put(MAIN, back)).outcome).toBe('done');
    });

    it('writes to a server that is switched off', async () => {
      await panel.sendPowerSignal(GameServerPowerSignal.Kill);
      expect((await put(MAIN, store.draft(MAIN, bothFiles()))).outcome).toBe('done');
    });

    describe('when a write goes wrong', () => {
      it('sends a file again that arrived cut off', async () => {
        panel.goWrong('write', 'cut_short', 'cut_short');
        const result = await put(MAIN, store.draft(MAIN, bothFiles()));
        expect(result.outcome).toBe('done');
        expect(writes.mock.calls.map(([path]) => path)).toEqual([GLOBAL, GLOBAL, GLOBAL, MAIN]);
        await expectAgreement();
      });

      it('gives up after three times, and never takes the rest for a text of its own', async () => {
        const change = store.draft(MAIN, bothFiles());
        panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
        const result = await put(MAIN, change);

        expect(statesOf(result)).toEqual({
          outcome: 'cut_off',
          files: { [GLOBAL]: 'cut_off', [MAIN]: 'not_written' },
        });
        expect(writes).toHaveBeenCalledTimes(3);
        const changes = store.log.length;
        for (const wait of [0, 10 * SECOND, 5 * MINUTE]) {
          await pass(wait);
          await look();
          expect(await newestText(GLOBAL)).toBe(textOf(GLOBAL));
          expect(await incomplete()).toEqual([GLOBAL]);
        }
        expect(store.log).toHaveLength(changes);
        expect(await live.statusPart(null)).toMatchObject({ incomplete: [GLOBAL] });
      });

      it('repairs it when the same draft is sent again', async () => {
        const change = store.draft(MAIN, bothFiles());
        panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
        await put(MAIN, change);
        expect(store.rowOf(MAIN).draftChangeId).toBe(change);

        expect((await put(MAIN, change)).outcome).toBe('done');
        expect(await incomplete()).toEqual([]);
        await expectAgreement();
      });

      it('repairs it by going back to the text from before', async () => {
        const first = lastChange().id;
        panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
        await put(MAIN, store.draft(MAIN, bothFiles()));

        const result = await put(MAIN, first);
        expect(statesOf(result)).toEqual({ outcome: 'done', files: { [GLOBAL]: 'on_server' } });
        expect(await onServer(GLOBAL)).toBe(textOf(GLOBAL));
        expect(await incomplete()).toEqual([]);
      });

      describe('and the file that is cut off is not sent again', () => {
        const both = (name: string) => ({
          [MAIN]: hidden(renamed(textOf(MAIN), name)),
          [GLOBAL]: hidden(textOf(GLOBAL).replace('europe', name)),
        });
        beforeEach(async () => {
          panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
          await put(MAIN, store.draft(MAIN, { [MAIN]: both('usa')[MAIN] }));
          expect(await incomplete()).toEqual([MAIN]);
        });

        /** The rest of the first put is still there, and nobody takes it for a config. */
        async function expectStump() {
          await look();
          expect(await newestText(MAIN)).toBe(textOf(MAIN));
          expect(await incomplete()).toContain(MAIN);
          expect(lastChange().kind).not.toBe(Kind.Found);
        }

        it('still knows what it is when the next put does not get that far', async () => {
          // Its text begins in another way, so the rest is not the beginning of it.
          const change = store.draft(MAIN, {
            ...both('sau'),
            [MAIN]: `# a line on top\n${both('sau')[MAIN]}`,
          });
          panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
          expect(statesOf(await put(MAIN, change)).files).toEqual({
            [GLOBAL]: 'cut_off',
            [MAIN]: 'not_written',
          });
          await expectStump();
        });

        it('still knows what it is when the panel refuses the next put', async () => {
          const change = store.draft(MAIN, { [MAIN]: hidden(`# a line on top\n${textOf(MAIN)}`) });
          const request = await ask(MAIN, change);
          const no = new GamePanelError('forbidden', 'It needs more rights.', 'HTTP 403');
          jest.spyOn(panel, 'writeConfigFile').mockRejectedValueOnce(no);
          await refusal(live.put(idOf(MAIN), request, NOLT, IP));
          await expectStump();
        });

        it.each([
          ['which begins in another way', '# a line on top\n'],
          ['which begins in the same way', `${renamed(textOf(MAIN), 'usa')}\n# more`],
        ])('still knows it when the API stopped before the next put, %s', async (_, text) => {
          await store.addChange({
            regimentId: REGIMENT,
            kind: Kind.Put,
            configId: idOf(MAIN),
            memberId: NOLT.memberId,
            texts: [{ fileId: idOf(MAIN), bytes: Buffer.from(text) }],
          });
          live = startApi();
          await expectStump();
          // What is there is not from this one, however much it looks like it.
          expect(lastChange()).toMatchObject({ kind: Kind.Put, outcome: 'not_written' });
        });

        it('forgets it when somebody repaired the file without the dashboard', async () => {
          const rest = await onServer(MAIN);
          await pass(5 * MINUTE);
          panel.changeFromOutside(MAIN, textOf(MAIN));
          await look();
          expect(await incomplete()).toEqual([]);

          await pass(5 * MINUTE);
          panel.changeFromOutside(MAIN, rest);
          await look();
          expect(await incomplete()).toEqual([]);
          expect(lastChange().kind).toBe(Kind.Found);
        });
      });

      it('knows a file that is incomplete by accident at the size of the old text', async () => {
        const longer = `${textOf(GLOBAL)}${'#'.repeat(textOf(GLOBAL).length)}`;
        panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
        await put(MAIN, store.draft(MAIN, { [GLOBAL]: longer.replace('europe', 'sweden') }));
        expect(await onServer(GLOBAL)).toHaveLength(textOf(GLOBAL).length);
        expect(await incomplete()).toEqual([GLOBAL]);
      });

      it('does not take a file that somebody else shortened for a write of its own', async () => {
        const short = NEW_GLOBAL.slice(0, 20);
        const change = store.draft(MAIN, bothFiles());
        const addChange = store.addChange;
        store.addChange = (input) => {
          panel.changeFromOutside(GLOBAL, short);
          return addChange(input);
        };
        expect((await put(MAIN, change)).outcome).toBe('replaced');
        expect(await newestText(GLOBAL)).toBe(short);
        expect(await incomplete()).toEqual([]);
      });

      it('knows a file that was left empty', async () => {
        writes.mockImplementation((path) => {
          panel.changeFromOutside(path, '');
          return Promise.resolve();
        });
        expect((await put(MAIN, store.draft(MAIN, bothFiles()))).outcome).toBe('cut_off');
        await look();
        expect(await incomplete()).toEqual([GLOBAL]);
      });

      it('believes the file and not the lost answer', async () => {
        const from = Date.now();
        panel.goWrong('write', 'answer_lost', 'answer_lost');
        expect((await put(MAIN, store.draft(MAIN, bothFiles()))).outcome).toBe('done');
        expect(writes).toHaveBeenCalledTimes(2);
        // The new text proves it at once. Nobody has to wait for that.
        expect(Date.now() - from).toBeLessThan(SECOND);
      });

      it('waits for a write that arrives late, instead of sending another one', async () => {
        panel.goWrong('write', { lateMs: 30 * SECOND });
        const result = await put(MAIN, store.draft(MAIN, bothFiles()));
        expect(result.outcome).toBe('done');
        expect(writes.mock.calls.map(([path]) => path)).toEqual([GLOBAL, MAIN]);
        await expectAgreement();
      });

      it('believes the old text only when nothing can arrive anymore', async () => {
        const from = Date.now();
        const change = store.draft(MAIN, bothFiles());
        panel.goWrong('write', 'fails');
        const result = await put(MAIN, change);

        expect(statesOf(result)).toEqual({
          outcome: 'not_written',
          files: { [GLOBAL]: 'not_written', [MAIN]: 'not_written' },
        });
        expect(Date.now() - from).toBeGreaterThanOrEqual(35 * SECOND);
        expect(store.rowOf(MAIN).draftChangeId).toBe(change);
        expect(await onServer(MAIN)).toBe(textOf(MAIN));
        await expectAgreement();
      });

      it('notices a write that arrives even later than that', async () => {
        panel.goWrong('write', { lateMs: 50 * SECOND });
        expect((await put(MAIN, store.draft(MAIN, bothFiles()))).outcome).toBe('not_written');
        await pass(MINUTE);
        await look();
        expect(await newestText(GLOBAL)).toBe(NEW_GLOBAL);
        expect(lastChange().kind).toBe(Kind.Found);
        await expectAgreement();
      });

      it('does not wait when the panel refuses, and says why', async () => {
        const from = Date.now();
        const change = store.draft(MAIN, bothFiles());
        const request = await ask(MAIN, change);
        writes.mockRejectedValueOnce(new GamePanelError('forbidden', 'It needs more rights.'));
        expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
          status: 503,
          message: 'It needs more rights. Nothing was changed on the server.',
        });
        expect(Date.now() - from).toBeLessThan(SECOND);
        expect(live.problem()).toBe('It needs more rights.');
        expect(lastChange().outcome).toBe('not_written');
        expect(audit).toHaveBeenCalledTimes(1);
        expect(store.rowOf(MAIN).draftChangeId).toBe(change);
      });

      it('names the files instead when the panel refuses only the second one', async () => {
        const works = MockGamePanel.prototype.writeConfigFile.bind(panel);
        writes.mockImplementation((path, content) =>
          path === MAIN
            ? Promise.reject(new GamePanelError('forbidden', 'It needs more rights.'))
            : works(path, content),
        );
        expect(statesOf(await put(MAIN, store.draft(MAIN, bothFiles())))).toEqual({
          outcome: 'not_written',
          files: { [GLOBAL]: 'on_server', [MAIN]: 'not_written' },
        });
      });

      it('leaves alone what somebody else wrote between the look and the write', async () => {
        const change = store.draft(MAIN, bothFiles());
        const addChange = store.addChange;
        store.addChange = (input) => {
          panel.changeFromOutside(GLOBAL, 'server_region sau');
          return addChange(input);
        };
        const result = await put(MAIN, change);

        expect(statesOf(result)).toEqual({
          outcome: 'replaced',
          files: { [GLOBAL]: 'replaced', [MAIN]: 'not_written' },
        });
        expect(writes).not.toHaveBeenCalled();
        expect(await onServer(GLOBAL)).toBe('server_region sau');
        expect(store.rowOf(MAIN).draftChangeId).toBe(change);
        await expectAgreement();
        // Without the officer's name: the text is not theirs.
        expect(audit).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'game_server.config_found',
            actor: undefined,
            detail: `New on the server: ${GLOBAL}.`,
          }),
        );
      });

      it('leaves alone what somebody else wrote right after it', async () => {
        writes.mockImplementationOnce((path) => {
          panel.changeFromOutside(path, 'server_region sau');
          return Promise.resolve();
        });
        const result = await put(MAIN, store.draft(MAIN, bothFiles()));
        expect(statesOf(result).files).toEqual({ [GLOBAL]: 'replaced', [MAIN]: 'not_written' });
        expect(writes).toHaveBeenCalledTimes(1);
        await expectAgreement();
      });

      it('does not bring back a file that somebody deleted', async () => {
        const change = store.draft(MAIN, bothFiles());
        const addChange = store.addChange;
        store.addChange = (input) => {
          panel.changeFromOutside(MAIN, null);
          return addChange(input);
        };
        const result = await put(MAIN, change);
        expect(statesOf(result)).toEqual({
          outcome: 'not_written',
          files: { [GLOBAL]: 'on_server', [MAIN]: 'not_written' },
        });
        await look();
        expect(store.rowOf(MAIN).serverSize).toBeNull();
      });

      describe('and the panel stays silent', () => {
        let request: PutConfigDto;
        let silence: jest.SpyInstance;

        beforeEach(async () => {
          request = await ask(MAIN, store.draft(MAIN, bothFiles()));
          const write = MockGamePanel.prototype.writeConfigFile.bind(panel);
          writes.mockImplementationOnce(async (...file) => {
            await write(...file);
            silence = jest.spyOn(panel, 'readConfigFile').mockRejectedValue(silent());
            throw silent();
          });
        });

        it('says that nobody knows, and leaves the change open', async () => {
          const result = await run(live.put(idOf(MAIN), request, NOLT, IP));
          expect(statesOf(result)).toEqual({
            outcome: 'unknown',
            files: { [GLOBAL]: 'unknown', [MAIN]: 'not_written' },
          });
          expect(writes).toHaveBeenCalledTimes(1);
          expect(audit).not.toHaveBeenCalled();
          expect(await live.running()).toEqual({
            id: result.change,
            kind: 'put',
            configId: idOf(MAIN),
            title: 'Main',
            by: 'Nolt',
            since: '2026-12-22T18:00:00.000Z',
          });
        });

        it('sends nothing else until it is known', async () => {
          await run(live.put(idOf(MAIN), request, NOLT, IP));
          const training = store.draft(TRAINING, { [TRAINING]: hidden(textOf(TRAINING)) });
          const other = await ask(TRAINING, training);
          expect(await refusal(live.put(idOf(TRAINING), other, REED, IP))).toMatchObject({
            status: 503,
          });
          expect(writes).toHaveBeenCalledTimes(1);
        });

        it('finds out at the next look, and records it for the officer who sent it', async () => {
          const { change } = await run(live.put(idOf(MAIN), request, NOLT, IP));
          await look();
          expect((await store.openChange())?.id).toBe(change);

          silence.mockRestore();
          await look();
          expect(store.log.find(({ id }) => id === change)).toMatchObject({
            outcome: 'not_written',
          });
          expect(await newestText(GLOBAL)).toBe(NEW_GLOBAL);
          expect(await live.running()).toBeNull();
          expect(audit).toHaveBeenCalledWith(
            expect.objectContaining({
              action: 'game_server.config_put',
              actor: { memberId: NOLT.memberId },
              detail:
                `Change ${change} arrived only in part. ` +
                `${MAIN}: not written. ${GLOBAL}: on the server.`,
            }),
          );
          await expectAgreement();
        });
      });
    });

    describe('one at a time', () => {
      it('takes one of two officers and tells the other who is busy', async () => {
        const nolts = await ask(MAIN, store.draft(MAIN, bothFiles()));
        const training = store.draft(TRAINING, {
          [TRAINING]: hidden(renamed(textOf(TRAINING))),
        });
        const reeds = await ask(TRAINING, training);

        const first = live.put(idOf(MAIN), nolts, NOLT, IP);
        const second = refusal(live.put(idOf(TRAINING), reeds, REED, IP));
        expect(await second).toMatchObject({
          status: 409,
          code: 'busy',
          message: 'Nolt is putting Main on the server. Try again in a moment.',
        });
        expect((await run(first)).outcome).toBe('done');
        expect(await onServer(TRAINING)).toBe(textOf(TRAINING));

        expect((await run(live.put(idOf(TRAINING), reeds, REED, IP))).outcome).toBe('done');
      });

      it('sends the same draft once when two officers press the button together', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        const both = [NOLT, REED].map((who) => live.put(idOf(MAIN), request, who, IP));
        const results = await run(Promise.allSettled(both));
        expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
        expect(writes).toHaveBeenCalledTimes(2);
      });

      it('refuses the slower one, whose page shows what was there before', async () => {
        const draft = store.draft(MAIN, bothFiles());
        const event = store.draft(EVENT, { [GLOBAL]: 'server_region sau\n' });
        const [nolts, reeds] = [await ask(MAIN, draft), await ask(EVENT, event)];
        await run(live.put(idOf(MAIN), nolts, NOLT, IP));
        expect(await refusal(live.put(idOf(EVENT), reeds, REED, IP))).toMatchObject({
          code: 'changed_on_server',
          details: { files: [GLOBAL] },
        });
        expect(await onServer(GLOBAL)).toBe(NEW_GLOBAL);
      });

      it('lets a look finish first, and looks at nothing during a put', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        const order: string[] = [];
        const list = MockGamePanel.prototype.listConfigFiles.bind(panel);
        jest.spyOn(panel, 'listConfigFiles').mockImplementation(async () => {
          order.push('list');
          await new Promise((done) => setTimeout(done, SECOND));
          order.push('listed');
          return list();
        });
        const looking = live.check();
        const putting = live.put(idOf(MAIN), request, NOLT, IP);
        await pass(1_500);
        // The page asks once a minute. It gets the list at once and sees who is busy.
        await live.check();
        await run(Promise.all([looking, putting]));
        expect(order).toEqual(['list', 'listed', 'list', 'listed']);
      });

      it('refuses what makes the server read its files, until they are all there', async () => {
        const request = await ask(MAIN, store.draft(MAIN, bothFiles()));
        const putting = live.put(idOf(MAIN), request, NOLT, IP);
        const restart = jest.fn().mockResolvedValue(undefined);
        await pass(0);
        const again = live.put(idOf(MAIN), request, NOLT, IP);
        await run(Promise.allSettled([putting, again]));
        await live.whileNobodyWrites(restart);
        expect(restart).toHaveBeenCalledTimes(1);

        panel.goWrong('write', { lateMs: 20 * SECOND });
        const second = store.draft(MAIN, { [MAIN]: hidden(textOf(MAIN)) });
        const slow = live.put(idOf(MAIN), await ask(MAIN, second), NOLT, IP);
        await pass(10 * SECOND);
        for (const work of [live.whileNobodyWrites(restart), live.saveBeforeReinstall()]) {
          expect(await refusal(work)).toMatchObject({ status: 409, code: 'busy' });
        }
        expect(restart).toHaveBeenCalledTimes(1);
        await run(slow);
      });
    });

    it('never lets a password into a log, an error or the audit log', async () => {
      const typed = 'not-a-real-password-typed';
      const secrets = [typed, 'not-a-real-password', 'not-a-real-webhook', 'KEPT-VALUE'];
      const text = hidden(textOf(MAIN)).replace(
        /^#server_password .*$/m,
        `server_password ${typed}`,
      );
      const change = store.draft(MAIN, { [MAIN]: text, [GLOBAL]: hidden(NEW_GLOBAL) });
      const mishaps = [
        ['fails'],
        ['cut_short', 'cut_short', 'cut_short'],
        ['answer_lost'],
      ] as const;
      const said: unknown[] = [];
      for (const mishap of mishaps) {
        panel.goWrong('write', ...mishap);
        said.push(await put(MAIN, change));
      }
      said.push(await refusal(live.put(idOf(MAIN), { change, expects: {} }, NOLT, IP)));
      const everything = JSON.stringify([said, logged, audit.mock.calls]);
      expect(await onServer(MAIN)).toContain(`server_password ${typed}`);
      for (const secret of secrets) expect(everything).not.toContain(secret);
    });

    describe('when the API stops in the middle', () => {
      const MISHAPS: Record<string, Parameters<typeof panel.goWrong<'write'>>[1][]> = {
        'every write works': [],
        'the answers get lost': ['answer_lost', 'answer_lost'],
        'the first write arrives after 20 seconds': [{ lateMs: 20 * SECOND }],
        'the first write arrives after a minute': [{ lateMs: 60 * SECOND }],
        'a write never arrives': ['fails'],
        'a file is cut off once': ['cut_short'],
        'a file is always cut off': ['cut_short', 'cut_short', 'cut_short'],
      };

      it.each(Object.keys(MISHAPS))(
        'finds out what happened, wherever it stopped: %s',
        async (name) => {
          const outcomes = new Set<string | null>();
          for (let step = 1; ; step++) {
            panel = new MockGamePanel();
            store = new MemoryStore();
            live = startApi();
            await look();
            const draft = store.draft(MAIN, bothFiles());
            const request = await ask(MAIN, draft);
            panel.goWrong('write', ...MISHAPS[name]);

            const crash = new Crash(step);
            const dying = startApi(crash.reach(store), crash.reach(panel));
            void run(dying.put(idOf(MAIN), request, NOLT, IP), crash);
            await pass(3 * MINUTE);
            if (!crash.hasHappened) break;

            live = startApi();
            await look();
            await pass(MINUTE);
            await look();
            await expectAgreement();

            const sent = store.log.find(({ kind }) => kind === Kind.Put);
            const isDone = sent?.outcome === Outcome.Done;
            outcomes.add(sent?.outcome ?? null);
            const texts = [await onServer(GLOBAL), await onServer(MAIN)];
            if (isDone) expect(texts).toEqual([NEW_GLOBAL, NEW_MAIN]);
            expect(store.rowOf(MAIN).draftChangeId).toBe(isDone ? null : draft);

            // Whatever it was, the officer can simply send it again. A second time if
            // the mishap that this run never got to happens now.
            for (let tries = 0; tries < 2 && store.rowOf(MAIN).draftChangeId; tries++) {
              await put(MAIN, draft);
            }
            expect([await onServer(GLOBAL), await onServer(MAIN)]).toEqual([NEW_GLOBAL, NEW_MAIN]);
            expect(await incomplete()).toEqual([]);
            await expectAgreement();
          }
          expect(outcomes).toContain(null);
          expect(outcomes).toContain('not_written');
        },
        // Each of these is one put for every step it can stop at. A slow machine needs more
        // than the usual five seconds for that.
        30_000,
      );

      it('settles nothing while the last write may still arrive', async () => {
        const request = await ask(MAIN, store.draft(MAIN, { [MAIN]: hidden(NEW_MAIN) }));
        panel.goWrong('write', { lateMs: 30 * SECOND });
        void live.put(idOf(MAIN), request, NOLT, IP);
        await pass(0);
        expect(writes).toHaveBeenCalledTimes(1);

        live = startApi();
        await live.check();
        expect(await live.running()).toMatchObject({ kind: 'put', title: 'Main' });
        const training = store.draft(TRAINING, { [TRAINING]: hidden(textOf(TRAINING)) });
        const other = await ask(TRAINING, training);
        expect(await refusal(live.put(idOf(TRAINING), other, REED, IP))).toMatchObject({
          status: 503,
          message: expect.stringContaining('It is not known yet') as string,
        });
      });
    });
  });

  describe('choosing the start config', () => {
    const toTraining = () => ({ configId: idOf(TRAINING), insteadOf: MAIN });
    const start = (request = toTraining(), who = NOLT) => live.setStart(request, who, IP);

    it('changes it, reads it back and records it', async () => {
      await run(start());
      expect((await panel.startConfig()).file).toBe(TRAINING);
      expect((await live.start()).file).toBe(TRAINING);
      expect(lastChange()).toMatchObject({
        kind: Kind.Start,
        configId: idOf(TRAINING),
        memberId: NOLT.memberId,
        startFile: TRAINING,
        startFileBefore: MAIN,
        outcome: 'done',
      });
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'game_server.config_start',
          target: { type: 'game_config', id: idOf(TRAINING), label: TRAINING },
          detail: `Change ${lastChange().id} is on the server. The server starts with ${TRAINING}.`,
        }),
      );
    });

    it('does nothing when the server starts with it already', async () => {
      const set = jest.spyOn(panel, 'setStartConfig');
      await run(start({ configId: idOf(MAIN), insteadOf: MAIN }));
      expect(set).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    describe('refuses', () => {
      let set: jest.SpyInstance;
      beforeEach(() => (set = jest.spyOn(panel, 'setStartConfig')));
      afterEach(() => expect(set).not.toHaveBeenCalled());

      it('when somebody else changed it since the page was opened', async () => {
        const change = MockGamePanel.prototype.setStartConfig.bind(panel);
        await change(EVENT);
        expect(await refusal(start())).toMatchObject({
          status: 409,
          code: 'start_changed',
          details: { file: EVENT },
        });
        expect((await live.start()).file).toBe(EVENT);
      });

      it('when the panel does not let anybody change it', async () => {
        jest.spyOn(panel, 'startConfig').mockResolvedValue({ file: MAIN, editable: false });
        expect(await refusal(start())).toMatchObject({ status: 409 });
        expect((await live.start()).editable).toBe(false);
      });

      it('when it is in the archive, where nobody looks for what the server runs', async () => {
        store.rowOf(TRAINING).archivedAt = new Date();
        expect(await refusal(start())).toMatchObject({
          status: 409,
          message: 'This config is in the archive. Take it out first.',
        });
      });

      it('when a file it reads is missing', async () => {
        panel.changeFromOutside('training/melee-rules.txt', null);
        expect(await refusal(start())).toMatchObject({
          status: 422,
          code: 'not_ready',
          details: { problems: ['training/melee-rules.txt is not on the server.'] },
        });
      });

      it('when a file it reads is incomplete', async () => {
        const change = store.draft(TRAINING, { [TRAINING]: hidden(renamed(textOf(TRAINING))) });
        panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
        await put(TRAINING, change);
        expect(await refusal(start())).toMatchObject({
          details: { problems: [`${TRAINING} is incomplete on the server.`] },
        });
      });

      it.each([
        [TRAINING, 'has a round without a start or an end on the server.', half],
        [TRAINING, 'has no round on the server, so there would be nothing to play.', aboveRounds],
        [TRAINING, 'is empty on the server.', () => ''],
        ['training/melee-rules.txt', 'is empty on the server.', () => ''],
      ])('when an upload stopped too early: %s %s', async (path, problem, leftOf) => {
        panel.changeFromOutside(path, leftOf(textOf(path)));
        expect(await refusal(start())).toMatchObject({
          status: 422,
          code: 'not_ready',
          message:
            `Nothing was sent. ${path} ${problem} ` +
            'Repair it in the editor first, or go back to an earlier version.',
        });
      });

      it('when the host cannot start with a name like that', async () => {
        panel.changeFromOutside('config two words.txt', textOf(EVENT));
        await look();
        const request = { configId: idOf('config two words.txt'), insteadOf: MAIN };
        expect(await refusal(start(request))).toMatchObject({ code: 'not_ready' });
        expect(await store.openChange()).toBeNull();
      });

      it('while somebody puts files on the server', async () => {
        const change = store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN))) });
        const putting = live.put(idOf(MAIN), await ask(MAIN, change), NOLT, IP);
        expect(await refusal(start(toTraining(), REED))).toMatchObject({ code: 'busy' });
        await run(putting);
      });
    });

    it('names who is switching it to those who come second', async () => {
      const first = start();
      expect(await refusal(start(toTraining(), REED))).toMatchObject({
        message: 'Nolt is switching the server to Training. Try again in a moment.',
      });
      await run(first);
    });

    it('has one period behind a title that ends with one', async () => {
      store.rowOf(TRAINING).title = 'Friday 26.12.';
      const first = start();
      expect(await refusal(start(toTraining(), REED))).toMatchObject({
        message: 'Nolt is switching the server to Friday 26.12. Try again in a moment.',
      });
      await run(first);
    });

    it('believes the setting and not the lost answer', async () => {
      panel.goWrong('setStart', 'answer_lost');
      await run(start());
      expect(lastChange().outcome).toBe('done');
    });

    it('says so when the change did not arrive', async () => {
      panel.goWrong('setStart', 'fails');
      expect(await refusal(start())).toMatchObject({ status: 503 });
      expect(lastChange().outcome).toBe('not_written');
      expect((await live.start()).file).toBe(MAIN);
    });

    it('says why when the panel refuses', async () => {
      const no = new GamePanelError('forbidden', 'It needs more rights.');
      jest.spyOn(panel, 'setStartConfig').mockRejectedValue(no);
      expect(await refusal(start())).toMatchObject({
        status: 503,
        message: 'It needs more rights. The server still starts with the same config as before.',
      });
    });

    it('says so when somebody else was faster', async () => {
      jest.spyOn(panel, 'setStartConfig').mockImplementation(() => {
        jest.spyOn(panel, 'startConfig').mockResolvedValue({ file: EVENT, editable: true });
        return Promise.resolve();
      });
      expect(await refusal(start())).toMatchObject({ code: 'start_changed' });
      expect((await store.lastStart())?.startFile).toBe(EVENT);
      expect(await store.openChange()).toBeNull();
    });

    it('finds out what happened, wherever the API stopped', async () => {
      const outcomes = new Set<string | undefined>();
      for (let step = 1; ; step++) {
        panel = new MockGamePanel();
        store = new MemoryStore();
        live = startApi();
        await look();
        const crash = new Crash(step);
        const dying = startApi(crash.reach(store), crash.reach(panel));
        void run(dying.setStart(toTraining(), NOLT, IP), crash);
        await pass(2 * MINUTE);
        if (!crash.hasHappened) break;

        live = startApi();
        await look();
        expect(await store.openChange()).toBeNull();
        const { file } = await panel.startConfig();
        expect((await live.start()).file).toBe(file);
        expect((await store.lastStart())?.startFile).toBe(file);
        const sent = store.log.find(({ memberId }) => memberId === NOLT.memberId);
        expect(sent?.outcome === Outcome.Done).toBe(file === TRAINING);
        outcomes.add(sent?.outcome ?? undefined);
      }
      expect([...outcomes].sort()).toEqual(['done', 'not_written', undefined]);
    });
  });

  describe('what a put or a switch goes by', () => {
    /** As short as nothing, but other work gets its turn in between. */
    const turns = async (count: number) => {
      for (let turn = 0; turn < count; turn++) await Promise.resolve();
    };
    /** How long the database can take to change a row. Until then everybody reads the old one. */
    const SLOW = 200;
    const archive = (path: string) => {
      const row = store.rowOf(path);
      return live.archive({ ...row }, async () => {
        await turns(SLOW);
        row.archivedAt = new Date();
      });
    };
    const switchTo = (path: string) =>
      live.setStart({ configId: idOf(path), insteadOf: MAIN }, NOLT, IP);
    const draftOfMain = (name?: string) =>
      store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN), name)) });

    describe('when two people press their buttons at the same moment', () => {
      type Button = () => Promise<boolean>;

      /** Every other question takes a moment as well, on its way there and on its way back. */
      const slowly = <T extends object>(target: T): T =>
        new Proxy(target, {
          get: (_, key) => {
            const value: unknown = Reflect.get(target, key);
            if (typeof value !== 'function' || key === 'markOf' || key === 'fingerprint') {
              return value;
            }
            return async (...args: unknown[]): Promise<unknown> => {
              await turns(5);
              const answer = await (value as (...args: unknown[]) => unknown).apply(target, args);
              await turns(5);
              return answer;
            };
          },
        });

      /** Enough for either of them to come first. */
      const FAR = 40;

      /** Who hears that it worked, for every distance between the two. */
      async function winners(prepare: (round: number) => Promise<[change: Button, write: Button]>) {
        live = startApi(slowly(store));
        const heard = new Set<string>();
        for (let distance = -FAR; distance <= FAR; distance++) {
          const [change, write] = await prepare(distance);
          const [hasChanged, hasWritten] = await run(
            Promise.all([turns(-distance).then(change), turns(distance).then(write)]),
          );
          const names = [hasChanged && 'the change', hasWritten && 'the write'];
          heard.add(names.filter(Boolean).join(' and ') || 'nobody');
        }
        return [...heard].sort();
      }

      it('moves a config to the archive or switches to it', async () => {
        const worked = (work: Promise<unknown>) =>
          work.then(
            () => true,
            () => false,
          );
        const prepare = async (): Promise<[Button, Button]> => {
          store.rowOf(TRAINING).archivedAt = null;
          await panel.setStartConfig(MAIN);
          await look();
          return [() => worked(archive(TRAINING)), () => worked(switchTo(TRAINING))];
        };
        expect(await winners(prepare)).toEqual(['the change', 'the write']);
      });

      it('deletes a draft or puts it on the server', async () => {
        const clearDraft = store.clearDraft.bind(store);
        store.clearDraft = async (...draft) => {
          await turns(SLOW);
          return clearDraft(...draft);
        };
        const prepare = async (round: number): Promise<[Button, Button]> => {
          const change = draftOfMain(`Round ${round}`);
          const request = await ask(MAIN, change);
          return [
            () => live.deleteDraft(idOf(MAIN), change).catch(() => false),
            () =>
              live.put(idOf(MAIN), request, NOLT, IP).then(
                ({ outcome }) => outcome === 'done',
                () => false,
              ),
          ];
        };
        expect(await winners(prepare)).toEqual(['the change', 'the write']);
      });

      it('also when a switch ends while the database is still busy with the question', async () => {
        let answer = () => {};
        jest
          .spyOn(store, 'openChange')
          .mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(null))));
        const archiving = archive(TRAINING);
        await run(switchTo(TRAINING));
        answer();
        expect(await refusal(archiving)).toMatchObject({ status: 409 });
        expect(store.rowOf(TRAINING).archivedAt).toBeNull();
      });
    });

    it('leaves a config out of the archive while the server is switched to it, and after that', async () => {
      let letGo = () => {};
      const isHeld = new Promise<void>((resolve) => (letGo = resolve));
      jest.spyOn(panel, 'setStartConfig').mockImplementationOnce(async (path) => {
        await isHeld;
        return MockGamePanel.prototype.setStartConfig.call(panel, path);
      });
      const switching = switchTo(TRAINING);
      await pass(0);
      expect(await refusal(archive(TRAINING))).toMatchObject({
        status: 409,
        code: 'busy',
        message: "Nolt is switching the server to this config, so it can't be archived.",
      });
      // That one has nothing to do with it.
      await run(archive(EVENT));
      expect(store.rowOf(EVENT).archivedAt).not.toBeNull();

      letGo();
      await run(switching);
      expect(await refusal(archive(TRAINING))).toMatchObject({
        status: 409,
        message: "The server starts with this config, so it can't be archived.",
      });
      expect(store.rowOf(TRAINING).archivedAt).toBeNull();
    });

    it('keeps a draft while exactly that one is on its way', async () => {
      const change = draftOfMain();
      const request = await ask(MAIN, change);
      let letGo = () => {};
      const isHeld = new Promise<void>((resolve) => (letGo = resolve));
      writes.mockImplementationOnce(async (path, content) => {
        await isHeld;
        return MockGamePanel.prototype.writeConfigFile.call(panel, path, content);
      });
      const putting = live.put(idOf(MAIN), request, NOLT, IP);
      await pass(0);
      expect(await refusal(live.deleteDraft(idOf(MAIN), change))).toMatchObject({
        status: 409,
        code: 'busy',
        message: "Nolt is putting this draft on the server, so it can't be deleted.",
      });
      // Somebody saves a newer one in the meantime, and thinks better of it.
      const newer = store.draft(MAIN, { [MAIN]: hidden(textOf(MAIN)) }, REED);
      expect(await live.deleteDraft(idOf(MAIN), newer)).toBe(true);

      letGo();
      expect((await run(putting)).outcome).toBe('done');
    });

    it('waits until it is known how a put or a switch ended', async () => {
      const change = draftOfMain();
      const request = await ask(MAIN, change);
      const refused = {
        status: 409,
        code: 'busy',
        message: expect.stringMatching(/not known yet/),
      };
      const silence = [jest.spyOn(panel, 'readConfigFile'), jest.spyOn(panel, 'startConfig')];
      const beSilent = () => silence.forEach((call) => call.mockRejectedValue(silent()));

      writes.mockImplementationOnce(() => {
        beSilent();
        return Promise.reject(silent());
      });
      expect((await run(live.put(idOf(MAIN), request, NOLT, IP))).outcome).toBe('unknown');
      expect(await refusal(live.deleteDraft(idOf(MAIN), change))).toMatchObject(refused);
      silence.forEach((call) => call.mockRestore());
      await look();
      expect(await live.deleteDraft(idOf(MAIN), change)).toBe(true);

      jest.spyOn(panel, 'setStartConfig').mockImplementationOnce(() => {
        jest.spyOn(panel, 'startConfig').mockRejectedValue(silent());
        return Promise.reject(silent());
      });
      await run(switchTo(TRAINING));
      expect(await live.running()).toMatchObject({ kind: 'start' });
      expect(await refusal(archive(TRAINING))).toMatchObject(refused);
    });

    it('is a draft that is still open, or that a newer one began with', async () => {
      const first = store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN), 'One')) });
      const second = store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN), 'Two')) }, REED);
      expect((await put(MAIN, first)).outcome).toBe('done');
      expect(store.rowOf(MAIN).draftChangeId).toBe(second);

      const request = await ask(MAIN, second);
      await live.deleteDraft(idOf(MAIN), second);
      expect(await refusal(live.put(idOf(MAIN), request, NOLT, IP))).toMatchObject({
        status: 409,
        code: 'newer_draft',
        message:
          'This draft is not open anymore. Somebody deleted it or put it on the server. Nothing was sent.',
      });
      expect(await onServer(MAIN)).toBe(renamed(textOf(MAIN), 'One'));
    });
  });

  describe('before a reinstall', () => {
    it('saves what the installer may replace, also when it takes a second try', async () => {
      panel.changeFromOutside(GLOBAL, 'server_region usa');
      panel.goWrong('read', 'fails');
      expect(await run(live.saveBeforeReinstall())).toBe(true);
      expect(await newestText(GLOBAL)).toBe('server_region usa');
    });

    // The installer is what repairs a server whose files are gone.
    it('says when that is not possible, instead of standing in the way', async () => {
      panel.goWrong('list', 'fails', 'fails');
      expect(await run(live.saveBeforeReinstall())).toBe(false);
      const no = new GamePanelError('forbidden', 'It needs more rights.', 'HTTP 403');
      jest.spyOn(panel, 'listConfigFiles').mockRejectedValue(no);
      expect(await run(live.saveBeforeReinstall())).toBe(false);
    });

    it('waits for a write that may still arrive', async () => {
      const change = await store.addChange({
        regimentId: REGIMENT,
        kind: Kind.Put,
        configId: idOf(MAIN),
        memberId: NOLT.memberId,
        texts: [{ fileId: idOf(MAIN), bytes: Buffer.from('# new') }],
      });
      await store.markSent(change, idOf(MAIN), new Date());
      expect(await refusal(live.saveBeforeReinstall())).toMatchObject({
        status: 503,
        message: expect.stringContaining('Nothing was reinstalled') as string,
      });
      await pass(36 * SECOND);
      expect(await run(live.saveBeforeReinstall())).toBe(true);
    });
  });

  describe('what everybody sees who can start the server', () => {
    const status = async (startedAt: Date | null) => {
      await pass(10 * SECOND);
      return live.statusPart(startedAt);
    };
    let startedAt: Date;
    beforeEach(async () => {
      startedAt = new Date();
      await pass(10 * MINUTE);
    });

    it('has nothing to say when the files were never looked at', async () => {
      store = new MemoryStore();
      live = startApi();
      expect(await live.statusPart(startedAt)).toBeNull();
    });

    describe('until the first look is over', () => {
      let answer: (file: string | null) => void;
      let looking: Promise<void>;
      beforeEach(async () => {
        store = new MemoryStore();
        live = startApi();
        const asked = new Promise<string | null>((resolve) => (answer = resolve));
        jest
          .spyOn(panel, 'startConfig')
          .mockImplementationOnce(async () => ({ file: await asked, editable: false }));
        looking = live.check();
        await pass(SECOND);
      });

      // Or the page says for a moment that nobody knows what the server starts with.
      it('has nothing to say, also when the files are known already', async () => {
        expect(store.rows).toHaveLength(Object.keys(MOCK_CONFIG_FILES).length);
        expect(await live.statusPart(startedAt)).toBeNull();
        answer(MAIN);
        await run(looking);
        expect(await live.statusPart(startedAt)).toMatchObject({ starts: MAIN, missing: [] });
      });

      it('says after that when the hosting panel does not show it', async () => {
        answer(null);
        await run(looking);
        const unknown = { starts: null, startsTitle: null, waiting: 'unknown', missing: [] };
        expect(await live.statusPart(startedAt)).toMatchObject(unknown);

        // Also while the next look asks for it.
        jest.spyOn(panel, 'startConfig').mockImplementationOnce(() => new Promise(() => {}));
        void live.check();
        expect(await status(startedAt)).toMatchObject(unknown);
      });
    });

    it('names the config, and says that nothing is waiting', async () => {
      expect(await status(startedAt)).toEqual({
        starts: MAIN,
        startsTitle: 'Main',
        waiting: 'nothing',
        incomplete: [],
        missing: [],
        inPart: [],
        revision: await live.revision(),
      });
    });

    it.each([
      ['its main file', MAIN, { [MAIN]: renamed(textOf(MAIN)) }],
      ['a file it shares', EVENT, { [GLOBAL]: 'server_region usa\n' }],
    ])('says that new files are waiting: %s', async (_, config, texts) => {
      const drafts = Object.entries(texts).map(([path, text]) => [path, hidden(text)]);
      await put(config, store.draft(config, Object.fromEntries(drafts) as Record<string, string>));
      expect((await status(startedAt))?.waiting).toBe('files');
      // It started again since then.
      expect((await status(new Date()))?.waiting).toBe('nothing');
    });

    // Or somebody disconnects everybody for a text that the server has already.
    it.each([
      ['its main file', MAIN, { [MAIN]: renamed(textOf(MAIN)) }],
      ['a file it shares', EVENT, { [GLOBAL]: `# Tonight\n${textOf(GLOBAL)}` }],
    ])('says so no longer after going back: %s', async (_, config, texts) => {
      const [first] = store.log;
      const drafts = Object.entries(texts).map(([path, text]) => [path, hidden(text)]);
      await put(config, store.draft(config, Object.fromEntries(drafts) as Record<string, string>));
      expect((await status(startedAt))?.waiting).toBe('files');
      await put(config, first.id);
      expect((await status(startedAt))?.waiting).toBe('nothing');
    });

    describe('still says that new files are waiting after going back', () => {
      const change = () => put(MAIN, store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN))) }));
      const goBack = async () => {
        const secrets = { server_admin_password: 'old' as const };
        const dto = await ask(MAIN, store.log[0].id, { secrets });
        expect((await run(live.put(idOf(MAIN), dto, NOLT, IP))).outcome).toBe('done');
      };

      it('when somebody else changed the file before the start', async () => {
        panel.changeFromOutside(MAIN, renamed(textOf(MAIN), 'Lords | Changed by hand'));
        await pass(MINUTE);
        const restartedAt = new Date();
        await pass(10 * MINUTE);
        await look();
        const { id: byHand } = lastChange();
        expect((await status(restartedAt))?.waiting).toBe('nothing');
        await goBack();
        expect((await status(restartedAt))?.waiting).toBe('files');
        await put(MAIN, byHand);
        expect((await status(restartedAt))?.waiting).toBe('nothing');
      });

      // Nobody looked in between, so there can have been a text that nobody knows.
      it('when somebody else changed the file after the start', async () => {
        panel.changeFromOutside(MAIN, renamed(textOf(MAIN), 'Lords | Changed by hand'));
        await pass(10 * MINUTE);
        await look();
        expect((await status(startedAt))?.waiting).toBe('files');
        await goBack();
        expect((await status(startedAt))?.waiting).toBe('files');
      });

      it('when the file was not there at the start', async () => {
        panel.changeFromOutside(MAIN, null);
        await look();
        const restartedAt = new Date();
        await pass(10 * MINUTE);
        await goBack();
        expect((await status(restartedAt))?.waiting).toBe('files');
      });

      it('when the file was incomplete at the start', async () => {
        panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
        await change();
        await pass(MINUTE);
        const restartedAt = new Date();
        await pass(10 * MINUTE);
        await change();
        await goBack();
        expect((await status(restartedAt))?.waiting).toBe('files');
      });
    });

    it('knows what a server started with that ran before the first look', async () => {
      store = new MemoryStore();
      live = startApi();
      await look();
      const [first] = store.log;
      // Nobody can say since when the server starts with Main.
      expect((await status(startedAt))?.waiting).toBe('unknown');
      await put(MAIN, store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN))) }));
      expect((await status(startedAt))?.waiting).toBe('files');
      await put(MAIN, first.id);
      expect((await status(startedAt))?.waiting).toBe('unknown');
    });

    describe('does not believe every time that the host tells for a file', () => {
      /** What an upload can do that keeps the time of the file. */
      const upload = (path: string, modifiedAt: Date) => {
        panel.changeFromOutside(path, renamed(textOf(path)));
        const list = MockGamePanel.prototype.listConfigFiles.bind(panel);
        jest
          .spyOn(panel, 'listConfigFiles')
          .mockImplementation(async () =>
            (await list()).map((file) => (file.path === path ? { ...file, modifiedAt } : file)),
          );
      };
      const LAST_WEEK = new Date('2026-12-15T18:00:00Z');

      it('when an old file took the place of one that was there after the start', async () => {
        await look();
        upload(MAIN, LAST_WEEK);
        await pass(MINUTE);
        await look();
        expect((await status(startedAt))?.waiting).toBe('files');
        expect((await status(new Date()))?.waiting).toBe('nothing');
      });

      it('when an old file was there before the start, but nobody had looked', async () => {
        upload(MAIN, LAST_WEEK);
        await pass(MINUTE);
        const restartedAt = new Date();
        await pass(10 * MINUTE);
        await look();
        expect((await status(restartedAt))?.waiting).toBe('nothing');
      });

      it('when it is still to come', async () => {
        upload(MAIN, new Date(Date.now() + 60 * MINUTE));
        await look();
        expect((await status(startedAt))?.waiting).toBe('files');
        expect((await status(new Date()))?.waiting).toBe('nothing');
      });
    });

    // All texts are stored once more after the encryption key changed.
    it('does not take a text for a new one because its first copy can no longer be read', async () => {
      await look();
      for (const { id } of store.versions) store.damaged.add(id);
      await pass(MINUTE);
      await look();
      expect(await newestText(MAIN)).toBe(textOf(MAIN));
      expect((await status(startedAt))?.waiting).toBe('nothing');
    });

    it('does not care about files that the start config never reads', async () => {
      await put(TRAINING, store.draft(TRAINING, { [TRAINING]: hidden(renamed(textOf(TRAINING))) }));
      expect((await status(startedAt))?.waiting).toBe('nothing');
    });

    it('says that another config is waiting, but not after switching back', async () => {
      await run(live.setStart({ configId: idOf(TRAINING), insteadOf: MAIN }, NOLT, IP));
      expect(await status(startedAt)).toMatchObject({ starts: TRAINING, waiting: 'config' });
      expect((await status(new Date()))?.waiting).toBe('nothing');
      await run(live.setStart({ configId: idOf(MAIN), insteadOf: TRAINING }, NOLT, IP));
      expect(await status(startedAt)).toMatchObject({ starts: MAIN, waiting: 'nothing' });
    });

    it('does not forget that another config is waiting, whatever happens to it later', async () => {
      await run(live.setStart({ configId: idOf(TRAINING), insteadOf: MAIN }, NOLT, IP));
      for (let count = 0; count < 120; count++) {
        store.draft(TRAINING, { [TRAINING]: `# Try ${count}` });
      }
      expect(await status(startedAt)).toMatchObject({ starts: TRAINING, waiting: 'config' });
    });

    it('says that another config is waiting when one before it was chosen on the hosting panel', async () => {
      await panel.setStartConfig(TRAINING);
      await look();
      await run(live.setStart({ configId: idOf(EVENT), insteadOf: TRAINING }, NOLT, IP));
      expect(await status(startedAt)).toMatchObject({ starts: EVENT, waiting: 'config' });
      await run(live.setStart({ configId: idOf(MAIN), insteadOf: EVENT }, NOLT, IP));
      expect(await status(startedAt)).toMatchObject({ starts: MAIN, waiting: 'unknown' });
    });

    it('says that another config is waiting when somebody switched while the server started', async () => {
      await panel.sendPowerSignal(GameServerPowerSignal.Restart);
      await pass(2 * SECOND);
      const { reading } = await panel.snapshot();
      expect(reading!.state).toBe('starting');
      const restartedAt = new Date(Date.now() - reading!.uptimeMs!);

      await run(live.setStart({ configId: idOf(TRAINING), insteadOf: MAIN }, NOLT, IP));
      expect(await status(restartedAt)).toMatchObject({ starts: TRAINING, waiting: 'config' });
    });

    // The host's start script writes into the start config, a moment after the clock starts.
    it('does not take what the start script did for a change that is waiting', async () => {
      const restartedAt = new Date();
      await pass(20 * SECOND);
      panel.changeFromOutside(MAIN, `${textOf(MAIN)}\n# written at the start`);
      await pass(10 * MINUTE);
      await look();
      // However often somebody saved a draft since.
      for (let count = 0; count < 100; count++) store.draft(MAIN, { [MAIN]: '# a try' });
      expect((await status(restartedAt))?.waiting).toBe('nothing');

      panel.changeFromOutside(MAIN, renamed(textOf(MAIN)));
      await look();
      expect((await status(restartedAt))?.waiting).toBe('files');
    });

    it('knows that the server has what the start script did, also after going back to it', async () => {
      const restartedAt = new Date();
      await pass(20 * SECOND);
      panel.changeFromOutside(MAIN, `${textOf(MAIN)}\n# written at the start`);
      await look();
      const { id: byScript } = lastChange();
      await put(MAIN, store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN))) }));
      expect((await status(restartedAt))?.waiting).toBe('files');
      await put(MAIN, byScript);
      expect((await status(restartedAt))?.waiting).toBe('nothing');
    });

    // Nobody can put anything on the server before the script is done.
    it('does not take a change by hand for the work of the start script after a put', async () => {
      const [first] = store.log;
      const restartedAt = new Date();
      await pass(20 * SECOND);
      await put(MAIN, store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN))) }));
      panel.changeFromOutside(MAIN, renamed(textOf(MAIN), 'Lords | Changed by hand'));
      await look();
      expect((await status(restartedAt))?.waiting).toBe('files');
      await put(MAIN, first.id);
      expect((await status(restartedAt))?.waiting).toBe('nothing');
    });

    it('says so when somebody put a draft there right after the start', async () => {
      const restartedAt = new Date();
      await pass(MINUTE);
      await put(MAIN, store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN))) }));
      expect((await status(restartedAt))?.waiting).toBe('files');
    });

    it('says so when a shared file changed right after the start', async () => {
      const restartedAt = new Date();
      await pass(MINUTE);
      panel.changeFromOutside(GLOBAL, 'server_region usa');
      panel.changeFromOutside('event/round-rules.txt', '# new');
      await pass(10 * MINUTE);
      await look();
      expect((await status(restartedAt))?.waiting).toBe('files');
    });

    it('names a config that stops in the middle of a round, if the server starts with it', async () => {
      panel.changeFromOutside(TRAINING, half(textOf(TRAINING)));
      await look();
      expect((await status(startedAt))?.incomplete).toEqual([]);
      panel.changeFromOutside(MAIN, half(textOf(MAIN)));
      await look();
      expect((await status(startedAt))?.incomplete).toEqual([MAIN]);

      // The same file is not named twice when a put of it also arrived cut off.
      const change = store.draft(MAIN, { [MAIN]: hidden(renamed(textOf(MAIN))) });
      panel.goWrong('write', 'cut_short', 'cut_short', 'cut_short');
      await put(MAIN, change);
      expect((await status(startedAt))?.incomplete).toEqual([MAIN]);

      panel.changeFromOutside(MAIN, null);
      await look();
      expect((await status(startedAt))?.incomplete).toEqual([]);
    });

    it.each([
      ['the start config is empty', MAIN, () => ''],
      ['no round is left in the start config', MAIN, aboveRounds],
      ['a file that it reads is empty', GLOBAL, () => ''],
    ])('names what is not whole when %s', async (_, path, leftOf) => {
      panel.changeFromOutside(path, leftOf(textOf(path)));
      await look();
      expect((await status(startedAt))?.incomplete).toEqual([path]);
    });

    // Without a round in it, the first look can't tell that it is a config.
    it('names a start config that was never seen with a round', async () => {
      store = new MemoryStore();
      panel.changeFromOutside(MAIN, aboveRounds(textOf(MAIN)));
      live = startApi();
      await look();
      expect((await status(startedAt))?.incomplete).toEqual([MAIN]);
      panel.changeFromOutside(GLOBAL, textOf(TRAINING));
      await look();
      expect((await status(startedAt))?.incomplete).toEqual([]);
    });

    it.each([
      ['itself', [MAIN], [MAIN]],
      ['a file that it reads', [GLOBAL], [GLOBAL]],
      ['both', [MAIN, GLOBAL], [MAIN, GLOBAL]],
      ['nothing, when only another config reads the file', ['training/melee-rules.txt'], []],
    ])('names what the start config needs and the server lacks: %s', async (_, gone, missing) => {
      for (const path of gone) panel.changeFromOutside(path, null);
      await look();
      expect(await status(startedAt)).toMatchObject({ starts: MAIN, incomplete: [], missing });
    });

    it('names a missing file once, however often the start config reads it', async () => {
      panel.changeFromOutside(MAIN, `import ./rules.txt\nimport rules.txt\n${textOf(MAIN)}`);
      await look();
      expect((await status(startedAt))?.missing).toEqual(['rules.txt']);
    });

    it('names a start config that the folder never had', async () => {
      await panel.setStartConfig('config-gone.txt');
      await look();
      expect(await status(startedAt)).toMatchObject({
        starts: 'config-gone.txt',
        startsTitle: null,
        missing: ['config-gone.txt'],
      });
    });

    describe('when only some files of a put arrive', () => {
      const works = (path: string, content: Buffer) =>
        MockGamePanel.prototype.writeConfigFile.call(panel, path, content);
      const refuse = (path: string) =>
        writes.mockImplementation((each, content) =>
          each === path
            ? Promise.reject(new GamePanelError('forbidden', 'It needs more rights.'))
            : works(each, content),
        );
      const draftOf = (path: string) =>
        store.draft(path, {
          [path]: hidden(renamed(textOf(path))),
          [GLOBAL]: hidden(textOf(GLOBAL).replace('europe', 'usa')),
        });

      it('names those, until the rest is there as well', async () => {
        const change = draftOf(MAIN);
        refuse(MAIN);
        await put(MAIN, change);
        expect(await status(startedAt)).toMatchObject({
          waiting: 'files',
          incomplete: [],
          inPart: [GLOBAL],
        });
        writes.mockImplementation(works);
        await put(MAIN, change);
        expect(await status(startedAt)).toMatchObject({ waiting: 'files', inPart: [] });
      });

      it('has nothing to say when the start config does not read the one that failed', async () => {
        refuse(EVENT);
        await put(EVENT, draftOf(EVENT));
        expect(await status(startedAt)).toMatchObject({ waiting: 'files', inPart: [] });
      });

      it('has nothing to say while the rest is on its way', async () => {
        let letGo = () => {};
        const isHeld = new Promise<void>((resolve) => (letGo = resolve));
        writes.mockImplementation(async (path, content) => {
          if (path === MAIN) await isHeld;
          return works(path, content);
        });
        const putting = live.put(idOf(MAIN), await ask(MAIN, draftOf(MAIN)), NOLT, IP);
        expect(await status(startedAt)).toMatchObject({ waiting: 'unknown', inPart: [] });
        expect(await onServer(GLOBAL)).toContain('usa');
        letGo();
        await run(putting);
      });

      it('does not name one that is gone since', async () => {
        refuse(MAIN);
        await put(MAIN, draftOf(MAIN));
        panel.changeFromOutside(GLOBAL, null);
        await look();
        expect(await status(startedAt)).toMatchObject({ missing: [GLOBAL], inPart: [] });
      });
    });

    describe('has another revision for the list of configs', () => {
      const training = () => store.rowOf(TRAINING);
      const changes: [string, () => unknown][] = [
        ['a draft', () => store.draft(TRAINING, { [TRAINING]: '# a try' })],
        ['a new name', () => (training().title = 'Drill')],
        ['the archive', () => (training().archivedAt = new Date())],
        ['the mark for a version that works', () => (training().worksChangeId = 1)],
        ['the permission to write', () => Object.assign(panel, { canWriteConfigs: false })],
        ['a put', () => put(TRAINING, store.draft(TRAINING, { [GLOBAL]: '# new' }))],
        [
          'another start config',
          () => run(live.setStart({ configId: idOf(TRAINING), insteadOf: MAIN }, NOLT, IP)),
        ],
        [
          'another start config on the hosting panel',
          async () => {
            await panel.setStartConfig(TRAINING);
            await look();
          },
        ],
        [
          'a text that a look found',
          async () => {
            panel.changeFromOutside(TRAINING, renamed(textOf(TRAINING)));
            await look();
          },
        ],
        [
          'a file that is gone',
          async () => {
            panel.changeFromOutside(TRAINING, null);
            await look();
          },
        ],
        ['a look that found nothing', () => look()],
        [
          'a look that did not work',
          async () => {
            panel.goWrong('list', 'fails');
            await look();
          },
        ],
      ];

      it.each(changes)('after %s', async (_, change) => {
        const before = (await status(startedAt))?.revision;
        expect(before).toBe(await live.revision());
        await change();
        const after = (await status(startedAt))?.revision;
        expect(after).toBe(await live.revision());
        expect(after).not.toBe(before);
      });

      it('after a put that was running when somebody read the list', async () => {
        const change = store.draft(TRAINING, { [TRAINING]: hidden(renamed(textOf(TRAINING))) });
        const request = await ask(TRAINING, change);
        // Nothing but its end tells this one apart from before: the text never arrives.
        let end = () => {};
        writes.mockImplementationOnce(() => new Promise((resolve) => (end = resolve)));
        const putting = live.put(idOf(TRAINING), request, NOLT, IP);
        await pass(0);
        const before = await live.revision();
        end();
        expect((await run(putting)).outcome).toBe('not_written');
        expect(await live.revision()).not.toBe(before);
      });

      it('after each step of a look, for whoever reads the list in the middle of it', async () => {
        const goOn: (() => void)[] = [];
        const wait = () => new Promise<void>((resolve) => goOn.push(resolve));
        audit.mockImplementationOnce(wait);
        jest
          .spyOn(panel, 'startConfig')
          .mockImplementationOnce(() => wait().then(() => ({ file: MAIN, editable: false })));
        const revisions = [await live.revision()];

        panel.changeFromOutside(TRAINING, renamed(textOf(TRAINING)));
        const looking = live.check();
        for (const step of [0, 1]) {
          await pass(0);
          revisions.push(await live.revision());
          goOn[step]();
        }
        await run(looking);
        revisions.push(await live.revision());
        expect(new Set(revisions).size).toBe(4);
      });

      it('and keeps it while nothing happens', async () => {
        const before = await live.revision();
        await pass(10 * MINUTE);
        expect(await live.revision()).toBe(before);
        expect((await status(startedAt))?.revision).toBe(before);
      });
    });

    it('does not guess when it cannot know', async () => {
      expect((await status(null))?.waiting).toBe('unknown');
      await panel.setStartConfig(TRAINING);
      await look();
      expect(await status(startedAt)).toMatchObject({ starts: TRAINING, waiting: 'unknown' });
    });

    it('never asks the panel, and not the database for every page that polls', async () => {
      const list = jest.spyOn(panel, 'listConfigFiles');
      const start = jest.spyOn(panel, 'startConfig');
      const cutOff = jest.spyOn(store, 'cutOff');
      await Promise.all([1, 2, 3].map(() => live.statusPart(startedAt)));
      await live.statusPart(startedAt);
      expect(cutOff).toHaveBeenCalledTimes(1);
      expect(list).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    });

    it('is left out when the database fails, because the stop button is on the same page', async () => {
      jest.spyOn(store, 'files').mockRejectedValue(new Error('The database is gone'));
      expect(await status(startedAt)).toBeNull();
      expect(await status(startedAt)).toBeNull();
      expect(logged.filter((line) => line.includes('The database is gone'))).toHaveLength(1);
    });
  });
});

/** Stops the API right after one step of its work with the database and the panel. */
class Crash {
  hasHappened = false;

  constructor(private stepsLeft: number) {}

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
    if (this.stepsLeft === 0) work().catch(() => undefined);
    this.hasHappened = true;
    return new Promise(() => undefined);
  }
}

function silent(): GamePanelError {
  return new GamePanelError('unreachable', 'The game server host is not responding.');
}
