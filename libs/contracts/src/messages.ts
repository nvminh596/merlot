/**
 * The only coupling between import-service and transaction-service: exchange/queue names,
 * routing keys and event payloads. Counts in status events are ABSOLUTE (not deltas) so a
 * consumer can apply them idempotently with GREATEST, whatever order they arrive in.
 */
export const EXCHANGE = 'bank.recon';
export const DEAD_LETTER_EXCHANGE = 'bank.recon.dlx';

export const RoutingKey = {
  ImportRequested: 'import.requested',
  ImportStarted: 'import.started',
  ImportProgress: 'import.progress',
  ImportCompleted: 'import.completed',
  ImportFailed: 'import.failed',
} as const;

export const Queue = {
  /** transaction-service: work queue, one message per import. */
  ImportRequested: 'transaction.import-requested',
  /** import-service: job status projection. */
  StatusUpdates: 'import.status-updates',
} as const;

export type FileType = 'csv' | 'xlsx';

export interface ImportRequestedEvent {
  importId: string;
  clientId: string;
  storageKey: string;
  fileType: FileType;
}

export interface ImportCounts {
  totalRows: number;
  successRows: number;
  failedRows: number;
}

export interface ImportStartedEvent {
  importId: string;
}

export interface ImportProgressEvent extends ImportCounts {
  importId: string;
}

export interface ImportCompletedEvent extends ImportCounts {
  importId: string;
  status: 'COMPLETED' | 'COMPLETED_WITH_ERRORS';
}

export interface ImportFailedEvent extends Partial<ImportCounts> {
  importId: string;
  reason: string;
}
