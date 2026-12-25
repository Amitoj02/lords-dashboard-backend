import { Transform } from 'class-transformer';

/**
 * Validates what the client sent and not what the global pipe makes of it. The
 * pipe turns values into the declared type first: `{}` would become the text
 * "[object Object]", pass as a config, and end up on the game server.
 */
export function AsSent(): PropertyDecorator {
  return Transform(({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key]);
}
