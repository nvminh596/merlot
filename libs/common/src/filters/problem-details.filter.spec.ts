import { ArgumentsHost, BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { ProblemDetailsFilter } from './problem-details.filter';

function mockHost() {
  const res = {
    status: jest.fn().mockReturnThis(),
    type: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  const req = { originalUrl: '/api/v1/imports/42', id: 'corr-1' };
  const host = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ArgumentsHost;
  return { host, res };
}

describe('ProblemDetailsFilter', () => {
  const filter = new ProblemDetailsFilter();

  it('maps HttpException to problem+json with its message', () => {
    const { host, res } = mockHost();
    filter.catch(new NotFoundException('Import not found'), host);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.type).toHaveBeenCalledWith('application/problem+json');
    expect(res.json).toHaveBeenCalledWith({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: 'Import not found',
      instance: '/api/v1/imports/42',
      correlationId: 'corr-1',
    });
  });

  it('exposes validation messages as errors', () => {
    const { host, res } = mockHost();
    filter.catch(new BadRequestException(['file is required']), host);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 400,
        detail: 'Validation failed',
        errors: ['file is required'],
      }),
    );
  });

  it('hides internals of unknown errors behind a 500', () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { host, res } = mockHost();
    filter.catch(new Error('password=secret leaked'), host);

    const body = res.json.mock.calls[0][0];
    expect(res.status).toHaveBeenCalledWith(500);
    expect(body.title).toBe('Internal Server Error');
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});
