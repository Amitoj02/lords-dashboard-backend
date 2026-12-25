import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac } from 'crypto';
import { EntityManager, In, IsNull, Not, Repository, SelectQueryBuilder } from 'typeorm';
import { decrypt } from '../../common/crypto/encryption.transformer';
import { GameConfigChangeKind, GameConfigChangeOutcome } from '../../common/enums';
import { AppConfig } from '../../config/configuration';
import { isDuplicateKeyError } from '../../events/duplicate-key';
import { GameConfigChange } from '../entities/game-config-change.entity';
import { GameConfigFile } from '../entities/game-config-file.entity';
import { GameConfigVersion } from '../entities/game-config-version.entity';

/** One change in the history, without its files. */
export interface ChangeInfo {
  id: number;
  kind: GameConfigChangeKind;
  configId: string | null;
  memberId: string | null;
  /** The name of whoever did it. Null when nobody in the dashboard did. */
  by: string | null;
  sourceChangeId: number | null;
  sourceKind: GameConfigChangeKind | null;
  startFile: string | null;
  startFileBefore: string | null;
  createdAt: Date;
  sentAt: Date | null;
  finishedAt: Date | null;
  outcome: GameConfigChangeOutcome | null;
}

/** One file in one change, without its text. */
export interface VersionInfo {
  id: string;
  changeId: number;
  fileId: string;
  path: string;
  /** For a file of a draft: the server's text that it was made from. `everyText` doesn't look it up. */
  base: Pick<VersionInfo, 'id' | 'changeId' | 'fingerprint'> | null;
  fingerprint: string;
  size: number;
  sentAt: Date | null;
  liveAt: Date | null;
}

export type WithBytes<T> = T & { bytes: Buffer };

export interface HistoryEntry extends ChangeInfo {
  files: VersionInfo[];
}

export interface FileText {
  fileId: string;
  bytes: Buffer;
  /** Only for a draft. See `VersionInfo.base`. */
  baseVersionId?: string | null;
}

export interface SeenFile {
  path: string;
  size: number;
  modifiedAt: Date;
  /** True marks it as a config for good. False leaves it as it is. */
  isConfig: boolean;
  /** Its text, if that is not the newest one known to be on the server. */
  newText: Buffer | null;
  /** Since when the server has had that text. Without it: since the look. */
  liveAt?: Date;
}

export interface NewChange {
  regimentId: string;
  kind: GameConfigChangeKind.Put | GameConfigChangeKind.Start | GameConfigChangeKind.Found;
  configId: string | null;
  memberId: string | null;
  sourceChangeId?: number;
  startFile?: string;
  startFileBefore?: string | null;
  /** Leave it out for something that is about to happen: the change is then open. */
  outcome?: GameConfigChangeOutcome;
  texts?: FileText[];
}

export interface NewDraft {
  regimentId: string;
  configId: string;
  memberId: string;
  /** The open draft that this one takes the place of. Null when none is open. */
  replaces: number | null;
  /** The draft or version that it was made from. */
  sourceChangeId: number | null;
  texts: FileText[];
}

export type DraftResult =
  | { saved: true; change: ChangeInfo }
  /** `newer` is null when the draft it replaces is gone and no other took its place. */
  | { saved: false; newer: ChangeInfo | null };

export interface NewConfig {
  regimentId: string;
  path: string;
  title: string;
  memberId: string;
  /** Whose passwords it uses until it is on the server itself. */
  copiedFromId: string | null;
  text: Buffer;
}

/** Keeps `b64:` in front so that an empty file is not an empty string. */
const BYTES_PREFIX = 'b64:';

/** How many texts to hold in memory at once when all of them are gone through. */
export const TEXTS_AT_ONCE = 20;

const TRANSACTION_ATTEMPTS = 3;

/**
 * Every query on the config tables, and the only place that encrypts, decrypts
 * or hashes a config's text. Nothing here loads a text except `withBytes`, `readable`
 * and `resolveMark`, and no method checks a permission or knows what a config means.
 */
@Injectable()
export class ConfigStoreService {
  private readonly logger = new Logger(ConfigStoreService.name);
  private readonly fingerprintKey: string;
  private readonly markKey: string;
  /** Ids of damaged texts that the log knows about. The list asks for them again and again. */
  private readonly reported = new Set<string>();

  constructor(
    @InjectRepository(GameConfigFile)
    private readonly fileRows: Repository<GameConfigFile>,
    @InjectRepository(GameConfigChange)
    private readonly changeRows: Repository<GameConfigChange>,
    @InjectRepository(GameConfigVersion)
    private readonly versionRows: Repository<GameConfigVersion>,
    config: ConfigService<AppConfig, true>,
  ) {
    const { encryptionKey } = config.get('jwt', { infer: true });
    this.fingerprintKey = derivedKey('game-config-fingerprint', encryptionKey);
    this.markKey = derivedKey('game-config-mark', encryptionKey);
  }

  /** A keyed hash of a file's bytes, the same as `VersionInfo.fingerprint`. */
  fingerprint(bytes: Buffer): string {
    return createHmac('sha256', this.fingerprintKey).update(bytes).digest('hex');
  }

  /**
   * What the browser gets in place of a password: equal values have equal marks.
   * A property, so that it can be handed to the functions that read a config's text.
   */
  readonly markOf = (value: string): string => {
    const hash = createHmac('sha256', this.markKey).update(value).digest('hex');
    return `KEPT-VALUE-${hash.slice(0, 16)}`;
  };

  /** Every file ever seen in the folder, in the order of their paths. */
  files(regimentId: string): Promise<GameConfigFile[]> {
    return this.fileRows.find({ where: { regimentId }, order: { path: 'ASC' } });
  }

  /** One file, or null when this regiment has none with that id. */
  file(regimentId: string, id: string): Promise<GameConfigFile | null> {
    return this.fileRows.findOne({ where: { regimentId, id } });
  }

  /** Changes what people set on a config: its title, whether it is hidden, what works. */
  async updateFile(
    id: string,
    values: Partial<Pick<GameConfigFile, 'title' | 'archivedAt' | 'worksChangeId'>>,
  ): Promise<void> {
    await this.fileRows.update({ id }, values);
  }

  /** A new config that so far only exists as a draft. Null when the path is taken. */
  async createConfig(config: NewConfig): Promise<{ id: string; change: number } | null> {
    const { regimentId, path, title, memberId, copiedFromId, text } = config;
    try {
      return await this.inTransaction(async (manager) => {
        const file = await manager.save(
          manager.create(GameConfigFile, { regimentId, path, title, copiedFromId, isConfig: true }),
        );
        const change = await this.insertChange(manager, {
          regimentId,
          kind: GameConfigChangeKind.Draft,
          configId: file.id,
          memberId,
          texts: [{ fileId: file.id, bytes: text }],
        });
        await manager.update(GameConfigFile, { id: file.id }, { draftChangeId: change });
        return { id: file.id, change };
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) return null;
      throw error;
    }
  }

  /**
   * Stores what a look saw: new texts as one `found` change, then size and time of
   * each file, and which known files are gone. Leave out files that could not be
   * read, so the next look tries them again.
   */
  async saveLook(
    regimentId: string,
    at: Date,
    seen: SeenFile[],
    missingFileIds: string[],
  ): Promise<void> {
    const ids = await this.inTransaction(async (manager) => {
      const idByPath = await this.idsByPath(
        manager,
        regimentId,
        seen.map(({ path }) => path),
      );
      const texts = seen.flatMap(({ path, newText }) =>
        newText ? [{ fileId: idByPath.get(path)!, bytes: newText }] : [],
      );
      if (texts.length) {
        await this.insertChange(manager, {
          regimentId,
          kind: GameConfigChangeKind.Found,
          configId: null,
          memberId: null,
          texts,
          at,
          liveSince: new Map(seen.map(({ path, liveAt }) => [idByPath.get(path)!, liveAt])),
        });
      }
      return idByPath;
    });

    // After the texts are safe, and not in the same transaction. A crash in between
    // costs one extra read; and a transaction that held many of these rows at once
    // could deadlock with an officer saving a draft.
    for (const { path, size, modifiedAt, isConfig } of seen) {
      await this.fileRows.update(
        { id: ids.get(path) },
        {
          serverSize: size,
          serverModifiedAt: modifiedAt,
          seenAt: at,
          ...(isConfig ? { isConfig } : {}),
        },
      );
    }
    for (const id of missingFileIds) {
      await this.fileRows.update({ id }, { serverSize: null, serverModifiedAt: null, seenAt: at });
    }
  }

  /** When all files were last compared with the server. Null: never. */
  async lastCompleteLook(regimentId: string): Promise<Date | null> {
    // A complete look stamps every file, a broken-off one only some. A config that
    // was made in the dashboard has no stamp until the next look.
    const oldest = await this.fileRows.findOne({
      where: { regimentId, seenAt: Not(IsNull()) },
      order: { seenAt: 'ASC' },
    });
    return oldest?.seenAt ?? null;
  }

  /**
   * The text the server has now, per file, or the one it had after that change. Says
   * nothing about whether the file still exists.
   */
  newestLive(fileIds: string[], change?: number): Promise<VersionInfo[]> {
    return this.newestPerFile(fileIds, (newest) => {
      if (change !== undefined) newest.andWhere('newest.changeId <= :change', { change });
    });
  }

  /** The newest text of each file that a put of one of these drafts brought to the server. */
  newestPut(fileIds: string[], drafts: number[]): Promise<VersionInfo[]> {
    return this.newestPerFile(fileIds, (newest) =>
      newest
        .innerJoin('newest.change', 'put')
        .andWhere('put.sourceChangeId IN (:...drafts)', { drafts }),
    );
  }

  /** Which of these files had another text on the server before the one they have now. */
  async replaced(fileIds: string[]): Promise<Set<string>> {
    if (fileIds.length === 0) return new Set();
    const rows = await this.versionRows
      .createQueryBuilder('version')
      .select('version.fileId', 'fileId')
      .where('version.fileId IN (:...fileIds)', { fileIds })
      .andWhere('version.liveAt IS NOT NULL')
      .groupBy('version.fileId')
      .having('COUNT(*) > 1')
      .getRawMany<{ fileId: string }>();
    return new Set(rows.map(({ fileId }) => fileId));
  }

  /**
   * The files as they were after a change. For a draft: its own files, and what
   * the server has now for the rest.
   */
  async stateAfter(
    change: Pick<ChangeInfo, 'id' | 'kind'>,
    fileIds: string[],
  ): Promise<VersionInfo[]> {
    if (change.kind !== GameConfigChangeKind.Draft) return this.newestLive(fileIds, change.id);
    const own = (await this.versionsOf(change.id)).filter(({ fileId }) => fileIds.includes(fileId));
    const ownIds = new Set(own.map(({ fileId }) => fileId));
    return [...own, ...(await this.newestLive(fileIds.filter((id) => !ownIds.has(id))))];
  }

  /** The files of one change, whether they ever arrived or not. */
  async versionsOf(changeId: number): Promise<VersionInfo[]> {
    return this.versionsOfAll([changeId]);
  }

  /** Every text that was sent to these files or found in them, newest first. */
  async sentOrFound(fileIds: string[]): Promise<VersionInfo[]> {
    if (fileIds.length === 0) return [];
    const rows = await this.versionRows
      .createQueryBuilder('version')
      .innerJoinAndSelect('version.file', 'file')
      .where('version.fileId IN (:...fileIds)', { fileIds })
      .andWhere('(version.sentAt IS NOT NULL OR version.liveAt IS NOT NULL)')
      .orderBy('version.changeId', 'DESC')
      .getMany();
    return rows.map(toVersionInfo);
  }

  /** What was being sent to the files that are incomplete on the server now. */
  async cutOff(regimentId: string): Promise<VersionInfo[]> {
    const rows = await this.versionRows
      .createQueryBuilder('version')
      .innerJoin('version.change', 'change')
      .innerJoinAndSelect('version.file', 'file')
      .where('change.regimentId = :regimentId', { regimentId })
      .andWhere('change.finishedAt IS NOT NULL')
      .andWhere('version.sentAt IS NOT NULL')
      .andWhere('version.liveAt IS NULL')
      .andWhere('file.serverSize IS NOT NULL')
      .orderBy('version.changeId', 'DESC')
      .getMany();
    const live = new Map(
      (await this.newestLive(rows.map(({ fileId }) => fileId))).map((v) => [v.fileId, v]),
    );
    const newest = new Map<string, GameConfigVersion>();
    for (const row of rows) if (!newest.has(row.fileId)) newest.set(row.fileId, row);
    return [...newest.values()]
      .filter(({ fileId, changeId }) => (live.get(fileId)?.changeId ?? 0) < changeId)
      .map(toVersionInfo);
  }

  /** One version for each different text that was ever stored: one that was on the server, if any. */
  async everyText(regimentId: string): Promise<VersionInfo[]> {
    const versions = await this.versionsNewestFirst(regimentId);
    return onePerText([
      ...versions.filter(({ liveAt }) => liveAt),
      ...versions.filter(({ liveAt }) => !liveAt),
    ]);
  }

  /** The same versions with their exact bytes. Fails if one of them can't be decrypted. */
  async withBytes<T extends { id: string; path: string }>(versions: T[]): Promise<WithBytes<T>[]> {
    const readable = await this.readable(versions);
    const damaged = versions.find(({ id }) => !readable.some((version) => version.id === id));
    if (damaged) {
      // Not a 500: the page doesn't show the reason of those.
      throw new ServiceUnavailableException(
        `The stored text of ${damaged.path} can't be read. The dashboard's encryption key may have changed. ` +
          'Check the server again to store what it has now.',
      );
    }
    return readable;
  }

  /** The same, without those that can't be decrypted, for work that can do without them. */
  async readable<T extends { id: string; path: string }>(versions: T[]): Promise<WithBytes<T>[]> {
    const stored = await this.storedTexts(versions.map(({ id }) => id));
    return versions.flatMap((version) => {
      const bytes = this.unpack(version, stored.get(version.id));
      return bytes ? [{ ...version, bytes }] : [];
    });
  }

  /** Stores a change and its texts in one transaction and answers with its number. */
  addChange(change: NewChange): Promise<number> {
    return this.inTransaction((manager) => this.insertChange(manager, change));
  }

  /** Changes by number, newest first. Unknown numbers and other regiments' are left out. */
  async changes(regimentId: string, ids: number[]): Promise<ChangeInfo[]> {
    if (ids.length === 0) return [];
    const rows = await this.changeQuery(regimentId)
      .andWhere('change.id IN (:...ids)', { ids })
      .getMany();
    return rows.map(toChangeInfo);
  }

  /** The put or start change nobody knows the end of yet. */
  async openChange(regimentId: string): Promise<ChangeInfo | null> {
    const row = await this.changeQuery(regimentId)
      .andWhere('change.finishedAt IS NULL')
      .limit(1)
      .getOne();
    return row && toChangeInfo(row);
  }

  /** How many changes are over. It grows with each of them and never shrinks. */
  finishedChanges(regimentId: string): Promise<number> {
    return this.changeRows.countBy({ regimentId, finishedAt: Not(IsNull()) });
  }

  /** The newest finished change of the start config: what the server starts with. */
  async lastStart(regimentId: string): Promise<ChangeInfo | null> {
    const row = await this.changeQuery(regimentId)
      .andWhere('change.kind = :kind', { kind: GameConfigChangeKind.Start })
      .andWhere('change.outcome = :outcome', { outcome: GameConfigChangeOutcome.Done })
      .limit(1)
      .getOne();
    return row && toChangeInfo(row);
  }

  /** The oldest finished change of the start config since a moment. */
  async firstStartAfter(regimentId: string, moment: Date): Promise<ChangeInfo | null> {
    const row = await this.changeQuery(regimentId)
      .andWhere('change.kind = :kind', { kind: GameConfigChangeKind.Start })
      .andWhere('change.outcome = :outcome', { outcome: GameConfigChangeOutcome.Done })
      .andWhere('change.finishedAt > :moment', { moment })
      .orderBy('change.id', 'ASC')
      .limit(1)
      .getOne();
    return row && toChangeInfo(row);
  }

  /** Notes that an attempt is about to go out. `fileId` is null for a start config. */
  async markSent(changeId: number, fileId: string | null, at: Date): Promise<void> {
    await this.inTransaction(async (manager) => {
      await manager.update(GameConfigChange, { id: changeId }, { sentAt: at });
      if (fileId) await manager.update(GameConfigVersion, { changeId, fileId }, { sentAt: at });
    });
  }

  /** Notes that a file has nothing in it of what was sent, by this change or by any. */
  async forgetSent(fileId: string, changeId?: number): Promise<void> {
    const only = changeId === undefined ? {} : { changeId };
    // It passes every version of the file, and a draft that is being saved holds one of them.
    await this.inTransaction((manager) =>
      manager.update(GameConfigVersion, { fileId, ...only, liveAt: IsNull() }, { sentAt: null }),
    );
  }

  /** Notes that a file of a change was read back from the server, equal to the last byte. */
  async setLive(changeId: number, fileId: string, at: Date): Promise<void> {
    await this.versionRows.update({ changeId, fileId, liveAt: IsNull() }, { liveAt: at });
  }

  /** Closes an open change. One that was closed before keeps its end. */
  async closeChange(changeId: number, outcome: GameConfigChangeOutcome, at: Date): Promise<void> {
    await this.changeRows.update(
      { id: changeId, finishedAt: IsNull() },
      { outcome, finishedAt: at },
    );
  }

  /** Saves a draft, unless another one than `replaces` is open by now. */
  async saveDraft(draft: NewDraft): Promise<DraftResult> {
    const { regimentId, configId, memberId, replaces, sourceChangeId, texts } = draft;
    const at = new Date();
    const saved = await this.inTransaction(async (manager) => {
      // This decides between two officers who save at the same moment, and it has
      // to come first: storing the change takes a shared lock on this row, and two
      // of those would wait for each other for ever.
      const { affected } = await manager.update(
        GameConfigFile,
        { id: configId, regimentId, draftChangeId: replaces ?? IsNull() },
        { updatedAt: at },
      );
      if (affected !== 1) return null;
      const change = await this.insertChange(manager, {
        regimentId,
        kind: GameConfigChangeKind.Draft,
        configId,
        memberId,
        sourceChangeId: sourceChangeId ?? undefined,
        texts,
        at,
      });
      await manager.update(GameConfigFile, { id: configId }, { draftChangeId: change });
      return change;
    });
    if (saved !== null) {
      return { saved: true, change: (await this.changes(regimentId, [saved]))[0] };
    }
    const newest = (await this.file(regimentId, configId))?.draftChangeId;
    const [newer] = newest ? await this.changes(regimentId, [newest]) : [];
    return { saved: false, newer: newer ?? null };
  }

  /** Closes a draft if it is still the open one, else false. Its text stays in the history. */
  async clearDraft(configId: string, change: number): Promise<boolean> {
    const result = await this.fileRows.update(
      { id: configId, draftChangeId: change },
      { draftChangeId: null },
    );
    return result.affected === 1;
  }

  /** What each draft of a config was made from, by its number. */
  async draftSources(configId: string): Promise<Map<number, number | null>> {
    const rows = await this.changeRows.find({
      select: { id: true, sourceChangeId: true },
      where: { configId, kind: GameConfigChangeKind.Draft },
    });
    return new Map(rows.map(({ id, sourceChangeId }) => [id, sourceChangeId]));
  }

  /**
   * Changes that concern a config, newest first: its own, and those that touched
   * one of these files through another config. `before` is the last number shown.
   */
  async history(
    config: Pick<GameConfigFile, 'id' | 'path' | 'regimentId'>,
    fileIds: string[],
    { before, limit }: { before?: number; limit: number },
  ): Promise<{ changes: HistoryEntry[]; more: boolean }> {
    const touched = this.versionRows
      .createQueryBuilder('touched')
      .select('touched.changeId')
      .where('touched.fileId IN (:...fileIds)');
    const query = this.changeQuery(config.regimentId)
      // Another config's drafts were never on the server, so they are no news here.
      .andWhere(
        `(change.configId = :configId
          OR change.startFile = :path
          OR change.startFileBefore = :path
          OR (change.kind != :draft AND change.id IN (${touched.getQuery()})))`,
        {
          configId: config.id,
          path: config.path,
          draft: GameConfigChangeKind.Draft,
          fileIds: [config.id, ...fileIds],
        },
      )
      .limit(limit + 1);
    if (before) query.andWhere('change.id < :before', { before });

    const rows = await query.getMany();
    const page = rows.slice(0, limit);
    const versions = await this.versionsOfAll(page.map(({ id }) => id));
    return {
      changes: page.map((row) => ({
        ...toChangeInfo(row),
        files: versions.filter(({ changeId }) => changeId === row.id),
      })),
      more: rows.length > limit,
    };
  }

  /**
   * What a mark stands for, looked up in every stored text, those of `firstIn`
   * first, newest first. `valuesIn` answers with the secrets of one text by mark,
   * and `path` is the file it was found in.
   */
  async resolveMark<V>(
    regimentId: string,
    mark: string,
    firstIn: string[],
    valuesIn: (text: string) => ReadonlyMap<string, V>,
  ): Promise<{ value: V; path: string } | null> {
    const versions = await this.versionsNewestFirst(regimentId);
    const ordered = onePerText([
      ...versions.filter(({ fileId }) => firstIn.includes(fileId)),
      ...versions.filter(({ fileId }) => !firstIn.includes(fileId)),
    ]);
    for (let start = 0; start < ordered.length; start += TEXTS_AT_ONCE) {
      // One damaged text must not hide a password that stands in the next one.
      for (const { path, bytes } of await this.readable(
        ordered.slice(start, start + TEXTS_AT_ONCE),
      )) {
        const value = valuesIn(bytes.toString('utf8')).get(mark);
        if (value) return { value, path };
      }
    }
    return null;
  }

  private async newestPerFile(
    fileIds: string[],
    narrow: (newest: SelectQueryBuilder<GameConfigVersion>) => void,
  ): Promise<VersionInfo[]> {
    if (fileIds.length === 0) return [];
    const newest = this.versionRows
      .createQueryBuilder('newest')
      .select('newest.fileId')
      .addSelect('MAX(newest.changeId)')
      .where('newest.fileId IN (:...fileIds)', { fileIds })
      .andWhere('newest.liveAt IS NOT NULL')
      .groupBy('newest.fileId');
    narrow(newest);
    const rows = await this.versionRows
      .createQueryBuilder('version')
      .innerJoinAndSelect('version.file', 'file')
      .where(`(version.fileId, version.changeId) IN (${newest.getQuery()})`)
      .setParameters(newest.getParameters())
      .getMany();
    return rows.map(toVersionInfo);
  }

  /** Reads the ids of these paths, adding a row for each that has none yet. */
  private async idsByPath(
    manager: EntityManager,
    regimentId: string,
    paths: string[],
  ): Promise<Map<string, string>> {
    const known = await manager.find(GameConfigFile, { where: { regimentId, path: In(paths) } });
    const ids = new Map(known.map(({ path, id }) => [path, id]));
    const unknown = paths.filter((path) => !ids.has(path));
    const added = await manager.save(
      unknown.map((path) => manager.create(GameConfigFile, { regimentId, path })),
    );
    for (const { path, id } of added) ids.set(path, id);
    return ids;
  }

  /**
   * When two transactions wait for each other, MySQL undoes one of them so that the other
   * can go on. Nothing is wrong with the one it chose, so that one starts again.
   */
  private async inTransaction<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.fileRows.manager.transaction(work);
      } catch (error) {
        const wasUndone = (error as { code?: string }).code === 'ER_LOCK_DEADLOCK';
        if (!wasUndone || attempt === TRANSACTION_ATTEMPTS) throw error;
      }
    }
  }

  private async insertChange(
    manager: EntityManager,
    change: Omit<NewChange, 'kind'> & {
      kind: GameConfigChangeKind;
      at?: Date;
      /** For found texts, by file id. */
      liveSince?: ReadonlyMap<string, Date | undefined>;
    },
  ): Promise<number> {
    const { texts = [], at = new Date(), liveSince, ...values } = change;
    const found = change.kind === GameConfigChangeKind.Found;
    // Saving a draft and noticing a text are over as soon as they are stored.
    const outcome =
      found || change.kind === GameConfigChangeKind.Draft
        ? GameConfigChangeOutcome.Done
        : (change.outcome ?? null);
    const { identifiers } = await manager.insert(GameConfigChange, {
      ...values,
      outcome,
      createdAt: at,
      finishedAt: outcome ? at : null,
    });
    const id = Number(identifiers[0].id);
    await manager.save(
      texts.map(({ fileId, bytes, baseVersionId }) =>
        manager.create(GameConfigVersion, {
          changeId: id,
          fileId,
          baseVersionId,
          content: BYTES_PREFIX + bytes.toString('base64'),
          fingerprint: this.fingerprint(bytes),
          size: bytes.length,
          liveAt: found ? (liveSince?.get(fileId) ?? at) : null,
        }),
      ),
    );
    return id;
  }

  private changeQuery(regimentId: string) {
    return (
      this.changeRows
        .createQueryBuilder('change')
        // Somebody who left the regiment still did what they did.
        .withDeleted()
        .leftJoinAndSelect('change.member', 'member')
        .leftJoinAndSelect('change.sourceChange', 'source')
        .where('change.regimentId = :regimentId', { regimentId })
        .orderBy('change.id', 'DESC')
    );
  }

  private async versionsNewestFirst(regimentId: string): Promise<VersionInfo[]> {
    const rows = await this.versionRows
      .createQueryBuilder('version')
      .innerJoinAndSelect('version.file', 'file')
      .where('file.regimentId = :regimentId', { regimentId })
      .orderBy('version.changeId', 'DESC')
      .getMany();
    return rows.map(toVersionInfo);
  }

  private async versionsOfAll(changeIds: number[]): Promise<VersionInfo[]> {
    if (changeIds.length === 0) return [];
    const rows = await this.versionRows.find({
      where: { changeId: In(changeIds) },
      relations: { file: true, base: true },
      order: { file: { path: 'ASC' } },
    });
    return rows.map(toVersionInfo);
  }

  /** Still encrypted, so that one damaged row fails alone and not the whole query. */
  private async storedTexts(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.versionRows
      .createQueryBuilder('version')
      .select('version.id', 'id')
      .addSelect('version.content', 'content')
      .where('version.id IN (:...ids)', { ids })
      .getRawMany<{ id: string; content: string }>();
    return new Map(rows.map(({ id, content }) => [id, content]));
  }

  private unpack(
    { id, path }: { id: string; path: string },
    stored: string | undefined,
  ): Buffer | null {
    if (stored === undefined) return null;
    try {
      return Buffer.from(decrypt(stored).slice(BYTES_PREFIX.length), 'base64');
    } catch {
      // The cause is left out on purpose: nothing about a text belongs in a log.
      if (!this.reported.has(id)) {
        this.logger.error(`A stored text of ${path} could not be decrypted`);
      }
      this.reported.add(id);
      return null;
    }
  }
}

/** The first version of each different text. */
function onePerText(versions: VersionInfo[]): VersionInfo[] {
  const seen = new Set<string>();
  return versions.filter(({ fingerprint }) => {
    const isFirst = !seen.has(fingerprint);
    seen.add(fingerprint);
    return isFirst;
  });
}

/** A key of its own per purpose, so that neither hash says anything about the other. */
function derivedKey(label: string, encryptionKey: string): string {
  return createHash('sha256').update(`${label}:${encryptionKey}`).digest('hex');
}

function toChangeInfo(row: GameConfigChange): ChangeInfo {
  return {
    id: row.id,
    kind: row.kind,
    configId: row.configId,
    memberId: row.memberId,
    by: row.member?.inGameName ?? null,
    sourceChangeId: row.sourceChangeId,
    sourceKind: row.sourceChange?.kind ?? null,
    startFile: row.startFile,
    startFileBefore: row.startFileBefore,
    createdAt: row.createdAt,
    sentAt: row.sentAt,
    finishedAt: row.finishedAt,
    outcome: row.outcome,
  };
}

function toVersionInfo(row: GameConfigVersion): VersionInfo {
  const { base } = row;
  return {
    id: row.id,
    changeId: row.changeId,
    fileId: row.fileId,
    path: row.file!.path,
    base: base ? { id: base.id, changeId: base.changeId, fingerprint: base.fingerprint } : null,
    fingerprint: row.fingerprint,
    size: row.size,
    sentAt: row.sentAt,
    liveAt: row.liveAt,
  };
}
