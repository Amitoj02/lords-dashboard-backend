import { Injectable } from '@nestjs/common';
import { isUtf8 } from 'buffer';
import { GameConfigFile } from '../entities/game-config-file.entity';
import {
  ChangeInfo,
  ConfigStoreService,
  TEXTS_AT_ONCE,
  VersionInfo,
  WithBytes,
} from './config-store.service';
import {
  FilledTexts,
  fillSecrets,
  FormerPasswords,
  hasNul,
  hideSecrets,
  holdsRound,
  importPath,
  importsOf,
  NamedText,
  passwordsIn,
  roundProblems,
  TextsToFill,
  valuesByMark,
} from './config-text';

/** One file of a config. `file` is null when the folder never had one of that name. */
export interface ConfigPart {
  /** As written after `import`, or the name of the main file. */
  name: string;
  file: GameConfigFile | null;
  /** Null when the file is not there. */
  version: WithBytes<VersionInfo> | null;
}

/** How whole a text is. A shared file usually has no round, and nothing is wrong with it then. */
export type TextState = 'whole' | 'no_round' | 'half_round' | 'empty';
export type Damage = Exclude<TextState, 'whole'>;

/** Every file of a regiment at one moment. */
export interface ConfigShelf {
  files: GameConfigFile[];
  byPath: ReadonlyMap<string, GameConfigFile>;
  /** The newest text each file had on the server, also of a file that is gone. By file id. */
  live: ReadonlyMap<string, VersionInfo>;
  /** What each file imports by that text, as written. By file id. A text that can't be read has no entry. */
  imports: ReadonlyMap<string, readonly string[]>;
  /** How whole that text is. By file id, and without an entry in the same case. */
  states: ReadonlyMap<string, TextState>;
}

/** Where the passwords of a config come from today. */
export interface TodaysTexts {
  /** What the config has on the server now, the main file first. */
  live: NamedText[];
  /** What else is there now that has passwords for it. See `TextsToFill`. */
  related: NamedText[];
}

/** A file of a draft that has changed on the server since the last text that the draft knows. */
export interface ServerNews {
  fileId: string;
  /** Empty when the draft knows none. */
  known: string;
  now: string;
}

/** Any words, with the first one capitalized: `config-sky-war.txt` is "Sky war". */
export function titleOf({ title, path }: Pick<GameConfigFile, 'title' | 'path'>): string {
  if (title) return title;
  const words = path
    .replace(/\.txt$/, '')
    .replace(/^(?:server)?config[-_ ]+/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return words ? words[0].toUpperCase() + words.slice(1) : path;
}

export function isOnServer({ serverSize }: Pick<GameConfigFile, 'serverSize'>): boolean {
  return serverSize !== null;
}

export interface ExactText {
  text: string;
  encoding: 'utf8' | 'latin1';
}

/**
 * Bytes that are not UTF-8 are read as Latin-1, where every byte is a character
 * and none gets lost. So a file like that can be put back exactly as it was, and
 * a password in it is recognized in the files that have it in UTF-8.
 */
export function exactText({ bytes }: { bytes: Buffer }): ExactText {
  const encoding = isUtf8(bytes) ? 'utf8' : 'latin1';
  return { text: bytes.toString(encoding), encoding };
}

/** For looking at a text. Writing it back takes its encoding as well. */
export function textOf(version: { bytes: Buffer }): string {
  return exactText(version).text;
}

/**
 * The shared files that a config reads. These names go into lists and messages, so
 * a broken line like `import server_password abc` is covered. A config that names
 * itself is one file and not two.
 */
function importNames(text: string, path: string): string[] {
  return importsOf(hideSecrets([text], () => '(hidden)')[0]).filter(
    (name) => importPath(name) !== path,
  );
}

function stateOf(text: string): TextState {
  if (text.trim() === '') return 'empty';
  if (roundProblems(text).length > 0) return 'half_round';
  // No round is ever found in UTF-16, so nobody can say that there is none.
  return holdsRound(text) || hasNul(text) ? 'whole' : 'no_round';
}

/**
 * Which files of a config on the server are not whole, as after an upload that stopped too
 * early, by path. A file that is not there or can't be read is left out.
 */
export function damageOf(
  shelf: ConfigShelf,
  { id, path }: Pick<GameConfigFile, 'id' | 'path'>,
): Map<string, Damage> {
  const paths = [path, ...(shelf.imports.get(id) ?? []).map(importPath)];
  const states = new Map(
    paths.map((each) => {
      const file = shelf.byPath.get(each);
      return [each, file && isOnServer(file) ? shelf.states.get(file.id) : undefined];
    }),
  );
  // Its rounds can stand in a file that it reads, also in one that nobody can look into now.
  const hasNoRound = [...states.values()].every((s) => s === 'no_round' || s === 'empty');
  const isDamaged = (entry: [string, TextState | undefined]): entry is [string, Damage] => {
    const [each, state] = entry;
    if (state === 'no_round') return each === path && hasNoRound;
    return state !== undefined && state !== 'whole';
  };
  return new Map([...states].filter(isDamaged));
}

/** What the list has to know about a text. */
interface TextFacts {
  imports: readonly string[];
  state: TextState;
}

/**
 * Which files make up a config, and which configs read a file. A shared file never
 * imports another one, so one step from the main file finds them all.
 */
@Injectable()
export class ConfigLibraryService {
  /** By version id. A stored text never changes, so neither does what stands in it. */
  private readonly factsByVersion = new Map<string, TextFacts>();
  /** By fingerprint, for the same reason. */
  private readonly passwordsByText = new Map<string, readonly string[]>();

  constructor(private readonly store: ConfigStoreService) {}

  async shelf(regimentId: string): Promise<ConfigShelf> {
    const files = await this.store.files(regimentId);
    const versions = await this.store.newestLive(files.map(({ id }) => id));
    const unread = versions.filter(({ id }) => !this.factsByVersion.has(id));
    // One text that can't be decrypted must not take the list of all configs with it.
    for (const version of await this.store.readable(unread)) {
      const text = textOf(version);
      this.factsByVersion.set(version.id, {
        imports: importNames(text, version.path),
        state: stateOf(text),
      });
    }
    const read = versions.flatMap(({ fileId, id }) => {
      const facts = this.factsByVersion.get(id);
      return facts ? [{ fileId, ...facts }] : [];
    });
    return {
      files,
      byPath: new Map(files.map((file) => [file.path, file])),
      live: new Map(versions.map((version) => [version.fileId, version])),
      imports: new Map(read.map(({ fileId, imports }) => [fileId, imports])),
      states: new Map(read.map(({ fileId, state }) => [fileId, state])),
    };
  }

  /**
   * Every password and webhook that any stored text has or had. One that was
   * replaced, or that another config uses, can still stand in a remark.
   */
  async formerPasswords(regimentId: string): Promise<FormerPasswords> {
    const texts = await this.store.everyText(regimentId);
    const unread = texts.filter(({ fingerprint }) => !this.passwordsByText.has(fingerprint));
    for (let start = 0; start < unread.length; start += TEXTS_AT_ONCE) {
      const batch = unread.slice(start, start + TEXTS_AT_ONCE);
      const readable = await this.store.readable(batch);
      for (const { fingerprint } of batch) this.passwordsByText.set(fingerprint, []);
      for (const version of readable) {
        this.passwordsByText.set(version.fingerprint, passwordsIn(textOf(version)));
      }
    }
    const passwordsOf = (versions: VersionInfo[]) =>
      new Set(versions.flatMap(({ fingerprint }) => this.passwordsByText.get(fingerprint)!));
    return {
      onServer: passwordsOf(texts.filter(({ liveAt }) => liveAt)),
      typed: passwordsOf(texts.filter(({ liveAt }) => !liveAt)),
    };
  }

  /** The other configs on the server that read this file. */
  readersOf(shelf: ConfigShelf, path: string, except: GameConfigFile): GameConfigFile[] {
    return shelf.files.filter(
      (config) =>
        config.isConfig &&
        config.id !== except.id &&
        isOnServer(config) &&
        shelf.imports.get(config.id)?.some((name) => importPath(name) === path),
    );
  }

  /** The files this text of a config imports. A file that is written in two ways comes once. */
  sharedFiles(
    shelf: ConfigShelf,
    { path }: Pick<GameConfigFile, 'path'>,
    mainText: string,
  ): Omit<ConfigPart, 'version'>[] {
    const names = new Map<string, string>();
    for (const name of importNames(mainText, path)) {
      if (!names.has(importPath(name))) names.set(importPath(name), name);
    }
    return [...names].map(([path, name]) => ({ name, file: shelf.byPath.get(path) ?? null }));
  }

  /**
   * A config with its texts, the main file first. `versionsOf` decides which state it
   * is: it gets file ids and answers with one version for each file that was there.
   */
  async parts(
    shelf: ConfigShelf,
    config: GameConfigFile,
    versionsOf: (fileIds: string[]) => Promise<VersionInfo[]>,
  ): Promise<ConfigPart[]> {
    const [main] = await this.store.withBytes(await versionsOf([config.id]));
    if (!main) return [{ name: config.path, file: config, version: null }];

    const shared = this.sharedFiles(shelf, config, textOf(main));
    const ids = shared.flatMap(({ file }) => (file ? [file.id] : []));
    const versions = await this.store.withBytes(ids.length ? await versionsOf(ids) : []);
    return [
      { name: config.path, file: config, version: main },
      ...shared.map((part) => ({
        ...part,
        version: versions.find(({ fileId }) => fileId === part.file?.id) ?? null,
      })),
    ];
  }

  /** The config as it is on the server now. */
  liveParts(shelf: ConfigShelf, config: GameConfigFile): Promise<ConfigPart[]> {
    return this.parts(shelf, config, (ids) => Promise.resolve(this.liveVersions(shelf, ids)));
  }

  /** What the server has now of these files. Those that are gone are left out. */
  liveVersions(shelf: ConfigShelf, fileIds: string[]): VersionInfo[] {
    return shelf.files.flatMap((file) => {
      const version = shelf.live.get(file.id);
      return version && isOnServer(file) && fileIds.includes(file.id) ? [version] : [];
    });
  }

  /**
   * What somebody has changed on the server in these files of a draft without the draft knowing.
   * It knows the text that it was made from, and a later one that came with a put of this draft
   * or of a draft that it was made from. Going back to the first after such a put is news too.
   */
  async newsFor(
    shelf: ConfigShelf,
    draft: ChangeInfo,
    files: VersionInfo[],
  ): Promise<ServerNews[]> {
    const later = files.flatMap(({ fileId, base }) =>
      this.liveVersions(shelf, [fileId])
        .filter(({ id }) => id !== base?.id)
        .map((now) => ({ now, base })),
    );
    if (later.length === 0) return [];
    const puts = await this.store.newestPut(
      later.map(({ now }) => now.fileId),
      await this.draftsUpTo(draft),
    );
    const news = later.flatMap(({ now, base }) => {
      const put = puts.find(({ fileId }) => fileId === now.fileId);
      const known = put && put.changeId > (base?.changeId ?? 0) ? put : base;
      return known?.fingerprint === now.fingerprint ? [] : [{ now, known }];
    });
    // Without the old text, all of the new one counts as changed.
    const readable = await this.store.readable(
      news.flatMap(({ now, known }) => (known ? [now, { ...known, path: now.path }] : [now])),
    );
    const texts = new Map(readable.map((version) => [version.id, textOf(version)]));
    return news.map(({ now, known }) => ({
      fileId: now.fileId,
      known: texts.get(known?.id ?? '') ?? '',
      now: texts.get(now.id) ?? '',
    }));
  }

  /** A draft and those that it was made from, one after the other. */
  private async draftsUpTo({ id, configId, sourceChangeId }: ChangeInfo): Promise<number[]> {
    const sources = await this.store.draftSources(configId!);
    const drafts = [id];
    let next = sourceChangeId;
    while (next !== null && sources.has(next)) {
      drafts.push(next);
      next = sources.get(next) ?? null;
    }
    return drafts;
  }

  /** The texts that decide which passwords a config with these files gets today. */
  async todaysTexts(
    shelf: ConfigShelf,
    config: GameConfigFile,
    fileIds: string[],
  ): Promise<TodaysTexts> {
    const parts = await this.liveParts(shelf, config);
    const live = parts.flatMap(({ file, version }) =>
      file && version ? [{ name: file.path, text: textOf(version) }] : [],
    );
    const others = fileIds.filter((id) => !parts.some(({ file }) => file?.id === id));
    // Once it was on the server itself, its original says nothing about it anymore.
    const original = shelf.live.has(config.id) ? null : config.copiedFromId;
    const related = await this.store.withBytes(
      this.liveVersions(shelf, original ? [...others, original] : others),
    );
    return {
      live,
      related: related.map((version) => ({
        name: version.fileId === original ? config.path : version.path,
        text: textOf(version),
      })),
    };
  }

  /** Puts the passwords in. For values that the texts at hand don't have, it looks further back. */
  async fill(
    regimentId: string,
    fileIds: string[],
    input: Omit<TextsToFill, 'markFor'> & { former: FormerPasswords },
  ): Promise<FilledTexts> {
    const origins = [...input.origins];
    const lost = new Set<string>();
    for (;;) {
      const filled = fillSecrets({ ...input, origins, markFor: this.store.markOf });
      const mark = filled.unknown.find((unknown) => !lost.has(unknown));
      if (!mark) return filled;
      const text = await this.textWithMark(regimentId, mark, fileIds, input.former);
      if (text === null || origins.includes(text)) lost.add(mark);
      else origins.push(text);
    }
  }

  /** A stored text in which the value of a mark stands, or null when there is none. */
  async textWithMark(
    regimentId: string,
    mark: string,
    firstIn: string[],
    former: FormerPasswords,
  ): Promise<string | null> {
    const found = await this.store.resolveMark(regimentId, mark, firstIn, (text) => {
      const marks = valuesByMark([text], this.store.markOf, former).keys();
      return new Map([...marks].map((each) => [each, text]));
    });
    return found && found.value;
  }
}
