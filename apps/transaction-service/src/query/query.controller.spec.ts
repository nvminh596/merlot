import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AuthenticatedRequest } from '@app/auth';
import * as Joi from 'joi';
import { decodeCursor, encodeCursor, QueryController } from './query.controller';
import { QueryRepository, TransactionFilter } from './query.repository';

const OWN = '0b8f2a54-9c1e-4c55-9d3e-0b6a7b0e2f11';
const OTHER = '7c1d2a54-9c1e-4c55-9d3e-0b6a7b0e2f22';
const req = { client: { clientId: 'backoffice', scopes: [] } } as unknown as AuthenticatedRequest;

const txnRow = (id: number) => ({
  id: String(id),
  importId: OWN,
  rowNo: id,
  txnAt: new Date('2020-03-21T03:20:11Z'),
  content: 'x',
  amount: '100000',
  type: 'DEPOSIT' as const,
  key: '2020-03-21 10:20:11+07',
});

function setup(rows = 3) {
  const calls: TransactionFilter[] = [];
  const repo = {
    ownsImport: jest.fn(async (id: string) => id === OWN),
    findTransactions: jest.fn(async (f: TransactionFilter) => {
      calls.push(f);
      return Array.from({ length: Math.min(rows, f.limit + 1) }, (_, i) => txnRow(i + 1));
    }),
    findRowErrors: jest.fn(async (_id: string, after: number, limit: number) =>
      Array.from({ length: Math.min(rows, limit + 1) }, (_, i) => ({
        rowNo: after + i + 1,
        rawData: 'a',
        reason: 'bad',
      })),
    ),
  };
  return { controller: new QueryController(repo as unknown as QueryRepository), repo, calls };
}

describe('QueryController', () => {
  it('pages transactions: returns limit rows, hides the keyset column and links the next page', async () => {
    const { controller, calls } = setup(3);

    const first = await controller.listTransactions({ limit: '2' }, req);

    expect(first.data).toHaveLength(2);
    expect(first.data[0]).not.toHaveProperty('key');
    expect(calls[0]).toMatchObject({ clientId: 'backoffice', limit: 2, includePending: false });
    expect(decodeCursor(first.nextCursor!, Joi.object().unknown())).toEqual({
      t: '2020-03-21 10:20:11+07',
      i: '2',
    });

    await controller.listTransactions({ limit: '2', cursor: first.nextCursor }, req);
    expect(calls[1].after).toEqual({ txnAt: '2020-03-21 10:20:11+07', id: '2' });
  });

  it('returns nextCursor null on the last page', async () => {
    const { controller } = setup(2);
    expect((await controller.listTransactions({ limit: '5' }, req)).nextCursor).toBeNull();
  });

  it('parses filters', async () => {
    const { controller, calls } = setup();
    await controller.listTransactions(
      { importId: OWN, from: '2020-03-01T00:00:00+07:00', includePending: 'true' },
      req,
    );
    expect(calls[0]).toMatchObject({
      importId: OWN,
      from: new Date('2020-02-29T17:00:00Z'),
      includePending: true,
      limit: 100,
    });
  });

  it('404s on an import of another client (transactions and errors)', async () => {
    const { controller, repo } = setup();
    await expect(controller.listTransactions({ importId: OTHER }, req)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(controller.listRowErrors(OTHER, {}, req)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(repo.findTransactions).not.toHaveBeenCalled();
    expect(repo.findRowErrors).not.toHaveBeenCalled();
  });

  it.each([
    [{ limit: '0' }],
    [{ limit: '501' }],
    [{ importId: 'nope' }],
    [{ from: 'yesterday' }],
    [{ unknown: '1' }],
    [{ cursor: 'not-base64-json' }],
    [{ cursor: encodeCursor({ t: "'; DROP TABLE x; --", i: '1' }) }],
    [{ cursor: encodeCursor({ t: '2020-03-21 10:20:11+07', i: '-1' }) }],
  ])('rejects bad query %p with 400', async (query) => {
    const { controller } = setup();
    await expect(controller.listTransactions(query, req)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('pages row errors by row number', async () => {
    const { controller, repo } = setup(3);

    const first = await controller.listRowErrors(OWN, { limit: '2' }, req);
    expect(first.data.map((e) => e.rowNo)).toEqual([1, 2]);

    await controller.listRowErrors(OWN, { cursor: first.nextCursor }, req);
    expect(repo.findRowErrors).toHaveBeenLastCalledWith(OWN, 2, 100);
    await expect(
      controller.listRowErrors(OWN, { cursor: encodeCursor({ r: 'x' }) }, req),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
