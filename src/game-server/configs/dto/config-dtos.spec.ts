import { ArgumentMetadata, BadRequestException, Type, ValidationPipe } from '@nestjs/common';
import { CreateConfigDto, SaveDraftDto, UpdateConfigDto } from './config-edit.dto';
import { ConfigHistoryQueryDto } from './config-history.dto';
import { PreviewPutDto, PutConfigDto } from './config-put.dto';
import { SetStartConfigDto } from './config-start.dto';

// The settings of main.ts. They turn values into other types before checking them.
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
});

const accept = <T>(metatype: Type<T>, body: unknown, type: ArgumentMetadata['type'] = 'body') =>
  pipe.transform(body, { type, metatype }) as Promise<T>;

const refuse = async (metatype: Type<unknown>, body: unknown): Promise<string[]> => {
  const error: unknown = await pipe.transform(body, { type: 'body', metatype }).then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(BadRequestException);
  return ((error as BadRequestException).getResponse() as { message: string[] }).message;
};

const draft = (content: unknown) => ({
  basedOn: null,
  files: [{ name: 'config-main.txt', content, from: 2 }],
});

describe('Saving a draft', () => {
  it('takes any text unchanged, an empty one and odd line ends included', async () => {
    for (const content of ['', '\uFEFF# hello\r\n\n\r', '  spaces stay  ', '0']) {
      const dto = await accept(SaveDraftDto, draft(content));
      expect(dto).toEqual(draft(content));
    }
  });

  it('refuses anything that is not text, which would otherwise be turned into some', async () => {
    for (const content of [{}, [], 7, true, null, undefined]) {
      expect(await refuse(SaveDraftDto, draft(content))).toEqual([
        'files.0.content must be a string',
      ]);
    }
  });

  it('refuses a missing or empty draft number instead of reading it as "there was none"', async () => {
    const { files } = draft('x');
    for (const basedOn of [undefined, '', 0, -1, 1.5, '3', false]) {
      await refuse(SaveDraftDto, { basedOn, files });
    }
    await accept(SaveDraftDto, { basedOn: 3, replace: 4, files });
  });

  // Left out, it is the draft in `basedOn`. That one can be gone without a newer one in its place.
  it('keeps apart that no draft is open anymore and that nothing was said about it', async () => {
    const { files } = draft('x');
    expect(await accept(SaveDraftDto, { basedOn: 3, replace: null, files })).toEqual({
      basedOn: 3,
      replace: null,
      files,
    });
    expect((await accept(SaveDraftDto, { basedOn: 3, files })).replace).toBeUndefined();
  });

  it('refuses a file that does not say what its text was made from', async () => {
    const [file] = draft('x').files;
    await accept(SaveDraftDto, { basedOn: null, files: [{ ...file, from: null }] });
    for (const from of [undefined, '', 0, 1.5, '2', false]) {
      await refuse(SaveDraftDto, { basedOn: null, files: [{ ...file, from }] });
    }
  });

  it('refuses the same file twice, no file, and something that is no file', async () => {
    const [file] = draft('x').files;
    expect(await refuse(SaveDraftDto, { basedOn: null, files: [file, file] })).toEqual([
      'The same file was sent twice.',
    ]);
    for (const files of [[], 'x', [null], [[]], {}]) {
      await refuse(SaveDraftDto, { basedOn: null, files });
    }
  });
});

describe('Naming a config', () => {
  const config = { title: 'Friday night', file: 'config-friday-night.txt', copyOf: 'Conf00000001' };

  it('trims the title', async () => {
    const dto = await accept(CreateConfigDto, { ...config, title: '  Friday night ' });
    expect(dto).toEqual(config);
  });

  it('only accepts file names that the start command of the server can take', async () => {
    for (const file of [
      'friday.txt',
      'config-Friday.txt',
      'config-friday night.txt',
      'config-friday-.txt',
      '../config-friday.txt',
      'config-friday.cfg',
      `config-${'a'.repeat(60)}.txt`,
      'config-friday.txt\n',
    ]) {
      await refuse(CreateConfigDto, { ...config, file });
    }
  });

  it('can be left out of a change, but not be emptied', async () => {
    expect(await accept(UpdateConfigDto, { works: null })).toEqual({ works: null });
    expect(await accept(UpdateConfigDto, { archived: false })).toEqual({ archived: false });
    for (const title of [null, '', '   ', 'x'.repeat(81)]) {
      expect(await refuse(UpdateConfigDto, { title })).toContain(
        'Give the config a name of 1 to 80 characters.',
      );
    }
    // Turned into a boolean, "false" would archive the config.
    for (const archived of ['false', null, 0]) await refuse(UpdateConfigDto, { archived });
  });
});

describe('Putting a config on the server', () => {
  const expects = { 'config-main.txt': 'Vers00000001', 'event/round-rules.txt': null };

  it('keeps the file names and choices it was sent', async () => {
    const body = { change: 5, expects, secrets: { server_password: 'off' } };
    expect(await accept(PutConfigDto, body)).toEqual(body);
  });

  it('never goes ahead without knowing what the page showed', async () => {
    for (const wrong of [undefined, null, [], 'x', { 'config-main.txt': 5 }]) {
      await refuse(PutConfigDto, { change: 5, expects: wrong });
    }
  });

  // `null` would reach code that expects a list, and the officer would see "something went wrong".
  it('refuses null for what can be left out', async () => {
    await accept(PutConfigDto, { change: 5, expects });
    for (const wrong of [{ files: null }, { secrets: null }]) {
      await refuse(PutConfigDto, { change: 5, expects, ...wrong });
    }
    await refuse(PreviewPutDto, { change: 5, files: null });
  });

  it('refuses a choice it does not know, without repeating it', async () => {
    const messages = await refuse(PutConfigDto, {
      change: 5,
      expects,
      secrets: { server_password: 'not-a-real-password-1' },
    });
    expect(messages).toEqual(['secrets has a value that is not allowed']);
  });
});

it('Setting the start config needs the name the page showed, even if there was none', async () => {
  await accept(SetStartConfigDto, { configId: 'Conf00000001', insteadOf: null });
  await refuse(SetStartConfigDto, { configId: 'Conf00000001' });
});

it('The history comes in pages of 30 unless asked otherwise', async () => {
  expect(await accept(ConfigHistoryQueryDto, {}, 'query')).toEqual({ limit: 30 });
  expect(await accept(ConfigHistoryQueryDto, { before: '12', limit: '5' }, 'query')).toEqual({
    before: 12,
    limit: 5,
  });
});
