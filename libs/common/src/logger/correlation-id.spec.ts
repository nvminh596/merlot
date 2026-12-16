import { resolveCorrelationId } from './correlation-id';

describe('resolveCorrelationId', () => {
  it('keeps a safe incoming id', () => {
    expect(resolveCorrelationId('abc-123_X')).toBe('abc-123_X');
  });

  it.each([undefined, '', 'a'.repeat(65), 'bad id', 'x\r\nSet-Cookie: y', ['a', 'b']])(
    'replaces unsafe value %p with a uuid',
    (incoming) => {
      expect(resolveCorrelationId(incoming)).toMatch(/^[0-9a-f-]{36}$/);
    },
  );
});
