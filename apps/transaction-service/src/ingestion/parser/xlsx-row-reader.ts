import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SaxesParser, SaxesTag } from 'saxes';
import { CentralDirectory, File as ZipEntry, Open } from 'unzipper';
import {
  CellValue,
  InvalidFileError,
  pickCells,
  resolveColumns,
  SourceRow,
  truncateRaw,
} from './source-row';

// Built-in number formats that render as dates/times (ECMA-376 §18.8.30, plus CJK variants).
const BUILTIN_DATE_FORMATS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51,
  52, 53, 54, 55, 56, 57, 58,
]);
// shortcut: shared strings are held in memory (inherent to XLSX); reject absurd tables instead of OOM.
const MAX_SHARED_STRING_CHARS = 256 * 1024 * 1024;

const local = (name: string) => name.slice(name.indexOf(':') + 1);
const attr = (tag: SaxesTag, name: string) =>
  Object.entries(tag.attributes).find(([k]) => local(k) === name)?.[1] as string | undefined;

/**
 * Streams the XML of a zip entry through SAX; `onChunkDone` runs after each chunk so a caller
 * can hand over what the handlers collected without buffering the whole part.
 */
async function* saxParse(
  entry: ZipEntry,
  setup: (parser: SaxesParser) => void,
): AsyncGenerator<void> {
  const parser = new SaxesParser();
  setup(parser);
  const decoder = new TextDecoder('utf-8');
  const stream = entry.stream();
  try {
    for await (const chunk of stream) {
      parser.write(decoder.decode(chunk as Buffer, { stream: true }));
      yield;
    }
    parser.write(decoder.decode()).close();
    yield;
  } finally {
    stream.destroy();
  }
}

async function drain(gen: AsyncGenerator<void>): Promise<void> {
  for await (const _ of gen);
}

function isDateFormatCode(code: string): boolean {
  const stripped = code.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ''); // literals, escapes, [Red]/[$-409]
  return !/general/i.test(stripped) && /[dmyhs]/i.test(stripped);
}

/** Excel serial (days since 1899-12-30, or 1904-01-01) → wall-clock time in the UTC fields. */
function serialToWallClock(serial: number, date1904: boolean): Date {
  const days = serial - (date1904 ? 24107 : 25569);
  return new Date(Math.round(days * 86400) * 1000);
}

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) break;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

const pad = (n: number) => String(n).padStart(2, '0');
const showCell = (v: CellValue) =>
  v instanceof Date
    ? `${pad(v.getUTCDate())}/${pad(v.getUTCMonth() + 1)}/${v.getUTCFullYear()} ${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}`
    : (v ?? null);

interface Workbook {
  date1904: boolean;
  sheets: string[]; // zip paths, workbook order
  sharedStrings: string[];
  dateStyles: boolean[]; // by cellXfs index
}

async function loadWorkbook(dir: CentralDirectory): Promise<Workbook> {
  const entry = (path: string) => dir.files.find((f) => f.path === path);
  const workbookXml = entry('xl/workbook.xml');
  const relsXml = entry('xl/_rels/workbook.xml.rels');
  if (!workbookXml || !relsXml) throw new InvalidFileError('Not an XLSX workbook');

  const rels = new Map<string, { target: string; type: string }>();
  await drain(
    saxParse(relsXml, (p) =>
      p.on('opentag', (t) => {
        if (local(t.name) !== 'Relationship') return;
        const target = attr(t, 'Target') ?? '';
        rels.set(attr(t, 'Id') ?? '', {
          target: target.startsWith('/') ? target.slice(1) : `xl/${target}`,
          type: attr(t, 'Type') ?? '',
        });
      }),
    ),
  );

  const wb: Workbook = { date1904: false, sheets: [], sharedStrings: [], dateStyles: [] };
  await drain(
    saxParse(workbookXml, (p) =>
      p.on('opentag', (t) => {
        const name = local(t.name);
        if (name === 'workbookPr') wb.date1904 = ['1', 'true'].includes(attr(t, 'date1904') ?? '');
        if (name === 'sheet') {
          const target = rels.get(attr(t, 'id') ?? '')?.target;
          if (target) wb.sheets.push(target);
        }
      }),
    ),
  );

  const partOf = (suffix: string) =>
    [...rels.values()].find((r) => r.type.endsWith(suffix))?.target;

  const stylesXml = entry(partOf('/styles') ?? 'xl/styles.xml');
  if (stylesXml) {
    const custom = new Map<number, string>();
    let inCellXfs = false;
    await drain(
      saxParse(stylesXml, (p) => {
        p.on('opentag', (t) => {
          const name = local(t.name);
          if (name === 'numFmt')
            custom.set(Number(attr(t, 'numFmtId')), attr(t, 'formatCode') ?? '');
          if (name === 'cellXfs') inCellXfs = true;
          if (name === 'xf' && inCellXfs) {
            const id = Number(attr(t, 'numFmtId') ?? 0);
            wb.dateStyles.push(
              BUILTIN_DATE_FORMATS.has(id) || (custom.has(id) && isDateFormatCode(custom.get(id)!)),
            );
          }
        });
        p.on('closetag', (t) => {
          if (local(t.name) === 'cellXfs') inCellXfs = false;
        });
      }),
    );
  }

  const sharedXml = entry(partOf('/sharedStrings') ?? 'xl/sharedStrings.xml');
  if (sharedXml) {
    let current = '';
    let inText = false;
    let inPhonetic = false;
    let total = 0;
    await drain(
      saxParse(sharedXml, (p) => {
        p.on('opentag', (t) => {
          const name = local(t.name);
          if (name === 'si') current = '';
          if (name === 'rPh') inPhonetic = true; // ruby annotations are not cell text
          if (name === 't') inText = !inPhonetic;
        });
        p.on('text', (text) => {
          if (inText) current += text;
        });
        p.on('closetag', (t) => {
          const name = local(t.name);
          if (name === 't') inText = false;
          if (name === 'rPh') inPhonetic = false;
          if (name === 'si') {
            total += current.length;
            if (total > MAX_SHARED_STRING_CHARS)
              throw new InvalidFileError('XLSX text is too large');
            wb.sharedStrings.push(current);
          }
        });
      }),
    );
  }
  return wb;
}

/** Yields each sheet's rows as cell arrays, already typed (string, number, boolean or Date). */
async function* sheetRows(entry: ZipEntry, wb: Workbook): AsyncGenerator<CellValue[]> {
  let row: CellValue[] = [];
  let ready: CellValue[][] = [];
  let col = -1;
  let type = '';
  let style = 0;
  let text = '';
  let inValue = false;

  const cellValue = (): CellValue => {
    switch (type) {
      case 's':
        return wb.sharedStrings[Number(text)];
      case 'inlineStr':
      case 'str':
        return text;
      case 'b':
        return text === '1';
      case 'e':
        return text; // e.g. "#N/A": the validator reports it
      case 'd':
        return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`);
      default: {
        if (text === '') return null;
        const n = Number(text);
        return wb.dateStyles[style] ? serialToWallClock(n, wb.date1904) : n;
      }
    }
  };

  const parse = saxParse(entry, (p) => {
    p.on('opentag', (t) => {
      switch (local(t.name)) {
        case 'row':
          row = [];
          col = -1;
          break;
        case 'c': {
          const ref = attr(t, 'r');
          col = ref ? columnIndex(ref) : col + 1;
          type = attr(t, 't') ?? 'n';
          style = Number(attr(t, 's') ?? 0);
          text = '';
          break;
        }
        case 'v':
          inValue = true;
          break;
        case 't':
          inValue = type === 'inlineStr';
          break;
      }
    });
    p.on('text', (chunk) => {
      if (inValue) text += chunk;
    });
    p.on('closetag', (t) => {
      switch (local(t.name)) {
        case 'v':
        case 't':
          inValue = false;
          break;
        case 'c':
          row[col] = cellValue();
          break;
        case 'row':
          ready.push(row);
          break;
      }
    });
  });

  for await (const _ of parse) {
    const rows = ready;
    ready = [];
    yield* rows;
  }
}

const isBlank = (v: CellValue) =>
  v === null || v === undefined || (typeof v === 'string' && !v.trim());

/**
 * Streams rows from every sheet whose first non-empty row is a valid header, in workbook order.
 * The upload is spooled to a temp file first: XLSX is a zip whose directory sits at the end and
 * whose parts come in any order, so streaming straight from the network is not reliable.
 */
export async function* readXlsxRows(input: Readable): AsyncGenerator<SourceRow> {
  const spool = join(tmpdir(), `import-${randomUUID()}.xlsx`);
  try {
    await pipeline(input, createWriteStream(spool, { mode: 0o600 }));
    yield* readSpooledWorkbook(spool);
  } finally {
    await rm(spool, { force: true });
  }
}

async function* readSpooledWorkbook(spool: string): AsyncGenerator<SourceRow> {
  try {
    const dir = await Open.file(spool);
    const wb = await loadWorkbook(dir);

    let rowNo = 0;
    let validSheets = 0;
    for (const path of wb.sheets) {
      const entry = dir.files.find((f) => f.path === path);
      if (!entry) continue;
      let columns: ReturnType<typeof resolveColumns> = null;
      for await (const values of sheetRows(entry, wb)) {
        if (values.every(isBlank)) continue;
        if (!columns) {
          columns = resolveColumns(values);
          if (!columns) break; // not a data sheet (notes, summary…): skip it
          validSheets++;
          continue;
        }
        rowNo++;
        yield {
          rowNo,
          raw: truncateRaw(JSON.stringify(Array.from(values, showCell))),
          cells: pickCells(values, columns),
        };
      }
    }
    if (validSheets === 0) {
      throw new InvalidFileError('No sheet has a header with columns date, content, amount, type');
    }
  } catch (err) {
    // The bytes are already on local disk, so any zip/XML failure here is the file's fault.
    if (err instanceof InvalidFileError) throw err;
    throw new InvalidFileError(`Not a valid XLSX file: ${(err as Error).message}`);
  }
}
