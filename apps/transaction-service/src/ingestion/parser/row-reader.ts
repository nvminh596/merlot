import { Readable } from 'node:stream';
import { readCsvRows } from './csv-row-reader';
import { SourceRow } from './source-row';
import { readXlsxRows } from './xlsx-row-reader';

export type FileType = 'csv' | 'xlsx';

/** Strategy per file type (import_jobs.file_type, verified by magic bytes at upload). */
const readers: Record<FileType, (input: Readable) => AsyncGenerator<SourceRow>> = {
  csv: readCsvRows,
  xlsx: readXlsxRows,
};

export const readRows = (fileType: FileType, input: Readable) => readers[fileType](input);
