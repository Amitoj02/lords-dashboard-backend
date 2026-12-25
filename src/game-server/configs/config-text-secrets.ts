import { ConfigLine, importPath, linesOf, NamedText, withoutNote } from './config-text-lines';
import { isGameName, takesAnyWords, takesGameNames } from './config-text-names';

/*
 * The editor in the browser finds passwords by the same rules, in its file `secret-parts.ts`.
 * A change here has to be made there too, or one side shows what the other one hides. The tests
 * of both run the examples in `hidden-parts.json`.
 */

/** Makes the mark for a value: `KEPT-VALUE-` and 16 letters, digits, `-` or `_`. Equal values need equal marks. */
export type MarkFor = (value: string) => string;

/** Each secret setting, with the text that may stand in a file in place of its value. */
const PLACEHOLDERS: Readonly<Record<string, string>> = {
  server_admin_password: '<ADMIN_PASSWORD>',
  server_password: '<SERVER_PASSWORD>',
  discord_webhook_warning_id: '<WEBHOOK_ID>',
  discord_webhook_warning_token: '<WEBHOOK_TOKEN>',
  discord_webhook_banmute_id: '<WEBHOOK_ID>',
  discord_webhook_banmute_token: '<WEBHOOK_TOKEN>',
  'rc login': '<ADMIN_PASSWORD>',
};
export const SECRET_SETTINGS: readonly string[] = Object.keys(PLACEHOLDERS);

const NAMES = SECRET_SETTINGS.filter((name) => name !== 'rc login').join('|');
/** A line that sets a secret, also one that a `#` or `//` switches off. */
const SETS_SECRET = new RegExp(
  `^(\\s*(?:(?:#|//)[#/\\s]*)?)(?:(?:rc\\s+set\\s+)?(${NAMES})|rc\\s+login)(?=\\s|$)\\s*`,
  'i',
);
const NAMES_SECRET = new RegExp(`(?:${NAMES})[\\s=:]*`, 'i');
const NAMED_PLACEHOLDER = new RegExp(`<(?:${NAMES})>|__(?:${NAMES})__`, 'gi');
/** How the address of a Discord webhook begins. Its ID and its token follow. */
const WEBHOOK = /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\//gi;
/** One of the two. With both, anybody can write into the channel, so they are secret in every line. */
const WEBHOOK_PART = new RegExp(`(?<=${WEBHOOK.source}(?:[^\\s/]*/)?)[\\w-]+`, 'gi');
/** A blank, `=` or `:` in the path can stand before a password: `import server_password abc.txt`. */
const IMPORTS_FILE = /^\s*import\s+[^\s=:]+\.txt(?=\s*$|\s+(?:#|\/\/))/i;

const MARK_START = 'KEPT-VALUE-';
const MARK = /KEPT-VALUE-[\w-]{16}/g;
/** A mark that somebody shortened is still one that must not reach the server. */
const WHOLE_OR_DAMAGED_MARK = /KEPT-VALUE-(?:[\w-]{16})?/g;

/** Shorter values are ordinary words and numbers too often to be hidden in other lines. */
const SHORTEST_HIDDEN_ELSEWHERE = 6;

/** Passwords and webhooks from other texts, such as those that were replaced. */
export interface FormerPasswords {
  /** Those that the server has or had. */
  onServer: ReadonlySet<string>;
  /** Those that somebody typed into a draft. */
  typed: ReadonlySet<string>;
}
const NONE: FormerPasswords = { onServer: new Set(), typed: new Set() };

function isMark(value: string): boolean {
  return /^KEPT-VALUE-[\w-]{16}$/.test(value);
}

/**
 * Text such as `<SERVER_PASSWORD>` or `__SERVER_PASSWORD__`, which only stands for a value. Text
 * that only looks like one may be a real password, so it doesn't count. `(hidden)` is what the
 * editor writes into other lines of a copy without passwords.
 */
function isPlaceholder(value: string): boolean {
  return /^(?:<[^<>\d]+>|__(?:[A-Z]+_)*(?:PASSWORD|TOKEN|ID)__|\(hidden\))$/.test(value);
}

interface Secret {
  /** The setting that the line sets. Null when the value only follows the name of one in other words. */
  setting: string | null;
  /** False when the line is a comment. */
  on: boolean;
  line: number;
  /** Where the setting starts in the file, behind any `#`. */
  nameStart: number;
  value: string;
  /** Where the value starts in the file. */
  start: number;
}

/** At the same length, so that places in the text stay right. No value holds a line break. */
function blank(found: string): string {
  return '\n'.repeat(found.length);
}

/** Where a value starts that follows the name of a secret setting anywhere in a line. */
function startOfLooseValue(line: string): number | null {
  const starts: number[] = [];
  // A shared file can be called `server_password.txt`. Only a note behind it can tell a password.
  const text = line.replace(IMPORTS_FILE, blank);
  // What follows `<SERVER_PASSWORD>` in a note isn't a password.
  const named = NAMES_SECRET.exec(text.replace(NAMED_PLACEHOLDER, blank));
  if (named) starts.push(named.index + named[0].length);
  // `rc login` can also be the second command of a line: `rc broadcast Hi; login ...`.
  const command = text.search(/\brc\b/i);
  const login = command < 0 ? null : /\blogin\b[\s=:]*/i.exec(text.slice(command));
  if (login) starts.push(command + login.index + login[0].length);
  return starts.length > 0 ? Math.min(...starts) : null;
}

function secretOf(line: ConfigLine): Secret | null {
  const sets = SETS_SECRET.exec(line.text);
  const start = sets ? sets[0].length : startOfLooseValue(line.text);
  if (start === null) return null;
  return {
    setting: sets ? (sets[2]?.toLowerCase() ?? 'rc login') : null,
    on: !line.isComment,
    line: line.number,
    nameStart: line.start + (sets?.[1].length ?? 0),
    value: line.text.slice(start).trimEnd(),
    start: line.start + start,
  };
}

function secretsOf(text: string): Secret[] {
  return linesOf(text)
    .map(secretOf)
    .filter((secret) => secret !== null);
}

interface Piece {
  start: number;
  end: number;
}

/** What has to be hidden of a value: all of it, except marks that already stand in it. */
function piecesOf({ value, start }: Pick<Secret, 'value' | 'start'>): Piece[] {
  if (isPlaceholder(value)) return [];
  const pieces: Piece[] = [];
  let at = 0;
  for (const text of value.split(new RegExp(`(${MARK.source})`))) {
    const words = text.trim();
    if (words !== '' && !isMark(text)) {
      const from = start + at + text.indexOf(words);
      pieces.push({ start: from, end: from + words.length });
    }
    at += text.length;
  }
  return pieces;
}

/** The same for the webhooks whose address stands in a line. */
function webhookPiecesOf(line: ConfigLine): Piece[] {
  return [...line.text.matchAll(WEBHOOK_PART)].flatMap(({ 0: value, index }) =>
    piecesOf({ value, start: line.start + index }),
  );
}

/** What is secret in a line, whatever stands in the others. */
function ownPiecesOf(line: ConfigLine): Piece[] {
  const secret = secretOf(line);
  return [...(secret ? piecesOf(secret) : []), ...webhookPiecesOf(line)];
}

/** A value as it may stand in other lines, if it is long enough to be looked for there. */
function formsOf(value: string): string[] {
  const password = withoutNote(value);
  // With `;` a second console command follows.
  return [value, password, password.split(';', 1)[0].trimEnd()].filter(
    (form) => form.length >= SHORTEST_HIDDEN_ELSEWHERE && !isPlaceholder(form),
  );
}

/**
 * Finds all values in one pass over a text. Looking for one after the other would
 * hold up every other request when there are thousands of them.
 */
class ValueFinder {
  /** By how a value begins: the lengths of those that begin like that, the longest first. */
  private readonly lengths = new Map<string, number[]>();

  constructor(private readonly values: ReadonlySet<string>) {
    for (const value of [...values].sort((a, b) => b.length - a.length)) {
      const start = value.slice(0, SHORTEST_HIDDEN_ELSEWHERE);
      const lengths = this.lengths.get(start) ?? [];
      if (lengths.at(-1) !== value.length) this.lengths.set(start, [...lengths, value.length]);
    }
  }

  /** The length of the longest value that stands there, or 0. */
  private lengthAt(text: string, at: number, cuts: Uint8Array): number {
    const lengths = this.lengths.get(text.slice(at, at + SHORTEST_HIDDEN_ELSEWHERE)) ?? [];
    const fits = lengths.filter((length) => at + length <= text.length && !cuts[at + length]);
    return fits.find((length) => this.values.has(text.slice(at, at + length))) ?? 0;
  }

  /** Leaves out what would cover only a part of one of the `whole` pieces. */
  piecesIn(text: string, whole: readonly Piece[] = []): Piece[] {
    const found: Piece[] = [];
    if (this.values.size === 0) return found;
    const cuts = new Uint8Array(text.length + 1);
    for (const { start, end } of whole) cuts.fill(1, start + 1, end);
    for (let start = 0; start < text.length; start++) {
      const length = cuts[start] ? 0 : this.lengthAt(text, start, cuts);
      if (length > 0) found.push({ start, end: start + length });
    }
    return found;
  }
}

/**
 * The text with everything blanked out in which a value is not looked for: marks,
 * the names and placeholders of secret settings, and the paths of shared files. No
 * path is a secret: a regiment that uses `training` as its password may also have a
 * folder of that name.
 */
function searchable(text: string, lines: readonly ConfigLine[]): string {
  const blanked: Piece[] = [];
  for (const line of lines) {
    const secret = secretOf(line);
    if (secret?.setting) {
      // With a mark in it, a placeholder would look like a password that somebody typed.
      const end = isPlaceholder(secret.value) ? line.start + line.text.length : secret.start;
      blanked.push({ start: line.start, end });
    } else if (line.name === 'import') {
      blanked.push({ start: line.start, end: line.start + withoutNote(line.text).length });
    }
  }
  return blankedOut(text, blanked).replace(MARK, blank);
}

/**
 * The names of settings, maps, sides and the like in a rule. A password can be such
 * a word as well, but the rule doesn't tell it, and without the name the browser
 * could not read the rule.
 */
function namesIn(line: ConfigLine, values: ReadonlySet<string>): Piece[] {
  const names: Piece[] = [];
  const first = /^\s*!?\w+(?=\s|$)/.exec(line.text)?.[0];
  // Somebody may have left the password on a line of its own.
  if (first?.includes('_') && !values.has(first.trimStart())) {
    names.push({ start: line.start, end: line.start + first.length });
  }
  if (!takesGameNames(line)) return names;
  for (const { 0: word, index } of withoutNote(line.text).matchAll(/\S+/g)) {
    const start = line.start + index;
    if (isGameName(word)) names.push({ start, end: start + word.length });
  }
  return names;
}

/** What is not a part of one of the names. Both lists are in order. */
function outside(names: readonly Piece[], found: readonly Piece[]): Piece[] {
  let next = 0;
  return found.filter(({ start, end }) => {
    while (names[next]?.end <= start) next++;
    const name = names[next];
    return !name || start < name.start || end > name.end;
  });
}

/** What is left of it where a password that was replaced may still stand: the words that people chose. */
function onlyOwnWords(text: string, lines: readonly ConfigLine[]): string {
  const others = lines.filter((line) => !line.isComment && !takesAnyWords(line));
  return blankedOut(
    text,
    others.map((line) => ({ start: line.start, end: line.start + withoutNote(line.text).length })),
  );
}

/** The text at the same length, without these pieces. */
function blankedOut(text: string, pieces: Piece[]): string {
  let result = '';
  for (const { start, end } of pieces.sort((a, b) => a.start - b.start)) {
    if (end <= result.length) continue;
    result += text.slice(result.length, Math.max(start, result.length));
    result += blank(text.slice(result.length, end));
  }
  return result + text.slice(result.length);
}

/** Two values can overlap. Hiding only one of them would show the rest of the other. */
function joined(found: Piece[]): Piece[] {
  const pieces: Piece[] = [];
  for (const { start, end } of found.sort((a, b) => a.start - b.start)) {
    const last = pieces.at(-1);
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else pieces.push({ start, end });
  }
  return pieces;
}

/**
 * Everything that has to be hidden in each of a config's texts, in order.
 *
 * What was only typed never counts where it covers a part of a password that the server has or
 * had. Otherwise the way in which that one is hidden would tell whether a guess overlaps with it.
 */
function hiddenPieces(texts: readonly string[], former: FormerPasswords): Piece[][] {
  const own = texts.map((text) => linesOf(text).flatMap(ownPiecesOf));
  const values = new Set(
    texts.flatMap((text, index) =>
      own[index].flatMap(({ start, end }) => formsOf(text.slice(start, end))),
    ),
  );
  /** For the ones in use, and for those of before. */
  const findersOf = (isOnServer: boolean, before: ReadonlySet<string>) => {
    const inUse = [...values].filter((value) => former.onServer.has(value) === isOnServer);
    return [new Set(inUse), before].map((each) => new ValueFinder(each));
  };
  const [ofServer, typed] = [findersOf(true, former.onServer), findersOf(false, former.typed)];
  return texts.map((text, index) => {
    const lines = linesOf(text);
    const names = lines.flatMap((line) => namesIn(line, values));
    const searched = searchable(text, lines);
    const ownWords = onlyOwnWords(searched, lines);
    const find = ([inUse, before]: ValueFinder[], whole?: readonly Piece[]) => [
      ...outside(names, inUse.piecesIn(searched, whole)),
      ...outside(names, before.piecesIn(ownWords, whole)),
    ];
    const pieces = joined([...own[index], ...find(ofServer)]);
    return joined([...pieces, ...find(typed, pieces)]);
  });
}

/**
 * The passwords and webhooks of a text, in every form in which they may stand
 * elsewhere. For remembering them when they are replaced.
 */
export function passwordsIn(text: string): string[] {
  const behindSettings = secretsOf(text)
    .filter(({ setting }) => setting !== null)
    .flatMap(piecesOf);
  const inAddresses = linesOf(text).flatMap(webhookPiecesOf);
  return [...behindSettings, ...inAddresses].flatMap(({ start, end }) =>
    formsOf(text.slice(start, end)),
  );
}

/**
 * How many lines hold a password or webhook, or something that looks like one. A line
 * with several addresses counts as several, or it could hold any number of them.
 */
export function secretLineCount(text: string): number {
  return linesOf(text)
    .map((line) => Math.max(secretOf(line) ? 1 : 0, line.text.match(WEBHOOK)?.length ?? 0))
    .reduce((sum, count) => sum + count, 0);
}

interface Edit extends Piece {
  text: string;
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  let result = '';
  let at = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    result += text.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return result + text.slice(at);
}

/**
 * Puts a mark in place of every secret value in the texts of one config. Pass all
 * texts that go out together in one call: what stands behind a secret setting in
 * one of them is hidden in all.
 *
 * `former` passwords are hidden only where people write words of their own: in
 * remarks, in texts for players, and in lines for mods and the console. One of
 * them may be the name of a map, which must not stay hidden for ever.
 */
export function hideSecrets(
  texts: readonly string[],
  markFor: MarkFor,
  former: FormerPasswords = NONE,
): string[] {
  const pieces = hiddenPieces(texts, former);
  return texts.map((text, index) =>
    applyEdits(
      text,
      pieces[index].map(({ start, end }) => ({
        start,
        end,
        text: markFor(text.slice(start, end)),
      })),
    ),
  );
}

export interface KnownValue {
  value: string;
  /** The setting it stands behind, for the audit log. Null when it only stands in other words. */
  setting: string | null;
  /** Which of the texts it was found in. */
  text: number;
}

/** The value behind every mark that {@link hideSecrets} makes for these texts. */
export function valuesByMark(
  texts: readonly string[],
  markFor: MarkFor,
  former: FormerPasswords = NONE,
): Map<string, KnownValue> {
  const values = new Map<string, KnownValue>();
  const pieces = hiddenPieces(texts, former);
  texts.forEach((text, index) => {
    const settings = new Map(secretsOf(text).map((secret) => [secret.start, secret]));
    for (const { start, end } of pieces[index]) {
      const value = text.slice(start, end);
      const secret = settings.get(start);
      const setting = secret?.value === value ? secret.setting : null;
      const mark = markFor(value);
      const known = values.get(mark);
      if (!known || (known.setting === null && setting !== null)) {
        values.set(mark, { value, setting, text: index });
      }
    }
  });
  return values;
}

export interface MarkPlace {
  /** Never goes into a message, a log or the audit log. */
  mark: string;
  line: number;
  /** The setting whose whole value the mark is. Null when it stands anywhere else. */
  setting: string | null;
  /** False when the line is a comment. */
  on: boolean;
}

/** What hides a value again that comes back into a place. A higher one hides all that a lower one does. */
enum Cover {
  /** The name of a shared file is never hidden. */
  None,
  /** In a line for the game, today's passwords are. */
  Today,
  /** In a remark and in a text for players, those of earlier times are as well. */
  Former,
  /** Behind the name of a secret setting and in the address of a webhook, everything is. */
  All,
}

/** Tells the cover of a place in a line, by where in the line it is. */
function coverIn(line: ConfigLine, secret: Secret | null): (index: number) => Cover {
  const withoutAddresses = line.text.replace(WEBHOOK_PART, blank);
  const noteStart = line.isComment || takesAnyWords(line) ? 0 : withoutNote(line.text).length;
  // As `importsOf` reads it: in `import # note`, the note is the name of the file.
  const valueStart = line.text.trimEnd().length - line.value.length;
  const fileEnd = line.name === 'import' ? valueStart + withoutNote(line.value).length : 0;
  return (index) => {
    const isNamed = secret !== null && line.start + index >= secret.start;
    if (isNamed || withoutAddresses[index] === '\n') return Cover.All;
    if (index < fileEnd) return Cover.None;
    return index < noteStart ? Cover.Today : Cover.Former;
  };
}

interface FoundMark extends MarkPlace, Piece {
  cover: Cover;
  nameStart: number;
  /**
   * What tells the line apart from others: its first word, and for `rc` all that stands before
   * the mark. Of an address only what stands before its first slash, because the mark is in it.
   */
  lineKey: string;
}

function findMarks(text: string): FoundMark[] {
  if (!text.includes(MARK_START)) return [];
  return linesOf(text).flatMap((line) => {
    if (!line.text.includes(MARK_START)) return [];
    const secret = secretOf(line);
    const coverAt = coverIn(line, secret);
    return [...line.text.matchAll(WHOLE_OR_DAMAGED_MARK)].map(({ 0: mark, index }) => {
      const before = line.text.slice(0, index).replace(/^[\s#/]+/, '');
      const [word] = line.text.replace(/^[\s#/]+/, '').split(/[\s/]/, 1);
      return {
        mark,
        line: line.number,
        setting: isMark(mark) && secret?.value === mark ? secret.setting : null,
        on: !line.isComment,
        start: line.start + index,
        end: line.start + index + mark.length,
        cover: coverAt(index),
        nameStart: secret?.nameStart ?? line.start,
        lineKey: (word.toLowerCase() === 'rc' ? before : word).toLowerCase(),
      };
    });
  });
}

export function marksIn(text: string): MarkPlace[] {
  return findMarks(text).map(({ mark, line, setting, on }) => ({ mark, line, setting, on }));
}

/**
 * The marks of what somebody typed into a draft, from its stored text and what {@link hideSecrets}
 * makes of that. All other values are marks in the stored text already.
 */
export function marksOfTyped(stored: string, hidden: string): string[] {
  const kept = new Set(findMarks(stored).map(({ mark }) => mark));
  const shown = new Set(findMarks(hidden).map(({ mark }) => mark));
  return [...shown].filter((mark) => !kept.has(mark));
}

/**
 * Marks that stand where the browser was not given them. A mark becomes the
 * password again later, so one that was copied into the welcome message would
 * show it to everybody. It may stand as the value of a secret setting, and in a
 * line that had it before, whatever else was changed in that line, as long as the
 * password is hidden there as well as it was.
 */
export function misplacedMarks(sent: string, given: readonly string[]): MarkPlace[] {
  const placeOf = ({ mark, lineKey }: FoundMark): string => `${mark} ${lineKey}`;
  const covers = new Map<string, Cover>();
  for (const found of given.flatMap(findMarks)) {
    if (found.setting !== null || found.cover === Cover.None) continue;
    const place = placeOf(found);
    covers.set(place, Math.min(found.cover, covers.get(place) ?? Cover.All));
  }
  return findMarks(sent)
    .filter((found) => {
      const before = covers.get(placeOf(found));
      return found.setting === null && (before === undefined || found.cover < before);
    })
    .map(({ mark, line, setting, on }) => ({ mark, line, setting, on }));
}

export interface DraftToStore {
  /** The texts the browser sent. */
  sent: readonly string[];
  /** The config's files on the server now. */
  live: readonly string[];
  /** The stored texts of the draft the page started from, and of one it replaces. */
  drafts: readonly string[];
  /** Other stored texts that the page may have shown, such as an earlier state. */
  earlier: readonly string[];
  /** As for {@link hideSecrets}. */
  former?: FormerPasswords;
  markFor: MarkFor;
}

export interface StorableDraft {
  texts: string[];
  /** Marks that none of the texts can explain. A draft with one of them can't be stored. */
  unknown: string[];
}

/**
 * Prepares a draft for storing. A password that nobody touched stays a mark, so
 * that putting the draft on the server later uses the password of that day and
 * never brings a replaced one back. A password that somebody typed or moved is
 * stored as its value, because the server doesn't have it there.
 */
export function settleMarks(input: DraftToStore): StorableDraft {
  const { sent, live, drafts, earlier, former, markFor } = input;
  const typed = valuesByMark(drafts, markFor, former);
  const onServer = valuesByMark(live, markFor, former);
  const before = valuesByMark(earlier, markFor, former);
  const placeOf = ({ mark, setting, on }: Omit<MarkPlace, 'line'>) => `${mark} ${setting} ${on}`;
  const placesIn = (texts: readonly string[]) =>
    new Set(
      texts.flatMap(secretsOf).map((secret) => placeOf({ ...secret, mark: markFor(secret.value) })),
    );
  const livePlaces = placesIn(live);
  const earlierPlaces = placesIn(earlier);
  const keptPlaces = new Set(drafts.flatMap(findMarks).map(placeOf));
  const unknown = new Set<string>();

  /** The new text for a mark, or null to leave the mark where it is. */
  const settle = (found: FoundMark): string | null => {
    const { mark, setting, on } = found;
    const isIn = (places: Set<string>) =>
      places.has(placeOf(found)) || places.has(placeOf({ mark, setting, on: !on }));
    if (setting === null) {
      if (onServer.has(mark)) return null;
      if (typed.has(mark)) return typed.get(mark)!.value;
      if (isIn(keptPlaces) || before.has(mark)) return null;
    } else {
      // Switching on a line that is switched off on the server is a choice like typing the password.
      if (on ? livePlaces.has(placeOf(found)) : isIn(livePlaces)) return null;
      if (typed.has(mark)) return typed.get(mark)!.value;
      if (keptPlaces.has(placeOf(found))) return null;
      if (onServer.has(mark)) return onServer.get(mark)!.value;
      if (isIn(keptPlaces) || isIn(earlierPlaces)) return null;
      if (before.has(mark)) return before.get(mark)!.value;
    }
    unknown.add(mark);
    return null;
  };

  const texts = sent.map((text) =>
    applyEdits(
      text,
      findMarks(text).flatMap((found) => {
        const value = settle(found);
        return value === null ? [] : [{ start: found.start, end: found.end, text: value }];
      }),
    ),
  );
  return { texts, unknown: [...unknown] };
}

export type SecretChoice = 'old' | 'off';

export interface TextsToFill {
  /** The whole config as it will be on the server, the main file first. A file that stays as it is has today's text. */
  texts: readonly NamedText[];
  /** The config's files on the server now, the main file first. Empty for one that is not there. */
  live: readonly NamedText[];
  /**
   * More texts of today that have the passwords of this config: shared files that
   * it is about to read, and the original of a copy, under the name of the copy.
   */
  related?: readonly NamedText[];
  /** Stored texts that the marks were made from. */
  origins: readonly string[];
  /** As for {@link hideSecrets}. */
  former?: FormerPasswords;
  /** What the officer chose for the settings in `toChoose`. */
  choices?: Readonly<Record<string, SecretChoice>>;
  markFor: MarkFor;
}

export interface SecretEffect {
  name: string;
  effect: 'switched_on' | 'switched_off' | 'changed';
}

export interface FilledTexts {
  /** Ready for the server, unless `toChoose` or `unknown` names something. Then marks are left in them. */
  texts: string[];
  /** Settings by name, for which there is no clear value today. They need an entry in `choices`. */
  toChoose: string[];
  /** What the texts do to the passwords and webhooks, compared with today. */
  effects: SecretEffect[];
  /** Other lines that get a password which none of today's texts has anymore. */
  outdated: { name: string; line: number }[];
  /** Marks that were not made from any of the given texts. */
  unknown: string[];
}

function isPassword(value: string): boolean {
  return value !== '' && !isPlaceholder(withoutNote(value)) && !isMark(value);
}

/** The values of a setting on switched-on lines, in order. */
function valuesInUse(secrets: readonly Secret[], setting: string): string[] {
  return secrets
    .filter((secret) => secret.on && secret.setting === setting && isPassword(secret.value))
    .map((secret) => secret.value);
}

/** The secrets of a config in the order in which the server reads them. */
function inReadingOrder([main, ...shared]: readonly NamedText[]): Secret[] {
  if (!main) return [];
  const byPath = new Map(shared.map(({ name, text }) => [importPath(name), secretsOf(text)]));
  return linesOf(main.text).flatMap((line) => {
    if (line.name === 'import') return byPath.get(importPath(withoutNote(line.value))) ?? [];
    return secretOf(line) ?? [];
  });
}

/** What changes in the passwords and webhooks of a config. Its main file comes first. */
export function secretEffects(
  before: readonly NamedText[],
  after: readonly NamedText[],
): SecretEffect[] {
  const [old, now] = [before, after].map(inReadingOrder);
  return SECRET_SETTINGS.flatMap((name): SecretEffect[] => {
    const [oldValues, newValues] = [old, now].map((secrets) => valuesInUse(secrets, name));
    if (oldValues.length === 0 && newValues.length === 0) return [];
    if (oldValues.length === 0) return [{ name, effect: 'switched_on' }];
    if (newValues.length === 0) return [{ name, effect: 'switched_off' }];
    // Of two values one wins, so their order counts. How often one is repeated does not.
    const different = [oldValues, newValues].map((values) => [...new Set(values)].join('\n'));
    const isSame = different[0] === different[1] && oldValues.at(-1) === newValues.at(-1);
    return isSame ? [] : [{ name, effect: 'changed' }];
  });
}

/**
 * Puts values back in place of all marks. Texts from the history go through
 * {@link hideSecrets} first, or their old passwords count as typed.
 *
 * A switched-on line gets its own value if that is still in use, and otherwise
 * today's. So a password that leaked and was replaced doesn't come back with an
 * old draft or an old version, even if a switched-off line still holds it. "In
 * use" is about the same file first: two files of a config can have a password
 * each, and one of them may still have the old one.
 */
export function fillSecrets(input: TextsToFill, write = (value: string) => value): FilledTexts {
  const { live, related = [], origins, former, choices = {}, markFor } = input;
  const today = [...live, ...related];
  const secretsToday = today.flatMap(({ name, text }) =>
    secretsOf(text).map((secret) => ({ ...secret, path: importPath(name) })),
  );
  const todaysTexts = today.map(({ text }) => text);
  const known = valuesByMark([...todaysTexts, ...origins], markFor, former);
  const toChoose = new Set<string>();
  const unknown = new Set<string>();
  const outdated: FilledTexts['outdated'] = [];
  /** Settings of which it is not known yet what they will be. */
  const open = new Set<string>();

  const fill = (name: string, found: FoundMark): Edit[] => {
    const { mark, setting, on, start, end, nameStart } = found;
    const old = known.get(mark)?.value;
    const put = (value: string | undefined): Edit[] => {
      if (value !== undefined) return [{ start, end, text: write(value) }];
      if (!known.has(mark)) unknown.add(mark);
      if (setting !== null && on) open.add(setting);
      return [];
    };
    if (setting === null) {
      // Not today's password instead: players may be able to read this line.
      if (old !== undefined && !todaysTexts.some((text) => text.includes(old))) {
        outdated.push({ name, line: found.line });
      }
      return put(old);
    }

    const all = secretsToday.filter((secret) => secret.setting === setting);
    const ownInUse = valuesInUse(
      all.filter(({ path }) => path === importPath(name)),
      setting,
    );
    const inUse = new Set(ownInUse.length > 0 ? ownInUse : valuesInUse(all, setting));
    const isThere = all.some((secret) => secret.value === old);
    if ((isThere && !on) || inUse.has(old ?? '')) return put(old);
    if (inUse.size === 1) return put([...inUse][0]);
    // On a switched-off line the old value does nothing, so there is nothing to choose.
    if (!on || (isThere && inUse.size === 0) || choices[setting] === 'old') return put(old);
    if (choices[setting] === 'off') {
      return [
        // Some hosts switch `#server_password` on again at every start, but not with a blank.
        { start: nameStart, end: nameStart, text: '# ' },
        { start, end, text: PLACEHOLDERS[setting] },
      ];
    }
    toChoose.add(setting);
    return put(undefined);
  };
  const texts = input.texts.map(({ name, text }) =>
    applyEdits(
      text,
      findMarks(text).flatMap((found) => fill(name, found)),
    ),
  );
  const filled = input.texts.map(({ name }, index) => ({ name, text: texts[index] }));
  return {
    texts,
    toChoose: [...toChoose],
    effects: secretEffects(live, filled).filter(({ name }) => !open.has(name)),
    outdated,
    unknown: [...unknown],
  };
}

/**
 * The same texts with the marks of the passwords that {@link fillSecrets} puts in. For looking
 * at an old text: with its own marks, a password that was replaced since would look like a
 * change, and the button that shows it would tell the old one.
 */
export function withTodaysMarks(input: Omit<TextsToFill, 'origins' | 'choices'>): string[] {
  return fillSecrets({ ...input, origins: [] }, input.markFor).texts;
}

export type SecretFault =
  | { fault: 'mark'; line: number; setting: string | null }
  | { fault: 'placeholder'; line: number; setting: string };

/** What keeps a text from working on the server: marks, and placeholders on switched-on lines. */
export function secretFaults(text: string): SecretFault[] {
  const marks = findMarks(text).map(({ line, setting }): SecretFault => ({
    fault: 'mark',
    line,
    setting,
  }));
  const placeholders = secretsOf(text).flatMap(({ setting, on, line, value }): SecretFault[] =>
    setting !== null && on && isPlaceholder(withoutNote(value))
      ? [{ fault: 'placeholder', line, setting }]
      : [],
  );
  return [...marks, ...placeholders];
}
