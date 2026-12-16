import { toStatusUpdate } from './import-status.consumer';

const id = '6f1c2a54-9c1e-4c55-9d3e-0b6a7b0e2f11';
const counts = { totalRows: 10, successRows: 8, failedRows: 2 };

describe('toStatusUpdate', () => {
  it.each([
    ['import.started', { importId: id }, { importId: id, status: 'PROCESSING' }],
    [
      'import.progress',
      { importId: id, ...counts },
      { importId: id, status: 'PROCESSING', ...counts },
    ],
    [
      'import.completed',
      { importId: id, ...counts, status: 'COMPLETED_WITH_ERRORS' },
      { importId: id, status: 'COMPLETED_WITH_ERRORS', ...counts },
    ],
    [
      'import.failed',
      { importId: id, reason: 'Not a valid XLSX file' },
      { importId: id, status: 'FAILED', errorMessage: 'Not a valid XLSX file' },
    ],
  ])('%s', (routingKey, payload, expected) => {
    expect(toStatusUpdate(routingKey, payload)).toMatchObject(expected);
  });

  it.each([
    ['import.progress', { importId: 'not-a-uuid' }],
    ['import.progress', { importId: id, totalRows: -1 }],
    ['import.completed', { importId: id, ...counts }], // missing final status
    ['import.completed', { importId: id, ...counts, status: 'PENDING' }],
    ['import.requested', { importId: id }],
    ['import.progress', null],
  ])('drops invalid %s %p', (routingKey, payload) => {
    expect(toStatusUpdate(routingKey, payload)).toBeNull();
  });
});
