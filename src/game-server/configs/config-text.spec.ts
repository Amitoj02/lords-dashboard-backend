import {
  changedLines,
  decodeText,
  encodeText,
  finalProblems,
  holdsRound,
  importPath,
  importsOf,
  roundProblems,
} from './config-text';

const BOM = '\uFEFF';

describe('decodeText and encodeText', () => {
  it.each([
    ['nothing', ''],
    ['a byte order mark', `${BOM}server_name A`],
    ['every line ending in one file', 'a\r\nb\nc\rd'],
    ['no last line ending', 'server_name A\nmap_name B'],
    ['letters outside ASCII', '# 40 × 40 — Größe ≈ 2 🎺'],
  ])('gives back the same bytes with %s', (_, text) => {
    const bytes = Buffer.from(text, 'utf8');
    expect(decodeText(bytes)).toBe(text);
    expect(encodeText(decodeText(bytes)!).equals(bytes)).toBe(true);
  });

  it('refuses a file in an old Windows encoding instead of replacing its letters', () => {
    expect(decodeText(Buffer.from('server_name Gr\xfcner', 'latin1'))).toBeNull();
  });

  it.each(['utf16le', 'latin1'] as const)(
    'refuses a file with NUL bytes, where no password could be found (%s)',
    (encoding) => {
      expect(decodeText(Buffer.from('server_password a\0b', encoding))).toBeNull();
    },
  );

  it('refuses a file that a broken write cut inside a letter', () => {
    const bytes = Buffer.from('# 40 × 40');
    expect(decodeText(bytes.subarray(0, 6))).toBeNull();
  });
});

describe('holdsRound', () => {
  it.each([
    '!map_rotation start',
    'server_name A\r\n!map_rotation start\r\n!map_rotation end',
    `${BOM}!map_rotation start`,
    'a\r!map_rotation start\rb',
    '  !Map_Rotation \t START  ',
    '!map_rotation start # Friday',
    '!map_rotation start\t// Friday',
  ])('finds the round in %j', (text) => {
    expect(holdsRound(text)).toBe(true);
  });

  it.each([
    '',
    '# !map_rotation start',
    '//!map_rotation start',
    '!map_rotation end',
    'map_rotation_start_randomise true',
    'server_welcome_message !map_rotation start',
    '!map_rotation start#Friday',
    '!map_rotation # start',
  ])('finds none in %j', (text) => {
    expect(holdsRound(text)).toBe(false);
  });
});

describe('importsOf', () => {
  it('lists the shared files in the order they are read, each once', () => {
    const text = [
      `${BOM}import global-settings.txt`,
      '!map_rotation start',
      '  import\tevent/round-rules.txt  ',
      '!map_rotation end',
      'import training/melee-rules.txt',
      'import event/round-rules.txt',
    ].join('\r\n');
    expect(importsOf(text)).toEqual([
      'global-settings.txt',
      'event/round-rules.txt',
      'training/melee-rules.txt',
    ]);
  });

  it('leaves out lines that import nothing', () => {
    const text = '#import old.txt\n# import old.txt\n//import old.txt\nimport\nimported x.txt';
    expect(importsOf(text)).toEqual([]);
  });

  it('leaves out a note behind the name, as the editor does', () => {
    expect(importsOf('import a.txt # rules\nimport b.txt // more')).toEqual(['a.txt', 'b.txt']);
  });

  it('finds the file in the folder for other ways to write its path', () => {
    expect(importPath('.\\event\\rules.txt')).toBe('event/rules.txt');
    expect(importPath('./rules.txt')).toBe('rules.txt');
    expect(importPath('event/rules.txt')).toBe('event/rules.txt');
  });
});

describe('roundProblems', () => {
  const problemsIn = (...lines: string[]) => roundProblems(lines.join('\n'));

  it('finds nothing when every start has its end', () => {
    expect(problemsIn('!map_rotation start', '!map_rotation end')).toEqual([]);
    expect(problemsIn('server_name A')).toEqual([]);
  });

  it('names the round that is not closed, not the one after it', () => {
    expect(
      problemsIn('!map_rotation start', 'a', '!map_rotation start', '!map_rotation end'),
    ).toEqual([{ line: 1, problem: 'never_ends' }]);
    expect(problemsIn('a', '!map_rotation start')).toEqual([{ line: 2, problem: 'never_ends' }]);
  });

  it('names an end without a start', () => {
    expect(problemsIn('!map_rotation start', '!map_rotation end', '!map_rotation end')).toEqual([
      { line: 3, problem: 'never_started' },
    ]);
  });
});

describe('changedLines', () => {
  it.each([
    ['nothing', 'a\nb', 'a\nb', 0],
    ['one line', 'a\nb\nc', 'a\nX\nc', 1],
    ['an added line', 'a\nb', 'a\nX\nb', 1],
    ['a removed line', 'a\nb\nc', 'a\nc', 1],
    ['a line added below one without an ending', 'a\r\nb', 'a\r\nb\r\nc', 1],
    ['a line moved over another', 'a\nb\nc\nd', 'b\na\nc\nd', 2],
    ['two changes far apart', 'a\nb\nc\nd\ne', 'X\nb\nc\nd\nY', 2],
    ['a new file', '', 'a\nb\nc\n', 3],
    ['only a line ending', 'a\r\nb\r\nc', 'a\nb\r\nc', 1],
    ['only the last line ending', 'a\nb', 'a\nb\n', 1],
    ['a lone carriage return', 'a\rb\rc', 'a\rX\rc', 1],
  ])('counts %s', (_, before, after, count) => {
    expect(changedLines(before, after)).toBe(count);
    expect(changedLines(after, before)).toBe(count);
  });

  it('does not count everything between an added line at the top and one at the bottom', () => {
    const lines = Array.from({ length: 3000 }, (_, index) => `setting_${index % 700} ${index}`);
    const after = ['first', ...lines, 'last'].join('\n');
    expect(changedLines(lines.join('\n'), after)).toBe(2);
  });

  it('takes only as long as the comparisons need for 3,000 lines that all differ', () => {
    /** The fastest of three runs, because other programs can only make a run slower. */
    const timeFor = (count: number) => {
      const textOf = (word: string) =>
        Array.from({ length: count }, (_, index) => `${word} ${index}`).join('\n');
      const [before, after] = [textOf('before'), textOf('after')];
      const times = [1, 2, 3].map(() => {
        const start = performance.now();
        expect(changedLines(before, after)).toBe(count);
        return performance.now() - start;
      });
      return Math.min(...times);
    };
    timeFor(750);
    // Four times the lines are 16 times the comparisons. With a further loop over the lines it would be 64.
    expect(timeFor(3000) / timeFor(750)).toBeLessThan(40);
  });

  it('stops comparing where that would hold up every other request, and says the most it can be', () => {
    const lines = Array.from({ length: 6000 }, (_, index) => `setting ${index}`);
    const after = ['first', ...lines, 'last'].join('\n');
    expect(changedLines(lines.join('\n'), after)).toBe(6002);
  });

  it('does not hold up the server for a text with an absurd number of lines', () => {
    const start = performance.now();
    expect(changedLines('a\n'.repeat(300_000), 'b\n'.repeat(400_000))).toBe(400_000);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe('finalProblems', () => {
  const ROUND = '!map_rotation start\nmap_name SpanishFarm\n!map_rotation end\n';
  const MARK = 'KEPT-VALUE-abcdefghijklm-_1';
  const main = (text: string) => [{ name: 'config-main.txt', text }];
  const problemsOf = (text: string, live?: string, files: string[] = []) =>
    finalProblems(main(text), live === undefined ? [] : main(live), files);

  it('has nothing to say about a complete config', () => {
    const text = `server_admin_password not-a-real-password-1\n#server_password <SERVER_PASSWORD>\n${ROUND}`;
    expect(problemsOf(text)).toEqual([]);
  });

  it('never lets an empty file through, because the panel would empty the live one', () => {
    const sentence = "config-main.txt is empty. An empty file can't be put on the server.";
    expect(problemsOf('')).toEqual([sentence]);
    expect(problemsOf('', '')).toEqual([sentence]);
    expect(problemsOf(`${BOM} \r\n`, ROUND)).toEqual([sentence]);
  });

  // Notepad can save a file like that. Neither a password nor a mark could be found in it.
  it('never lets a file through that is not plain text, and says so as the editor does', () => {
    const bytes = Buffer.from(`\uFEFFserver_password ${MARK}\n${ROUND}`, 'utf16le');
    for (const encoding of ['latin1', 'utf8'] as const) {
      const text = bytes.toString(encoding);
      expect(problemsOf(text, text)).toEqual(["config-main.txt isn't a plain text file."]);
    }
  });

  it('never lets a mark through, even if the live text has it', () => {
    const text = `server_password ${MARK}\n# old: ${MARK}\n# KEPT-VALUE-cut\n${ROUND}`;
    const problems = problemsOf(text, text);
    expect(problems).toEqual([
      "The join password in config-main.txt can't be found anymore. Type it again in line 1.",
      "Line 2 of config-main.txt has a hidden password that can't be found anymore. Type that line again.",
      "Line 3 of config-main.txt has a hidden password that can't be found anymore. Type that line again.",
    ]);
  });

  it('stops a placeholder that would become a password everybody can look up', () => {
    const text = `server_admin_password <ADMIN_PASSWORD>\ndiscord_webhook_warning_id __ID__ # later\n${ROUND}`;
    expect(problemsOf(text)).toEqual([
      'The admin password in config-main.txt is only a placeholder. Type the real one, or switch line 1 off.',
      'The ID of the warning webhook in config-main.txt is only a placeholder. Type the real one, or switch line 2 off.',
    ]);
    expect(problemsOf(`# server_admin_password <ADMIN_PASSWORD>\n${ROUND}`)).toEqual([]);
  });

  it('names rounds that do not pair up', () => {
    expect(problemsOf(`!map_rotation start\n${ROUND}!map_rotation end`)).toEqual([
      'The round that starts in line 1 of config-main.txt never ends.',
      'Line 5 of config-main.txt ends a round that never started.',
    ]);
  });

  // The editor shows such a round and says the same about it.
  it('stops a note behind the start or the end of a round', () => {
    const text = ROUND.replace('start', 'start # Friday').replace('end', 'end // over');
    const advice =
      'Nobody knows whether the server sees the round then. Put the note on a line of its own.';
    expect(problemsOf(text)).toEqual([
      `Line 1 of config-main.txt has a note behind the start of a round. ${advice}`,
      `Line 3 of config-main.txt has a note behind the end of a round. ${advice}`,
    ]);
    expect(problemsOf(`# new\n${text}`, text)).toEqual([]);
  });

  it('knows the files on the server and those that are part of the same put', () => {
    const text = `import global-settings.txt\nimport .\\event\\rules.txt\nimport new.txt\nimport gone.txt\n${ROUND}`;
    const texts = [...main(text), { name: 'new.txt', text: 'friendly_fire true' }];
    expect(finalProblems(texts, [], ['global-settings.txt', 'event/rules.txt'])).toEqual([
      'config-main.txt reads the file gone.txt, which is not on the server.',
    ]);
  });

  it('lets a small change pass that has nothing to do with an old fault', () => {
    const live = `server_password <PASSWORD>\nimport gone.txt\n${ROUND}!map_rotation end\n`;
    expect(problemsOf(`# a note\n${live}`, live)).toEqual([]);
  });

  it('still finds a new fault of a kind that the live text has once', () => {
    const live = `${ROUND}!map_rotation end\n`;
    expect(problemsOf(`${live}!map_rotation end\n`, live)).toHaveLength(2);
    expect(problemsOf(`import a.txt\nimport b.txt\n${ROUND}`, `import a.txt\n${ROUND}`)).toEqual([
      'config-main.txt reads the file b.txt, which is not on the server.',
    ]);
  });

  it('names a config that reads itself', () => {
    const text = 'import ./config-main.txt\nserver_name A';
    expect(finalProblems([{ name: 'config-main.txt', text }], [], ['config-main.txt'])).toEqual([
      'config-main.txt reads itself. Take that import line out.',
    ]);
  });

  it('keeps a password out of its sentences that stands in a broken import line', () => {
    const problems = problemsOf(`import server_password not-a-real-password-2.txt\n${ROUND}`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).not.toContain('not-a-real');
  });
});
