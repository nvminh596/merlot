import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { Readable } from 'node:stream';
import { readRows } from './row-reader';
import { InvalidFileError, SourceRow } from './source-row';

const collect = async (buf: Buffer) => {
  const rows: SourceRow[] = [];
  for await (const row of readRows('xlsx', Readable.from([buf]))) rows.push(row);
  return rows;
};

const HEADER = ['Date', 'Content', 'Amount', 'Type'];

async function workbook(build: (wb: ExcelJS.Workbook) => void): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  build(wb);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('readXlsxRows', () => {
  it('normalises by cell type: Date cells, numeric amounts, string cells', async () => {
    const buf = await workbook((wb) => {
      const ws = wb.addWorksheet('Bank');
      ws.addRow(HEADER);
      ws.addRow([new Date(Date.UTC(2020, 2, 21, 10, 20, 11)), 'Any text', 100000, 'Deposit']);
      ws.getCell('A2').numFmt = 'dd/mm/yyyy hh:mm:ss';
      ws.addRow(['21/03/2020 10:20:12', 'Text date', '-50.000', 'Withdraw']);
      ws.addRow([
        43911.4307,
        { richText: [{ text: 'rich ' }, { text: 'text' }] },
        -50000,
        'Withdraw',
      ]);
      ws.getCell('A4').numFmt = 'dd/mm/yyyy hh:mm:ss';
    });

    const rows = await collect(buf);

    expect(rows.map((r) => r.cells)).toEqual([
      {
        date: new Date(Date.UTC(2020, 2, 21, 10, 20, 11)),
        content: 'Any text',
        amount: 100000,
        type: 'Deposit',
      },
      { date: '21/03/2020 10:20:12', content: 'Text date', amount: '-50.000', type: 'Withdraw' },
      {
        date: new Date(Date.UTC(2020, 2, 21, 10, 20, 12)),
        content: 'rich text',
        amount: -50000,
        type: 'Withdraw',
      },
    ]);
    expect(rows[0].raw).toBe('["21/03/2020 10:20:11","Any text",100000,"Deposit"]');
  });

  it('reads every sheet with a valid header, numbering rows continuously, skipping others', async () => {
    const buf = await workbook((wb) => {
      const a = wb.addWorksheet('Jan');
      a.addRow(HEADER);
      a.addRow(['01/01/2024 00:00:00', 'a1', 1, 'Deposit']);
      a.addRow([]);
      a.addRow(['01/01/2024 00:00:00', 'a2', 2, 'Deposit']);
      wb.addWorksheet('Notes').addRow(['This sheet is not data']);
      wb.addWorksheet('Empty');
      const b = wb.addWorksheet('Feb');
      b.addRow([]);
      b.addRow(['type', 'amount', 'content', 'date']); // header after a blank row, other order
      b.addRow(['Withdraw', 3, 'b1', '01/02/2024 00:00:00']);
    });

    const rows = await collect(buf);

    expect(rows.map((r) => [r.rowNo, r.cells?.content, r.cells?.amount])).toEqual([
      [1, 'a1', 1],
      [2, 'a2', 2],
      [3, 'b1', 3],
    ]);
  });

  it('uses formula results and leaves missing cells undefined', async () => {
    const buf = await workbook((wb) => {
      const ws = wb.addWorksheet('S');
      ws.addRow([...HEADER, 'Note']);
      ws.addRow(['01/01/2024 00:00:00', 'f', { formula: '2*5', result: 10 }, 'Deposit']);
      ws.addRow(['01/01/2024 00:00:00', null, 1]);
    });

    const rows = await collect(buf);

    expect(rows[0].cells?.amount).toBe(10);
    expect(rows[1].cells).toEqual({
      date: '01/01/2024 00:00:00',
      content: undefined,
      amount: 1,
      type: undefined,
    });
  });

  it('honours the 1904 date system', async () => {
    const buf = await workbook((wb) => {
      wb.properties.date1904 = true;
      const ws = wb.addWorksheet('S');
      ws.addRow(HEADER);
      ws.addRow([new Date(Date.UTC(2020, 2, 21, 10, 20, 11)), 'x', 1, 'Deposit']);
      ws.getCell('A2').numFmt = 'dd/mm/yyyy hh:mm:ss';
    });

    const [row] = await collect(buf);

    expect(row.cells?.date).toEqual(new Date(Date.UTC(2020, 2, 21, 10, 20, 11)));
  });

  it('reads Excel-ordered parts, inline strings, ISO date cells and prefixed namespaces', async () => {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    );
    zip.file(
      'xl/workbook.xml',
      '<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="S" sheetId="1" r:id="rId9"/></x:sheets></x:workbook>',
    );
    zip.file(
      'xl/_rels/workbook.xml.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/data.xml"/></Relationships>',
    );
    zip.file(
      'xl/worksheets/data.xml',
      `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>
        <x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>date</x:t></x:is></x:c><x:c r="B1" t="inlineStr"><x:is><x:t>content</x:t></x:is></x:c><x:c r="C1" t="inlineStr"><x:is><x:t>amount</x:t></x:is></x:c><x:c r="D1" t="inlineStr"><x:is><x:t>type</x:t></x:is></x:c></x:row>
        <x:row r="2"><x:c r="A2" t="d"><x:v>2020-03-21T10:20:11</x:v></x:c><x:c r="B2" t="inlineStr"><x:is><x:t>Tiền &amp; điện</x:t></x:is></x:c><x:c r="C2"><x:v>100000</x:v></x:c><x:c r="D2" t="inlineStr"><x:is><x:t>Deposit</x:t></x:is></x:c></x:row>
        <x:row r="3"><x:c r="A3" t="e"><x:v>#N/A</x:v></x:c><x:c r="D3" t="b"><x:v>1</x:v></x:c></x:row>
      </x:sheetData></x:worksheet>`,
    );
    const buf = await zip.generateAsync({ type: 'nodebuffer' });

    const rows = await collect(buf);

    expect(rows.map((r) => r.cells)).toEqual([
      {
        date: new Date(Date.UTC(2020, 2, 21, 10, 20, 11)),
        content: 'Tiền & điện',
        amount: 100000,
        type: 'Deposit',
      },
      { date: '#N/A', content: undefined, amount: undefined, type: true },
    ]);
  });

  it.each([
    ['not a zip', Buffer.from('date,content,amount,type\n')],
    ['truncated zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])],
  ])('rejects %s', async (_case, buf) => {
    await expect(collect(buf)).rejects.toBeInstanceOf(InvalidFileError);
  });

  it('rejects a zip that is not a workbook', async () => {
    const zip = new JSZip();
    zip.file('hello.txt', 'hi');
    await expect(collect(await zip.generateAsync({ type: 'nodebuffer' }))).rejects.toThrow(
      'Not an XLSX',
    );
  });

  it('rejects a workbook without any data sheet', async () => {
    const buf = await workbook((wb) =>
      wb.addWorksheet('Notes').addRow(['date', 'content', 'amount']),
    );
    await expect(collect(buf)).rejects.toThrow('No sheet has a header');
  });

  it('streams a large sheet', async () => {
    const buf = await workbook((wb) => {
      const ws = wb.addWorksheet('S');
      ws.addRow(HEADER);
      for (let i = 1; i <= 20_000; i++)
        ws.addRow(['01/01/2024 00:00:00', `row ${i}`, i, 'Deposit']);
    });
    let last: SourceRow | undefined;
    for await (const row of readRows('xlsx', Readable.from([buf]))) last = row;
    expect(last).toMatchObject({ rowNo: 20_000, cells: { content: 'row 20000', amount: 20_000 } });
  }, 30_000);
});
