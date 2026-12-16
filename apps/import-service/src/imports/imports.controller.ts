import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { API_PREFIX } from '@app/common';
import { AuthenticatedRequest, Scopes } from '@app/auth';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ImportJob } from './import-jobs.repository';
import { ImportsService } from './imports.service';

type AuthedRequest = Request & AuthenticatedRequest & { id?: string };

/** Public shape of a job: storage key and hash stay internal. */
function toView(job: ImportJob) {
  return {
    importId: job.id,
    status: job.status,
    fileName: job.fileName,
    fileType: job.fileType,
    fileSize: job.fileSize,
    totalRows: job.totalRows,
    successRows: job.successRows,
    failedRows: job.failedRows,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

@ApiTags('imports')
@ApiBearerAuth()
@Controller('imports')
export class ImportsController {
  constructor(private readonly imports: ImportsService) {}

  /** multipart/form-data, field `file` (.csv | .xlsx). 202 = accepted; 200 = same file already imported. */
  @Post()
  @Scopes('imports:write')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary', description: '.csv or .xlsx' } },
    },
  })
  async create(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const { job, created } = await this.imports.upload(req, req.client.clientId, req.id);
    res.status(created ? 202 : 200).location(`/${API_PREFIX}/imports/${job.id}`);
    return toView(job);
  }

  @Get(':id')
  @Scopes('imports:read')
  async get(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Req() req: AuthedRequest,
  ) {
    // Other clients' jobs are reported as missing, not forbidden, so ids cannot be probed.
    const job = await this.imports.findForClient(id, req.client.clientId);
    if (!job) throw new NotFoundException(`Import ${id} not found`);
    return toView(job);
  }
}
