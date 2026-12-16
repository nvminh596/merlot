import { hashClientSecret, verifyClientSecret } from './client-secret';

describe('client secret hashing', () => {
  it('verifies the right secret and rejects a wrong one', async () => {
    const stored = await hashClientSecret('s3cret-backoffice');

    expect(stored).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(stored).not.toContain('s3cret-backoffice');
    await expect(verifyClientSecret('s3cret-backoffice', stored)).resolves.toBe(true);
    await expect(verifyClientSecret('s3cret-backofficE', stored)).resolves.toBe(false);
  });

  it('salts each hash', async () => {
    expect(await hashClientSecret('same')).not.toBe(await hashClientSecret('same'));
  });

  it.each(['', 'plain', 'bcrypt$x$y', 'scrypt$32768$8$1$c2FsdA=='])(
    'rejects malformed stored hash %p',
    async (stored) => {
      await expect(verifyClientSecret('x', stored)).resolves.toBe(false);
    },
  );
});
