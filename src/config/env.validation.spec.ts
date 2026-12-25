import configuration from './configuration';
import { envValidationSchema } from './env.validation';

const REQUIRED = {
  NODE_ENV: 'test',
  JWT_SECRET: 'not-a-real-secret-1',
  ENCRYPTION_KEY: '0'.repeat(64),
};

/** Writing to the live server's config files is a decision, never a default. */
describe('GAME_PANEL_CONFIG_WRITES', () => {
  const ORIGINAL = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL };
    delete process.env.GAME_PANEL_CONFIG_WRITES;
  });

  afterAll(() => {
    process.env = ORIGINAL;
  });

  it.each(['development', 'test', 'production'])('is off in %s until it is switched on', (env) => {
    process.env.NODE_ENV = env;
    expect(configuration().gameServer.configWrites).toBe(false);

    process.env.GAME_PANEL_CONFIG_WRITES = 'true';
    expect(configuration().gameServer.configWrites).toBe(true);
  });

  it('is off when the environment does not mention it', () => {
    const { value, error } = envValidationSchema.validate(REQUIRED);
    expect(error).toBeUndefined();
    expect(value).toMatchObject({ GAME_PANEL_CONFIG_WRITES: false });
  });

  it('refuses to start on a value that is neither yes nor no', () => {
    const { error } = envValidationSchema.validate({
      ...REQUIRED,
      GAME_PANEL_CONFIG_WRITES: 'after the event',
    });
    expect(error?.message).toContain('GAME_PANEL_CONFIG_WRITES');
  });
});

describe('GAME_PANEL_API_KEY', () => {
  const check = (GAME_PANEL_API_KEY: string) =>
    envValidationSchema.validate({ ...REQUIRED, GAME_PANEL_API_KEY });

  it.each(['', 'ptlc_invented', 'ptlc_invented\n'])('may be %j', (key) => {
    expect(check(key).error).toBeUndefined();
  });

  it.each(['ptlc_inv\nented', 'ptlc_inv ented'])('may not be %j, and is not quoted', (key) => {
    const message = check(key).error?.message;
    expect(message).toBe('"GAME_PANEL_API_KEY" must not contain spaces or line breaks');
  });
});
