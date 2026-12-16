import { parseAmount, parseDate, parseType, validateRow } from './row-validator';

const TZ = 'Asia/Ho_Chi_Minh';

describe('parseAmount', () => {
  it.each([
    ['50000', 'WITHDRAW', -50000n],
    ['50.000', 'WITHDRAW', -50000n],
    ['50000', 'DEPOSIT', 50000n],
    ['+100.000', 'DEPOSIT', 100000n],
    ['-50.000', 'WITHDRAW', -50000n],
    ['1.234.567', 'DEPOSIT', 1234567n],
    ['  7  ', 'DEPOSIT', 7n],
    ['999', 'DEPOSIT', 999n],
    ['999.999.999.999.999.999', 'DEPOSIT', 999999999999999999n],
    [100000, 'DEPOSIT', 100000n], // XLSX numeric cell
    [-50000, 'WITHDRAW', -50000n],
    [50000, 'WITHDRAW', -50000n],
  ] as const)('%p with %s → %p', (raw, type, expected) => {
    expect(parseAmount(raw, type)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ['-50.000', 'DEPOSIT', 'sign contradicts type'],
    ['+50.000', 'WITHDRAW', 'sign contradicts type'],
    [-50000, 'DEPOSIT', 'sign contradicts type'],
    ['100.000,50', 'DEPOSIT', 'invalid amount'],
    ['100,000', 'DEPOSIT', 'invalid amount'],
    ['100000.5', 'DEPOSIT', 'invalid amount'],
    ['1.00.000', 'DEPOSIT', 'invalid amount'],
    ['1000.000', 'DEPOSIT', 'invalid amount'],
    ['.000', 'DEPOSIT', 'invalid amount'],
    ['1.', 'DEPOSIT', 'invalid amount'],
    ['+-5', 'DEPOSIT', 'invalid amount'],
    ['1e5', 'DEPOSIT', 'invalid amount'],
    ['abc', 'DEPOSIT', 'invalid amount'],
    ['', 'DEPOSIT', 'amount is required'],
    [null, 'DEPOSIT', 'amount is required'],
    ['0', 'DEPOSIT', 'amount must not be zero'],
    ['-0.000', 'WITHDRAW', 'amount must not be zero'],
    [100000.5, 'DEPOSIT', 'invalid amount'],
    [2 ** 60, 'DEPOSIT', 'amount out of range'],
    ['9.999.999.999.999.999.999', 'DEPOSIT', 'amount out of range'],
  ] as const)('rejects %p with %s', (raw, type, reason) => {
    const res = parseAmount(raw, type);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.reason).toContain(reason);
  });
});

describe('parseDate', () => {
  it.each([
    ['21/03/2020 10:20:11', '2020-03-21T03:20:11.000Z'],
    ['01/01/2024 00:00:00', '2023-12-31T17:00:00.000Z'],
    ['29/02/2024 23:59:59', '2024-02-29T16:59:59.000Z'],
    [' 5/3/2020 7:05:09 ', '2020-03-05T00:05:09.000Z'],
    // XLSX date cell: wall-clock time carried in the UTC fields
    [new Date(Date.UTC(2020, 2, 21, 10, 20, 11)), '2020-03-21T03:20:11.000Z'],
  ])('%p → %s', (raw, iso) => {
    const res = parseDate(raw, TZ);
    expect(res.ok && res.value.toISOString()).toBe(iso);
  });

  it('applies the configured zone', () => {
    const res = parseDate('21/03/2020 10:20:11', 'UTC');
    expect(res.ok && res.value.toISOString()).toBe('2020-03-21T10:20:11.000Z');
  });

  it('handles DST zones (wall time inside a DST period)', () => {
    const res = parseDate('01/07/2020 12:00:00', 'Europe/Berlin');
    expect(res.ok && res.value.toISOString()).toBe('2020-07-01T10:00:00.000Z');
  });

  it.each([
    ['31/02/2020 10:00:00', 'invalid date'],
    ['21/13/2020 10:00:00', 'invalid date'],
    ['21/03/2020 24:00:00', 'invalid date'],
    ['21/03/2020 10:60:00', 'invalid date'],
    ['2020-03-21 10:20:11', 'invalid date'],
    ['21/03/2020', 'invalid date'],
    ['21/03/20 10:20:11', 'invalid date'],
    ['', 'date is required'],
    [undefined, 'date is required'],
    [new Date(NaN), 'invalid date'],
  ])('rejects %p', (raw, reason) => {
    const res = parseDate(raw, TZ);
    expect(!res.ok && res.reason).toContain(reason);
  });
});

describe('parseType', () => {
  it.each([
    ['Deposit', 'DEPOSIT'],
    ['deposit', 'DEPOSIT'],
    [' WITHDRAW ', 'WITHDRAW'],
    ['Withdraw', 'WITHDRAW'],
  ])('%p → %s', (raw, type) => {
    expect(parseType(raw)).toEqual({ ok: true, value: type });
  });

  it.each(['Withdrawal', 'credit', '', null])('rejects %p', (raw) => {
    expect(parseType(raw).ok).toBe(false);
  });
});

describe('validateRow', () => {
  const cells = {
    date: '21/03/2020 10:20:11',
    content: 'Any text',
    amount: '+100.000',
    type: 'Deposit',
  };

  it('maps a valid row', () => {
    expect(validateRow({ rowNo: 7, raw: 'r', cells }, TZ)).toEqual({
      ok: true,
      txn: {
        rowNo: 7,
        txnAt: new Date('2020-03-21T03:20:11.000Z'),
        content: 'Any text',
        amount: 100000n,
        type: 'DEPOSIT',
      },
    });
  });

  it('accepts empty content and numeric content cells', () => {
    expect(validateRow({ rowNo: 1, raw: 'r', cells: { ...cells, content: '' } }, TZ).ok).toBe(true);
    const res = validateRow({ rowNo: 1, raw: 'r', cells: { ...cells, content: 12345 } }, TZ);
    expect(res.ok && res.txn.content).toBe('12345');
  });

  it.each([
    [{ content: 'x'.repeat(1001) }, 'content longer than 1000'],
    [{ content: 'a\u0000b' }, 'content contains a NUL'],
    [{ type: 'Refund' }, 'type must be Deposit or Withdraw'],
    [{ amount: '-1', type: 'Deposit' }, 'sign contradicts type'],
    [{ date: 'yesterday' }, 'invalid date'],
  ])('reports the first problem for %p', (patch, reason) => {
    const res = validateRow({ rowNo: 3, raw: 'raw line', cells: { ...cells, ...patch } }, TZ);
    expect(res).toEqual({
      ok: false,
      rowNo: 3,
      raw: 'raw line',
      reason: expect.stringContaining(reason),
    });
  });

  it('passes reader-level row errors through', () => {
    expect(validateRow({ rowNo: 9, raw: 'a,b', error: 'expected 4 columns, got 2' }, TZ)).toEqual({
      ok: false,
      rowNo: 9,
      raw: 'a,b',
      reason: 'expected 4 columns, got 2',
    });
  });

  it('caps the reason length to fit the column', () => {
    const res = validateRow(
      { rowNo: 1, raw: 'r', cells: { ...cells, amount: 'x'.repeat(500) } },
      TZ,
    );
    expect(!res.ok && res.reason.length).toBeLessThanOrEqual(255);
  });
});
