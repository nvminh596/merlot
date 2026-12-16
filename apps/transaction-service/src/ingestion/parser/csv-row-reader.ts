import { CsvError, parse } from 'csv-parse';
import { Readable } from 'node:stream';
import { InvalidFileError, pickCells, resolveColumns, SourceRow, truncateRaw } from './source-row';

const HEADER_SCAN_LIMIT = 64 * 1024;

/** Decodes strictly: a non-UTF-8 file (e.g. Windows-1258 from Excel) fails instead of corrupting text. */
async function* decodeUtf8(input: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true }); // strips a leading BOM
  try {
    for await (const chunk of input) yield decoder.decode(chunk, { stream: true });
    const tail = decoder.decode();
    if (tail) yield tail;
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      throw new InvalidFileError('CSV is not valid UTF-8; save it as "CSV UTF-8"');
    }
    throw err;
  }
}

/** Reads the header line, picks `;` (Excel VN/EU) or `,`, and re-emits everything it consumed. */
async function sniffDelimiter(text: AsyncGenerator<string>) {
  let head = '';
  while (!head.includes('\n') && head.length < HEADER_SCAN_LIMIT) {
    const next = await text.next();
    if (next.done) break;
    head += next.value;
  }
  const header = head.split('\n', 1)[0];
  const delimiter = header.split(';').length > header.split(',').length ? ';' : ',';
  async function* replay() {
    yield head;
    yield* text;
  }
  return { delimiter, source: replay() };
}

/** Streams CSV rows (RFC 4180 quoting); constant memory regardless of file size. */
export async function* readCsvRows(input: Readable): AsyncGenerator<SourceRow> {
  const { delimiter, source } = await sniffDelimiter(decodeUtf8(input));
  const records = Readable.from(source).pipe(
    parse({ delimiter, info: true, raw: true, skip_empty_lines: true, relax_column_count: true }),
  );

  let columns: ReturnType<typeof resolveColumns> = null;
  let width = 0;
  let rowNo = 0;
  try {
    for await (const { record, raw } of records as AsyncIterable<{
      record: string[];
      raw: string;
    }>) {
      if (!columns) {
        columns = resolveColumns(record);
        if (!columns) {
          throw new InvalidFileError(
            `CSV header must contain columns date, content, amount, type; got: ${truncateRaw(record.join(delimiter)).slice(0, 200)}`,
          );
        }
        width = record.length;
        continue;
      }
      if (record.every((v) => v.trim() === '')) continue; // e.g. ",,," trailing lines from Excel
      rowNo++;
      const line = truncateRaw(raw.trim());
      yield record.length === width
        ? { rowNo, raw: line, cells: pickCells(record, columns) }
        : { rowNo, raw: line, error: `expected ${width} columns, got ${record.length}` };
    }
  } catch (err) {
    // Malformed quoting cannot be resynchronised reliably, so the file is rejected as a whole.
    if (err instanceof CsvError) throw new InvalidFileError(`Malformed CSV: ${err.message}`);
    throw err;
  } finally {
    records.destroy();
  }
  if (!columns) throw new InvalidFileError('CSV is empty');
}
