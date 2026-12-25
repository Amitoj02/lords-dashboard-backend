import {
  hasNul,
  importPath,
  importsOf,
  NamedText,
  notedMarkers,
  roundProblems,
} from './config-text-lines';
import { hideSecrets, SecretEffect, secretFaults } from './config-text-secrets';

/** How people call the secret settings, at the start of a sentence. */
const CALLED: Readonly<Record<string, string>> = {
  server_admin_password: 'The admin password',
  server_password: 'The join password',
  discord_webhook_warning_id: 'The ID of the warning webhook',
  discord_webhook_warning_token: 'The token of the warning webhook',
  discord_webhook_banmute_id: 'The ID of the ban and mute webhook',
  discord_webhook_banmute_token: 'The token of the ban and mute webhook',
  'rc login': 'The password after "rc login"',
};

interface Fault {
  /** Equal for faults of the same kind, so a new one can be told from one the server has already. */
  kind: string;
  /** Stops the put even if the server's text has the same fault. */
  always?: boolean;
  sentence: string;
}

function faultsOf({ name, text }: NamedText, files: ReadonlySet<string>): Fault[] {
  if (text.trim() === '') {
    const sentence = `${name} is empty. An empty file can't be put on the server.`;
    return [{ kind: 'empty', always: text === '', sentence }];
  }
  if (hasNul(text)) {
    return [{ kind: 'not_text', always: true, sentence: `${name} isn't a plain text file.` }];
  }
  const secrets = secretFaults(text).map((found): Fault => {
    if (found.fault === 'placeholder') {
      return {
        kind: `placeholder ${found.setting}`,
        sentence: `${CALLED[found.setting]} in ${name} is only a placeholder. Type the real one, or switch line ${found.line} off.`,
      };
    }
    return {
      kind: 'mark',
      always: true,
      sentence:
        found.setting === null
          ? `Line ${found.line} of ${name} has a hidden password that can't be found anymore. Type that line again.`
          : `${CALLED[found.setting]} in ${name} can't be found anymore. Type it again in line ${found.line}.`,
    };
  });
  const rounds = roundProblems(text).map(({ line, problem }): Fault => ({
    kind: problem,
    sentence:
      problem === 'never_ends'
        ? `The round that starts in line ${line} of ${name} never ends.`
        : `Line ${line} of ${name} ends a round that never started.`,
  }));
  const notes = notedMarkers(text).map(({ line, marker }): Fault => ({
    kind: 'noted_marker',
    sentence:
      `Line ${line} of ${name} has a note behind the ${marker} of a round. ` +
      'Nobody knows whether the server sees the round then. Put the note on a line of its own.',
  }));
  // A name goes into the sentence, so a broken line such as `import server_password abc` is covered.
  const imports = importsOf(hideSecrets([text], () => '(hidden)')[0]).flatMap((file): Fault[] => {
    if (importPath(file) === importPath(name)) {
      return [{ kind: 'self', sentence: `${name} reads itself. Take that import line out.` }];
    }
    if (files.has(importPath(file))) return [];
    const sentence = `${name} reads the file ${file}, which is not on the server.`;
    return [{ kind: `import ${file}`, sentence }];
  });
  return [...secrets, ...rounds, ...notes, ...imports];
}

/** For a sentence that ends with a title, such as "Friday 26.12.": one period is enough. */
export function withOneEnd(sentence: string): string {
  return sentence.replace(/([.!?…])\.$/, '$1');
}

/** What a put does to a password of another config, which nobody is looking at. */
export function effectElsewhere({ name, effect }: SecretEffect, title: string): string {
  const what = CALLED[name][0].toLowerCase() + CALLED[name].slice(1);
  if (effect === 'changed') return withOneEnd(`This also changes ${what} of ${title}.`);
  return `This also switches ${what} of ${title} ${effect === 'switched_on' ? 'on' : 'off'}.`;
}

/**
 * Why these texts can't go on the server, as sentences without any value. A fault
 * that the server's own text has already doesn't count: an old problem must not
 * stop a small change shortly before an event.
 *
 * `knownFiles` are the files on the server. The texts themselves count as well.
 */
export function finalProblems(
  texts: readonly NamedText[],
  liveTexts: readonly NamedText[],
  knownFiles: readonly string[],
): string[] {
  const files = new Set([...knownFiles, ...texts.map(({ name }) => importPath(name))]);
  return texts.flatMap((file) => {
    const live = liveTexts.find(({ name }) => name === file.name);
    const liveFaults = live ? faultsOf(live, files) : [];
    const faults = faultsOf(file, files);
    const countOf = (list: Fault[], kind: string) => list.filter((f) => f.kind === kind).length;
    return faults
      .filter(({ kind, always }) => always || countOf(faults, kind) > countOf(liveFaults, kind))
      .map(({ sentence }) => sentence);
  });
}
