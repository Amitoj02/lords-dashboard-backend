import { takesBack } from './config-text';

describe('takesBack', () => {
  const file = (...lines: string[]) => lines.join('\n');

  it.each([
    ['nothing changed there', 'a\nb', 'a\nb', 'a\nX', false],
    ['the changed line gets its old text back', 'a\nb\nc', 'a\nB\nc', 'X\nb\nc', true],
    ['the changed line gets a third text', 'a\nb\nc', 'a\nB\nc', 'a\nX\nc', true],
    ['the changed line goes', 'a\nb\nc', 'a\nB\nc', 'a\nc', true],
    ['the new line goes', 'a\nb', 'a\nN\nb', 'a\nX', true],
    ['the removed line comes back', 'a\nb\nc', 'a\nc', 'X\nb\nc', true],
    ['the removed line comes back changed', 'a\nb\nc', 'a\nc', 'a\nX\nc', true],
    ['the lines go back to their old order', 'a\nb\nc', 'b\na\nc', 'a\nb\nX', true],
    ['the same change stands in both', 'a\nb\nc', 'a\nB\nc', 'X\nB\nc', false],
    ['the line next to it changes', 'a\nb\nc', 'a\nB\nc', 'a\nB\nX', false],
    ['a line is added next to it', 'a\nb\nc', 'a\nB\nc', 'a\nX\nB\nc', false],
    ['the same line is gone from both', 'a\nb\nc', 'a\nc', 'a\nX', false],
    ['only the last line ending differs', 'a\nb', 'a\nb\n', 'a\nX', false],
    ['the server has a file that nobody knew', '', 'a\nb', 'a\nX', true],
    ['all of a file that nobody knew stays', '', 'a\nb', 'a\nb\nX', false],
  ])('knows that %s', (_, known, now, next, answer) => {
    expect(takesBack(known, now, next)).toBe(answer);
  });

  // As a move, this is only as long as taking the round out and putting it in at the top.
  it('finds a round that was removed there and has moved far away since', () => {
    const round = (name: string) =>
      file(...Array.from({ length: 9 }, (_, index) => `${name}_${index} on`));
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(round);
    expect(takesBack(file(a, b, c, d), file(a, b, c), file(d, a, b, c))).toBe(true);
  });

  it('would rather warn than hold up the server for a text with an absurd number of lines', () => {
    const lines = Array.from({ length: 6000 }, (_, index) => `setting ${index}`);
    const now = ['first', ...lines, 'last'];
    const start = performance.now();
    expect(takesBack(file(...lines), file(...now), file(...now, 'more'))).toBe(true);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  describe('with rounds', () => {
    const round = (map: string, minutes: number, ...more: string[]) =>
      file(
        '!map_rotation start',
        `map_name ${map}`,
        'game_mode ArmyBattlefield',
        `round_time_minutes ${minutes}`,
        ...more,
        '!map_rotation end',
        '',
      );
    const farm = round('SpanishFarm', 20);
    const highlands = round('Highlands', 25);
    const fort = round('FortChristiana', 25);

    it('finds a time that comes back when another round has the new one', () => {
      const [known, now] = [25, 20].map((time) => file(farm, round('Highlands', time), fort));
      const next = file(highlands, farm, round('FortChristiana', 30));
      expect(takesBack(known, now, next)).toBe(true);
    });

    it('finds the change of one round in that round, and not in another', () => {
      const known = file(farm, highlands);
      const now = file(round('SpanishFarm', 15), highlands);
      // Taken over, and then another round gets the time that this one had.
      const next = file(round('SpanishFarm', 15), round('Highlands', 20));
      expect(takesBack(known, now, next)).toBe(false);
      // The other way round, it is only the other round that has the new time.
      expect(takesBack(known, now, file(farm, round('Highlands', 15)))).toBe(true);
    });

    it('knows whether a round is back in its old place', () => {
      const [known, now] = [file(farm, highlands, fort), file(highlands, farm, fort)];
      expect(takesBack(known, now, file(farm, highlands, fort, highlands))).toBe(true);
      expect(takesBack(known, now, file(fort, highlands, farm))).toBe(false);
    });

    it('knows a round again that got another map', () => {
      const known = file(farm, highlands);
      const now = file(farm, round('Sharpton', 25));
      expect(takesBack(known, now, file(farm, round('Highlands', 30)))).toBe(true);
      expect(takesBack(known, now, file(farm, round('Sharpton', 30)))).toBe(false);
    });

    it('knows whether an added round is there, and whether a removed one is back', () => {
      const [short, long] = [file(farm, fort), file(farm, highlands, fort)];
      const other = round('SpanishFarm', 30);
      expect(takesBack(short, long, file(other, fort))).toBe(true);
      expect(takesBack(short, long, file(other, fort, highlands))).toBe(false);
      expect(takesBack(long, short, file(other, highlands, fort))).toBe(true);
      expect(takesBack(long, short, file(other, fort))).toBe(false);
    });

    it('tells two equal rounds apart by their place', () => {
      const known = file(farm, farm);
      const now = file(farm, round('SpanishFarm', 30));
      expect(takesBack(known, now, file(round('SpanishFarm', 30), farm))).toBe(true);
      expect(
        takesBack(known, now, file(round('SpanishFarm', 15), now.slice(farm.length + 1))),
      ).toBe(false);
    });

    it('takes a comment above a round for a part of it', () => {
      const [first, second, third] = [farm, highlands, fort].map((text, at) =>
        file(`# Round ${at + 1}`, text),
      );
      const known = file('server_name A', first, second, third);
      const now = file('server_name A', second, first, third);
      expect(takesBack(known, now, file('server_name B', third, second, first))).toBe(false);
      const without = file('server_name A', farm, second, third);
      expect(takesBack(known, without, file('server_name B', second, first, third))).toBe(true);
    });

    it('takes no notice of empty lines and line endings', () => {
      const known = file('server_name A', farm, highlands);
      const now = known.replaceAll('\n', '\r\n').replaceAll('!map', '\r\n  !map');
      expect(takesBack(known, now, file('server_name B', farm))).toBe(false);
    });

    it('would rather warn than work out what became of hundreds of rounds', () => {
      const rotation = (minutes: number) =>
        file(...Array.from({ length: 201 }, () => round('SpanishFarm', minutes)));
      expect(takesBack(rotation(20), rotation(25), rotation(25) + 'more')).toBe(true);
    });
  });
});
