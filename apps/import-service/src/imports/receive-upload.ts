import {
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import busboy from 'busboy';
import type { IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import { pipeline, Readable, Transform } from 'node:stream';
import type { FileType } from '@app/contracts';

export interface ReceivedFile {
  fileName: string;
  fileType: FileType;
  size: number;
  sha256: string;
}

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function fileTypeOf(name: string): FileType | null {
  const ext = name.toLowerCase().split('.').pop();
  return ext === 'csv' || ext === 'xlsx' ? ext : null;
}

/** Extension must agree with content: XLSX is a zip, CSV is text (no zip header, no NUL bytes). */
function checkMagic(head: Buffer, type: FileType): void {
  const isZip = head.subarray(0, 4).equals(ZIP_MAGIC);
  const ok = type === 'xlsx' ? isZip : !isZip && !head.includes(0);
  if (!ok) throw new UnsupportedMediaTypeException(`File content does not match .${type}`);
}

/**
 * Streams the single multipart field `file` into `sink` without buffering it: hashes (SHA-256),
 * counts and sniffs it on the way, and aborts the sink if the file exceeds `maxBytes` or the
 * client disconnects. Resolves only after `sink` has fully stored the file.
 */
export function receiveUpload(
  req: IncomingMessage,
  maxBytes: number,
  sink: (body: Readable, file: Omit<ReceivedFile, 'size' | 'sha256'>) => Promise<void>,
): Promise<ReceivedFile> {
  return new Promise((resolve, reject) => {
    // Cheap early reject; the streaming limit below still applies to chunked/lying clients.
    if (Number(req.headers['content-length']) > maxBytes + 64 * 1024) {
      return reject(new PayloadTooLargeException(`File exceeds ${maxBytes} bytes`));
    }
    let parser: busboy.Busboy;
    try {
      parser = busboy({
        headers: req.headers,
        limits: { files: 1, fileSize: maxBytes, fields: 10, parts: 11, fieldSize: 1024 },
      });
    } catch {
      return reject(new UnsupportedMediaTypeException('Expected multipart/form-data'));
    }

    let settled = false;
    let stored: Promise<ReceivedFile> | undefined;
    let body: Transform | undefined;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      body?.destroy(err as Error); // aborts the storage upload
      req.unpipe(parser);
      req.resume(); // drain the rest so the response can be sent
      reject(err);
    };

    parser.on('file', (field, file, info) => {
      const fileType = fileTypeOf(info.filename ?? '');
      if (field !== 'file' || stored) {
        file.resume();
        return fail(new BadRequestException('Send exactly one file, in the form field "file"'));
      }
      if (!fileType) {
        file.resume();
        return fail(new UnsupportedMediaTypeException('Only .csv and .xlsx files are accepted'));
      }

      const hash = createHash('sha256');
      let size = 0;
      let head: Buffer | null = Buffer.alloc(0);
      body = new Transform({
        transform(chunk: Buffer, _enc, done) {
          try {
            if (head) {
              head = Buffer.concat([head, chunk]);
              if (head.length >= 512) {
                checkMagic(head, fileType);
                head = null;
              }
            }
            hash.update(chunk);
            size += chunk.length;
            done(null, chunk);
          } catch (err) {
            done(err as Error);
          }
        },
        flush(done) {
          try {
            if (head) checkMagic(head, fileType); // files shorter than the sniff window
            done();
          } catch (err) {
            done(err as Error);
          }
        },
      });
      file.on('limit', () =>
        body!.destroy(new PayloadTooLargeException(`File exceeds ${maxBytes} bytes`)),
      );
      pipeline(file, body, () => undefined); // errors surface through the sink

      const fileName = info.filename ?? '';
      const done = sink(body, { fileName, fileType }).then(() => {
        if (size === 0) throw new BadRequestException('File is empty');
        return { fileName, fileType, size, sha256: hash.digest('hex') };
      });
      done.catch(fail);
      stored = done;
    });

    parser.on('error', fail);
    parser.on('filesLimit', () => fail(new BadRequestException('Send exactly one file')));
    parser.on('partsLimit', () => fail(new BadRequestException('Too many form parts')));
    parser.on('close', () => {
      if (!stored) return fail(new BadRequestException('Missing form field "file"'));
      stored.then((f) => {
        if (!settled) {
          settled = true;
          resolve(f);
        }
      }, fail);
    });
    // Client went away mid-upload: stop parsing so the storage upload is aborted, not left hanging.
    req.on('close', () => {
      if (!req.complete) fail(new BadRequestException('Upload aborted by client'));
    });

    req.pipe(parser);
  });
}
