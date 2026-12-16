import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ImportJobsRepository } from './import-jobs.repository';
import { ImportsService } from './imports.service';

/**
 * Republishes `import.requested` for jobs stuck in PENDING (publish failed or was lost).
 * shortcut: polling sweeper instead of a transactional outbox; upgrade when exactly-once
 * hand-off matters more than up to one sweep interval of delay. Duplicates are safe: the worker
 * is idempotent per (import_id, row_no).
 */
@Injectable()
export class PendingSweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(PendingSweeper.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly jobs: ImportJobsRepository,
    private readonly imports: ImportsService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    const every = this.config.getOrThrow<number>('SWEEP_INTERVAL_SECONDS') * 1000;
    this.timer = setInterval(() => void this.sweep(), every);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const stale = await this.jobs.claimStalePending(
        this.config.getOrThrow<number>('PENDING_REPUBLISH_AFTER_SECONDS'),
      );
      for (const job of stale) await this.imports.requestProcessing(job);
      if (stale.length)
        this.logger.warn({ count: stale.length }, 'Republished stale PENDING imports');
      return stale.length;
    } catch (err) {
      this.logger.error({ err: (err as Error).message }, 'Pending sweep failed');
      return 0;
    } finally {
      this.running = false;
    }
  }
}
