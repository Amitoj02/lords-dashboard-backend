import { Body, Controller, INestApplication, Logger, Post, Put } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { acceptLargeDrafts } from './large-drafts';

@Controller('game-server/configs')
class EchoController {
  @Put(':id/draft')
  draft(@Body() body: { content: string }): { length: number } {
    return { length: body.content.length };
  }

  @Post()
  other(@Body() body: { content: string }): { length: number } {
    return { length: body.content.length };
  }
}

describe('acceptLargeDrafts', () => {
  let app: INestApplication;
  const DRAFT = '/api/game-server/configs/Conf00000001/draft';
  const text = (length: number) => ({ content: 'x'.repeat(length) });

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const moduleRef = await Test.createTestingModule({ controllers: [EchoController] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new AllExceptionsFilter());
    acceptLargeDrafts(app, 'api');
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  it('takes a draft far above the default limit', async () => {
    const { body } = await request(app.getHttpServer()).put(DRAFT).send(text(900_000)).expect(200);
    expect(body).toEqual({ length: 900_000 });
  });

  it('refuses one above a megabyte with a sentence', async () => {
    const { body } = await request(app.getHttpServer())
      .put(DRAFT)
      .send(text(1_100_000))
      .expect(413);
    expect(body.message).toBe('This is too large to save.');
  });

  it('leaves every other route with a working parser and the default limit', async () => {
    const other = () => request(app.getHttpServer()).post('/api/game-server/configs');
    const { body } = await other().send(text(10)).expect(201);
    expect(body).toEqual({ length: 10 });
    await other().send(text(200_000)).expect(413);
  });
});
