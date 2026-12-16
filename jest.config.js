/** @type {import('jest').Config} */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  roots: ['<rootDir>/apps/', '<rootDir>/libs/'],
  testRegex: '.*\\.spec\\.ts$',
  // TS151002: nodenext + ts-jest warns unless isolatedModules, which would disable type-checking tests.
  transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: { ignoreCodes: [151002] } }] },
  collectCoverageFrom: ['{apps,libs}/**/*.ts', '!**/main.ts', '!**/migrations/**', '!**/data-source.ts', '!**/index.ts'],
  coverageDirectory: './coverage',
  testEnvironment: 'node',
  moduleNameMapper: {
    '^@app/(common|storage|auth|contracts)(|/.*)$': '<rootDir>/libs/$1/src$2',
  },
};
