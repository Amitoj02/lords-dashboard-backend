import { INestApplication } from '@nestjs/common';
import { json, NextFunction, Request, Response } from 'express';

/** A draft carries every file of a config, and JSON writes each line break as four characters. */
const DRAFT_LIMIT = '1mb';

/**
 * Lets the one route that saves a draft take a bigger body than the default
 * 100 kB. Call it before the app starts listening.
 *
 * The parser stays inside a function of its own: Nest looks for a middleware with
 * the parser's name and, finding one, leaves out the parser every other route needs.
 */
export function acceptLargeDrafts(app: INestApplication, apiPrefix: string): void {
  const parse = json({ limit: DRAFT_LIMIT });
  const draft = new RegExp(`^/${apiPrefix}/game-server/configs/[^/]+/draft/?$`);
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'PUT' && draft.test(req.path)) parse(req, res, next);
    else next();
  });
}
