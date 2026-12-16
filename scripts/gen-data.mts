/**
 * Generates a sample bank statement for load tests, streamed to disk (constant memory).
 *   npm run gen-data -- csv 1000000 ./tmp/1m.csv
 *   npm run gen-data -- xlsx 1000000 ./tmp/1m.xlsx
 * Every 100th row is deliberately invalid (decimal amount) to exercise row errors.
 */
import ExcelJS from 'exceljs';
import { once } from 'node:events';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const [format = 'csv', rowsArg = '1000000', out = `./tmp/sample.${format}`] = process.argv.slice(2);
const rows = Number(rowsArg);
if (!['csv', 'xlsx'].includes(format) || !Number.isInteger(rows) || rows < 1) {
  console.error('usage: gen-data <csv|xlsx> <rows> [out]');
  process.exit(1);
}

const pad = (n: number) => String(n).padStart(2, '0');
function row(i: number) {
  const deposit = i % 2 === 1;
  const t = new Date(Date.UTC(2020, 2, 1) + i * 1000); // wall-clock time, one row per second
  const date = `${pad(t.getUTCDate())}/${pad(t.getUTCMonth() + 1)}/${t.getUTCFullYear()} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`;
  const vnd = ((i % 1000) + 1) * 1000;
  const amount =
    i % 100 === 0 ? `${vnd},50` : `${deposit ? '+' : '-'}${vnd.toLocaleString('de-DE')}`;
  return { date, content: `Chuyển khoản số ${i}`, amount, type: deposit ? 'Deposit' : 'Withdraw' };
}

async function main() {
  mkdirSync(dirname(out), { recursive: true });
  if (format === 'csv') {
    const w = createWriteStream(out);
    w.write('date,content,amount,type\n');
    for (let i = 1; i <= rows; i++) {
      const r = row(i);
      // Amounts like 1.000,50 contain a comma, so quote that field.
      if (!w.write(`${r.date},${r.content},"${r.amount}",${r.type}\n`)) await once(w, 'drain');
    }
    w.end();
    await once(w, 'finish');
  } else {
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: out, useSharedStrings: false });
    const ws = wb.addWorksheet('Transactions');
    ws.addRow(['date', 'content', 'amount', 'type']).commit();
    for (let i = 1; i <= rows; i++) {
      const r = row(i);
      ws.addRow([r.date, r.content, r.amount, r.type]).commit();
    }
    ws.commit();
    await wb.commit();
  }
  console.log(`wrote ${rows} rows to ${out}`);
}

void main();
