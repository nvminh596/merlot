import { Readable } from 'node:stream';
import { readCsvRows } from './csv-row-reader';
import { InvalidFileError, SourceRow } from './source-row';

const collect = async (input: Readable) => {
  const rows: SourceRow[] = [];
  for await (const row of readCsvRows(input)) rows.push(row);
  return rows;
};
const csv = (text: string | Buffer) => Readable.from([Buffer.from(text)]);

describe('readCsvRows', () => {
  it('reads the assignment sample', async () => {
    const rows = await collect(
      csv(
        'date,content,amount,type\n21/03/2020 10:20:11,Any text,+100.000,Deposit\n21/03/2020 10:20:12,Any text,-50.000,Withdraw\n',
      ),
    );
    expect(rows).toEqual([
      {
        rowNo: 1,
        raw: '21/03/2020 10:20:11,Any text,+100.000,Deposit',
        cells: {
          date: '21/03/2020 10:20:11',
          content: 'Any text',
          amount: '+100.000',
          type: 'Deposit',
        },
      },
      {
        rowNo: 2,
        raw: '21/03/2020 10:20:12,Any text,-50.000,Withdraw',
        cells: {
          date: '21/03/2020 10:20:12',
          content: 'Any text',
          amount: '-50.000',
          type: 'Withdraw',
        },
      },
    ]);
  });

  it.each([
    [
      'semicolon delimiter (Excel VN)',
      'date;content;amount;type\r\n21/03/2020 10:20:11;a, b;50.000;Deposit\r\n',
    ],
    ['BOM + CRLF', '﻿date,content,amount,type\r\n21/03/2020 10:20:11,"a, b",50.000,Deposit\r\n'],
    [
      'columns in another order, any case',
      'TYPE,Amount,Content,Date\nDeposit,50.000,"a, b",21/03/2020 10:20:11\n',
    ],
    [
      'extra columns ignored',
      'id,date,content,amount,type\n1,21/03/2020 10:20:11,"a, b",50.000,Deposit\n',
    ],
    ['no trailing newline', 'date,content,amount,type\n21/03/2020 10:20:11,"a, b",50.000,Deposit'],
  ])('%s', async (_case, text) => {
    const [row] = await collect(csv(text));
    expect(row.cells).toEqual({
      date: '21/03/2020 10:20:11',
      content: 'a, b',
      amount: '50.000',
      type: 'Deposit',
    });
  });

  it('handles quoted newlines and escaped quotes in content', async () => {
    const [row] = await collect(
      csv('date,content,amount,type\n21/03/2020 10:20:11,"line1\nsays ""hi""",1,Deposit\n'),
    );
    expect(row.cells?.content).toBe('line1\nsays "hi"');
  });

  it('skips blank and delimiter-only lines without consuming row numbers', async () => {
    const rows = await collect(
      csv(
        'date,content,amount,type\n\n21/03/2020 10:20:11,a,1,Deposit\n,,,\n   \n21/03/2020 10:20:11,b,2,Deposit\n',
      ),
    );
    expect(rows.map((r) => [r.rowNo, r.cells?.content])).toEqual([
      [1, 'a'],
      [2, 'b'],
    ]);
  });

  it('turns a wrong column count into a row error and keeps going', async () => {
    const rows = await collect(
      csv('date,content,amount,type\n21/03/2020 10:20:11,a,1\n21/03/2020 10:20:11,b,2,Deposit\n'),
    );
    expect(rows[0]).toEqual({
      rowNo: 1,
      raw: '21/03/2020 10:20:11,a,1',
      error: 'expected 4 columns, got 3',
    });
    expect(rows[1].cells?.content).toBe('b');
  });

  it('decodes multi-byte UTF-8 split across chunks', async () => {
    const bytes = Buffer.from(
      'date,content,amount,type\n21/03/2020 10:20:11,Chuyển khoản tiền điện,1,Deposit\n',
    );
    const oneByteChunks = Readable.from([...bytes].map((b) => Buffer.from([b])));
    const [row] = await collect(oneByteChunks);
    expect(row.cells?.content).toBe('Chuyển khoản tiền điện');
  });

  it('streams many rows', async () => {
    async function* gen() {
      yield Buffer.from('date,content,amount,type\n');
      for (let i = 0; i < 20_000; i++)
        yield Buffer.from(`21/03/2020 10:20:11,row ${i},${i + 1},Deposit\n`);
    }
    let count = 0;
    let last: SourceRow | undefined;
    for await (const row of readCsvRows(Readable.from(gen()))) {
      count++;
      last = row;
    }
    expect(count).toBe(20_000);
    expect(last).toMatchObject({ rowNo: 20_000, cells: { content: 'row 19999' } });
  });

  it.each([
    ['empty file', ''],
    ['missing column', 'date,content,amount\n21/03/2020 10:20:11,a,1\n'],
    ['duplicated column', 'date,content,amount,type,type\n'],
    ['no header row (data first)', '21/03/2020 10:20:11,a,1,Deposit\n'],
    ['unclosed quote', 'date,content,amount,type\n21/03/2020 10:20:11,"oops,1,Deposit\n'],
  ])('rejects the file: %s', async (_case, text) => {
    await expect(collect(csv(text))).rejects.toBeInstanceOf(InvalidFileError);
  });

  it('rejects non UTF-8 input (Windows-1258 bytes)', async () => {
    const latin = Buffer.concat([
      Buffer.from('date,content,amount,type\n21/03/2020 10:20:11,'),
      Buffer.from([0xe0, 0xf2]),
      Buffer.from(',1,Deposit\n'),
    ]);
    await expect(collect(csv(latin))).rejects.toThrow('not valid UTF-8');
  });

  it('rejects binary (an XLSX sent as CSV)', async () => {
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x08, 0xff, 0xfe]);
    await expect(collect(csv(zip))).rejects.toBeInstanceOf(InvalidFileError);
  });
});
