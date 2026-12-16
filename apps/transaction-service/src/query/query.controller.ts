import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, Scopes } from '@app/auth';
import * as Joi from 'joi';
import { QueryRepository, RowErrorView, TransactionView } from './query.repository';

export interface Page<T> {
  data: T[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

const limit = Joi.number().integer().min(1).max(500).default(100);
const listSchema = Joi.object({
  importId: Joi.string().uuid(),
  from: Joi.date().iso(),
  to: Joi.date().iso(),
  cursor: Joi.string().max(200),
  limit,
  includePending: Joi.boolean().default(false),
});
const errorsSchema = Joi.object({ cursor: Joi.string().max(200), limit });

// Cursors are opaque to clients but come back from them: decode defensively (400, never 500).
const txnCursor = Joi.object({
  t: Joi.string()
    .pattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/)
    .required(),
  i: Joi.string()
    .pattern(/^\d{1,19}$/)
    .required(),
});
const errorCursor = Joi.object({
  r: Joi.number()
    .integer()
    .min(0)
    .max(2 ** 31 - 1)
    .required(),
});

export const encodeCursor = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

export function decodeCursor<T>(
  cursor: string | undefined,
  schema: Joi.ObjectSchema<T>,
): T | undefined {
  if (cursor === undefined) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
  const { error, value } = schema.validate(decoded);
  if (error) throw new BadRequestException('Invalid cursor');
  return value;
}

function validate<T>(schema: Joi.ObjectSchema, query: unknown): T {
  const { error, value } = schema.validate(query, { convert: true });
  if (error) throw new BadRequestException(error.message);
  return value as T;
}

type AuthedRequest = AuthenticatedRequest;

@ApiTags('transactions')
@ApiBearerAuth()
@Controller()
export class QueryController {
  constructor(private readonly repo: QueryRepository) {}

  /** Transactions of the caller's imports, ordered by (txnAt, id), keyset-paginated. */
  @Get('transactions')
  @Scopes('transactions:read')
  @ApiQuery({
    name: 'importId',
    required: false,
    description: 'Only this import (404 if not yours)',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    description: 'ISO 8601, inclusive, e.g. 2020-03-01T00:00:00+07:00',
  })
  @ApiQuery({ name: 'to', required: false, description: 'ISO 8601, exclusive' })
  @ApiQuery({ name: 'cursor', required: false, description: 'nextCursor of the previous page' })
  @ApiQuery({ name: 'limit', required: false, description: '1–500, default 100' })
  @ApiQuery({
    name: 'includePending',
    required: false,
    description: 'Include imports still processing (default false)',
  })
  async listTransactions(
    @Query() query: unknown,
    @Req() req: AuthedRequest,
  ): Promise<Page<TransactionView>> {
    const q = validate<{
      importId?: string;
      from?: Date;
      to?: Date;
      cursor?: string;
      limit: number;
      includePending: boolean;
    }>(listSchema, query);
    const clientId = req.client.clientId;
    if (q.importId && !(await this.repo.ownsImport(q.importId, clientId))) {
      throw new NotFoundException(`Import ${q.importId} not found`);
    }
    const after = decodeCursor(q.cursor, txnCursor);

    const rows = await this.repo.findTransactions({
      clientId,
      importId: q.importId,
      from: q.from,
      to: q.to,
      includePending: q.includePending,
      after: after && { txnAt: after.t, id: after.i },
      limit: q.limit,
    });
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      data: page.map(({ key: _key, ...txn }) => txn),
      nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.key, i: last.id }) : null,
    };
  }

  /** Rejected rows of one of the caller's imports, in file order. */
  @Get('imports/:id/errors')
  @Scopes('transactions:read')
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false, description: '1–500, default 100' })
  async listRowErrors(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Query() query: unknown,
    @Req() req: AuthedRequest,
  ): Promise<Page<RowErrorView>> {
    const q = validate<{ cursor?: string; limit: number }>(errorsSchema, query);
    // Also 404 before the worker has started the import (no ownership record yet).
    if (!(await this.repo.ownsImport(id, req.client.clientId))) {
      throw new NotFoundException(`Import ${id} not found`);
    }
    const after = decodeCursor(q.cursor, errorCursor);
    const rows = await this.repo.findRowErrors(id, after?.r ?? 0, q.limit);
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      data: page,
      nextCursor: rows.length > q.limit && last ? encodeCursor({ r: last.rowNo }) : null,
    };
  }
}
