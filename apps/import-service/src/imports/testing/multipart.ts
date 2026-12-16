import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

export interface Part {
  field: string;
  filename?: string;
  content: string | Buffer;
}

/** Builds a multipart/form-data body (test helper). */
export function multipart(parts: Part[], boundary = 'test-boundary-7MA4YWxk') {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const disposition = p.filename
      ? `form-data; name="${p.field}"; filename="${p.filename}"`
      : `form-data; name="${p.field}"`;
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n\r\n`),
      Buffer.from(p.content),
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** A minimal IncomingMessage stand-in carrying a multipart body. */
export function fakeRequest(parts: Part[]): IncomingMessage {
  const { body, contentType } = multipart(parts);
  const req = Object.assign(Readable.from([body]), {
    headers: { 'content-type': contentType, 'content-length': String(body.length) },
    complete: false,
  });
  req.on('end', () => (req.complete = true));
  return req as unknown as IncomingMessage;
}
