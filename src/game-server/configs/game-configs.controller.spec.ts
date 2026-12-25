import { CAPABILITY_KEY } from '../../authz/guards/capabilities.guard';
import { Capability } from '../../common/enums';
import { GameConfigsController } from './game-configs.controller';

type Handler = keyof GameConfigsController;
const handlers = Object.getOwnPropertyNames(GameConfigsController.prototype).filter(
  (name) => name !== 'constructor',
) as Handler[];

const metadataOf = (key: string, handler: Handler): unknown =>
  Reflect.getMetadata(key, GameConfigsController.prototype[handler]);

describe('GameConfigsController', () => {
  it('asks for one right on the whole controller, and no route has a rule of its own', () => {
    expect(Reflect.getMetadata(CAPABILITY_KEY, GameConfigsController)).toEqual([
      Capability.ConfigureGameServer,
    ]);
    for (const handler of handlers) {
      expect(metadataOf(CAPABILITY_KEY, handler)).toBeUndefined();
    }
  });

  // Each of the two sends the hosting panel a whole series of requests. The e2e
  // suites run without rate limits, so nothing there would notice.
  it('lets nobody look at the server or write to it more than 20 times a minute', () => {
    const limited = handlers.filter((name) => metadataOf('THROTTLER:LIMITdefault', name) === 20);
    expect(limited).toEqual(['check', 'put']);
    for (const name of limited) expect(metadataOf('THROTTLER:TTLdefault', name)).toBe(60_000);
  });
});
