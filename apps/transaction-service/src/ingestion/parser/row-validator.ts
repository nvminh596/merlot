import { CellValue, SourceRow } from './source-row';

export type TxnType = 'DEPOSIT' | 'WITHDRAW';

export interface ParsedTransaction {
  rowNo: number;
  txnAt: Date;
  content: string;
  /** Signed VND: DEPOSIT > 0, WITHDRAW < 0. */
  amount: bigint;
  type: TxnType;
}

export type RowResult =
  { ok: true; txn: ParsedTransaction } | { ok: false; rowNo: number; raw: string; reason: string };

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
const show = (v: unknown) => {
  const s = String(v);
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
};

// `.` is only a thousands separator (VND has no decimals): 50000, 50.000, +50.000.
const AMOUNT = /^([+-])?(\d{1,3}(?:\.\d{3})+|\d+)$/;
const MAX_DIGITS = 18; // fits bigint (9.2e18)

export function parseAmount(raw: CellValue, type: TxnType): Parsed<bigint> {
  let sign: '+' | '-' | undefined;
  let magnitude: bigint;

  if (typeof raw === 'number') {
    if (!Number.isInteger(raw))
      return fail(`invalid amount '${show(raw)}': decimals are not allowed`);
    if (!Number.isSafeInteger(raw)) return fail('amount out of range');
    sign = raw < 0 ? '-' : undefined; // a positive numeric cell is treated as unsigned
    magnitude = BigInt(Math.abs(raw));
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    const m = AMOUNT.exec(raw.trim());
    if (!m) return fail(`invalid amount '${show(raw)}': expected e.g. 50000, 50.000 or -50.000`);
    const digits = m[2].replaceAll('.', '');
    if (digits.replace(/^0+/, '').length > MAX_DIGITS) return fail('amount out of range');
    sign = m[1] as '+' | '-' | undefined;
    magnitude = BigInt(digits);
  } else if (
    raw === null ||
    raw === undefined ||
    raw === '' ||
    (typeof raw === 'string' && !raw.trim())
  ) {
    return fail('amount is required');
  } else {
    return fail(`invalid amount '${show(raw)}'`);
  }

  if (magnitude === 0n) return fail('amount must not be zero');
  if ((sign === '-' && type === 'DEPOSIT') || (sign === '+' && type === 'WITHDRAW')) {
    return fail(`amount sign contradicts type ${type}`);
  }
  return { ok: true, value: type === 'DEPOSIT' ? magnitude : -magnitude };
}

const DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/;

export function parseDate(raw: CellValue, timeZone: string): Parsed<Date> {
  let wallMs: number;
  if (raw instanceof Date) {
    // XLSX date cells have no zone: readers put the wall-clock time in the UTC fields.
    if (Number.isNaN(raw.getTime())) return fail('invalid date');
    wallMs = raw.getTime();
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    const m = DATE.exec(raw.trim());
    if (!m) return fail(`invalid date '${show(raw)}': expected dd/MM/yyyy HH:mm:ss`);
    const [d, mo, y, h, mi, s] = m.slice(1).map(Number);
    wallMs = Date.UTC(y, mo - 1, d, h, mi, s);
    const check = new Date(wallMs);
    if (
      check.getUTCDate() !== d ||
      check.getUTCMonth() !== mo - 1 ||
      check.getUTCHours() !== h ||
      mi > 59 ||
      s > 59
    ) {
      return fail(`invalid date '${show(raw)}'`);
    }
  } else if (raw === null || raw === undefined || raw === '' || typeof raw === 'string') {
    return fail('date is required');
  } else {
    return fail(`invalid date '${show(raw)}': expected dd/MM/yyyy HH:mm:ss`);
  }
  return { ok: true, value: new Date(wallClockToUtc(wallMs, timeZone)) };
}

export function parseType(raw: CellValue): Parsed<TxnType> {
  const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (t === 'deposit') return { ok: true, value: 'DEPOSIT' };
  if (t === 'withdraw') return { ok: true, value: 'WITHDRAW' };
  return fail(`type must be Deposit or Withdraw, got '${show(raw ?? '')}'`);
}

function parseContent(raw: CellValue): Parsed<string> {
  const content = raw === null || raw === undefined ? '' : String(raw).trim();
  if (content.length > 1000) return fail('content longer than 1000 characters');
  // Postgres text cannot hold NUL; letting it through would fail the whole COPY batch.
  if (content.includes('\u0000')) return fail('content contains a NUL character');
  return { ok: true, value: content };
}

/** Validates one source row; the first problem found becomes the row error reason. */
export function validateRow(row: SourceRow, timeZone: string): RowResult {
  const reject = (reason: string): RowResult => ({
    ok: false,
    rowNo: row.rowNo,
    raw: row.raw,
    reason: reason.slice(0, 255), // import_row_errors.reason is varchar(255)
  });
  if (row.error !== undefined) return reject(row.error);

  const date = parseDate(row.cells.date, timeZone);
  if (!date.ok) return reject(date.reason);
  const type = parseType(row.cells.type);
  if (!type.ok) return reject(type.reason);
  const amount = parseAmount(row.cells.amount, type.value);
  if (!amount.ok) return reject(amount.reason);
  const content = parseContent(row.cells.content);
  if (!content.ok) return reject(content.reason);

  return {
    ok: true,
    txn: {
      rowNo: row.rowNo,
      txnAt: date.value,
      content: content.value,
      amount: amount.value,
      type: type.value,
    },
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const offsetCache = new Map<string, number>();

/** UTC offset (ms) of `timeZone` at instant `utcMs`. */
function offsetAt(utcMs: number, timeZone: string): number {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(utcMs).map((x) => [x.type, Number(x.value)]));
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Interprets a wall-clock time (in UTC fields) as local time in `timeZone`; DST-aware. */
function wallClockToUtc(wallMs: number, timeZone: string): number {
  // Offsets change on (at most) hour boundaries; caching per wall hour keeps 1M rows cheap.
  const key = `${timeZone}|${Math.floor(wallMs / 3_600_000)}`;
  let offset = offsetCache.get(key);
  if (offset === undefined) {
    offset = offsetAt(wallMs - offsetAt(wallMs, timeZone), timeZone);
    if (offsetCache.size > 50_000) offsetCache.clear();
    offsetCache.set(key, offset);
  }
  return wallMs - offset;
}
