import { differentLines, distance, linesOf, markerOf, withoutNote } from './config-text-lines';

/** Without empty lines, and without the blanks around the others. */
type Lines = readonly string[];

interface Pieces {
  /** Each with the comments above it. */
  rounds: Lines[];
  /** What stands outside of them. */
  rest: Lines;
}

const NONE: Lines = [];

/** Above this, comparing every round with every other would hold up all other requests. */
const MOST_ROUNDS = 200;

/**
 * Whether `next` takes back something that somebody changed from `known` to `now`. It doesn't
 * when it has the same change itself. When in doubt the answer is yes.
 *
 * Every round is compared with what became of it. Rounds have many lines in common, so a time
 * that somebody took out of one of them would otherwise be found again in another.
 */
export function takesBack(known: string, now: string, next: string): boolean {
  if (known === now) return false;
  const [before, today, after] = [known, now, next].map(piecesOf);
  if ([before, today, after].some(({ rounds }) => rounds.length > MOST_ROUNDS)) return true;

  const theirs = placesOf(before.rounds, today.rounds);
  const ours = placesOf(before.rounds, after.rounds);
  const added = today.rounds.filter((_, place) => !theirs.includes(place));
  const own = after.rounds.filter((_, place) => !ours.includes(place));
  const alsoAdded = placesOf(added, own);
  return (
    isUndone(before.rest, today.rest, after.rest) ||
    before.rounds.some((round, at) =>
      isUndone(round, today.rounds[theirs[at]], after.rounds[ours[at]]),
    ) ||
    added.some((round, at) => isUndone(NONE, round, own[alsoAdded[at]])) ||
    isOldOrder(theirs, ours)
  );
}

/**
 * The same for one round, or for the lines outside of all rounds. One that isn't there has none.
 *
 * Going from `known` to `next` by way of `now` is a detour as soon as one line changes twice, or
 * comes back where it was taken out. A line that comes back in another place is looked for by
 * itself.
 */
function isUndone(known: Lines, now: Lines = NONE, next: Lines = NONE): boolean {
  const [first, second, direct] = [
    [known, now],
    [now, next],
    [known, next],
  ].map(([from, to]) => distance(...differentLines(from, to)));
  if (first === 0) return false;
  if (first === null || second === null || direct === null || direct < first + second) return true;

  const [before, today, after] = [known, now, next].map(countLines);
  return [...before].some(([line, count]) => {
    const left = today.get(line) ?? 0;
    return left < count && (after.get(line) ?? 0) > left;
  });
}

/** Whether two rounds that somebody put the other way round are in their old order again. */
function isOldOrder(theirs: readonly number[], ours: readonly number[]): boolean {
  const kept = [...theirs.keys()].filter((at) => theirs[at] >= 0 && ours[at] >= 0);
  return kept.some((one, index) =>
    kept.slice(index + 1).some((other) => theirs[one] > theirs[other] && ours[one] < ours[other]),
  );
}

function piecesOf(text: string): Pieces {
  const rounds: Lines[] = [];
  const rest: string[] = [];
  let above: string[] = [];
  let open: string[] | null = null;
  for (const line of linesOf(text)) {
    const content = line.text.trim();
    if (content === '') continue;
    const marker = markerOf(line);
    if (marker === 'start') {
      open = above;
      above = [];
      rounds.push(open);
    }
    if (open) open.push(content);
    else if (line.isComment) above.push(content);
    else rest.push(...above.splice(0), content);
    if (marker === 'end') open = null;
  }
  return { rounds, rest: [...rest, ...above] };
}

/** Where each of these rounds stands in a later text, or -1 when it is gone. */
function placesOf(rounds: readonly Lines[], later: readonly Lines[]): number[] {
  const places = rounds.map(() => -1);
  const free = new Set(later.keys());
  const take = (at: number, place: number) => {
    if (places[at] < 0 && free.delete(place)) places[at] = place;
  };

  const [texts, laterTexts] = [rounds, later].map((each) => each.map((round) => round.join('\n')));
  // Of several equal rounds, the one that hasn't moved comes first.
  texts.forEach((text, at) => text === laterTexts[at] && take(at, at));
  texts.forEach((text, at) => {
    const place = [...free].find((each) => text === laterTexts[each]);
    if (place !== undefined) take(at, place);
  });

  // One that was changed is found by its map, and with another map by the rest of its lines.
  const [counts, laterCounts] = [rounds, later].map((each) => each.map(countLines));
  for (const isSameMap of [true, false]) {
    const pairs = rounds.flatMap((round, at) =>
      [...(places[at] < 0 ? free : [])]
        .filter((place) => !isSameMap || mapOf(round) === mapOf(later[place]))
        .map((place) => ({ at, place, common: commonLines(counts[at], laterCounts[place]) })),
    );
    pairs.sort((a, b) => b.common - a.common);
    for (const { at, place } of pairs) take(at, place);
  }
  return places;
}

function mapOf(round: Lines): string {
  return withoutNote(round.find((line) => /^map_name\s/i.test(line)) ?? '');
}

function countLines(lines: Lines): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

function commonLines(one: ReadonlyMap<string, number>, other: ReadonlyMap<string, number>): number {
  return [...one].reduce((sum, [line, count]) => sum + Math.min(count, other.get(line) ?? 0), 0);
}
