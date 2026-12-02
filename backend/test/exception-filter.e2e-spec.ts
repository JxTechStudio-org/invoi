import {
  ArgumentsHost, BadRequestException, ConflictException, HttpException, HttpStatus, InternalServerErrorException, Logger,
} from '@nestjs/common';
import { AllExceptionsFilter } from '../src/common/filters/http-exception.filter';

describe('Global exception filter', () => {
  let logError: jest.SpyInstance;
  let json: jest.Mock;
  let status: jest.Mock;
  let host: ArgumentsHost;

  beforeEach(() => {
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    json = jest.fn();
    status = jest.fn(() => ({ json }));
    host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
        getRequest: () => ({ method: 'GET', originalUrl: '/api/invoices/abc' }),
      }),
    } as unknown as ArgumentsHost;
  });

  afterEach(() => {
    logError.mockRestore();
  });

  it('logs unexpected errors with their stack but hides details from the client', () => {
    const error = new Error('database connection lost');
    new AllExceptionsFilter().catch(error, host);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      statusCode: 500, message: 'Internal server error', error: 'Internal Server Error',
    });
    expect(logError).toHaveBeenCalledWith('GET /api/invoices/abc failed with 500', error.stack);
  });

  it('logs explicit server errors', () => {
    new AllExceptionsFilter().catch(new InternalServerErrorException('Invoice deleted but file cleanup failed'), host);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('passes a machine-readable code to the client', () => {
    new AllExceptionsFilter().catch(
      new ConflictException({ code: 'EXTRACTION_DISABLED', message: 'Extraction is not available: disabled' }), host,
    );
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      statusCode: 409, message: 'Extraction is not available: disabled', error: 'ConflictException',
      code: 'EXTRACTION_DISABLED',
    });
    expect(logError).not.toHaveBeenCalled();
  });

  it('passes the analytics daily limit and the running job id to the client', () => {
    new AllExceptionsFilter().catch(
      new HttpException({ message: 'limit reached', limit: 5 }, HttpStatus.TOO_MANY_REQUESTS), host,
    );
    expect(json).toHaveBeenLastCalledWith({
      statusCode: 429, message: 'limit reached', error: 'HttpException', limit: 5,
    });

    new AllExceptionsFilter().catch(new ConflictException({ message: 'already running', jobId: 'job-1' }), host);
    expect(json).toHaveBeenLastCalledWith({
      statusCode: 409, message: 'already running', error: 'ConflictException', jobId: 'job-1',
    });
  });

  it('drops other extra fields, wrong types and extras on server errors', () => {
    new AllExceptionsFilter().catch(
      new ConflictException({ message: 'x', jobId: 42, limit: '5', secret: 'value' }), host,
    );
    expect(json).toHaveBeenLastCalledWith({ statusCode: 409, message: 'x', error: 'ConflictException' });

    new AllExceptionsFilter().catch(new InternalServerErrorException({ message: 'y', jobId: 'job-1', limit: 5 }), host);
    expect(json).toHaveBeenLastCalledWith({ statusCode: 500, message: 'y', error: 'InternalServerErrorException' });
  });

  it('still logs a server error that carries a code', () => {
    new AllExceptionsFilter().catch(new InternalServerErrorException({ code: 'SOME_CODE', message: 'failed' }), host);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('does not log client errors', () => {
    new AllExceptionsFilter().catch(new BadRequestException('bad input'), host);
    expect(status).toHaveBeenCalledWith(400);
    expect(logError).not.toHaveBeenCalled();
  });
});
