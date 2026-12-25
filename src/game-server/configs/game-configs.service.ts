import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/types/authenticated-user.interface';
import {
  GameConfigChangeKind as Kind,
  GameConfigChangeOutcome as Outcome,
} from '../../common/enums';
import { GameConfigFile } from '../entities/game-config-file.entity';
import { auditedConfig } from './config-audit';
import {
  ConfigLibraryService,
  ConfigPart,
  ConfigShelf,
  damageOf,
  isOnServer,
  textOf,
  titleOf,
  TodaysTexts,
} from './config-library.service';
import { ConfigLiveService } from './config-live.service';
import { ChangeInfo, ConfigStoreService, HistoryEntry, VersionInfo } from './config-store.service';
import {
  changedLines,
  decodeText,
  encodeText,
  fillSecrets,
  FormerPasswords,
  hasNul,
  hideSecrets,
  importPath,
  importsOf,
  marksIn,
  marksOfTyped,
  misplacedMarks,
  secretLineCount,
  SECRET_SETTINGS,
  settleMarks,
  takesBack,
  valuesByMark,
  withTodaysMarks,
} from './config-text';
import { ConfigDetailDto, ConfigFileTextDto, ConfigRefDto } from './dto/config-detail.dto';
import {
  CreateConfigDto,
  CreatedConfigDto,
  DraftFileDto,
  SaveDraftDto,
  SavedDraftDto,
  UpdateConfigDto,
} from './dto/config-edit.dto';
import { ConfigChangeDto, ConfigHistoryDto, ConfigHistoryQueryDto } from './dto/config-history.dto';
import { ConfigHealth, ConfigListDto, ConfigSummaryDto } from './dto/config-list.dto';
import { PreviewPutDto, PutConfigDto, PutPlanDto, PutResultDto } from './dto/config-put.dto';
import {
  DownloadConfigFileDto,
  DownloadedConfigFileDto,
  RevealedSecretDto,
} from './dto/config-secrets.dto';
import { SetStartConfigDto } from './dto/config-start.dto';

/**
 * Equal passwords get equal marks, so every such line is a guess whose answer comes
 * back with the page. A real config has fewer than ten.
 */
const MOST_SECRET_LINES = 200;

/** How many changes to look through at once for a mark that an older version had. */
const CHANGES_AT_ONCE = 100;

/**
 * The game server's configs as staff see and edit them. Everything in here works
 * from the database, so drafts can be written while the hosting panel is silent;
 * what touches the server is handed to {@link ConfigLiveService}.
 *
 * ⚠️ Texts leave this service with marks in place of their passwords. The two ways
 * to get a real one are `reveal` and `download`, and both are audited.
 */
@Injectable()
export class GameConfigsService {
  constructor(
    private readonly store: ConfigStoreService,
    private readonly library: ConfigLibraryService,
    private readonly live: ConfigLiveService,
    private readonly audit: AuditService,
  ) {}

  async list({ regimentId }: AuthenticatedUser): Promise<ConfigListDto> {
    // Before the rest: then a change in between leads to one more reading, and never to a list
    // that stays old.
    const revision = await this.live.revision();
    const [shelf, start, busy] = await Promise.all([
      this.library.shelf(regimentId),
      this.live.start(),
      this.live.running(),
    ]);
    const startConfig = shelf.files.find(({ isConfig, path }) => isConfig && path === start.file);
    const configs = await this.summaries(
      shelf,
      shelf.files.filter(({ isConfig }) => isConfig),
    );
    const rank = ({ id }: ConfigSummaryDto) => (id === startConfig?.id ? 0 : 1);
    return {
      configs: configs.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, 'en')),
      start: {
        file: start.file,
        configId: startConfig?.id ?? null,
        editable: start.editable,
      },
      canWrite: this.live.canWrite,
      seenAt: this.live.seenAt()?.toISOString() ?? null,
      serverProblem: this.live.problem(),
      busy,
      revision,
    };
  }

  async check(user: AuthenticatedUser): Promise<ConfigListDto> {
    await this.live.check();
    return this.list(user);
  }

  async create(
    user: AuthenticatedUser,
    { title, file, copyOf }: CreateConfigDto,
    ip: string | null,
  ): Promise<CreatedConfigDto> {
    const memberId = requireMember(user);
    const { regimentId } = user;
    const { shelf, config: original } = await this.find(regimentId, copyOf);
    // Not somebody's unfinished draft, unless there is nothing else yet.
    const parts = isOnServer(original)
      ? await this.library.liveParts(shelf, original)
      : await this.currentParts(shelf, original);
    const text = parts[0].version && decodeText(parts[0].version.bytes);
    if (text === null) {
      throw new ConflictException(
        `${original.path} can't be copied, because the dashboard has no text of it that it can read.`,
      );
    }
    // With marks: the copy uses the passwords of the day it goes on the server. A draft
    // has its marks already, and what somebody typed into it is known nowhere else.
    const [marked] = isOnServer(original)
      ? hideSecrets(
          [text, ...textsOf(parts.slice(1))],
          this.store.markOf,
          await this.library.formerPasswords(regimentId),
        )
      : [text];
    const made = await this.store.createConfig({
      regimentId,
      path: file,
      title,
      memberId,
      copiedFromId: shelf.live.has(original.id) ? original.id : original.copiedFromId,
      text: encodeText(marked),
    });
    if (!made) throw new ConflictException(`There is already a ${file}.`);

    await this.record(user, ip, 'config_created', { id: made.id, path: file }, [
      `Copied from ${original.path} as draft ${made.change}.`,
    ]);
    return { id: made.id };
  }

  async update(
    user: AuthenticatedUser,
    id: string,
    { title, archived, works }: UpdateConfigDto,
    ip: string | null,
  ): Promise<ConfigSummaryDto> {
    const { shelf, config } = await this.find(user.regimentId, id);
    if (works) await this.assertWasOnServer(shelf, config, works);

    const archiving = archived !== undefined && archived !== (config.archivedAt !== null);
    const values = {
      ...(title !== undefined && { title }),
      ...(archiving && { archivedAt: archived ? new Date() : null }),
      ...(works !== undefined && { worksChangeId: works }),
    };
    const store = async () => {
      if (Object.keys(values).length > 0) await this.store.updateFile(id, values);
    };
    await (archived ? this.live.archive(config, store) : store());
    if (title !== undefined && title !== titleOf(config)) {
      await this.record(user, ip, 'config_renamed', config, [
        `Renamed from "${titleOf(config)}" to "${title}".`,
      ]);
    }
    const marked = config.worksChangeId;
    if (works !== undefined && works !== marked) {
      await this.record(user, ip, 'config_marked', config, [
        ...(marked ? [`Change ${marked} is no longer marked as working.`] : []),
        ...(works ? [`Change ${works} is marked as working.`] : []),
      ]);
    }
    if (archiving) {
      await this.record(user, ip, 'config_archived', config, [
        archived ? 'Moved to the archive.' : 'Taken back out of the archive.',
      ]);
    }
    return this.summary(user.regimentId, id);
  }

  async detail(
    { regimentId }: AuthenticatedUser,
    id: string,
    change?: number,
  ): Promise<ConfigDetailDto> {
    const { shelf, config } = await this.find(regimentId, id);
    const live = await this.library.liveParts(shelf, config);
    const shownChange = change ?? config.draftChangeId;
    const info = shownChange ? await this.changeOf(regimentId, config, shownChange) : null;
    const shown = info ? await this.partsAfter(shelf, config, info) : live;
    const newest = info ?? (await this.newestLiveChange(shelf, config));

    // In one call: a password that stands in one of these texts is hidden in all.
    const present = [...shown, ...live].filter(({ version }) => version !== null);
    const former = await this.library.formerPasswords(regimentId);
    const texts = textsOf(present);
    const hide = (each: string[]) => hideSecrets(each, this.store.markOf, former);
    const hidden = hide(texts);
    // What somebody typed into a draft has no mark yet. A put brings it, so it stays.
    const kept = info?.kind === Kind.Draft ? texts : hidden;
    const typed = present.flatMap(({ version }, index) =>
      info?.kind === Kind.Draft && version!.changeId === info.id
        ? marksOfTyped(texts[index], hidden[index])
        : [],
    );
    const today = hide(
      withTodaysMarks({
        texts: present.map(({ name }, index) => ({ name, text: kept[index] })),
        ...(await this.library.todaysTexts(shelf, config, fileIdsOf(shown))),
        former,
        markFor: this.store.markOf,
      }),
    );
    const withMarks = (part: ConfigPart): ConfigFileTextDto => {
      const { name, file, version } = part;
      const readable = !version || decodeText(version.bytes) !== null;
      const index = present.indexOf(part);
      return {
        name,
        version: (file && this.library.liveVersions(shelf, [file.id])[0]?.id) ?? null,
        change: version?.changeId ?? null,
        base: version?.base?.changeId ?? null,
        content: version && readable ? hidden[index] : null,
        today: version && readable && today[index] !== hidden[index] ? today[index] : null,
        missing: !version,
        readable,
      };
    };
    const [summary] = await this.summaries(shelf, [config]);
    return {
      config: summary,
      shows: !info ? 'live' : info.kind === Kind.Draft ? 'draft' : 'earlier',
      change: newest?.id ?? null,
      at: newest?.createdAt.toISOString() ?? null,
      by: newest?.by ?? null,
      files: shown.map(withMarks),
      live: live[0].version ? live.map(withMarks) : [],
      readBy: Object.fromEntries(
        [...shown.slice(1), ...live.slice(1)].map(({ name }) => [
          name,
          this.library.readersOf(shelf, importPath(name), config).map(toRef),
        ]),
      ),
      typed: [...new Set(typed)],
      outdated:
        info?.kind === Kind.Draft && (await this.isOutdated(shelf, config, info, shown, former)),
    };
  }

  async saveDraft(
    user: AuthenticatedUser,
    id: string,
    dto: SaveDraftDto,
    ip: string | null,
  ): Promise<SavedDraftDto> {
    const memberId = requireMember(user);
    const { regimentId } = user;
    const { shelf, config } = await this.find(regimentId, id);
    const binary = dto.files.find(({ content }) => hasNul(content));
    if (binary) throw new BadRequestException(`${binary.name} isn't a plain text file.`);
    const secretLines = dto.files.map(({ content }) => secretLineCount(content));
    if (secretLines.reduce((sum, count) => sum + count, 0) > MOST_SECRET_LINES) {
      throw new BadRequestException(
        `A draft can have at most ${MOST_SECRET_LINES} lines with a password or webhook.`,
      );
    }
    const { basedOn, startedFrom, replace: replaced = basedOn } = dto;
    if (config.draftChangeId !== replaced) {
      throw newerDraft(await this.openDraft(regimentId, config));
    }

    const fromByPath = new Map(dto.files.map(({ name, from }) => [importPath(name), from]));
    const named = await this.changesOf(
      regimentId,
      config,
      [basedOn, startedFrom, replaced, ...fromByPath.values()].flatMap((change) => change ?? []),
    );
    const namedDrafts = named.filter(({ kind }) => kind === Kind.Draft);
    if (basedOn && !namedDrafts.some((draft) => draft.id === basedOn)) {
      throw new NotFoundException('This draft does not exist.');
    }
    const drafts = (
      await Promise.all(namedDrafts.map((draft) => this.store.versionsOf(draft.id)))
    ).flat();
    // A draft that can't be read anymore must not keep anybody from saving a new one.
    const readable = await this.store.readable(drafts);
    const draftTexts = readable.map(textOf);
    const { parts, sent } = await this.sentParts(shelf, config, dto.files, draftTexts);
    const today = await this.library.todaysTexts(shelf, config, fileIdsOf(parts));
    const former = await this.library.formerPasswords(regimentId);
    const texts = await this.settle(config, parts, sent, draftTexts, today, former);

    // A shared file that nobody touched stays out of the draft. A copy of it would
    // undo what another config changes in it before this draft goes on the server.
    const { texts: filled } = fillSecrets({
      texts: parts.map(({ file }, index) => ({ name: file.path, text: texts[index] })),
      ...today,
      origins: draftTexts,
      former,
      markFor: this.store.markOf,
    });
    // The page shows a password that was replaced since as the new one, which is no change.
    const asOfToday = ({ path }: GameConfigFile, text: string) =>
      withTodaysMarks({
        texts: [{ name: path, text }],
        ...today,
        former,
        markFor: this.store.markOf,
      })[0];
    const saved = parts.map(({ file, version }, index) => {
      const text = texts[index];
      const linesToPut = changedLines(version ? textOf(version) : '', filled[index]);
      const isStored = index === 0 || !version || linesToPut > 0;
      // The audit log tells what this officer changed, and not everybody before them.
      const before = readable.find((v) => v.changeId === replaced && v.fileId === file.id);
      const lines = before
        ? changedLines(asOfToday(file, textOf(before)), asOfToday(file, text))
        : linesToPut;
      return { file, text, isStored, lines };
    });

    const result = await this.store.saveDraft({
      regimentId,
      configId: id,
      memberId,
      replaces: replaced,
      sourceChangeId:
        basedOn ?? startedFrom ?? (await this.newestLiveChange(shelf, config))?.id ?? null,
      texts: await Promise.all(
        saved
          .filter(({ isStored }) => isStored)
          .map(async ({ file, text }) => ({
            fileId: file.id,
            bytes: encodeText(text),
            baseVersionId: await this.baseOf(file.id, fromByPath.get(file.path) ?? null, drafts),
          })),
      ),
    });
    if (!result.saved) throw newerDraft(result.newer);

    // Who types words until one of them is hidden has found a password, as with the button for it.
    const typed = [...valuesByMark(sent, this.store.markOf, former).values()];
    const isElsewhere = typed.some(
      ({ value, setting }) => setting === null && former.onServer.has(value),
    );
    const { id: change, createdAt, by } = result.change;
    await this.record(user, ip, 'config_draft_saved', config, [
      `Draft ${change}.`,
      ...saved
        .filter(({ lines }, index) => index === 0 || lines > 0)
        .map(({ file, lines }) => `${file.path}: ${countOf(lines, 'line')} changed.`),
      ...(isElsewhere ? ['A known password was typed outside of its setting.'] : []),
    ]);
    return { change, savedAt: createdAt.toISOString(), savedBy: by ?? '' };
  }

  async deleteDraft(
    user: AuthenticatedUser,
    id: string,
    change: number,
    ip: string | null,
  ): Promise<void> {
    const { config } = await this.find(user.regimentId, id);
    if (!(await this.live.deleteDraft(id, change))) {
      const { config: now } = await this.find(user.regimentId, id);
      throw newerDraft(await this.openDraft(user.regimentId, now));
    }
    await this.record(user, ip, 'config_draft_deleted', config, [`Draft ${change}.`]);
  }

  async preview(
    { regimentId }: AuthenticatedUser,
    id: string,
    dto: PreviewPutDto,
  ): Promise<PutPlanDto> {
    const { config } = await this.find(regimentId, id);
    await this.changeOf(regimentId, config, dto.change);
    return this.live.plan(id, dto);
  }

  async put(
    user: AuthenticatedUser,
    id: string,
    dto: PutConfigDto,
    ip: string | null,
  ): Promise<PutResultDto> {
    const { config } = await this.find(user.regimentId, id);
    await this.changeOf(user.regimentId, config, dto.change);
    return this.live.put(id, dto, user, ip);
  }

  async setStart(
    user: AuthenticatedUser,
    dto: SetStartConfigDto,
    ip: string | null,
  ): Promise<ConfigListDto> {
    await this.find(user.regimentId, dto.configId);
    await this.live.setStart(dto, user, ip);
    return this.list(user);
  }

  async history(
    { regimentId }: AuthenticatedUser,
    id: string,
    page: ConfigHistoryQueryDto,
  ): Promise<ConfigHistoryDto> {
    const { shelf, config } = await this.find(regimentId, id);
    // Of both: a draft may read other files than the server does.
    const parts = [
      ...(await this.currentParts(shelf, config)),
      ...(await this.library.liveParts(shelf, config)),
    ];
    const fileIds = fileIdsOf(parts);
    const { changes, more } = await this.store.history(config, fileIds, page);
    const [{ health }] = await this.summaries(shelf, [config]);
    const newest = await this.newestLiveChange(shelf, config);
    const liveChange = isCertain(health) ? newest?.id : undefined;
    return {
      changes: changes.map((change) => ({
        ...this.toChangeDto(shelf, config, fileIds, change),
        isLive: change.id === liveChange,
      })),
      more,
    };
  }

  async reveal(
    user: AuthenticatedUser,
    id: string,
    mark: string,
    ip: string | null,
  ): Promise<RevealedSecretDto> {
    const { regimentId } = user;
    const { shelf, config } = await this.find(regimentId, id);
    const parts = [
      ...(await this.currentParts(shelf, config)),
      ...(await this.library.liveParts(shelf, config)),
    ];
    const former = await this.library.formerPasswords(regimentId);
    const present = parts.flatMap(({ version }) => version ?? []);
    const own = valuesByMark(present.map(textOf), this.store.markOf, former).get(mark);
    const found = own
      ? { value: own, path: present[own.text].path }
      : await this.store.resolveMark(regimentId, mark, fileIdsOf(parts), (text) =>
          valuesByMark([text], this.store.markOf, former),
        );
    if (!found) throw new NotFoundException("This password can't be found anymore.");

    // With the file: it can be one of another config, whose password it is then.
    const { value, setting } = found.value;
    await this.record(user, ip, 'config_revealed', config, [
      setting
        ? `Setting: ${setting}, in ${found.path}.`
        : `A password that stands in another line of ${found.path}.`,
    ]);
    return { value };
  }

  async download(
    user: AuthenticatedUser,
    id: string,
    { change, file }: DownloadConfigFileDto,
    ip: string | null,
  ): Promise<DownloadedConfigFileDto> {
    const { shelf, config } = await this.find(user.regimentId, id);
    const info = await this.changeOf(user.regimentId, config, change);
    const parts = await this.partsAfter(shelf, config, info);
    const index = parts.findIndex(({ name }) => name === file);
    const version = parts[index]?.version;
    if (!version) throw new NotFoundException(`${config.path} had no such file at that time.`);

    let { bytes } = version;
    if (version.changeId === change && info.kind === Kind.Draft) {
      const former = await this.library.formerPasswords(user.regimentId);
      const { texts, isComplete } = await this.filledDraft(shelf, config, parts, former);
      if (!isComplete) {
        throw new ConflictException(
          "A hidden password in this draft can't be found anymore, so it can't be downloaded.",
        );
      }
      bytes = encodeText(texts.get(version.fileId)!);
    }
    await this.record(user, ip, 'config_downloaded', config, [
      `${version.path} as of change ${change}.`,
    ]);
    return { name: version.path.split('/').at(-1)!, base64: bytes.toString('base64') };
  }

  // ── What is shown ───────────────────────────────────────────────────────────

  private async find(
    regimentId: string,
    id: string,
  ): Promise<{ shelf: ConfigShelf; config: GameConfigFile }> {
    const shelf = await this.library.shelf(regimentId);
    const config = shelf.files.find((file) => file.id === id && file.isConfig);
    if (!config) throw new NotFoundException('This config does not exist.');
    return { shelf, config };
  }

  private async summary(regimentId: string, id: string): Promise<ConfigSummaryDto> {
    const { shelf, config } = await this.find(regimentId, id);
    return (await this.summaries(shelf, [config]))[0];
  }

  private async summaries(
    shelf: ConfigShelf,
    configs: GameConfigFile[],
  ): Promise<ConfigSummaryDto[]> {
    if (configs.length === 0) return [];
    const { regimentId } = configs[0];
    const newestLive = new Map(configs.map((config) => [config.id, newestLiveId(shelf, config)]));
    const wanted = configs.flatMap(({ id, draftChangeId, worksChangeId }) => [
      newestLive.get(id) ?? null,
      draftChangeId,
      worksChangeId,
    ]);
    const [changes, cutOff, open, replacedIds] = await Promise.all([
      this.store.changes(
        regimentId,
        [...new Set(wanted)].filter((change) => change !== null),
      ),
      this.store.cutOff(regimentId),
      this.store.openChange(regimentId),
      this.store.replaced([...shelf.live.keys()]),
    ]);
    const unsettled = open ? await this.store.versionsOf(open.id) : [];
    const changeById = new Map(changes.map((change) => [change.id, change]));
    const cutOffIds = new Set(cutOff.map(({ fileId }) => fileId));
    const unsettledIds = new Set(unsettled.map(({ fileId }) => fileId));

    const summaryOf = async (config: GameConfigFile): Promise<ConfigSummaryDto> => {
      const live = changeById.get(newestLive.get(config.id) ?? 0);
      const draft = changeById.get(config.draftChangeId ?? 0);
      const works = changeById.get(config.worksChangeId ?? 0);
      const fileIds = [config.id, ...importedFiles(shelf, config).map(({ id }) => id)];
      const missingFiles = isOnServer(config) ? missingImports(shelf, config) : [];
      const health = (): ConfigHealth => {
        const isIn = (ids: ReadonlySet<string>) => fileIds.some((id) => ids.has(id));
        if (!isOnServer(config) || isIn(unsettledIds)) return 'unknown';
        if (isIn(cutOffIds)) return 'cut_off';
        if (!shelf.imports.has(config.id)) return 'unknown';
        if (damageOf(shelf, config).size > 0) return 'broken';
        return missingFiles.length > 0 ? 'missing_file' : 'ok';
      };
      return {
        id: config.id,
        title: titleOf(config),
        file: config.path,
        archived: config.archivedAt !== null,
        onServer: isOnServer(config),
        health: health(),
        missingFiles,
        changedAt: live?.createdAt.toISOString() ?? null,
        changedBy: live?.by ?? null,
        changedOutside: live?.kind === Kind.Found,
        firstSeen: live?.kind === Kind.Found && !fileIds.some((id) => replacedIds.has(id)),
        draft: draft
          ? { change: draft.id, savedAt: draft.createdAt.toISOString(), savedBy: draft.by }
          : null,
        works: works
          ? {
              change: works.id,
              at: works.createdAt.toISOString(),
              isLive: isCertain(health()) && (await this.isSameAsAfter(shelf, config, works)),
            }
          : null,
      };
    };
    return Promise.all(configs.map(summaryOf));
  }

  /** Whether each file of a config has the same text on the server now as after this change. */
  private async isSameAsAfter(
    shelf: ConfigShelf,
    config: GameConfigFile,
    change: ChangeInfo,
  ): Promise<boolean> {
    const files = [config, ...importedFiles(shelf, config)];
    const fileIds = files.map(({ id }) => id);
    const versions = await this.store.stateAfter(change, fileIds);
    const then = new Map(versions.map(({ fileId, fingerprint }) => [fileId, fingerprint]));
    return files.every(
      (file) => isOnServer(file) && shelf.live.get(file.id)?.fingerprint === then.get(file.id),
    );
  }

  private toChangeDto(
    shelf: ConfigShelf,
    config: GameConfigFile,
    fileIds: string[],
    change: HistoryEntry,
  ): Omit<ConfigChangeDto, 'isLive'> {
    const { id, kind, configId, sourceChangeId, startFile } = change;
    const isPut = kind === Kind.Put;
    const isOwn = configId === config.id;
    const other = isPut && !isOwn && shelf.files.find((file) => file.id === configId);
    const files = change.files.filter(({ fileId }) => isOwn || fileIds.includes(fileId));
    const arrived = files.filter(({ liveAt }) => liveAt !== null);
    // A put of another config can fail in a file that this one doesn't read.
    const isDoneHere = isPut && !isOwn && change.outcome && arrived.length === files.length;
    return {
      id,
      kind,
      at: change.createdAt.toISOString(),
      by: change.by,
      files: files.map(({ path }) => path),
      arrived: arrived.map(({ path }) => path),
      outcome: isDoneHere ? Outcome.Done : change.outcome,
      isWorking: id === config.worksChangeId,
      isOpenDraft: id === config.draftChangeId,
      source: sourceChangeId,
      sourceKind:
        !isPut || !sourceChangeId ? null : change.sourceKind === Kind.Draft ? 'draft' : 'earlier',
      through: other ? toRef(other) : null,
      start: startFile ? { from: change.startFileBefore, to: startFile } : null,
    };
  }

  /** What an editor opens: the draft if there is one, else what is on the server. */
  private async currentParts(shelf: ConfigShelf, config: GameConfigFile): Promise<ConfigPart[]> {
    const draft = await this.openDraft(config.regimentId, config);
    return draft ? this.partsAfter(shelf, config, draft) : this.library.liveParts(shelf, config);
  }

  private partsAfter(
    shelf: ConfigShelf,
    config: GameConfigFile,
    change: ChangeInfo,
  ): Promise<ConfigPart[]> {
    return this.library.parts(shelf, config, async (ids) => {
      const versions = await this.store.stateAfter(change, ids);
      if (change.kind !== Kind.Draft) return versions;
      // What a draft leaves alone comes from the server, and only if it is still there.
      const live = new Set(this.library.liveVersions(shelf, ids).map(({ id }) => id));
      return versions.filter(({ id, changeId }) => changeId === change.id || live.has(id));
    });
  }

  private async newestLiveChange(
    shelf: ConfigShelf,
    config: GameConfigFile,
  ): Promise<ChangeInfo | null> {
    const newest = isOnServer(config) && newestLiveId(shelf, config);
    if (!newest) return null;
    return (await this.store.changes(config.regimentId, [newest]))[0] ?? null;
  }

  private async openDraft(regimentId: string, config: GameConfigFile): Promise<ChangeInfo | null> {
    if (!config.draftChangeId) return null;
    return (await this.store.changes(regimentId, [config.draftChangeId]))[0] ?? null;
  }

  /** Changes that this config can be shown at: any but another config's draft. */
  private async changesOf(
    regimentId: string,
    config: GameConfigFile,
    numbers: number[],
  ): Promise<ChangeInfo[]> {
    const changes = (await this.store.changes(regimentId, numbers)).filter(
      ({ kind, configId }) => kind !== Kind.Draft || configId === config.id,
    );
    if (changes.length < new Set(numbers).size) {
      throw new NotFoundException('This version does not exist.');
    }
    return changes;
  }

  private async changeOf(
    regimentId: string,
    config: GameConfigFile,
    change: number,
  ): Promise<ChangeInfo> {
    return (await this.changesOf(regimentId, config, [change]))[0];
  }

  private async assertWasOnServer(
    shelf: ConfigShelf,
    config: GameConfigFile,
    change: number,
  ): Promise<void> {
    const info = await this.changeOf(config.regimentId, config, change);
    const parts = await this.partsAfter(shelf, config, info);
    const fileIds = fileIdsOf(parts);
    // Only its own files count. Another one of the same put may not have arrived.
    const own = (await this.store.versionsOf(change)).filter(
      ({ fileId }) => info.configId === config.id || fileIds.includes(fileId),
    );
    const arrived = own.length > 0 && own.every(({ liveAt }) => liveAt !== null);
    if (!arrived || !parts[0].version) {
      throw new ConflictException(
        'Only a version of this config that was on the server can be marked as working.',
      );
    }
  }

  // ── Texts that come in ──────────────────────────────────────────────────────

  /**
   * The files of the draft that was sent: the main file, then those it imports. A
   * file that it stopped importing may still come along and is left out.
   */
  private async sentParts(
    shelf: ConfigShelf,
    config: GameConfigFile,
    files: DraftFileDto[],
    drafts: string[],
  ): Promise<{ parts: SentPart[]; sent: string[] }> {
    const contents = new Map(files.map(({ name, content }) => [importPath(name), content]));
    const mainText = contents.get(config.path);
    if (mainText === undefined) {
      throw new BadRequestException(`${config.path} is missing in this draft.`);
    }
    const shared = this.library.sharedFiles(shelf, config, mainText);
    const names = [
      config.path,
      ...[mainText, ...drafts].flatMap(importsOf),
      ...(shelf.imports.get(config.id) ?? []),
    ];
    const own = new Set(names.map(importPath));
    const foreign = files.find(({ name }) => !own.has(importPath(name)));
    if (foreign) {
      throw new BadRequestException(`${config.path} does not read a file called ${foreign.name}.`);
    }

    const sentShared = shared.filter(({ name }) => contents.has(importPath(name)));
    const parts: SentPart[] = [{ name: config.path, file: config, version: null }];
    for (const { name, file } of sentShared) {
      if (!file) {
        throw new BadRequestException(
          `${name} was never on the server. The dashboard can only change shared files that are there.`,
        );
      }
      parts.push({ name, file, version: null });
    }
    const live = await this.store.withBytes(
      this.library.liveVersions(
        shelf,
        parts.map(({ file }) => file.id),
      ),
    );
    return {
      parts: parts.map((part) => ({
        ...part,
        version: live.find(({ fileId }) => fileId === part.file.id) ?? null,
      })),
      sent: parts.map(({ name }) => contents.get(importPath(name))!),
    };
  }

  /** The server's version that a text of the page was made from. `drafts`: the files of each draft that the page named. */
  private async baseOf(
    fileId: string,
    from: number | null,
    drafts: VersionInfo[],
  ): Promise<string | null> {
    if (from === null) return null;
    const own = drafts.find((version) => version.changeId === from && version.fileId === fileId);
    const [base] = own ? [own.base] : await this.store.newestLive([fileId], from);
    return base?.id ?? null;
  }

  /** The texts as they are stored: with typed passwords as they are, and untouched ones as marks. */
  private async settle(
    config: GameConfigFile,
    parts: SentPart[],
    sent: string[],
    drafts: string[],
    today: TodaysTexts,
    former: FormerPasswords,
  ): Promise<string[]> {
    const { markOf } = this.store;
    const live = [...today.live, ...today.related].map(({ text }) => text);
    const isMisplaced = (earlier: string[]) => {
      const given = hideSecrets([...drafts, ...live, ...earlier], markOf, former);
      return sent.some((text) => misplacedMarks(text, given).length > 0);
    };
    // Reading the history costs time, and only a version opened from there needs it.
    const earlier = isMisplaced([])
      ? await this.earlierTexts(config, parts, (t) => !isMisplaced(t))
      : [];
    if (!earlier) {
      throw new BadRequestException(
        "A hidden password can't be moved into another line. Type it there instead.",
      );
    }

    for (;;) {
      const { texts, unknown } = settleMarks({
        sent,
        live,
        drafts,
        earlier,
        former,
        markFor: markOf,
      });
      if (unknown.length === 0) return texts;
      const [mark] = unknown;
      const text = await this.library.textWithMark(
        config.regimentId,
        mark,
        fileIdsOf(parts),
        former,
      );
      if (text === null || earlier.includes(text)) throw unknownMark(parts, sent, mark);
      earlier.push(text);
    }
  }

  /** Texts from the history, newest first, until there are enough. Null when there never are. */
  private async earlierTexts(
    config: GameConfigFile,
    parts: SentPart[],
    isEnough: (texts: string[]) => boolean,
  ): Promise<string[] | null> {
    const fileIds = parts.map(({ file }) => file.id);
    const seen = new Set<string>();
    const texts: string[] = [];
    let before: number | undefined;
    for (;;) {
      const page = await this.store.history(config, fileIds, { before, limit: CHANGES_AT_ONCE });
      const versions = page.changes
        .flatMap(({ files }) => files)
        .filter(({ fileId, fingerprint }) => {
          const isNew = fileIds.includes(fileId) && !seen.has(fingerprint);
          if (isNew) seen.add(fingerprint);
          return isNew;
        });
      texts.push(...(await this.store.readable(versions)).map(textOf));
      if (isEnough(texts)) return texts;
      if (!page.more) return null;
      before = page.changes.at(-1)!.id;
    }
  }

  /** Whether putting the draft on the server now would take back what somebody changed there. */
  private async isOutdated(
    shelf: ConfigShelf,
    config: GameConfigFile,
    draft: ChangeInfo,
    parts: ConfigPart[],
    former: FormerPasswords,
  ): Promise<boolean> {
    const own = parts.flatMap(({ version }) => (version?.changeId === draft.id ? [version] : []));
    const news = await this.library.newsFor(shelf, draft, own);
    if (news.length === 0) return false;
    const { texts } = await this.filledDraft(shelf, config, parts, former);
    return news.some(({ fileId, known, now }) => takesBack(known, now, texts.get(fileId)!));
  }

  /** The files of a draft, by id, as they would go on the server today: with the passwords. */
  private async filledDraft(
    shelf: ConfigShelf,
    config: GameConfigFile,
    parts: ConfigPart[],
    former: FormerPasswords,
  ): Promise<{ texts: Map<string, string>; isComplete: boolean }> {
    const present = parts.flatMap(({ name, version }) => (version ? [{ name, version }] : []));
    const fileIds = fileIdsOf(parts);
    const { texts, unknown } = await this.library.fill(config.regimentId, fileIds, {
      texts: present.map(({ name, version }) => ({ name, text: textOf(version) })),
      ...(await this.library.todaysTexts(shelf, config, fileIds)),
      origins: [],
      former,
      // Nobody is asked here, and nothing of it goes on the server.
      choices: Object.fromEntries(SECRET_SETTINGS.map((name) => [name, 'old'])),
    });
    return {
      texts: new Map(present.map(({ version }, index) => [version.fileId, texts[index]])),
      isComplete: unknown.length === 0,
    };
  }

  private record(
    user: AuthenticatedUser,
    ip: string | null,
    action: string,
    config: Pick<GameConfigFile, 'id' | 'path'>,
    sentences: string[],
  ): Promise<void> {
    return this.audit.record({
      regimentId: user.regimentId,
      action: `game_server.${action}`,
      actor: AuditService.actorFromUser(user, ip),
      ...auditedConfig(config, sentences),
    });
  }
}

type SentPart = ConfigPart & { file: GameConfigFile };

/** Whether it is certain which text the server has of a config. */
function isCertain(health: ConfigHealth): boolean {
  return health !== 'unknown' && health !== 'cut_off';
}

function requireMember({ memberId }: AuthenticatedUser): string {
  if (!memberId) throw new ForbiddenException('Only enrolled members can edit configs.');
  return memberId;
}

function toRef(config: GameConfigFile): ConfigRefDto {
  return { id: config.id, title: titleOf(config) };
}

/** The texts of the files that are there. */
function textsOf(parts: Pick<ConfigPart, 'version'>[]): string[] {
  return parts.flatMap(({ version }) => (version ? [textOf(version)] : []));
}

function fileIdsOf(parts: Pick<ConfigPart, 'file'>[]): string[] {
  return parts.flatMap(({ file }) => (file ? [file.id] : []));
}

function importedFiles(shelf: ConfigShelf, config: GameConfigFile): GameConfigFile[] {
  const names = shelf.imports.get(config.id) ?? [];
  const files = names.map((name) => shelf.byPath.get(importPath(name)));
  return files.filter((file) => file !== undefined);
}

function missingImports(shelf: ConfigShelf, config: GameConfigFile): string[] {
  return (shelf.imports.get(config.id) ?? []).filter((name) => {
    const file = shelf.byPath.get(importPath(name));
    return !file || !isOnServer(file);
  });
}

/** The changes that brought the texts a config has on the server. */
function liveChangeIds(shelf: ConfigShelf, config: GameConfigFile): number[] {
  return [config, ...importedFiles(shelf, config)].flatMap(({ id }) => {
    const version = shelf.live.get(id);
    return version ? [version.changeId] : [];
  });
}

function newestLiveId(shelf: ConfigShelf, config: GameConfigFile): number | null {
  if (!shelf.live.has(config.id)) return null;
  return Math.max(...liveChangeIds(shelf, config));
}

function countOf(count: number, thing: string): string {
  return `${count} ${thing}${count === 1 ? '' : 's'}`;
}

/** Whoever gets this still has their own edits, and needs to know whose draft is there now. */
function newerDraft(newer: ChangeInfo | null): HttpException {
  if (!newer) {
    return new ConflictException({
      message:
        'The draft you started from is not open anymore. Somebody deleted it or put it on the server.',
      code: 'newer_draft',
      details: {},
    });
  }
  const { id, createdAt, by } = newer;
  return new ConflictException({
    message: `${by ?? 'Somebody'} saved a newer draft.`,
    code: 'newer_draft',
    details: { change: id, savedAt: createdAt.toISOString(), savedBy: by },
  });
}

/** Says where the mark is, but never the mark itself. */
function unknownMark(parts: SentPart[], sent: string[], mark: string): HttpException {
  const places = sent.flatMap((text, index) =>
    marksIn(text)
      .filter((found) => found.mark === mark)
      .map(({ line }) => `line ${line} of ${parts[index].name}`),
  );
  return new BadRequestException(
    `The hidden password in ${places[0]} can't be found anymore. Type it again.`,
  );
}
