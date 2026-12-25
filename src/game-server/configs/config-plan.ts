import { NotFoundException } from '@nestjs/common';
import { GameConfigChangeKind as Kind } from '../../common/enums';
import { GameConfigFile } from '../entities/game-config-file.entity';
import {
  ConfigLibraryService,
  ConfigPart,
  ConfigShelf,
  ExactText,
  exactText,
  isOnServer,
  textOf,
  titleOf,
} from './config-library.service';
import { ChangeInfo, ConfigStoreService, VersionInfo, WithBytes } from './config-store.service';
import {
  changedLines,
  effectElsewhere,
  finalProblems,
  FormerPasswords,
  hideSecrets,
  importPath,
  NamedText,
  secretEffects,
  takesBack,
} from './config-text';
import { PreviewPutDto, PutPlanDto } from './dto/config-put.dto';

/** How many changes to look through at once for one that another config made. */
const CHANGES_AT_ONCE = 100;

const TAKES_BACK =
  'This config was changed on the server after the draft was started. ' +
  'Putting the draft there takes that change back.';

/** ⚠️ `bytes` has the passwords in it. It goes to the game server and into the store, nowhere else. */
export interface FileToWrite {
  name: string;
  file: GameConfigFile;
  bytes: Buffer;
  linesChanged: number;
}

export interface PreparedPut {
  config: GameConfigFile;
  source: ChangeInfo;
  plan: Omit<PutPlanDto, 'isStartConfig'>;
  /** The files that are not on the server as they should be, shared ones first and the main file last. */
  writes: FileToWrite[];
  /** Whether the draft has done its job once all of `writes` are on the server. */
  sendsWholeDraft: boolean;
}

/** A file of the config as it will be, before the passwords are put in. */
interface Piece {
  name: string;
  file: GameConfigFile | null;
  /** What the server has of it now. Null when it is not there. */
  today: WithBytes<VersionInfo> | null;
  /** What the draft or earlier state has of it. Null when it keeps today's text. */
  sent: WithBytes<VersionInfo> | null;
  isLeftOut: boolean;
}

/**
 * Works out what putting a draft or an earlier state on the server means today:
 * which files get replaced, with which text, and what speaks against it. Only
 * asks the database.
 */
export class PutPlanner {
  constructor(
    private readonly store: ConfigStoreService,
    private readonly library: ConfigLibraryService,
  ) {}

  /**
   * The paths of the config's files, in that draft or state and on the server now.
   * A put depends on both: the passwords come from what is there today. Those of a
   * new copy come from its original.
   */
  async paths(regimentId: string, configId: string, change: number): Promise<string[]> {
    const { shelf, config, state } = await this.stateOf(regimentId, configId, change);
    const names = [...state.map(({ name }) => name), ...(shelf.imports.get(configId) ?? [])];
    const isNew = !shelf.live.has(configId);
    const original = shelf.files.filter(({ id }) => isNew && id === config.copiedFromId);
    return [...names.map(importPath), ...original.map(({ path }) => path)];
  }

  async prepare(
    regimentId: string,
    configId: string,
    { change, files, secrets = {} }: PreviewPutDto,
  ): Promise<PreparedPut> {
    const { shelf, config, source, state } = await this.stateOf(regimentId, configId, change);
    const pieces = await this.piecesOf(shelf, config, source, state, files);
    const present = pieces.flatMap((piece) => {
      const version = piece.sent ?? piece.today;
      return version ? [{ ...piece, file: piece.file!, ...exactText(version) }] : [];
    });

    const former = await this.library.formerPasswords(regimentId);
    const texts = this.withMarks(source, present, former);
    const fileIds = present.map(({ file }) => file.id);
    const input = {
      texts: present.map(({ file }, index) => ({ name: file.path, text: texts[index] })),
      ...(await this.library.todaysTexts(shelf, config, fileIds)),
      origins: source.kind === Kind.Draft ? [] : present.map(({ text }) => text),
      former,
    };
    const filled = await this.library.fill(regimentId, fileIds, { ...input, choices: secrets });
    // The rest of the plan is worked out as if the officer had chosen the old values.
    const old = Object.fromEntries(filled.toChoose.map((name) => [name, 'old' as const]));
    const final = filled.toChoose.length
      ? await this.library.fill(regimentId, fileIds, {
          ...input,
          choices: { ...secrets, ...old },
        })
      : filled;

    const cutOff = new Set((await this.store.cutOff(regimentId)).map(({ fileId }) => fileId));
    const changed = present.flatMap((piece, index) => {
      const text = final.texts[index];
      const bytes = Buffer.from(text, piece.encoding);
      const isRight = piece.today?.bytes.equals(bytes) && !cutOff.has(piece.file.id);
      return isRight || piece.isLeftOut
        ? []
        : [{ ...piece, text, bytes, before: textBefore(piece) }];
    });
    // A file that the draft doesn't hold keeps what the server has, so nothing of it is taken back.
    const replacing = changed.flatMap(({ sent }) => sent ?? []);
    const news =
      source.kind === Kind.Draft ? await this.library.newsFor(shelf, source, replacing) : [];
    const isTakenBack = news.some(({ fileId, known, now }) =>
      takesBack(known, now, changed.find(({ file }) => file.id === fileId)!.text),
    );
    const writes = changed.map(({ name, file, bytes, text, before }) => ({
      name,
      file,
      bytes,
      linesChanged: changedLines(before ?? '', text),
    }));
    return {
      config,
      source,
      plan: {
        files: await Promise.all(
          changed.map(async ({ name, file, sent }, index) => ({
            name,
            linesChanged: writes[index].linesChanged,
            isNew: !isOnServer(file),
            readBy: this.library
              .readersOf(shelf, file.path, config)
              .map((reader) => ({ id: reader.id, title: titleOf(reader) })),
            changedElsewhereSince:
              file.id !== config.id &&
              sent !== null &&
              (await this.changedElsewhereSince(
                config,
                file,
                source.kind === Kind.Draft ? sent.base : sent,
              )),
          })),
        ),
        secrets: filled.effects,
        secretsToChoose: filled.toChoose,
        warnings: [
          ...(isTakenBack ? [TAKES_BACK] : []),
          ...changed.flatMap(({ name, file }) =>
            final.outdated
              .filter((place) => place.name === file.path)
              .map(({ line }) => `Line ${line} of ${name} gets an earlier password, not today's.`),
          ),
          ...(await this.effectsElsewhere(
            shelf,
            config,
            changed.map(({ file, text }) => ({ name: file.path, text })),
          )),
        ],
        problems: [
          ...finalProblems(
            changed.map(({ name, text }) => ({ name, text })),
            changed.flatMap(({ name, before }) =>
              before === null ? [] : [{ name, text: before }],
            ),
            shelf.files.filter(isOnServer).map(({ path }) => path),
          ),
          ...changed.flatMap(({ name, text, bytes, encoding }) =>
            bytes.toString(encoding) === text
              ? []
              : [`${name} was saved in an old text format, which can't hold one of the passwords.`],
          ),
        ],
        expects: Object.fromEntries(pieces.map(({ name, today }) => [name, today?.id ?? null])),
      },
      // A main file never points to a shared file that is still on its way.
      writes: [
        ...writes.filter(({ file }) => file.id !== config.id),
        ...writes.filter(({ file }) => file.id === config.id),
      ],
      sendsWholeDraft: source.kind === Kind.Draft && !pieces.some(({ isLeftOut }) => isLeftOut),
    };
  }

  private async stateOf(
    regimentId: string,
    configId: string,
    change: number,
  ): Promise<{
    shelf: ConfigShelf;
    config: GameConfigFile;
    source: ChangeInfo;
    state: ConfigPart[];
  }> {
    const shelf = await this.library.shelf(regimentId);
    const config = shelf.files.find(({ id, isConfig }) => id === configId && isConfig);
    const [source] = await this.store.changes(regimentId, [change]);
    const isForeign = source?.kind === Kind.Draft && source.configId !== configId;
    if (!config || !source || isForeign) {
      throw new NotFoundException('This version does not exist.');
    }
    const state = await this.library.parts(shelf, config, (ids) =>
      this.store.stateAfter(source, ids),
    );
    if (!state[0].version) {
      throw new NotFoundException('This config was not on the server at that time.');
    }
    return { shelf, config, source, state };
  }

  private async piecesOf(
    shelf: ConfigShelf,
    config: GameConfigFile,
    source: ChangeInfo,
    state: ConfigPart[],
    files: string[] | undefined,
  ): Promise<Piece[]> {
    const fileIds = state.flatMap(({ file }) => (file ? [file.id] : []));
    const live = await this.store.withBytes(this.library.liveVersions(shelf, fileIds));
    const chosen = files && new Set([config.path, ...files.map(importPath)]);
    return state.map(({ name, file, version }) => {
      // What a draft doesn't hold itself is not part of it, whatever the server had then.
      const isOwn =
        version !== null && (source.kind !== Kind.Draft || version.changeId === source.id);
      const isLeftOut = isOwn && chosen !== undefined && !chosen.has(importPath(name));
      return {
        name,
        file,
        today: live.find(({ fileId }) => fileId === file?.id) ?? null,
        sent: isOwn && !isLeftOut ? version : null,
        isLeftOut,
      };
    });
  }

  /** What the new texts of shared files do to the passwords of the other configs that read them. */
  private async effectsElsewhere(
    shelf: ConfigShelf,
    config: GameConfigFile,
    changed: NamedText[],
  ): Promise<string[]> {
    const newTexts = new Map(changed.map(({ name, text }) => [name, text]));
    const readers = new Set(
      changed.flatMap(({ name }) => this.library.readersOf(shelf, name, config)),
    );
    const sentences: string[] = [];
    for (const reader of readers) {
      const { live } = await this.library.todaysTexts(shelf, reader, []);
      const after = live.map(({ name, text }) => ({ name, text: newTexts.get(name) ?? text }));
      const effects = secretEffects(live, after);
      sentences.push(...effects.map((effect) => effectElsewhere(effect, titleOf(reader))));
    }
    return sentences;
  }

  /**
   * A draft has its marks already. The passwords of an earlier state become marks
   * first, or going back would bring a replaced password back with it.
   */
  private withMarks(
    source: ChangeInfo,
    present: (ExactText & Pick<Piece, 'sent'>)[],
    former: FormerPasswords,
  ): string[] {
    const texts = present.map(({ text }) => text);
    if (source.kind === Kind.Draft) return texts;
    const hidden = hideSecrets(texts, this.store.markOf, former);
    // A file that keeps today's text must come out unchanged.
    return present.map(({ sent }, index) => (sent ? hidden[index] : texts[index]));
  }

  /** Whether another config put a new text into a shared file after that version. */
  private async changedElsewhereSince(
    config: GameConfigFile,
    file: GameConfigFile,
    version: Pick<VersionInfo, 'changeId'> | null,
  ): Promise<boolean> {
    const since = version?.changeId ?? 0;
    let before: number | undefined;
    for (;;) {
      const page = await this.store.history(config, [file.id], { before, limit: CHANGES_AT_ONCE });
      const later = page.changes.filter(({ id }) => id > since);
      const isElsewhere = later.some(
        ({ kind, configId, files }) =>
          kind === Kind.Put &&
          configId !== config.id &&
          files.some(({ fileId, liveAt }) => fileId === file.id && liveAt !== null),
      );
      if (isElsewhere) return true;
      if (!page.more || later.length < page.changes.length) return false;
      before = page.changes.at(-1)!.id;
    }
  }
}

function textBefore({ today }: Pick<Piece, 'today'>): string | null {
  return today && textOf(today);
}
