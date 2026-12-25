import { isUtf8 } from 'buffer';

/**
 * The text of a file, or null when it is not plain text in UTF-8. A byte order
 * mark stays in the text, so {@link encodeText} gives the same bytes back.
 */
export function decodeText(bytes: Buffer): string | null {
  return isUtf8(bytes) && !hasNul(bytes) ? bytes.toString('utf8') : null;
}

/**
 * Whether a file holds a NUL byte, as every letter does in UTF-16. No password can
 * be found between them, so such a file is never shown and never put on the server.
 */
export function hasNul(content: Buffer | string): boolean {
  return content.includes('\0');
}

export function encodeText(text: string): Buffer {
  return Buffer.from(text, 'utf8');
}

export interface NamedText {
  /** As written after `import`, or the main file's name. */
  name: string;
  text: string;
}

/** `text` and `ending` of all lines, joined, are the file again. */
export interface ConfigLine {
  /** Counted from 1. */
  number: number;
  /** Where the line starts in the file. */
  start: number;
  text: string;
  ending: string;
  isComment: boolean;
  /** The first word in lower case. The game's own files never differ in case only. */
  name: string;
  /** What follows the name, without the blanks around it. */
  value: string;
}

/**
 * The editor in the browser reads lines the same way. A change here has to be made
 * there too. Only two things differ:
 *  - Any blank ends a word here, or a password behind a no-break space would be
 *    overlooked. The editor only knows spaces and tabs.
 *  - A note is a value here when a name has no other one, so `import #x` reads a
 *    file called `#x`. For the editor that line names no file.
 */
export function linesOf(text: string): ConfigLine[] {
  const lines: ConfigLine[] = [];
  for (const match of text.matchAll(/([^\r\n]*)(\r\n|\r|\n)|[^\r\n]+$/g)) {
    const [whole, content = whole, ending = ''] = match;
    // `\s` includes the byte order mark, which would otherwise become part of the first name.
    const [lead, name] = /^\s*(\S*)/.exec(content) as RegExpExecArray;
    lines.push({
      number: lines.length + 1,
      start: match.index,
      text: content,
      ending,
      isComment: name.startsWith('#') || name.startsWith('//'),
      name: name.toLowerCase(),
      value: content.slice(lead.length).trim(),
    });
  }
  return lines;
}

/**
 * A value without a note such as ` # old one` behind it. Nobody knows whether the
 * game takes the note as part of the value.
 */
export function withoutNote(value: string): string {
  return value.split(/\s(?:#|\/\/)/, 1)[0].trimEnd();
}

export function markerOf(line: ConfigLine): 'start' | 'end' | null {
  if (line.name !== '!map_rotation') return null;
  const word = withoutNote(line.value).toLowerCase();
  return word === 'start' || word === 'end' ? word : null;
}

/** A file that holds a round is one the server can start with. Shared files hold none. */
export function holdsRound(text: string): boolean {
  return linesOf(text).some((line) => markerOf(line) === 'start');
}

export interface RoundProblem {
  line: number;
  problem: 'never_ends' | 'never_started';
}

export function roundProblems(text: string): RoundProblem[] {
  const problems: RoundProblem[] = [];
  let open: number | null = null;
  for (const line of linesOf(text)) {
    const marker = markerOf(line);
    if (marker === 'start') {
      if (open !== null) problems.push({ line: open, problem: 'never_ends' });
      open = line.number;
    } else if (marker === 'end') {
      if (open === null) problems.push({ line: line.number, problem: 'never_started' });
      open = null;
    }
  }
  if (open !== null) problems.push({ line: open, problem: 'never_ends' });
  return problems;
}

/** Starts and ends of rounds with a note behind them. */
export function notedMarkers(text: string): { line: number; marker: 'start' | 'end' }[] {
  return linesOf(text).flatMap((line) => {
    const marker = markerOf(line);
    return marker && withoutNote(line.value) !== line.value ? [{ line: line.number, marker }] : [];
  });
}

/**
 * The files a text imports, as written and in order. A file that several rounds
 * import is named once.
 */
export function importsOf(text: string): string[] {
  const names = linesOf(text)
    .filter((line) => line.name === 'import')
    .map((line) => withoutNote(line.value));
  return [...new Set(names)].filter((name) => name !== '');
}

/** Where an imported file is in the configs folder: `.\event\rules.txt` is `event/rules.txt`. */
export function importPath(name: string): string {
  return name.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
}

/** Above this, comparing every line with every other would hold up all other requests. */
const MOST_COMPARISONS = 25_000_000;

/**
 * How many lines differ: the fewest lines that have to be changed, added or
 * removed to get from one text to the other. 0 only when the texts are equal.
 */
export function changedLines(before: string, after: string): number {
  if (before === after) return 0;
  const [old, now] = differentLines(comparableLines(before), comparableLines(after));
  return Math.max(1, distance(old, now) ?? Math.max(old.length, now.length));
}

/** Both without the lines that they have in common at the start and at the end. */
export function differentLines(
  before: readonly string[],
  after: readonly string[],
): [string[], string[]] {
  const [old, now] = [[...before], [...after]];
  while (old.length > 0 && now.length > 0 && old.at(-1) === now.at(-1)) {
    old.pop();
    now.pop();
  }
  let same = 0;
  while (same < old.length && same < now.length && old[same] === now[same]) same++;
  return [old.slice(same), now.slice(same)];
}

/** A last line without an ending gets one, so adding a line below it doesn't count it as changed. */
function comparableLines(text: string): string[] {
  const lines = linesOf(text);
  const last = lines.at(-1);
  if (last?.ending === '') last.ending = lines.at(-2)?.ending ?? '\n';
  return lines.map((line) => line.text + line.ending);
}

/**
 * The fewest lines that have to be changed, added or removed. Null when there are too many to
 * find out.
 */
export function distance(old: readonly string[], now: readonly string[]): number | null {
  if (old.length * now.length > MOST_COMPARISONS) return null;
  const numbers = new Map<string, number>();
  const toNumber = (line: string): number => {
    const number = numbers.get(line) ?? numbers.size;
    numbers.set(line, number);
    return number;
  };
  const oldNumbers = Uint32Array.from(old, toNumber);
  const nowNumbers = Uint32Array.from(now, toNumber);

  let above = Uint32Array.from({ length: now.length + 1 }, (_, index) => index);
  let row = new Uint32Array(now.length + 1);
  for (let i = 1; i <= oldNumbers.length; i++) {
    row[0] = i;
    for (let j = 1; j <= nowNumbers.length; j++) {
      const changed = above[j - 1] + (oldNumbers[i - 1] === nowNumbers[j - 1] ? 0 : 1);
      row[j] = Math.min(changed, above[j] + 1, row[j - 1] + 1);
    }
    [above, row] = [row, above];
  }
  return above[now.length];
}
