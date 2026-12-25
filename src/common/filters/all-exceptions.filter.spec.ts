import {
  ArgumentsHost,
  ConflictException,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { AllExceptionsFilter } from './all-exceptions.filter';

function answerTo(exception: unknown): Record<string, unknown> {
  const json = jest.fn();
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ method: 'PUT', url: '/api/somewhere' }),
      getResponse: () => ({ status: () => ({ json }) }),
    }),
  } as unknown as ArgumentsHost;
  new AllExceptionsFilter().catch(exception, host);
  // As it goes out: JSON leaves out what is undefined.
  return JSON.parse(JSON.stringify(json.mock.calls[0][0])) as Record<string, unknown>;
}

describe('AllExceptionsFilter', () => {
  let logged: jest.SpyInstance;

  beforeEach(() => {
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => logged.mockRestore());

  it('passes on which refusal it is and what to do about it, and drops the rest', () => {
    const answer = answerTo(
      new ConflictException({
        message: 'Nolt saved a newer draft.',
        code: 'newer_draft',
        details: { change: 7 },
        internal: 'not for the browser',
      }),
    );

    expect(answer).toMatchObject({
      statusCode: 409,
      message: 'Nolt saved a newer draft.',
      code: 'newer_draft',
      details: { change: 7 },
    });
    expect(answer).not.toHaveProperty('internal');
  });

  it('leaves every other answer exactly as it was', () => {
    expect(Object.keys(answerTo(new NotFoundException('No such event'))).sort()).toEqual([
      'error',
      'message',
      'path',
      'statusCode',
      'timestamp',
    ]);
  });

  it('ignores a code or details of the wrong kind', () => {
    const answer = answerTo(new HttpException({ message: 'No', code: 42, details: 'text' }, 400));

    expect(answer).not.toHaveProperty('code');
    expect(answer).not.toHaveProperty('details');
  });

  it('says that a body is too large instead of calling it an internal error', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), {
      status: 413,
      type: 'entity.too.large',
    });

    expect(answerTo(tooLarge)).toMatchObject({
      statusCode: 413,
      message: 'This is too large to save.',
    });
  });

  it('never lets a database driver speak for itself', () => {
    const failure = new QueryFailedError('INSERT …', ['not-a-real-password-1'], new Error('boom'));

    expect(JSON.stringify(answerTo(failure))).not.toMatch(/INSERT|boom|not-a-real-password-1/);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('not-a-real-password-1');
  });
});
