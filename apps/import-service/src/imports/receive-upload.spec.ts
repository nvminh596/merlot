import { HttpException, PayloadTooLargeException } from '@nestjs/common';
import { createServer, Server } from 'node:http';
import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import request from 'supertest';
import { receiveUpload } from './receive-upload';
import { fakeRequest, multipart } from './testing/multipart';

const MAX = 64 * 1024;
const CSV = 'date,content,amount,type\n21/03/2020 10:20:11,x,1,Deposit\n';
const XLSX_HEAD = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(600, 1)]);

describe('receiveUpload (over real HTTP)', () => {
  let server: Server;
  let stored: Buffer | undefined;

  beforeAll(async () => {
    server = createServer((req, res) => {
      stored = undefined;
      const sink = async (body: Readable) => {
        stored = await buffer(body);
      };
      receiveUpload(req, MAX, sink).then(
        (file) =>
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(file)),
        (err: unknown) => {
          const status = err instanceof HttpException ? err.getStatus() : 500;
          res.writeHead(status, { 'content-type': 'text/plain' }).end((err as Error).message);
        },
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  });

  afterAll(() => new Promise((r) => server.close(r)));

  const post = (body: Buffer | string, contentType: string) =>
    request(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      .post('/')
      .set('content-type', contentType)
      .send(body);

  it('streams a CSV through, with size and SHA-256', async () => {
    const res = await request(server)
      .post('/')
      .attach('file', Buffer.from(CSV), 'Bank.CSV')
      .expect(200);

    expect(res.body).toEqual({
      fileName: 'Bank.CSV',
      fileType: 'csv',
      size: CSV.length,
      sha256: createHash('sha256').update(CSV).digest('hex'),
    });
    expect(stored?.toString()).toBe(CSV);
  });

  it('accepts an XLSX whose content is a zip, ignoring extra text fields', async () => {
    const res = await request(server)
      .post('/')
      .field('note', 'monthly')
      .attach('file', XLSX_HEAD, 'bank.xlsx')
      .expect(200);
    expect(res.body.fileType).toBe('xlsx');
  });

  it.each<[string, () => request.Test, number, string]>([
    ['not multipart', () => request(server).post('/').send({ a: 1 }), 415, 'multipart'],
    ['missing file field', () => request(server).post('/').field('note', 'x'), 400, 'Missing'],
    [
      'wrong field name',
      () => request(server).post('/').attach('upload', Buffer.from(CSV), 'a.csv'),
      400,
      'field "file"',
    ],
    [
      'two files',
      () =>
        request(server)
          .post('/')
          .attach('file', Buffer.from(CSV), 'a.csv')
          .attach('file', Buffer.from(CSV), 'b.csv'),
      400,
      'one file',
    ],
    [
      'unsupported extension',
      () => request(server).post('/').attach('file', Buffer.from(CSV), 'a.txt'),
      415,
      '.csv and .xlsx',
    ],
    [
      '.xlsx that is text',
      () => request(server).post('/').attach('file', Buffer.from(CSV), 'a.xlsx'),
      415,
      'does not match',
    ],
    [
      '.csv that is a zip',
      () => request(server).post('/').attach('file', XLSX_HEAD, 'a.csv'),
      415,
      'does not match',
    ],
    [
      '.csv with NUL bytes',
      () => request(server).post('/').attach('file', Buffer.from('a\0b'), 'a.csv'),
      415,
      'does not match',
    ],
    [
      'empty file',
      () => request(server).post('/').attach('file', Buffer.alloc(0), 'a.csv'),
      400,
      'empty',
    ],
  ])('rejects %s', async (_case, send, status, message) => {
    const res = await send().expect(status);
    expect(res.text).toContain(message);
  });

  it('aborts the storage stream when the file exceeds the limit (no Content-Length shortcut)', async () => {
    const req = fakeRequest([
      { field: 'file', filename: 'big.csv', content: Buffer.alloc(MAX + 1, 'a') },
    ]);
    delete req.headers['content-length']; // size only discovered while streaming
    let aborted: unknown;
    const sink = (body: Readable) =>
      buffer(body).then(
        () => undefined,
        (err) => {
          aborted = err;
          throw err;
        },
      );

    await expect(receiveUpload(req, MAX, sink)).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(aborted).toBeInstanceOf(PayloadTooLargeException);
  });

  it('rejects early on a Content-Length far above the limit', async () => {
    const { body, contentType } = multipart([
      { field: 'file', filename: 'big.csv', content: Buffer.alloc(MAX * 3, 'a') },
    ]);
    await post(body, contentType).expect(413);
  });
});
