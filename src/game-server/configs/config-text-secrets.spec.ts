import { createHmac } from 'crypto';
import {
  FilledTexts,
  FormerPasswords,
  NamedText,
  SECRET_SETTINGS,
  TextsToFill,
  effectElsewhere,
  encodeText,
  fillSecrets,
  finalProblems,
  hideSecrets,
  marksIn,
  marksOfTyped,
  misplacedMarks,
  passwordsIn,
  secretEffects,
  secretLineCount,
  settleMarks,
  valuesByMark,
  withTodaysMarks,
} from './config-text';
import { GAME_NAMES } from './config-text-names';
import hiddenParts from './hidden-parts.json';

const markFor = (value: string): string =>
  `KEPT-VALUE-${createHmac('sha256', 'a key for tests').update(value).digest('base64url').slice(0, 16)}`;
const hide = (...texts: string[]) => hideSecrets(texts, markFor);
/** The main file is 0.txt, the shared files are 1.txt and so on. */
const named = (texts: readonly string[]): NamedText[] =>
  texts.map((text, index) => ({ name: `${index}.txt`, text }));
const fill = ({
  texts,
  live = [],
  ...input
}: Partial<Omit<TextsToFill, 'texts' | 'live'>> & {
  texts: string[];
  live?: string[];
}): FilledTexts =>
  fillSecrets({ origins: [], markFor, ...input, texts: named(texts), live: named(live) });

const OLD = 'not-a-real-password-1';
const NEW = 'not-a-real-password-2';
const formerly = (onServer: string[], typed: string[] = []): FormerPasswords => ({
  onServer: new Set(onServer),
  typed: new Set(typed),
});
const OTHER = 'not-a-real-password-3';
const WEBHOOK = { id: '990000000000000001', token: 'not-a-real-token-1' };
const addressOf = (id: string, token: string) => `https://discord.com/api/webhooks/${id}/${token}`;
const ADDRESS = addressOf(WEBHOOK.id, WEBHOOK.token);
const HIDDEN_ADDRESS = addressOf(markFor(WEBHOOK.id), markFor(WEBHOOK.token));

describe('hideSecrets', () => {
  // What only the editor hides would still be in the page's data, and what only this hides can't be edited.
  it.each(hiddenParts.examples)('hides the same parts as the editor: $about', ({ text, shown }) => {
    expect(hideSecrets([text.join('\n')], () => '•')).toEqual([shown.join('\n')]);
  });

  // With a name on one side only, one of the two hides a map in the rounds that the other one shows.
  it('knows the same names of the game as the editor', () => {
    expect([...GAME_NAMES].sort()).toEqual([...hiddenParts.names].sort());
  });

  it.each([
    'server_admin_password',
    'server_password',
    'discord_webhook_warning_id',
    'discord_webhook_warning_token',
    'discord_webhook_banmute_id',
    'discord_webhook_banmute_token',
    'rc login',
  ])('hides the value of %s', (name) => {
    expect(hide(`${name} ${OLD}`)).toEqual([`${name} ${markFor(OLD)}`]);
  });

  it.each([
    ['a switched-off line', `#server_password ${OLD}`],
    ['a blank behind the #', `# server_password ${OLD}`],
    ['two #', `##server_password ${OLD}`],
    ['two # and a blank', `## server_password ${OLD}`],
    ['a line switched off with //', `//server_password ${OLD}`],
    ['a tab', `\tserver_password\t${OLD}\t`],
    ['a byte order mark', `\uFEFFserver_password ${OLD}`],
    ['a byte order mark before a #', `\uFEFF#server_password ${OLD}`],
    ['another letter case', `Server_PASSWORD ${OLD}`],
    ['a no-break space', `server_password\u00A0${OLD}`],
    ['a missing blank', `server_password${OLD}`],
    ['an equals sign', `server_password=${OLD}`],
    ['a console command', `rc set server_password ${OLD}`],
    ['a console command that is switched off', `# rc set server_password ${OLD}`],
    ['a second console command', `rc broadcast Hello; login ${OLD}`],
    ['a delayed login', `rc delayed 10 login ${OLD}`],
    ['a login in capitals', `RC  LOGIN ${OLD}`],
    ['a sentence', `# until May: server_admin_password ${OLD}`],
    ['another setting', `server_welcome_message The server_password is ${OLD}`],
    ['a note behind it', `server_password ${OLD} # for training`],
    ['a line that ends the file', `server_name A\r\nserver_password ${OLD}`],
    ['a line that ends with a lone carriage return', `server_password ${OLD}\rserver_name A`],
  ])('hides it with %s', (_, text) => {
    const [hidden] = hide(text);
    expect(hidden).not.toContain('not-a-real');
    expect(fill({ texts: [hidden], live: [text] }).texts).toEqual([text]);
  });

  it('hides a value with blanks as a whole and keeps the blanks around it', () => {
    expect(hide('server_password  open the gate \r\nmap_name X')).toEqual([
      `server_password  ${markFor('open the gate')} \r\nmap_name X`,
    ]);
  });

  it('shows placeholders and settings without a value as they are', () => {
    const text =
      'server_password <SERVER_PASSWORD>\n#server_admin_password __ADMIN_PASSWORD__\nserver_password\nrc login ';
    expect(hide(text)).toEqual([text]);
  });

  // The editor covers what it takes for a password. Shown here, it would be in the page's data all the same.
  it.each(['__Regiment1815__', '__REGIMENT__', '__password__', '<Regiment1815>', '<a> <b>'])(
    'hides %s, which only looks like a placeholder',
    (value) => {
      expect(hide(`server_password ${value}\n# say ${value}`)).toEqual([
        `server_password ${markFor(value)}\n# say ${markFor(value)}`,
      ]);
    },
  );

  it('takes (hidden) from a copy without passwords for a placeholder', () => {
    const text = 'rc login (hidden)\n# the server_password (hidden)\nserver_password (hidden)';
    expect(hide(text)).toEqual([text]);
    expect(finalProblems(named([text]), [], [])).toHaveLength(2);
  });

  it('shows what a note says about a placeholder', () => {
    const text = '# Type yours over <SERVER_PASSWORD> above\n# or over __server_admin_password__';
    expect(hide(text)).toEqual([text]);
    expect(hide(`# replace <SERVER_PASSWORD> by server_password ${OLD}`)).toEqual([
      `# replace <SERVER_PASSWORD> by server_password ${markFor(OLD)}`,
    ]);
  });

  it('leaves a placeholder whole that has the password in it, or it would look like a typed one', () => {
    expect(hide('server_password password\nserver_admin_password <your password>')).toEqual([
      `server_password ${markFor('password')}\nserver_admin_password <your password>`,
    ]);
  });

  it('gives equal values equal marks, so a comparison shows only real changes', () => {
    const [a, b] = hide(
      `server_admin_password ${OLD}`,
      `# later\nserver_password ${OLD}\n#server_password ${NEW}`,
    );
    expect(marksIn(a)[0].mark).toBe(marksIn(b)[0].mark);
    expect(marksIn(b)[1].mark).not.toBe(marksIn(b)[0].mark);
  });

  it('hides a password wherever else it stands, in every file of the config', () => {
    const [main, shared] = hide(
      `server_password ${OLD}`,
      `# ask for ${OLD}, not for "${OLD}"\nmod_variable admin:${OLD};x\n${OLD}`,
    );
    const mark = markFor(OLD);
    expect(main).toBe(`server_password ${mark}`);
    expect(shared).toBe(
      `# ask for ${mark}, not for "${mark}"\nmod_variable admin:${mark};x\n${mark}`,
    );
  });

  it('hides the password elsewhere without the note that stands behind it', () => {
    const [, hidden] = hide(`server_password ${OLD} # until May`, `# it was ${OLD}`);
    expect(hidden).toBe(`# it was ${markFor(OLD)}`);
  });

  it('hides it elsewhere with and without a second command that seems to follow', () => {
    const [, hidden] = hide('rc login first-half;second-half # x', '# first-half;second-half');
    expect(hidden).toBe(`# ${markFor('first-half;second-half')}`);
    expect(hide(`rc login ${OLD};rc broadcast Hi`, `# ${OLD}`)[1]).toBe(`# ${markFor(OLD)}`);
  });

  it('leaves short values visible in other lines, because they are ordinary words there', () => {
    expect(hide('server_password abc12\nserver_name abc12')).toEqual([
      `server_password ${markFor('abc12')}\nserver_name abc12`,
    ]);
  });

  it('hides all of two values that overlap', () => {
    const [text] = hide(
      'server_password alpha-beta\nserver_admin_password beta-gamma\n# alpha-beta-gamma!',
    );
    expect(text.split('\n')[2]).toBe(`# ${markFor('alpha-beta-gamma')}!`);
  });

  it('keeps names of settings and shared files readable when the password is a word in them', () => {
    const lines = ['server_password training', 'import training/melee-rules.txt', '# for training'];
    expect(hide(lines.join('\n'))[0].split('\n')).toEqual([
      `server_password ${markFor('training')}`,
      'import training/melee-rules.txt',
      `# for ${markFor('training')}`,
    ]);
    const weak = 'server_password password\n#server_admin_password password\nmaximum_players 100';
    expect(hide(weak)).toEqual([
      `server_password ${markFor('password')}\n#server_admin_password ${markFor('password')}\nmaximum_players 100`,
    ]);
  });

  it('hides a password that begins like the name of a setting', () => {
    expect(hide('server_password my_word is secret\nmy_word is secret')).toEqual([
      `server_password ${markFor('my_word is secret')}\n${markFor('my_word is secret')}`,
    ]);
    expect(hide('server_password my_word\nmy_word')[0]).not.toContain('my_word');
  });

  it('hides all of a password that begins in the name of a setting inside other words', () => {
    const value = `password:${OLD}`;
    expect(hide(`#server_password ${value}\nmod_variable Bot:server_${value}`)).toEqual([
      `#server_password ${markFor(value)}\nmod_variable Bot:server_${markFor(value)}`,
    ]);
  });

  describe('when the password is a map or a side', () => {
    const mark = markFor('French');

    // The browser could not tell who attacks, and the officer would see a hidden value there.
    it("leaves it in the rules, which don't tell that it is the password", () => {
      const rules = [
        'faction_attacking French',
        'ships_spawn Gunboat 1 french 4',
        'spawn_override A Rifleman 4',
        'map_name FortArena # Say French to join',
      ];
      expect(hide(`server_password French\n#rc login Rifleman\n${rules.join('\n')}`)).toEqual([
        [
          `server_password ${mark}\n#rc login ${markFor('Rifleman')}`,
          ...rules.slice(0, 3),
          `map_name FortArena # Say ${mark} to join`,
        ].join('\n'),
      ]);
    });

    it('hides it where people write words of their own', () => {
      const lines = [
        '# Say French to join',
        'server_name French regiment',
        'mod_variable French',
        'map_name_override French',
        '#faction_attacking French',
        'map_name FrenchFarm',
        'faction_attacking French-side',
      ];
      const hidden = hide(`server_password French\n${lines.join('\n')}`)[0]
        .split('\n')
        .slice(1);
      expect(hidden).toEqual(lines.map((line) => line.replace('French', mark)));
    });

    it('also hides a longer password that begins with it, and only that', () => {
      expect(
        hide(
          'server_password French\n#server_password French 4\nships_spawn Gunboat 1 French 4\nfaction_attacking French',
        )[0]
          .split('\n')
          .slice(2),
      ).toEqual([`ships_spawn Gunboat 1 ${markFor('French 4')}`, 'faction_attacking French']);
    });
  });

  it('hides a password in a note behind the name of a shared file', () => {
    expect(hide(`server_password ${OLD}\nimport a.txt # ${OLD}`)[0].split('\n')[1]).toBe(
      `import a.txt # ${markFor(OLD)}`,
    );
  });

  describe('with the address of a webhook', () => {
    it('gives the ID and the token the marks that they have behind their settings', () => {
      const settings = (id: string, token: string) =>
        `discord_webhook_warning_id ${id}\ndiscord_webhook_warning_token ${token}\n# `;
      expect(hide(settings(WEBHOOK.id, WEBHOOK.token) + ADDRESS)).toEqual([
        settings(markFor(WEBHOOK.id), markFor(WEBHOOK.token)) + HIDDEN_ADDRESS,
      ]);
    });

    it('hides both elsewhere, also when somebody pasted the address behind a setting', () => {
      const [text] = hide(
        `discord_webhook_warning_id ${ADDRESS}\n# ${WEBHOOK.id} ${WEBHOOK.token}`,
      );
      expect(text).toBe(
        `discord_webhook_warning_id ${markFor(ADDRESS)}\n# ${markFor(WEBHOOK.id)} ${markFor(WEBHOOK.token)}`,
      );
    });

    it('hides a token behind the mark or the placeholder of an ID, or behind none', () => {
      const mark = markFor(WEBHOOK.id);
      expect(hide(`# ${addressOf(mark, WEBHOOK.token)}`)).toEqual([`# ${HIDDEN_ADDRESS}`]);
      for (const id of ['<WEBHOOK_ID>', '']) {
        expect(hide(`# ${addressOf(id, WEBHOOK.token)}`)).toEqual([
          `# ${addressOf(id, markFor(WEBHOOK.token))}`,
        ]);
      }
      const placeholders = `# ${addressOf('__WEBHOOK_ID__', '__WEBHOOK_TOKEN__')}`;
      expect(hide(placeholders)).toEqual([placeholders]);
    });

    it('puts both back where they were', () => {
      const live = [`# ${ADDRESS}?wait=true\r\nserver_welcome_message ${ADDRESS}, ${ADDRESS}`];
      const hidden = hide(...live);
      expect(hidden[0]).not.toMatch(/9900|not-a-real/);
      expect(fill({ texts: hidden, live })).toEqual({
        texts: live,
        toChoose: [],
        effects: [],
        outdated: [],
        unknown: [],
      });
    });
  });

  it('leaves the marks of a stored draft alone, also when a password looks like part of one', () => {
    const [stored] = hide(`server_password ${OLD}\n# was ${OLD} once`);
    expect(hide(stored)).toEqual([stored]);
    expect(hide(`${stored}\nserver_admin_password KEPT-VALUE`)[0]).toContain(stored);
  });

  it('treats characters that mean something in patterns as plain text', () => {
    const value = '$& $1 .*[a-z]+(\\d)|^$';
    const text = `server_password ${value}\n# ${value}`;
    const hidden = hide(text);
    expect(hidden).toEqual([`server_password ${markFor(value)}\n# ${markFor(value)}`]);
    expect(fill({ texts: hidden, live: [text] }).texts).toEqual([text]);
  });

  describe('when a password was replaced', () => {
    const passwords = passwordsIn(`server_password ${OLD} # until May\n# ${NEW}`);
    const former = formerly(passwords);
    const hideAll = (text: string) => hideSecrets([text], markFor, former)[0];

    it('remembers what stood behind a setting, with and without its note', () => {
      expect([...former.onServer]).toEqual([`${OLD} # until May`, OLD]);
      expect(passwordsIn('server_password abc12\n#rc login <ADMIN_PASSWORD>')).toEqual([]);
      expect(passwordsIn(`server_password ${markFor(OLD)}`)).toEqual([]);
    });

    it('remembers the ID and the token in the address of a webhook', () => {
      expect([...new Set(passwordsIn(`# ${ADDRESS}`))]).toEqual([WEBHOOK.id, WEBHOOK.token]);
      expect(passwordsIn(`# ${HIDDEN_ADDRESS}`)).toEqual([]);
    });

    it.each([
      `# it was ${OLD}`,
      `maximum_players 100 # until May ${OLD}`,
      `mod_variable admin:${OLD}`,
      `mod_variable_local admin ${OLD}`,
      `rc delayed 5 modcmd ${OLD}`,
      `load_mod 123 ${OLD}`,
      `server_name Lords, password ${OLD}`,
      `server_welcome_message Join with ${OLD}`,
      `server_intro_title ${OLD}`,
      `server_intro_body Tell nobody: ${OLD}`,
      `server_autorestart_broadcasted_message Back soon, ${OLD}`,
      `server_autoshutdown_broadcasted_message Good night, ${OLD}`,
      `map_name_override ${OLD}`,
    ])('still hides it in a line that somebody forgot: %s', (line) => {
      expect(hideAll(`server_password ${NEW}\n${line}`)).toBe(
        `server_password ${markFor(NEW)}\n${line.replace(OLD, markFor(OLD))}`,
      );
      const known = valuesByMark([line], markFor, former).get(markFor(OLD));
      expect(known).toEqual({ value: OLD, setting: null, text: 0 });
    });

    // Otherwise a map that was once a password could not be chosen or read anymore.
    it('leaves the lines alone that hold the words of the game', () => {
      const lines = 'map_name Waterloo\nfaction_attacking Waterloo\nimport Waterloo.txt';
      expect(hideSecrets([lines], markFor, formerly(['Waterloo'], ['Waterloo']))).toEqual([lines]);
    });
  });

  describe('when somebody typed a password into a draft', () => {
    const live = `server_password ${OLD}\n# it is ${OLD} here`;

    // The way in which it is hidden would tell how it begins or ends.
    it.each(['it is n', 'it is not', '1 here'])(
      'hides those of the server as before, also when it overlaps with one: %s',
      (guess) => {
        const draft = `# rc login ${guess}`;
        for (const former of [formerly([OLD]), formerly([OLD], [guess])]) {
          const [, shown] = hideSecrets([draft, live], markFor, former);
          expect(shown).toBe(hide(live)[0]);
          expect(hideSecrets([live], markFor, former)).toEqual([shown]);
        }
      },
    );

    it('hides it in all texts, also after it was typed into another draft', () => {
      const texts = [`server_password ${NEW}`, `# ${OLD}, soon ${NEW}`];
      const hidden = [`server_password ${markFor(NEW)}`, `# ${markFor(OLD)}, soon ${markFor(NEW)}`];
      expect(hideSecrets(texts, markFor, formerly([OLD]))).toEqual(hidden);
      expect(hideSecrets([texts[1]], markFor, formerly([OLD], [NEW]))).toEqual([hidden[1]]);
    });

    it('hides all of a new one that has an old one in it', () => {
      const typed = `${OLD}815`;
      const texts = [`server_password ${typed}`, `# soon ${typed}`];
      expect(hideSecrets(texts, markFor, formerly([OLD]))).toEqual([
        `server_password ${markFor(typed)}`,
        `# soon ${markFor(typed)}`,
      ]);
    });

    it('hides all of two that overlap when the server had both', () => {
      const both = formerly(['not-a-real-pass', 'real-password-1']);
      expect(hideSecrets([`# ${OLD}`], markFor, both)).toEqual([`# ${markFor(OLD)}`]);
    });
  });

  it('shows the name of a shared file that is called like a secret setting', () => {
    const lines = [
      'import server_password.txt',
      'import .\\event\\rc_login.txt # all of it',
      '\uFEFFIMPORT ../a/b/server_password.TXT',
    ];
    expect(hide(...lines)).toEqual(lines);
    expect(hide(`import server_password.txt # server_password ${OLD}`)).toEqual([
      `import server_password.txt # server_password ${markFor(OLD)}`,
    ]);
    // Somebody put a password in the wrong line.
    expect(hide(`import server_password ${OLD}`)).toEqual([
      `import server_password ${markFor(OLD)}`,
    ]);
  });

  it('counts the lines with a password, so that a draft can be refused that tries many', () => {
    const text = `server_password ${OLD}\n#rc login ${NEW}\n# the server_password is ${OTHER}\nmap_name A`;
    expect(secretLineCount(text)).toBe(3);
  });

  it('counts the lines with a webhook too, and one that is full of them as often', () => {
    expect(secretLineCount(`# ${ADDRESS}\ndiscord_webhook_warning_id ${ADDRESS}`)).toBe(2);
    expect(secretLineCount(`# ${ADDRESS} `.repeat(300))).toBe(300);
  });

  it('is quick with thousands of different passwords', () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `server_password not-real-${i}`);
    const words = Array.from({ length: 20_000 }, (_, i) => `mod_variable not-real-${i}`);
    const start = performance.now();
    const [hidden] = hide([...lines, ...words].join('\n'));
    settleMarks({ sent: [hidden], live: [], drafts: [hidden], earlier: [], markFor });
    expect(performance.now() - start).toBeLessThan(5000);
    expect(hidden).not.toContain('not-real');
  });

  it('is quick for a file of the largest size that the API accepts', () => {
    const lines = Array.from(
      { length: 20_000 },
      (_, i) => `objects_override Chair4 -194.08 21 ${i}`,
    );
    const texts = [`server_password ${OLD}\n${lines.join('\n')}`, `rc rc ${'rc '.repeat(300_000)}`];
    texts.push(`server_password x${' '.repeat(900_000)}y`, `${'_'.repeat(900_000)}=`);
    texts.push('webhooks/'.repeat(100_000), `# discord.com/api/webhooks/${'x'.repeat(900_000)}/`);
    const start = performance.now();
    hide(...texts);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe('valuesByMark', () => {
  it('finds a value for the reveal button, with the setting for the audit log', () => {
    const values = valuesByMark([`# ${OLD} again\nserver_password ${OLD}`], markFor);
    expect(values.get(markFor(OLD))).toEqual({ value: OLD, setting: 'server_password', text: 0 });
    expect(values.get(markFor(NEW))).toBeUndefined();
  });

  it('names no setting for a value that stands in other words', () => {
    const values = valuesByMark([`# old: server_password ${OLD}`], markFor);
    expect(values.get(markFor(OLD))).toEqual({ value: OLD, setting: null, text: 0 });
  });
});

describe('marksIn', () => {
  it('tells where each mark stands', () => {
    const [text] = hide(
      `server_name A\r\nserver_password ${OLD}\r\n# server_admin_password ${NEW}\r\nmod_variable ${OLD}\r\n# ${NEW}`,
    );
    expect(marksIn(text)).toEqual([
      { mark: markFor(OLD), line: 2, setting: 'server_password', on: true },
      { mark: markFor(NEW), line: 3, setting: 'server_admin_password', on: false },
      { mark: markFor(OLD), line: 4, setting: null, on: true },
      { mark: markFor(NEW), line: 5, setting: null, on: false },
    ]);
  });
});

describe('misplacedMarks', () => {
  const mark = markFor(OLD);
  const given = hide(
    `server_password ${OLD}\nmod_variable pw ${OLD}\n# the password is ${OLD}\nrc delayed 5 broadcast Password: ${OLD}`,
  );

  it('accepts what the browser was given, moved lines and marks behind a secret setting', () => {
    const lines = given[0].split('\n').reverse();
    expect(misplacedMarks(lines.join('\r\n'), given)).toEqual([]);
    expect(
      misplacedMarks(`server_admin_password ${mark}\n#server_password ${mark}`, given),
    ).toEqual([]);
  });

  it('accepts a line that had the mark before and was changed elsewhere', () => {
    expect(misplacedMarks(`mod_variable name ${mark} x`, given)).toEqual([]);
    expect(misplacedMarks(`#mod_variable pw ${mark}`, given)).toEqual([]);
  });

  it.each([
    ['the welcome message', `server_welcome_message The password is ${mark}`],
    ['the welcome message, behind the name of the setting', `server_name server_password ${mark}`],
    ['a comment', `# note ${mark}`],
    ['a line of its own', mark],
    ['a broadcast', `rc broadcast ${mark}`],
    ['a secret setting with more text', `server_password ${mark}x`],
    ['a shared file', `import ${mark}`],
  ])('refuses a mark that was copied into %s, where everybody could read it', (_, line) => {
    expect(misplacedMarks(`${given[0]}\n${line}`, given)).toEqual([
      expect.objectContaining({ line: 5, setting: null }),
    ]);
  });

  it.each([
    ['the name of a shared file', `import rules.txt # ask for ${mark}`, `import ${mark}`],
    ['the same behind a #', `import rules.txt # ask for ${mark}`, `import # ${mark}`],
    ['an import that is switched on', `#import ${mark}`, `import ${mark}`],
    ['a line for the game', `# On Friday it is ${mark}`, `On Friday it is ${mark}`],
    ['a line without the name before it', `# the server_password is ${mark}`, `# the ${mark}`],
    ['another address', `# ${HIDDEN_ADDRESS}`, `# https://example.com/${markFor(WEBHOOK.token)}`],
  ])('refuses a mark in %s, where it is hidden less than before', (_, before, after) => {
    expect(misplacedMarks(before, [before])).toEqual([]);
    expect(misplacedMarks(after, [before])).toHaveLength(1);
  });

  it.each([
    [
      'a text for players is switched on',
      `#server_name Lords ${mark}`,
      `server_name Lords ${mark}`,
    ],
    ['a line for the game is switched off', `map_name ${mark}`, `#map_name ${mark}`],
    ['a note comes behind a line for the game', `map_name ${mark}`, `map_name ${mark} # x`],
    [
      'another file is imported',
      `import a.txt # ask for ${mark}`,
      `import b.txt # ask for ${mark}`,
    ],
  ])('accepts it when %s, because it stays hidden there', (_, before, after) => {
    expect(misplacedMarks(after, [before])).toEqual([]);
  });

  it('lets somebody type one part of a webhook, but not copy the other into another line', () => {
    const [id, token] = [WEBHOOK.id, WEBHOOK.token].map(markFor);
    const texts = [`# ${HIDDEN_ADDRESS}`];
    expect(misplacedMarks(`# ${addressOf(id, 'not-a-real-token-2')}`, texts)).toEqual([]);
    expect(misplacedMarks(`${addressOf('990000000000000002', token)} # new`, texts)).toEqual([]);
    for (const line of [
      `server_name ${HIDDEN_ADDRESS}`,
      `rc broadcast ${token}`,
      `# is ${token}`,
    ]) {
      expect(misplacedMarks(line, texts)).not.toEqual([]);
    }
  });

  it('refuses a mark that somebody shortened, or the password would be the rest of it', () => {
    expect(misplacedMarks(`server_password ${mark.slice(0, -3)}`, given)).toHaveLength(1);
  });
});

describe('settleMarks', () => {
  const settle = (
    sent: string[],
    texts: { live?: string[]; drafts?: string[]; earlier?: string[] },
  ) => settleMarks({ live: [], drafts: [], earlier: [], ...texts, sent, markFor });

  it('keeps the mark of a password nobody touched, so a later change to it is not undone', () => {
    const live = [`server_password ${OLD}\n#server_admin_password ${NEW}\n# ${OLD}`];
    expect(settle(hide(...live), { live })).toEqual({ texts: hide(...live), unknown: [] });
  });

  it('keeps a typed password through a second save', () => {
    const live = [`server_admin_password ${OLD}\nround_time_minutes 20`];
    const first = settle([`server_admin_password ${NEW}\nround_time_minutes 20`], { live }).texts;
    const reopened = hide(...first);
    expect(reopened[0]).not.toContain(NEW);

    const edited = [reopened[0].replace('minutes 20', 'minutes 25')];
    const second = settle(edited, { live, drafts: first });
    expect(second.texts).toEqual([`server_admin_password ${NEW}\nround_time_minutes 25`]);
    expect(fill({ texts: second.texts, live, origins: live }).texts).toEqual(second.texts);
  });

  it('keeps a typed value that another setting has on the server', () => {
    const live = [`discord_webhook_warning_id ${OLD}\ndiscord_webhook_banmute_id ${NEW}`];
    const drafts = [
      `discord_webhook_warning_id ${markFor(OLD)}\ndiscord_webhook_banmute_id ${OLD}`,
    ];
    expect(settle(hide(...drafts), { live, drafts }).texts).toEqual(drafts);
  });

  it('takes a mark that was copied behind another secret setting for the value', () => {
    const live = [`server_admin_password ${OLD}\nserver_password ${NEW}`];
    const sent = [`server_admin_password ${markFor(OLD)}\nserver_password ${markFor(OLD)}`];
    expect(settle(sent, { live }).texts).toEqual([
      `server_admin_password ${markFor(OLD)}\nserver_password ${OLD}`,
    ]);
  });

  it('takes switching two lines over for a choice, not for an untouched password', () => {
    const live = [`server_password ${OLD}\n#server_password ${NEW}`];
    const sent = [`#server_password ${markFor(OLD)}\nserver_password ${markFor(NEW)}`];
    const { texts } = settle(sent, { live });
    expect(texts).toEqual([`#server_password ${markFor(OLD)}\nserver_password ${NEW}`]);
    expect(fill({ texts, live }).effects).toEqual([{ name: 'server_password', effect: 'changed' }]);
  });

  it('leaves the mark of an older password in an old draft when that password was replaced since', () => {
    const drafts = [`server_password ${markFor(OLD)}`];
    const live = [`server_password ${NEW}\n#server_password ${OLD}`];
    const { texts, unknown } = settle(drafts, { live, drafts });
    expect({ texts, unknown }).toEqual({ texts: drafts, unknown: [] });
    expect(fill({ texts, live, origins: [OLD] }).texts).toEqual([`server_password ${NEW}`]);
  });

  it('keeps the marks of an earlier state that somebody opened in the editor', () => {
    const live = [`server_password ${NEW}`];
    const earlier = [`server_password ${OLD}\n# ${OLD}`];
    expect(settle(hide(...earlier), { live, earlier })).toEqual({
      texts: hide(...earlier),
      unknown: [],
    });
  });

  it('names marks that nobody can explain', () => {
    const sent = [`server_password ${markFor(OTHER)}\n# ${markFor(OLD)}`];
    expect(settle(sent, { live: [`server_password ${NEW}`] }).unknown).toEqual([
      markFor(OTHER),
      markFor(OLD),
    ]);
  });
});

describe('fillSecrets', () => {
  it('gives back the same bytes when nothing was changed', () => {
    const live = [
      `\uFEFF# head\r\n server_name  Two  words \r\nserver_admin_password  ${OLD}  \r\n#server_password join me\nrc login ${OLD}`,
      `##server_password ${NEW} # note\rmod_variable ${OLD}`,
    ];
    const filled = fill({ texts: hide(...live), live });
    expect(filled).toEqual({ texts: live, toChoose: [], effects: [], outdated: [], unknown: [] });
    expect(encodeText(filled.texts[0]).equals(encodeText(live[0]))).toBe(true);
  });

  it("uses today's password when it was replaced after the draft was started", () => {
    const filled = fill({
      texts: hide(`server_password ${OLD}\nround_time_minutes 25`),
      live: [`server_password ${NEW}\nround_time_minutes 20`],
      origins: [`server_password ${OLD}`],
    });
    expect(filled.texts).toEqual([`server_password ${NEW}\nround_time_minutes 25`]);
    expect(filled.effects).toEqual([]);
  });

  it("finds today's password in a shared file that it was moved to", () => {
    const filled = fill({
      texts: [...hide(`server_admin_password ${OLD}\nimport 1.txt`), 'map_name A'],
      live: ['import 1.txt', `server_admin_password ${NEW}`],
      origins: [`server_admin_password ${OLD}`],
    });
    expect(filled.texts[0]).toBe(`server_admin_password ${NEW}\nimport 1.txt`);
  });

  it('does not bring a replaced password back because a switched-off line still holds it', () => {
    const live = [`server_password ${NEW}\n#server_password ${OLD}`];
    const origins = [`server_password ${OLD}`];
    expect(fill({ texts: hide(...origins), live, origins }).texts).toEqual([
      `server_password ${NEW}`,
    ]);
  });

  it('says so when going back switches the join password on or off', () => {
    const on = [`server_password ${OLD}`];
    const off = [`#server_password ${OLD}`];
    expect(fill({ texts: hide(...on), live: off, origins: on }).effects).toEqual([
      { name: 'server_password', effect: 'switched_on' },
    ]);
    expect(fill({ texts: hide(...off), live: on, origins: off }).effects).toEqual([
      { name: 'server_password', effect: 'switched_off' },
    ]);
  });

  describe('when nobody can tell which password is right today', () => {
    const origins = [`\uFEFFdiscord_webhook_warning_token ${OLD}\r\nmap_name A`];
    const texts = hide(...origins);
    const live = ['map_name B'];

    it('asks, and leaves the mark where it is', () => {
      expect(fill({ texts, live, origins })).toEqual({
        texts,
        toChoose: ['discord_webhook_warning_token'],
        effects: [],
        outdated: [],
        unknown: [],
      });
    });

    it('takes the value from back then if the officer says so', () => {
      const filled = fill({
        texts,
        live,
        origins,
        choices: { discord_webhook_warning_token: 'old' },
      });
      expect(filled.texts).toEqual(origins);
      expect(filled.toChoose).toEqual([]);
      expect(filled.effects).toEqual([
        { name: 'discord_webhook_warning_token', effect: 'switched_on' },
      ]);
    });

    it('switches the line off if the officer says so, without the old value in it', () => {
      const filled = fill({
        texts,
        live,
        origins,
        choices: { discord_webhook_warning_token: 'off' },
      });
      expect(filled.texts).toEqual([
        '\uFEFF# discord_webhook_warning_token <WEBHOOK_TOKEN>\r\nmap_name A',
      ]);
      expect(filled).toMatchObject({ toChoose: [], effects: [], unknown: [] });
      expect(finalProblems(named(filled.texts), [], [])).toEqual([]);
    });

    it('also asks when two different passwords are switched on', () => {
      const two = [
        `import 1.txt\nimport 2.txt`,
        `server_password ${NEW}`,
        `server_password ${OTHER}`,
      ];
      const old = [`server_password ${OLD}`];
      expect(fill({ texts: hide(...old), live: two, origins: old })).toMatchObject({
        toChoose: ['server_password'],
        // Not `switched_off`: that is only known once somebody has chosen.
        effects: [],
      });
      const twice = [
        `import 1.txt\nimport 2.txt`,
        `server_password ${NEW}`,
        `server_password ${NEW}`,
      ];
      expect(fill({ texts: hide(...old), live: twice, origins: old }).texts).toEqual([
        `server_password ${NEW}`,
      ]);
    });

    it('does not take a placeholder for a password', () => {
      const old = [`server_password ${OLD}`];
      const placeholder = ['server_password <SERVER_PASSWORD> # ask Nolt'];
      expect(fill({ texts: hide(...old), live: placeholder, origins: old }).toChoose).toEqual([
        'server_password',
      ]);
    });
  });

  it('does not ask about a switched-off line, where the old password does nothing', () => {
    const origins = [`#server_password ${OLD}`];
    expect(fill({ texts: hide(...origins), live: ['map_name B'], origins })).toEqual({
      texts: origins,
      toChoose: [],
      effects: [],
      outdated: [],
      unknown: [],
    });
  });

  describe('for a copy that is not on the server yet', () => {
    const origins = [`server_password ${OLD}\nround_time_minutes 20`];
    const copy = { texts: hide(...origins), origins };

    it('uses the password that its original has today', () => {
      const same = fill({ ...copy, related: named(origins) });
      expect(same.texts).toEqual(origins);
      expect(same.effects).toEqual([{ name: 'server_password', effect: 'switched_on' }]);
      // Everybody who knew the old one could join the copy.
      const replaced = fill({ ...copy, related: named([`server_password ${NEW}`]) });
      expect(replaced.texts).toEqual([`server_password ${NEW}\nround_time_minutes 20`]);
    });

    it('asks when the original does not have one anymore', () => {
      const asks = { texts: copy.texts, toChoose: ['server_password'], unknown: [] };
      expect(fill({ ...copy, related: named(['map_name A']) })).toMatchObject(asks);
      expect(fill(copy)).toMatchObject(asks);
    });
  });

  describe('when two files of a config have a password each', () => {
    it('does not bring a replaced one back because the other file still has it', () => {
      const origins = [`server_password ${OLD}\nimport 1.txt`, `server_password ${OLD}`];
      const live = [`server_password ${NEW}\nimport 1.txt`, `server_password ${OLD}`];
      expect(fill({ texts: hide(...origins), live, origins }).texts).toEqual(live);
    });

    it('gives each file its own, also one that the config is only about to read', () => {
      const shared = `server_password ${OTHER}`;
      const filled = fill({
        texts: hide(`server_password ${OLD}\nimport 1.txt`, shared),
        live: [`server_password ${NEW}`],
        related: [{ name: './1.txt', text: shared }],
        origins: [`server_password ${OLD}`],
      });
      expect(filled.texts).toEqual([`server_password ${NEW}\nimport 1.txt`, shared]);
    });
  });

  it('asks instead of picking a password from a switched-off line when two others are on', () => {
    const origins = [`server_password ${OLD}`];
    const live = [`server_password ${NEW}\nserver_password ${OTHER}\n#server_password ${OLD}`];
    expect(fill({ texts: hide(...origins), live, origins }).toChoose).toEqual(['server_password']);
  });

  it("never puts today's password into a line that players can read, and says what is in it", () => {
    const origins = [`server_password ${OLD}\nserver_name Lords, password ${OLD}`];
    const live = [`server_password ${NEW}\nserver_name Lords`];
    const filled = fill({ texts: hide(...origins), live, origins });
    expect(filled.texts).toEqual([`server_password ${NEW}\nserver_name Lords, password ${OLD}`]);
    expect(filled.outdated).toEqual([{ name: '0.txt', line: 2 }]);
  });

  it('has nothing to say about an old password in a line that the server has already', () => {
    const origins = [`server_password ${OLD}\nserver_name Lords, password ${OLD}`];
    const live = [`server_password ${NEW}\nserver_name Lords, password ${OLD}`];
    expect(fill({ texts: hide(...origins), live, origins }).outdated).toEqual([]);
  });

  it('leaves a mark that it knows nothing about, and names it', () => {
    const texts = [`server_password ${markFor(OTHER)}\n# ${markFor(OLD)}`];
    const filled = fill({ texts, live: ['map_name A'], choices: { server_password: 'old' } });
    expect(filled.texts).toEqual(texts);
    expect(filled.unknown).toEqual([markFor(OTHER), markFor(OLD)]);
    expect(finalProblems(named(filled.texts), [], [])).toHaveLength(2);
  });

  it('keeps a typed password and says that it changed', () => {
    const live = [`server_password ${OLD}`];
    const filled = fill({ texts: [`server_password ${NEW}`], live });
    expect(filled.texts).toEqual([`server_password ${NEW}`]);
    expect(filled.effects).toEqual([{ name: 'server_password', effect: 'changed' }]);
  });
});

describe('withTodaysMarks', () => {
  const today = (texts: string[], live: string[]) =>
    withTodaysMarks({ texts: named(texts), live: named(live), markFor });

  it('names the password that a put would keep, in the place of one that was replaced', () => {
    const old = hide(`server_admin_password ${OLD}\n#server_password ${OTHER}\nmap_name Farm`);
    const live = `#server_password ${OTHER}\nserver_admin_password ${NEW}`;
    expect(today(old, [live])).toEqual(
      hide(`server_admin_password ${NEW}\n#server_password ${OTHER}\nmap_name Farm`),
    );
  });

  it('leaves what somebody typed, and an old password in the words of a line', () => {
    const typed = `server_admin_password ${OTHER}`;
    const remark = `# ${markFor(OLD)} was handed out on Friday`;
    const live = `server_admin_password ${NEW}`;
    expect(today([`${typed}\n${remark}`], [live])).toEqual([`${typed}\n${remark}`]);
  });

  it('leaves the old one where a put would have to ask', () => {
    const old = hide(`server_password ${OLD}`);
    expect(today(old, ['map_name Farm'])).toEqual(old);
    expect(today(old, [`server_password ${NEW}\nserver_password ${OTHER}`])).toEqual(old);
  });
});

describe('marksOfTyped', () => {
  it('names what somebody typed, and nothing that is only kept', () => {
    const stored = [
      `server_admin_password ${markFor(OLD)}`,
      `#server_password ${NEW}`,
      `discord_webhook_url ${ADDRESS}`,
      'map_name Farm',
    ].join('\n');
    const [hidden] = hide(stored);
    expect(marksOfTyped(stored, hidden)).toEqual([NEW, WEBHOOK.id, WEBHOOK.token].map(markFor));
    expect(marksOfTyped(hidden, hidden)).toEqual([]);
  });
});

describe('secretEffects', () => {
  const main = (...lines: string[]) => lines.join('\n');
  const [a, b] = [`server_password ${OLD}`, `server_password ${NEW}`];
  const effects = (before: string[], after: string[]) => secretEffects(named(before), named(after));

  // Two values of one setting are an accident, but only one of them opens the door.
  it('notices that two passwords changed places', () => {
    const changed = [{ name: 'server_password', effect: 'changed' }];
    expect(effects([main(a, b)], [main(b, a)])).toEqual(changed);
    expect(effects([main(a, 'import 1.txt'), b], [main('import 1.txt', a), b])).toEqual(changed);
    expect(effects([main(a, b, a)], [main(a, b)])).toEqual(changed);
  });

  it('does not care how often the same one is there', () => {
    const rounds = main('import 1.txt', 'map_name A', 'import 1.txt');
    expect(effects(['import 1.txt', a], [rounds, a])).toEqual([]);
    expect(effects([a], [main(a, a)])).toEqual([]);
  });

  it('sees that a shared file is not read anymore', () => {
    expect(effects(['import ./1.txt # rules', a], ['map_name A', a])).toEqual([
      { name: 'server_password', effect: 'switched_off' },
    ]);
  });

  it('is worded for the officer who puts another config on the server', () => {
    const sentence = (effect: 'switched_on' | 'switched_off' | 'changed') =>
      effectElsewhere({ name: 'server_password', effect }, 'Event night');
    expect(sentence('switched_off')).toBe(
      'This also switches the join password of Event night off.',
    );
    expect(sentence('switched_on')).toBe('This also switches the join password of Event night on.');
    expect(sentence('changed')).toBe('This also changes the join password of Event night.');
  });

  it.each(['Friday 26.12.', 'Ready?', 'Sky war…'])('has one end after the title "%s"', (title) => {
    expect(effectElsewhere({ name: 'server_password', effect: 'changed' }, title)).toBe(
      `This also changes the join password of ${title}`,
    );
  });
});

describe('with thousands of random configs', () => {
  /** Always the same sequence, so a failure can be repeated. */
  const randomFrom = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const random = randomFrom(20261223);
  const upTo = (count: number) => Math.floor(random() * count);
  const oneOf = <T>(list: readonly T[]): T => list[upTo(list.length)];

  const SETTINGS = [
    'server_admin_password',
    'server_password',
    'Server_Password',
    'discord_webhook_warning_id',
    'discord_webhook_warning_token',
    'discord_webhook_banmute_id',
    'discord_webhook_banmute_token',
    'rc login',
    'rc set server_password',
  ];
  // Every password holds SECRET, so even a part of one that stays visible is found.
  const ODD = [
    '',
    ' ',
    '$&',
    '$1',
    '.*',
    '\\',
    'ß',
    '🎺',
    '"',
    "'",
    '<',
    '>',
    '_',
    '-',
    ';',
    ' # ',
    '//',
    '=',
  ];
  const password = () =>
    `SECRET${oneOf(ODD)}${upTo(40)}SECRET${oneOf(ODD)}${random() < 0.3 ? 'SECRET' : upTo(9)}`.trim();

  const line = (passwords: string[]): string => {
    const value = oneOf(passwords);
    const lead = oneOf(['', '', '', ' ', '\t', '#', '# ', '##', '## ', '//', '// ']);
    return oneOf([
      () =>
        `${lead}${oneOf(SETTINGS)}${oneOf([' ', '  ', '\t'])}${value}${oneOf(['', '', ' ', ' # note'])}`,
      () => `${lead}${oneOf(SETTINGS)}${oneOf(['', ' ', ' <PASSWORD>', ' __PASSWORD__'])}`,
      () => `# until May: ${oneOf(SETTINGS)}${oneOf([' ', '=', ': '])}${value}`,
      () => `# ask for ${value}, ${value}${value}`,
      () => `mod_variable admin:${value}`,
      () => `rc broadcast Hello; login ${value}`,
      () => value,
      () => `${lead}https://discord.com/api/webhooks/SECRET${upTo(9)}/SECRET-${upTo(9)}?x=1`,
      () => `server_intro_body discordapp.com/api/v10/webhooks/SECRET${upTo(9)}/${upTo(9)}SECRET`,
      () => `server_name Example Regiment ${upTo(3)}`,
      () => `import shared/${upTo(3)}.txt`,
      () => `!map_rotation ${oneOf(['start', 'end'])}`,
      () => `round_time_minutes ${upTo(60)}`,
      () => '# 40 × 40, KEPT and VALUE',
      () => '',
    ])();
  };
  const config = (passwords: string[]): string[] =>
    Array.from({ length: 1 + upTo(4) }, () => {
      const lines = Array.from({ length: upTo(14) }, () => line(passwords));
      // What stands behind a setting somewhere is known to be a password in all files.
      const behind = passwords.map((value) => `#server_password ${value}`);
      const all = [...lines, ...behind].sort(() => random() - 0.5);
      const text = all.map((each) => each + oneOf(['\n', '\n', '\r\n', '\r'])).join('');
      return oneOf(['', '', '\uFEFF']) + (random() < 0.5 ? text.trimEnd() : text);
    });
  const passwords = () => Array.from({ length: 1 + upTo(4) }, password);
  const RUNS = 3000;

  it('hides every password, and gives back the same bytes', () => {
    for (let run = 0; run < RUNS; run++) {
      const live = config(passwords());
      const hidden = hide(...live);
      expect(hidden.join('\n')).not.toContain('SECRET');
      expect(hide(...hidden)).toEqual(hidden);
      expect(hidden.flatMap((text) => misplacedMarks(text, hidden))).toEqual([]);
      expect(settleMarks({ sent: hidden, live, drafts: [], earlier: [], markFor })).toEqual({
        texts: hidden,
        unknown: [],
      });
      const filled = fill({ texts: hidden, live });
      expect(filled).toEqual({ texts: live, toChoose: [], effects: [], outdated: [], unknown: [] });
      filled.texts.forEach((text, index) =>
        expect(encodeText(text).equals(encodeText(live[index]))).toBe(true),
      );
    }
  });

  it('never tells a password in anything but the texts', () => {
    for (let run = 0; run < RUNS; run++) {
      const live = config(passwords());
      const origins = config(passwords());
      const { texts, ...rest } = fill({ texts: hide(...origins), live, origins });
      const problems = [
        ...finalProblems(named(texts), named(live), []),
        ...finalProblems(named(origins), [], []),
      ];
      expect(JSON.stringify([rest, problems, texts.flatMap(marksIn)])).not.toContain('SECRET');
      expect(problems.join()).not.toMatch(/KEPT-VALUE/);
    }
  });

  it('shows an old text as a put would write it now, with marks for the values', () => {
    for (let run = 0; run < RUNS; run++) {
      const live = config(passwords());
      const origins = config(passwords());
      const texts = hide(...origins);
      const shown = withTodaysMarks({ texts: named(texts), live: named(live), markFor });
      expect(shown.join('\n')).not.toContain('SECRET');

      const values = valuesByMark([...live, ...origins], markFor);
      const choices = Object.fromEntries(SECRET_SETTINGS.map((name) => [name, 'old' as const]));
      expect(
        shown.map((text) =>
          text.replace(/KEPT-VALUE-[\w-]{16}/g, (mark) => values.get(mark)?.value ?? mark),
        ),
      ).toEqual(fill({ texts, live, origins, choices }).texts);
    }
  });

  it('never switches a password on when going back that is not in use today', () => {
    // `valuesByMark` names a setting for every value that stands behind one, so what is switched
    // on is read here in the plainest way.
    const inUse = (texts: string[]) =>
      texts
        .flatMap((text) => text.split(/[\r\n]+/))
        .map((each) =>
          /^\s*(?:rc\s+set\s+)?(server_\w+|discord_\w+|rc\s+login)\s+(\S.*)$/i.exec(each),
        )
        .filter((found) => found !== null && /password|discord|login/i.test(found[1]))
        .map((found) => found![2].trim())
        .filter((value) => value.includes('SECRET'));
    for (let run = 0; run < RUNS; run++) {
      const live = config(passwords());
      const origins = config(passwords());
      const texts = hide(...origins);
      const choices = Object.fromEntries(
        fill({ texts, live, origins }).toChoose.map((name) => [name, 'off' as const]),
      );
      const filled = fill({ texts, live, origins, choices });
      expect(filled).toMatchObject({ toChoose: [], unknown: [] });
      expect(filled.texts.join('\n')).not.toContain('KEPT-VALUE');
      const today = new Set(inUse(live));
      expect(inUse(filled.texts).filter((value) => !today.has(value))).toEqual([]);
    }
  });
});
