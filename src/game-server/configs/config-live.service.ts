import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditActor, AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/types/authenticated-user.interface';
import {
  GameConfigChangeKind as Kind,
  GameConfigChangeOutcome as Outcome,
  GameServerState,
} from '../../common/enums';
import { Member } from '../../members/entities/member.entity';
import { Regiment } from '../../regiments/entities/regiment.entity';
import { acceptsCommands } from '../dto/game-server-status.dto';
import { GameConfigFile } from '../entities/game-config-file.entity';
import { GamePanel, GamePanelError, PanelSnapshot, PanelStartConfig } from '../panel/game-panel';
import { CONDITION_PHRASE, describe, NOT_CONFIGURED, toHttpException } from '../panel-failures';
import { auditedConfig } from './config-audit';
import {
  ConfigLibraryService,
  ConfigShelf,
  Damage,
  damageOf,
  isOnServer,
  textOf,
  titleOf,
} from './config-library.service';
import { FileToWrite, PreparedPut, PutPlanner } from './config-plan';
import { ChangeInfo, ConfigStoreService, SeenFile, VersionInfo } from './config-store.service';
import { holdsRound, importPath, withOneEnd } from './config-text';
import { MAX_FILE_NAME } from './dto/config-edit.dto';
import { OpenChangeDto } from './dto/config-list.dto';
import {
  PreviewPutDto,
  PutConfigDto,
  PutFileState,
  PutPlanDto,
  PutResultDto,
} from './dto/config-put.dto';
import { GameServerConfigDto, SetStartConfigDto, StartWaiting } from './dto/config-start.dto';

const LOOK_INTERVAL_MS = 60 * 60_000;

/**
 * How long a request can still take effect after it was sent. The hosting panel
 * goes on with a write when we hang up, and older versions of it give the machine
 * 30s. Until then an old text proves nothing.
 */
const LATE_MS = 35_000;
/** How often a file that did not arrive whole is sent. */
const SENDS = 3;
/** How often to ask for a file before saying that nobody knows what is in it. */
const READS = 3;
const READ_PAUSE_MS = 3_000;

/** A text file bigger than this is no config, and may be too big to read or store. */
const LARGEST_FILE = 1_000_000;
/** The host's clock is not ours and has no fractions, so a file this new may change unseen. */
const RECENT_MS = 60_000;
/** Fits no time the host can tell, so the next look reads the file again. */
const NOT_LISTED = new Date(0);

/** The start script changes the start config as well, a moment after the server's clock starts. */
const START_SCRIPT_MS = 2 * 60_000;
const STATUS_TTL_MS = 5_000;
/** Without its live feed, the hosting panel can take this long to show that the server started. */
const START_SHOWS_MS = 60_000;

/** What tells one change of the server from another, while it runs and as it is stored. */
type Undertaking = Pick<ChangeInfo, 'kind' | 'configId' | 'sourceChangeId'>;

/** Who is changing something on the server right now. */
interface Writer extends Undertaking {
  kind: Kind.Put | Kind.Start;
  title: string;
  by: string | null;
}

interface Look {
  /** The texts that were read, by path. Not every file that is there. */
  read: Map<string, Buffer>;
  /** Files whose new text nobody here put there. */
  found: string[];
  /** Why some files could not be read. Null when all could. */
  failure: GamePanelError | null;
  /** The panel stopped answering, so not every file was asked for. */
  gaveUp: boolean;
}

/** What came of a write. */
interface Written {
  state: PutFileState;
  /** Why the panel did not take it. Null when it did, or when nobody answered. */
  refusal?: GamePanelError | null;
}

/** What a file can hold when nothing new arrived in it. */
interface Before {
  /** The last complete text the server had. */
  whole: Buffer | null;
  /** The full text of a write that was cut off earlier. The file has the beginning of it. */
  cutOff: Buffer | null;
}

/**
 * Everything that touches the config files on the server, one piece of work at a
 * time. The API runs as one process, so an order kept in memory is enough.
 *
 * What makes writing safe here:
 *  - A change is stored before its first byte goes out and closed only after the
 *    file was read back. If anything stops in between, the open change is still
 *    there, and nothing else is written until {@link settle} knows how it ended.
 *  - Right before each write the file is read once more. Somebody else's text is
 *    stored and never written over.
 *  - What the panel says about a write is not believed, only what the file holds.
 */
@Injectable()
export class ConfigLiveService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConfigLiveService.name);
  private readonly planner: PutPlanner;
  private timer: NodeJS.Timeout | null = null;

  /** The end of the line of work on the server's files. */
  private lastInLine: Promise<unknown> = Promise.resolve();
  private looking: Promise<boolean> | null = null;
  private writer: Writer | null = null;
  /** What {@link unlessUnderWay} let through and the database doesn't have yet. */
  private beingStored = Promise.resolve();
  /** Starts, restarts and reinstalls that were sent and have not shown an effect yet. */
  private startsUnderWay = 0;
  private lastStartAt = 0;

  private lastProblem: string | null = null;
  private lastCompleteLook: Date | null = null;
  /** The very first look stores the files before it knows what the server starts with. */
  private isFirstLook = false;
  private startSeen: PanelStartConfig | null = null;
  private regiment: string | null = null;
  private status: { until: number; part: Promise<GameServerConfigDto | null> } | null = null;
  private statusFails = false;

  constructor(
    private readonly panel: GamePanel,
    private readonly store: ConfigStoreService,
    private readonly library: ConfigLibraryService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {
    this.planner = new PutPlanner(store, library);
  }

  async onModuleInit(): Promise<void> {
    this.timer = setInterval(() => void this.lookEveryHour(), LOOK_INTERVAL_MS);
    this.timer.unref();
    try {
      this.lastCompleteLook = await this.store.lastCompleteLook(await this.regimentId());
    } catch (error) {
      // A database without its tables or its regiment yet. The first look fills this in.
      this.logger.warn(`The time of the last look is not known: ${(error as Error).message}`);
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** False while this deployment may only read the server's files. */
  get canWrite(): boolean {
    return this.panel.configured && this.panel.canWriteConfigs;
  }

  /** Why the last look failed, worded for the reader. Null when it worked. */
  problem(): string | null {
    return this.lastProblem;
  }

  /** When all files were last compared with the server. */
  seenAt(): Date | null {
    return this.lastCompleteLook;
  }

  /** The put or start change that is under way, or that nobody knows the end of. */
  async running(): Promise<OpenChangeDto | null> {
    const regimentId = await this.regimentId();
    const open = await this.store.openChange(regimentId);
    if (!open?.configId) return null;
    const config = await this.store.file(regimentId, open.configId);
    return {
      id: open.id,
      kind: open.kind === Kind.Start ? 'start' : 'put',
      configId: open.configId,
      title: config ? titleOf(config) : '',
      by: open.by,
      since: open.createdAt.toISOString(),
    };
  }

  /** What the server starts with, as last seen. Until a look says otherwise, it can be changed. */
  async start(): Promise<PanelStartConfig> {
    if (this.startSeen) return this.startSeen;
    const last = await this.store.lastStart(await this.regimentId());
    return { file: last?.startFile ?? null, editable: true };
  }

  /**
   * Another one whenever the list of configs would say something else, except for a change that
   * is still running. It is only there to be compared. Not the newest time of the rows: those
   * are in whole seconds, and two changes fit into one.
   */
  async revision(): Promise<string> {
    const regimentId = await this.regimentId();
    const stored = await Promise.all([
      this.store.files(regimentId),
      this.store.finishedChanges(regimentId),
      this.start(),
    ]);
    const facts = [...stored, this.lastCompleteLook, this.lastProblem, this.canWrite];
    return this.store.fingerprint(Buffer.from(JSON.stringify(facts)));
  }

  /** What putting this draft or earlier state on the server would do. Only asks the database. */
  async plan(configId: string, dto: PreviewPutDto): Promise<PutPlanDto> {
    const { config, plan } = await this.planner.prepare(await this.regimentId(), configId, dto);
    return { ...plan, isStartConfig: (await this.start()).file === config.path };
  }

  // ── Looking ─────────────────────────────────────────────────────────────────

  /**
   * Compares the server's files with the database and stores what is new. A silent
   * panel is no exception here; {@link problem} says why. While something is being
   * put on the server it does nothing: that can take longer than a request may.
   */
  async check(): Promise<void> {
    if (!this.panel.configured) this.lastProblem = NOT_CONFIGURED;
    else if (!this.writer) await this.lookTogether();
  }

  /**
   * Before the installer runs, which may replace or delete the files. Answers
   * whether all of them are stored now. Files that can't be read don't stop it,
   * because a server without them is what the installer is there to repair.
   */
  async saveBeforeReinstall(): Promise<boolean> {
    this.assertNobodyWrites();
    // Twice, because what is not saved now may be gone for good.
    if ((await this.lookTogether()) || (await this.lookTogether())) return true;
    const open = await this.store.openChange(await this.regimentId());
    if (!open || !mayStillArrive(open)) return false;
    throw new ServiceUnavailableException(`${UNSETTLED} Nothing was reinstalled.`);
  }

  /**
   * Runs what makes the server read its files again. Refused while they are being
   * replaced, and nobody can start replacing them until it is over. Stopping the
   * server never goes through here, so it always works.
   */
  async whileNobodyWrites<T>(work: () => Promise<T>): Promise<T> {
    this.assertNobodyWrites();
    this.startsUnderWay++;
    try {
      return await work();
    } finally {
      this.startsUnderWay--;
      this.lastStartAt = Date.now();
      this.status = null;
    }
  }

  private async lookEveryHour(): Promise<void> {
    try {
      await this.check();
    } catch (error) {
      this.logger.error(`The hourly look at the configs failed: ${(error as Error).message}`);
    }
  }

  /** Everybody who asks at the same moment shares one look. Answers whether it saw every file. */
  private lookTogether(): Promise<boolean> {
    this.looking ??= this.inLine(() => this.lookAtEverything()).finally(() => {
      this.looking = null;
    });
    return this.looking;
  }

  private async lookAtEverything(): Promise<boolean> {
    this.lastProblem = null;
    let isComplete = false;
    try {
      if (!(await this.settle())) return false;
      const at = new Date();
      const { found, failure, gaveUp } = await this.look();
      await this.recordFound(found, null);
      if (failure) {
        this.noteFailure(failure);
      } else {
        this.lastCompleteLook = at;
        isComplete = true;
      }
      // One file that can't be read says nothing about the start config.
      if (!gaveUp) {
        await this.recordFound([], await this.noteStart(await this.panel.startConfig()));
      }
    } catch (error) {
      if (!(error instanceof GamePanelError)) throw error;
      this.noteFailure(error);
    } finally {
      this.isFirstLook = false;
      this.status = null;
    }
    return isComplete;
  }

  /**
   * Reads the files that changed since the last look, or exactly those in `only`,
   * and stores the texts the database doesn't know. What was read before the panel
   * went silent is kept.
   */
  private async look(only?: ReadonlySet<string>): Promise<Look> {
    const regimentId = await this.regimentId();
    const at = new Date();
    const listed = await this.panel.listConfigFiles();
    const known = await this.store.files(regimentId);
    this.isFirstLook = known.length === 0;
    const rows = new Map(known.map((file) => [file.path, file]));
    const live = await this.store.newestLive(known.map(({ id }) => id));
    // One that can't be decrypted anymore is as good as unknown, and gets stored anew.
    const intact = await this.store.readable(live);
    const fingerprints = new Map(intact.map(({ path, fingerprint }) => [path, fingerprint]));
    const damaged = new Set(live.map(({ path }) => path).filter((path) => !fingerprints.has(path)));
    const cutOff = await this.cutOffTexts(regimentId);

    const read = new Map<string, Buffer>();
    const seen: SeenFile[] = [];
    let failure: GamePanelError | null = null;
    let gaveUp = false;
    let silences = 0;
    for (const file of listed) {
      const { path, size, modifiedAt } = file;
      const row = rows.get(path);
      if (path.length > MAX_FILE_NAME || (only ? !only.has(path) : size > LARGEST_FILE)) continue;
      if (!only && !damaged.has(path) && isUnchanged(row, size, modifiedAt)) {
        seen.push({ ...file, isConfig: false, newText: null });
        continue;
      }
      try {
        const bytes = await this.panel.readConfigFile(path);
        silences = 0;
        read.set(path, bytes);
        const isKnown = this.store.fingerprint(bytes) === fingerprints.get(path);
        // Somebody repaired it without the dashboard.
        if (isKnown && row && cutOff.has(path)) await this.store.forgetSent(row.id);
        const isNew = !isKnown && !isBeginningOf(bytes, cutOff.get(path) ?? null);
        const isConfig = !path.includes('/') && holdsRound(textOf({ bytes }));
        // The text that nobody can read anymore may be this one, so it can have been there before.
        const seenBefore = damaged.has(path) ? null : (row?.seenAt ?? null);
        const liveAt = changedBetween(seenBefore, at, modifiedAt);
        seen.push({ ...file, isConfig, newText: isNew ? bytes : null, liveAt });
      } catch (error) {
        if (!(error instanceof GamePanelError)) throw error;
        failure = error;
        silences = error.isSilence ? silences + 1 : 0;
        // One bad file must not hide the others, but a silent panel is not worth a minute per file.
        gaveUp = Boolean(only) || error.failure === 'rate_limited' || silences === 2;
        if (gaveUp) break;
      }
    }
    const paths = new Set(listed.map(({ path }) => path));
    const gone = known.filter(({ path }) => !paths.has(path) && (!only || only.has(path)));
    await this.store.saveLook(
      regimentId,
      at,
      seen,
      gone.map(({ id }) => id),
    );
    // The very first look only takes stock. Nothing in it is news.
    const isNews = ({ path, newText }: SeenFile) =>
      !this.isFirstLook && newText !== null && !damaged.has(path);
    return { read, found: seen.filter(isNews).map(({ path }) => path), failure, gaveUp };
  }

  /** The full texts of writes that were cut off, by path, for files that still have the rest of one. */
  private async cutOffTexts(regimentId: string): Promise<Map<string, Buffer>> {
    const cutOff = await this.store.readable(await this.store.cutOff(regimentId));
    return new Map(cutOff.map(({ path, bytes }) => [path, bytes]));
  }

  /** Remembers what the server starts with. Answers with the file if somebody else changed it. */
  private async noteStart(start: PanelStartConfig): Promise<string | null> {
    this.startSeen = start;
    const regimentId = await this.regimentId();
    const last = await this.store.lastStart(regimentId);
    if (!start.file || start.file === last?.startFile) return null;
    await this.store.addChange({
      regimentId,
      kind: Kind.Start,
      configId: null,
      memberId: null,
      startFile: start.file,
      startFileBefore: last?.startFile ?? null,
      outcome: Outcome.Done,
    });
    return last && start.file;
  }

  // ── Putting files on the server ─────────────────────────────────────────────

  async put(
    configId: string,
    dto: PutConfigDto,
    user: AuthenticatedUser,
    ip: string | null,
  ): Promise<PutResultDto> {
    const undertaking = { kind: Kind.Put, configId, sourceChangeId: dto.change } as const;
    return this.asWriter(undertaking, user, async () => {
      const { prepared, read } = await this.beforeSending(() => this.preparePut(configId, dto));
      const { source, writes, sendsWholeDraft } = prepared;
      const draft = sendsWholeDraft ? source.id : null;
      if (writes.length === 0) {
        if (draft) await this.store.clearDraft(configId, draft);
        return { outcome: 'nothing_to_do', change: null, files: [] };
      }

      const change = await this.store.addChange({
        regimentId: user.regimentId,
        kind: Kind.Put,
        configId,
        memberId: user.memberId,
        sourceChangeId: source.id,
        texts: writes.map(({ file, bytes }) => ({ fileId: file.id, bytes })),
      });
      const before = await this.textsBefore(writes.map(({ file }) => file));
      const states = writes.map((): PutFileState => 'not_written');
      let refusal: GamePanelError | null = null;
      for (const [index, write] of writes.entries()) {
        const { path, id } = write.file;
        const seen = read.get(path) ?? null;
        const written = await this.write(change, write, seen, before.get(id)!);
        states[index] = written.state;
        refusal = written.refusal ?? null;
        if (written.state !== 'on_server') break;
      }

      const files = writes.map(({ name }, index) => ({ name, state: states[index] }));
      const outcome = outcomeOf(states);
      if (outcome !== 'unknown') {
        await this.closePut({ id: change, configId }, outcome, draft);
        const lines = writes.map(({ linesChanged }) => linesChanged);
        await this.recordPut(
          prepared.config,
          { id: change, sourceKind: source.kind },
          outcome,
          files.map((file, index) => ({ ...file, lines: lines[index] })),
          AuditService.actorFromUser(user, ip),
        );
      }
      if (refusal && states.every((state) => state === 'not_written')) {
        throw refused(refusal, 'Nothing was changed on the server.');
      }
      return { outcome, change, files };
    });
  }

  /** Every reason not to write, checked against the server as it is now. Nothing has been sent yet. */
  private async preparePut(
    configId: string,
    dto: PutConfigDto,
  ): Promise<{ prepared: PreparedPut; read: Map<string, Buffer> }> {
    const regimentId = await this.regimentId();
    const paths = await this.planner.paths(regimentId, configId, dto.change);
    const read = await this.lookAt(paths);
    const prepared = await this.planner.prepare(regimentId, configId, dto);
    const { config, source, writes } = prepared;
    const { expects, secretsToChoose, problems } = prepared.plan;

    // Somebody who deletes a draft hears that nothing on the server changes. One that a newer
    // draft took the place of may still be sent: its text is where that one began.
    if (writes.length > 0 && source.kind === Kind.Draft && config.draftChangeId === null) {
      throw new ConflictException({
        message:
          'This draft is not open anymore. Somebody deleted it or put it on the server. Nothing was sent.',
        code: 'newer_draft',
        details: {},
      });
    }
    const changed = Object.keys(expects).filter((name) => dto.expects[name] !== expects[name]);
    if (changed.length > 0) {
      throw new ConflictException({
        message: `${listOf(changed)} changed on the server since you opened this page. Nothing was sent.`,
        code: 'changed_on_server',
        details: { files: changed },
      });
    }
    if (secretsToChoose.length > 0) {
      throw new ConflictException({
        message: `Choose first what happens with ${listOf(secretsToChoose)}. Nothing was sent.`,
        code: 'choose_secrets',
        details: { names: secretsToChoose },
      });
    }
    if (problems.length > 0) throw notReady(problems);
    if (writes.length > 0) {
      const snapshot = await this.panel.snapshot();
      assertAtRest(snapshot);
      if (!snapshot.live && Date.now() < this.lastStartAt + START_SHOWS_MS) {
        throw serverChanging('The server was started a moment ago.');
      }
    }
    return { prepared, read };
  }

  /** Writes one file and finds out what became of it. */
  private async write(
    change: number,
    { file, bytes }: FileToWrite,
    seen: Buffer | null,
    before: Before,
  ): Promise<Written> {
    const now = await this.tryTo(() => this.current(file.path));
    // Not a byte of this file went out, so that much is certain.
    if (!now) return { state: 'not_written' };
    if (!isSame(now.value, seen)) {
      // Whatever is there was not cut off by this put.
      const sent = isSame(now.value, bytes) ? bytes : null;
      return { state: await this.keep(change, file, now.value, sent, before) };
    }

    for (let send = 1; ; send++) {
      const sentAt = new Date();
      await this.store.markSent(change, file.id, sentAt);
      const { isOver, refusal } = await this.send(() =>
        this.panel.writeConfigFile(file.path, bytes),
      );
      const back = await this.readBack(
        sentAt,
        isOver,
        () => this.current(file.path),
        (text) => isSame(text, bytes),
      );
      if (!back) return { state: 'unknown' };
      const isCutOff = stateOf(back.value, bytes, before) === 'cut_off';
      if (!isCutOff || send === SENDS) {
        return { state: await this.keep(change, file, back.value, bytes, before), refusal };
      }
    }
  }

  /**
   * Stores what a file of a change turned out to hold, so that the database agrees
   * with the server. `sent` is null when nothing of it went out, or nobody knows what.
   */
  private async keep(
    change: number,
    { id, path }: Pick<GameConfigFile, 'id' | 'path'>,
    text: Buffer | null,
    sent: Buffer | null,
    before: Before,
  ): Promise<PutFileState> {
    const state = stateOf(text, sent, before);
    if (state === 'on_server') await this.store.setLive(change, id, new Date());
    if (state === 'not_written') await this.store.forgetSent(id, change);
    if (text && state !== 'not_written') {
      const isForeign = state === 'replaced';
      const seen = { path, size: text.length, modifiedAt: NOT_LISTED, isConfig: false };
      const newText = isForeign ? text : null;
      await this.store.saveLook(await this.regimentId(), new Date(), [{ ...seen, newText }], []);
      if (isForeign) await this.recordFound([path], null);
    }
    return state;
  }

  private async closePut(
    { id, configId }: Pick<ChangeInfo, 'id' | 'configId'>,
    outcome: Outcome,
    draft: number | null,
  ): Promise<void> {
    // First, because a change that is closed is never looked at again. If the API stops
    // in between, settling does both once more.
    if (outcome === Outcome.Done && configId && draft) await this.store.clearDraft(configId, draft);
    await this.store.closeChange(id, outcome, new Date());
  }

  // ── The start config ────────────────────────────────────────────────────────

  async setStart(
    { configId, insteadOf }: SetStartConfigDto,
    user: AuthenticatedUser,
    ip: string | null,
  ): Promise<void> {
    const undertaking = { kind: Kind.Start, configId, sourceChangeId: null } as const;
    await this.asWriter(undertaking, user, async (config) => {
      const { path } = config;
      const isNews = await this.beforeSending(() => this.prepareStart(config, insteadOf));
      if (!isNews) return;

      const change = await this.store.addChange({
        regimentId: user.regimentId,
        kind: Kind.Start,
        configId,
        memberId: user.memberId,
        startFile: path,
        startFileBefore: insteadOf,
      });
      const sentAt = new Date();
      await this.store.markSent(change, null, sentAt);
      const { isOver, refusal } = await this.send(() => this.panel.setStartConfig(path));
      const back = await this.readBack(
        sentAt,
        isOver,
        () => this.panel.startConfig(),
        ({ file }) => file === path,
      );
      if (!back) return;
      const outcome = await this.closeStart(
        { id: change, startFile: path, startFileBefore: insteadOf },
        back.value,
        config,
        AuditService.actorFromUser(user, ip),
      );
      if (outcome === Outcome.Replaced) throw startChanged(back.value.file);
      if (outcome === Outcome.NotWritten) {
        const why = 'The hosting panel did not take the change.';
        throw refused(
          refusal ?? new GamePanelError('unreachable', why),
          'The server still starts with the same config as before.',
        );
      }
    });
  }

  /** Every reason not to start with this config. Answers whether there is anything to change. */
  private async prepareStart(config: GameConfigFile, insteadOf: string | null): Promise<boolean> {
    const start = await this.panel.startConfig();
    const changedTo = await this.noteStart(start);
    if (changedTo) await this.recordFound([], changedTo);
    if (start.file !== insteadOf) throw startChanged(start.file);
    if (start.file === config.path) return false;
    if (!start.editable) {
      throw new ConflictException(
        'The hosting panel does not let the dashboard change what the server starts with.',
      );
    }
    if (config.archivedAt) {
      throw new ConflictException('This config is in the archive. Take it out first.');
    }
    const shelf = await this.library.shelf(config.regimentId);
    const names = [config.path, ...(shelf.imports.get(config.id) ?? [])];
    await this.lookAt(names.map(importPath));
    const now = await this.library.shelf(config.regimentId);
    const cutOff = new Set((await this.store.cutOff(config.regimentId)).map(({ path }) => path));
    const damaged = damageOf(now, config);
    const problems = [config.path, ...(now.imports.get(config.id) ?? [])].flatMap((name) => {
      const file = now.byPath.get(importPath(name));
      if (!file || !isOnServer(file)) return [`${name} is not on the server.`];
      if (cutOff.has(file.path)) return [`${name} is incomplete on the server.`];
      const damage = damaged.get(file.path);
      return damage
        ? [
            `${name} ${DAMAGE[damage]} ` +
              'Repair it in the editor first, or go back to an earlier version.',
          ]
        : [];
    });
    if (config.path.includes(' ')) {
      problems.push(`${config.path} has a space in its name. Make a copy with another name.`);
    }
    if (problems.length > 0) throw notReady(problems);
    return true;
  }

  private async closeStart(
    change: Pick<ChangeInfo, 'id' | 'startFile' | 'startFileBefore'>,
    now: PanelStartConfig,
    config: GameConfigFile | null,
    actor: AuditActor,
  ): Promise<Outcome> {
    const { id, startFile, startFileBefore } = change;
    const outcome =
      now.file === startFile
        ? Outcome.Done
        : now.file === startFileBefore
          ? Outcome.NotWritten
          : Outcome.Replaced;
    this.startSeen = now;
    if (outcome === Outcome.Replaced) await this.recordFound([], await this.noteStart(now));
    await this.store.closeChange(id, outcome, new Date());
    await this.record('config_start', actor, config, [
      ENDING[outcome](id),
      `The server starts with ${now.file ?? 'an unknown file'}.`,
    ]);
    return outcome;
  }

  // ── Changes that nobody knows the end of ────────────────────────────────────

  /**
   * Finds out how a change ended that a crash or a silent panel left open. Answers
   * false while a request of it may still arrive: until then nothing else may be
   * written, and what the server has now proves nothing.
   */
  private async settle(): Promise<boolean> {
    const open = await this.store.openChange(await this.regimentId());
    if (!open) return true;
    if (mayStillArrive(open)) return false;

    const config = open.configId
      ? await this.store.file(await this.regimentId(), open.configId)
      : null;
    const actor = { memberId: open.memberId };
    if (open.kind === Kind.Start) {
      // It was stored, but not a byte of it went out.
      const before = { file: open.startFileBefore, editable: true };
      const now = open.sentAt ? await this.panel.startConfig() : before;
      await this.closeStart(open, now, config, actor);
      return true;
    }
    const files = await this.settlePut(open);
    const outcome = outcomeOf(files.map(({ state }) => state)) as Outcome;
    await this.closePut(open, outcome, await this.draftOf(open, files));
    if (config) await this.recordPut(config, open, outcome, files, actor);
    return true;
  }

  private async settlePut(
    open: ChangeInfo,
  ): Promise<{ fileId: string; name: string; state: PutFileState }[]> {
    const versions = await this.store.versionsOf(open.id);
    const sent = new Map(
      (await this.store.readable(versions)).map(({ fileId, bytes }) => [fileId, bytes]),
    );
    const before = await this.textsBefore(
      versions.map(({ fileId, path }) => ({ id: fileId, path })),
    );
    // Everything is read before anything is stored: a panel that goes silent halfway
    // leaves the change exactly as it was.
    const texts = new Map<string, Buffer | null>();
    for (const { path, sentAt, liveAt } of versions) {
      if (!liveAt && sentAt) texts.set(path, await this.current(path));
    }
    const files: { fileId: string; name: string; state: PutFileState }[] = [];
    for (const { fileId, path, liveAt } of versions) {
      const text = texts.get(path);
      let state: PutFileState = liveAt ? 'on_server' : 'not_written';
      if (text !== undefined) {
        const file = { id: fileId, path };
        state = await this.keep(open.id, file, text, sent.get(fileId) ?? null, before.get(fileId)!);
      }
      files.push({ fileId, name: path, state });
    }
    return files;
  }

  /** The draft that an open put was sending, if nothing of it is missing in the put. */
  private async draftOf(open: ChangeInfo, files: { fileId: string }[]): Promise<number | null> {
    if (open.sourceKind !== Kind.Draft || !open.sourceChangeId) return null;
    const sent = new Set(files.map(({ fileId }) => fileId));
    const draft = await this.store.versionsOf(open.sourceChangeId);
    return draft.every(({ fileId }) => sent.has(fileId)) ? open.sourceChangeId : null;
  }

  // ── Talking to the panel ────────────────────────────────────────────────────

  /** Reads exactly these files, or fails. */
  private async lookAt(paths: string[]): Promise<Map<string, Buffer>> {
    const { read, found, failure } = await this.look(new Set(paths));
    await this.recordFound(found, null);
    if (failure) throw failure;
    return read;
  }

  /** What a file holds now, or null when it is not there. Only the folder list can tell the latter. */
  private async current(path: string): Promise<Buffer | null> {
    try {
      return await this.panel.readConfigFile(path);
    } catch (error) {
      if (!(error instanceof GamePanelError)) throw error;
      const files = await this.panel.listConfigFiles();
      if (files.some((file) => file.path === path)) throw error;
      return null;
    }
  }

  /** Sends something. `isOver`: it is certain that nothing of it is still on its way. */
  private async send(
    request: () => Promise<void>,
  ): Promise<{ isOver: boolean; refusal: GamePanelError | null }> {
    try {
      await request();
      return { isOver: true, refusal: null };
    } catch (error) {
      if (!(error instanceof GamePanelError)) throw error;
      if (error.failure === 'unreachable') {
        this.logger.warn(describe(error));
        return { isOver: false, refusal: null };
      }
      this.noteFailure(error);
      return { isOver: true, refusal: error };
    }
  }

  /**
   * Asks until an answer can be believed: at once if it shows what was sent, and
   * otherwise only when nothing can arrive anymore. Null when nobody answers.
   */
  private async readBack<T>(
    sentAt: Date,
    isOver: boolean,
    read: () => Promise<T>,
    hasArrived: (value: T) => boolean,
  ): Promise<{ value: T } | null> {
    const certainFrom = isOver ? 0 : sentAt.getTime() + LATE_MS;
    for (let tries = 1; ; tries++) {
      const isCertain = Date.now() >= certainFrom;
      const answer = await this.tryTo(read);
      if (answer && (isCertain || hasArrived(answer.value))) return answer;
      if (!answer && isCertain && tries >= READS) return null;
      await new Promise((resolve) => setTimeout(resolve, READ_PAUSE_MS));
    }
  }

  private async tryTo<T>(read: () => Promise<T>): Promise<{ value: T } | null> {
    try {
      return { value: await read() };
    } catch (error) {
      if (!(error instanceof GamePanelError)) throw error;
      this.logger.warn(describe(error));
      return null;
    }
  }

  private async textsBefore(
    files: Pick<GameConfigFile, 'id' | 'path'>[],
  ): Promise<Map<string, Before>> {
    const live = await this.store.newestLive(files.map(({ id }) => id));
    const whole = new Map(
      (await this.store.readable(live)).map(({ fileId, bytes }) => [fileId, bytes]),
    );
    const cutOff = await this.cutOffTexts(await this.regimentId());
    return new Map(
      files.map(({ id, path }) => [
        id,
        { whole: whole.get(id) ?? null, cutOff: cutOff.get(path) ?? null },
      ]),
    );
  }

  // ── One at a time ───────────────────────────────────────────────────────────

  private inLine<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.lastInLine.then(work);
    this.lastInLine = turn.catch(() => undefined);
    return turn;
  }

  /** Waits for a look that is running, but never for another person's change. */
  private async asWriter<T>(
    undertaking: Pick<Writer, 'kind' | 'sourceChangeId'> & { configId: string },
    user: AuthenticatedUser,
    work: (config: GameConfigFile) => Promise<T>,
  ): Promise<T> {
    const { configId } = undertaking;
    if (!this.panel.configured) throw new ServiceUnavailableException(NOT_CONFIGURED);
    if (!this.canWrite) {
      throw new ForbiddenException({
        message:
          'This dashboard may only read the files on the game server. Changing them has not been switched on.',
        code: 'read_only',
      });
    }
    const config = await this.store.file(user.regimentId, configId);
    if (!config?.isConfig) throw new NotFoundException('This config does not exist.');
    const by = user.memberId
      ? await this.dataSource.getRepository(Member).findOneBy({ id: user.memberId })
      : null;

    // No `await` between these checks and taking the place, or two people could take it.
    this.assertNobodyWrites();
    if (this.startsUnderWay > 0) throw serverChanging('The server is about to start again.');
    this.writer = { ...undertaking, title: titleOf(config), by: by?.inGameName ?? null };
    try {
      return await this.inLine(async () => {
        await this.beingStored;
        return work((await this.store.file(user.regimentId, configId))!);
      });
    } finally {
      this.writer = null;
      this.status = null;
    }
  }

  private assertNobodyWrites(): void {
    if (!this.writer) return;
    const { kind, title, by } = this.writer;
    const what =
      kind === Kind.Put ? `putting ${title} on the server` : `switching the server to ${title}`;
    throw busy(`${withOneEnd(`${by ?? 'Somebody'} is ${what}.`)} Try again in a moment.`);
  }

  /**
   * Stores that a config goes to the archive, unless the server starts with it or is about to.
   * `store` does it, so that a new name can come along.
   */
  async archive({ id, path }: GameConfigFile, store: () => Promise<void>): Promise<void> {
    const last = await this.start();
    await this.unlessUnderWay(
      ({ kind, configId }) => kind === Kind.Start && configId === id,
      (who) => `${who} is switching the server to this config, so it can't be archived.`,
      () => {
        if ((this.startSeen ?? last).file === path) {
          const why = "The server starts with this config, so it can't be archived.";
          throw new ConflictException(why);
        }
        return store();
      },
    );
  }

  /** Closes a draft, unless it is on its way to the server. False when it is not the open one. */
  deleteDraft(configId: string, change: number): Promise<boolean> {
    return this.unlessUnderWay(
      ({ kind, sourceChangeId }) => kind === Kind.Put && sourceChangeId === change,
      (who) => `${who} is putting this draft on the server, so it can't be deleted.`,
      () => this.store.clearDraft(configId, change),
    );
  }

  /**
   * Stores something that a put or a switch goes by, unless that one is under way. Whoever
   * starts one after that waits until it is stored. So of two people who press their buttons
   * at the same moment, only one hears that it worked.
   */
  private async unlessUnderWay<T>(
    isMeant: (undertaking: Undertaking) => boolean,
    refusal: (who: string) => string,
    store: () => Promise<T>,
  ): Promise<T> {
    const open = await this.store.openChange(await this.regimentId());
    // No `await` between these checks and the first step of storing it.
    if (this.writer && isMeant(this.writer)) throw busy(refusal(this.writer.by ?? 'Somebody'));
    if (open && isMeant(open)) throw busy(UNSETTLED);
    const stored = store();
    this.beingStored = Promise.allSettled([this.beingStored, stored]).then(() => undefined);
    return stored;
  }

  /** The part of a change in which every failure means that nothing was sent. */
  private async beforeSending<T>(work: () => Promise<T>): Promise<T> {
    try {
      if (!(await this.settle())) {
        throw new ServiceUnavailableException(`${UNSETTLED} Nothing was sent.`);
      }
      return await work();
    } catch (error) {
      if (!(error instanceof GamePanelError)) throw error;
      this.noteFailure(error);
      throw toHttpException(error);
    }
  }

  // ── What everybody sees who can start the server ────────────────────────────

  /** `startedAt` is null when the server is off or nobody can tell. Null: no look has ended yet. */
  statusPart(startedAt: Date | null): Promise<GameServerConfigDto | null> {
    // The page asks for this once a second, and it takes several queries.
    if (!this.status || Date.now() >= this.status.until) {
      const part = this.loadStatusPart(startedAt).then(
        (loaded) => {
          this.statusFails = false;
          return loaded;
        },
        (error: Error) => {
          // The power buttons are on the same page and must not depend on this.
          if (!this.statusFails) this.logger.error(`No config status: ${error.message}`);
          this.statusFails = true;
          return null;
        },
      );
      this.status = { until: Date.now() + STATUS_TTL_MS, part };
    }
    return this.status.part;
  }

  private async loadStatusPart(startedAt: Date | null): Promise<GameServerConfigDto | null> {
    if (this.isFirstLook) return null;
    const regimentId = await this.regimentId();
    const shelf = await this.library.shelf(regimentId);
    if (!shelf.files.some(({ seenAt }) => seenAt)) return null;
    const { file: starts } = await this.start();
    const config = starts === null ? undefined : shelf.byPath.get(starts);
    const imports = config ? (shelf.imports.get(config.id) ?? []).map(importPath) : [];
    const paths = starts === null ? [] : [...new Set([starts, ...imports])];
    const files = paths.flatMap((path) => shelf.byPath.get(path) ?? []);
    const isThere = (path: string) => files.some((file) => file.path === path && isOnServer(file));

    const open = await this.store.openChange(regimentId);
    const cutOff = await this.store.cutOff(regimentId);
    const isRead = ({ path }: VersionInfo) => !config || paths.includes(path);
    const incomplete = [
      ...cutOff.filter(isRead).map(({ path }) => path),
      ...(config ? damageOf(shelf, config).keys() : []),
    ];
    return {
      starts,
      startsTitle: config ? titleOf(config) : null,
      waiting:
        config && startedAt && !open
          ? await this.waitingFor(startedAt, config, files, shelf.live)
          : 'unknown',
      incomplete: [...new Set(incomplete)],
      missing: paths.filter((path) => !isThere(path)),
      inPart: await this.arrivedInPart(shelf, files, open),
      revision: await this.revision(),
    };
  }

  /**
   * What arrived of the newest version of these files, when not all of it did. A put through
   * another config can fail in a file that this one doesn't read, so only these files count.
   */
  private async arrivedInPart(
    shelf: ConfigShelf,
    files: GameConfigFile[],
    open: ChangeInfo | null,
  ): Promise<string[]> {
    const ids = files.map(({ id }) => id);
    const live = this.library.liveVersions(shelf, ids);
    const newest = Math.max(0, ...live.map(({ changeId }) => changeId));
    // The rest of it can still be on its way.
    if (newest === open?.id) return [];
    const sent = (await this.store.versionsOf(newest)).filter(({ fileId }) => ids.includes(fileId));
    const arrived = sent.filter(({ liveAt }) => liveAt !== null);
    return arrived.length < sent.length ? arrived.map(({ path }) => path) : [];
  }

  /** What the next start reads that this one did not. */
  private async waitingFor(
    startedAt: Date,
    config: GameConfigFile,
    files: GameConfigFile[],
    live: ReadonlyMap<string, VersionInfo>,
  ): Promise<StartWaiting> {
    // The oldest switch since then tells what the server did start with. One that turned up
    // on the hosting panel can be from before the start or from after it.
    const first = await this.store.firstStartAfter(config.regimentId, startedAt);
    const startedWith = first && [
      first.startFileBefore,
      ...(first.configId ? [] : [first.startFile]),
    ];
    if (startedWith && !startedWith.includes(config.path)) return 'config';

    const news = files
      .flatMap(({ id }) => live.get(id) ?? [])
      .filter(({ liveAt }) => isAfter(liveAt, startedAt));
    const texts = await this.store.sentOrFound(news.map(({ fileId }) => fileId));
    const isWaiting = news.some(({ fileId, fingerprint }) => {
      const own = texts.filter((text) => text.fileId === fileId);
      const scriptMs = fileId === config.id ? START_SCRIPT_MS : 0;
      return fingerprint !== heldAtStart(own, startedAt, scriptMs);
    });
    if (isWaiting) return 'files';
    return first && !first.configId ? 'unknown' : 'nothing';
  }

  // ── The audit log ───────────────────────────────────────────────────────────

  private async record(
    action: string,
    actor: AuditActor | undefined,
    config: Pick<GameConfigFile, 'id' | 'path'> | null,
    sentences: string[],
  ): Promise<void> {
    return this.audit.record({
      regimentId: await this.regimentId(),
      action: `game_server.${action}`,
      actor,
      ...auditedConfig(config, sentences),
    });
  }

  private recordPut(
    config: GameConfigFile,
    { id, sourceKind }: Pick<ChangeInfo, 'id' | 'sourceKind'>,
    outcome: Outcome,
    files: { name: string; state: PutFileState; lines?: number }[],
    actor: AuditActor,
  ): Promise<void> {
    const action = sourceKind === Kind.Draft ? 'config_put' : 'config_went_back';
    const isPartial =
      outcome === Outcome.NotWritten && files.some(({ state }) => state === 'on_server');
    return this.record(action, actor, config, [
      isPartial ? `Change ${id} arrived only in part.` : ENDING[outcome](id),
      ...files.map(({ name, state, lines }) => {
        const count = lines === undefined ? '' : `, ${lines} ${lines === 1 ? 'line' : 'lines'}`;
        return `${name}: ${FILE_STATE[state]}${count}.`;
      }),
    ]);
  }

  /** Without an actor: whoever looked is not whoever changed it. */
  private async recordFound(paths: string[], startFile: string | null): Promise<void> {
    if (paths.length === 0 && !startFile) return;
    await this.record('config_found', undefined, null, [
      ...(paths.length ? [`New on the server: ${paths.join(', ')}.`] : []),
      ...(startFile ? [`The server now starts with ${startFile}.`] : []),
    ]);
  }

  private noteFailure(error: GamePanelError): void {
    this.lastProblem = error.message;
    this.logger.warn(describe(error));
  }

  /**
   * Whose game server it is. There is one regiment in v1. Should there ever be more, it stays
   * with the first one, or the next start of the API could hand its passwords to another.
   */
  async regimentId(): Promise<string> {
    if (!this.regiment) {
      const { id } = await this.dataSource
        .getRepository(Regiment)
        .findOneOrFail({ where: {}, select: { id: true }, order: { createdAt: 'ASC' } });
      this.regiment = id;
    }
    return this.regiment;
  }
}

const UNSETTLED =
  'It is not known yet how the last change on the server ended. Try again in a minute.';

/** Why the server can't start with a file, after its name. */
const DAMAGE: Record<Damage, string> = {
  empty: 'is empty on the server.',
  no_round: 'has no round on the server, so there would be nothing to play.',
  half_round: 'has a round without a start or an end on the server.',
};

const ENDING: Record<Outcome, (change: number) => string> = {
  [Outcome.Done]: (change) => `Change ${change} is on the server.`,
  [Outcome.NotWritten]: (change) => `Change ${change} did not arrive.`,
  [Outcome.CutOff]: (change) => `Change ${change} arrived incomplete.`,
  [Outcome.Replaced]: (change) =>
    `Change ${change} was stopped, because somebody else changed the same thing on the server.`,
};

const FILE_STATE: Record<PutFileState, string> = {
  on_server: 'on the server',
  not_written: 'not written',
  cut_off: 'incomplete',
  replaced: 'changed by somebody else',
  unknown: 'not known yet',
};

/** Whether the folder list proves that a file still has the text we know. */
function isUnchanged(row: GameConfigFile | undefined, size: number, modifiedAt: Date): boolean {
  return (
    row?.serverSize === size &&
    row.serverModifiedAt?.getTime() === modifiedAt.getTime() &&
    row.seenAt !== null &&
    row.seenAt.getTime() - modifiedAt.getTime() > RECENT_MS
  );
}

function isSame(a: Buffer | null, b: Buffer | null): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}

/** A write empties the file first, so an interrupted one leaves nothing or the first part. */
function isBeginningOf(text: Buffer, full: Buffer | null): boolean {
  return full !== null && text.length < full.length && full.subarray(0, text.length).equals(text);
}

/** What became of a file, told by what it holds. The order matters. */
function stateOf(
  text: Buffer | null,
  sent: Buffer | null,
  { whole, cutOff }: Before,
): PutFileState {
  if (text === null) return 'not_written';
  if (isSame(text, sent)) return 'on_server';
  // Before "cut off": the complete old text can also be how the new one begins.
  if (isSame(text, whole)) return 'not_written';
  if (isBeginningOf(text, sent)) return 'cut_off';
  return isBeginningOf(text, cutOff) ? 'not_written' : 'replaced';
}

function outcomeOf(states: PutFileState[]): Outcome | 'unknown' {
  if (states.includes('unknown')) return 'unknown';
  if (states.includes('cut_off')) return Outcome.CutOff;
  if (states.includes('replaced')) return Outcome.Replaced;
  return states.includes('not_written') ? Outcome.NotWritten : Outcome.Done;
}

function isAfter(time: Date | null | undefined, other: Date): boolean {
  return !!time && time > other;
}

/**
 * Since when the server has a text that a look found. The host knows when the file was changed,
 * but it says so of an old file as well that somebody uploaded a moment ago, and its clock can be
 * ahead of ours.
 */
function changedBetween(seenBefore: Date | null, seenNow: Date, changedAt: Date): Date {
  const since = Math.max(changedAt.getTime(), seenBefore?.getTime() ?? 0);
  return new Date(Math.min(since, seenNow.getTime()));
}

/**
 * The fingerprint of the text a file had when the server started, or that the start script made
 * of it in the time `scriptMs`. Told by everything that was sent to the file or found in it,
 * newest first. Null when that is not certain.
 */
function heldAtStart(newestFirst: VersionInfo[], startedAt: Date, scriptMs: number): string | null {
  const index = newestFirst.findIndex(({ sentAt, liveAt }, i) => {
    // Nothing can be sent before the script is done, so what was found after that is not its work.
    const older = newestFirst.slice(i + 1);
    const canBeScript = !sentAt && !older.some((text) => isAfter(text.sentAt, startedAt));
    const until = new Date(startedAt.getTime() + (canBeScript ? scriptMs : 0));
    return liveAt !== null && liveAt <= until;
  });
  const before = newestFirst[index];
  const next = newestFirst[index - 1];
  if (index === 0) return before.fingerprint;
  // Before a text that somebody else put there, there can be another one that nobody here saw.
  // And the same text is only sent again when the file was gone.
  const wasThere = isAfter(next?.sentAt, startedAt) && next.fingerprint !== before.fingerprint;
  return wasThere ? before.fingerprint : null;
}

/** Counted from when it was sent and not from when this API started, which may be later. */
function mayStillArrive({ sentAt }: Pick<ChangeInfo, 'sentAt'>): boolean {
  return sentAt !== null && Date.now() < sentAt.getTime() + LATE_MS;
}

/** While the server starts it reads its files, and a half-replaced set would stay with it. */
function assertAtRest(snapshot: PanelSnapshot): void {
  const { details, reading } = snapshot;
  if (!acceptsCommands(snapshot)) {
    throw serverChanging(`The server is ${CONDITION_PHRASE[details.condition]}.`);
  }
  if (!reading) throw serverChanging("The server's state is not known yet.");
  if (reading.state === GameServerState.Stopping) throw serverChanging('The server is stopping.');
  if (reading.state === GameServerState.Starting) {
    throw serverChanging('The server is starting. If it does not come up, stop it first.');
  }
}

/** The panel's own words, and what they mean for the server. */
function refused({ failure, message }: GamePanelError, result: string): HttpException {
  return toHttpException(new GamePanelError(failure, `${message} ${result}`));
}

function busy(message: string): HttpException {
  return new ConflictException({ message, code: 'busy' });
}

function serverChanging(why: string): HttpException {
  return new ConflictException({
    message: `${why} Nothing was sent. Try again in a moment.`,
    code: 'server_changing',
  });
}

function startChanged(file: string | null): HttpException {
  return new ConflictException({
    message: file
      ? `Somebody changed it in the meantime. The server starts with ${file} now.`
      : 'The hosting panel does not show what the server starts with anymore.',
    code: 'start_changed',
    details: { file },
  });
}

function notReady(problems: string[]): HttpException {
  return new UnprocessableEntityException({
    message: `Nothing was sent. ${problems.join(' ')}`,
    code: 'not_ready',
    details: { problems },
  });
}

function listOf(names: string[]): string {
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
