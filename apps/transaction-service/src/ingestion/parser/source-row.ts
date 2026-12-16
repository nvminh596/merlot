/** Required columns, matched by header name (case-insensitive), not by position. */
export const COLUMNS = ['date', 'content', 'amount', 'type'] as const;
export type Column = (typeof COLUMNS)[number];

/** A cell as a reader yields it: CSV gives strings, XLSX keeps the cell's own type. */
export type CellValue = string | number | boolean | Date | null | undefined;

/**
 * One data row from a file. `rowNo` is the 1-based data row index (header excluded, empty rows
 * skipped, continuous across XLSX sheets): deterministic, so a redelivered file maps to the
 * same `(import_id, row_no)` keys. `raw` is kept for `import_row_errors.raw_data`.
 */
export type SourceRow =
  | { rowNo: number; raw: string; cells: Record<Column, CellValue>; error?: undefined }
  | { rowNo: number; raw: string; error: string; cells?: undefined };

/** The file as a whole cannot be read (bad header, not UTF-8, corrupt zip): the import fails. */
export class InvalidFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidFileError';
  }
}

/** Maps column name → index from a header row; null when a required column is missing/duplicated. */
export function resolveColumns(header: CellValue[]): Record<Column, number> | null {
  const names = header.map((h) => (typeof h === 'string' ? h.trim().toLowerCase() : ''));
  const index = {} as Record<Column, number>;
  for (const col of COLUMNS) {
    const i = names.indexOf(col);
    if (i === -1 || names.lastIndexOf(col) !== i) return null;
    index[col] = i;
  }
  return index;
}

export function pickCells(
  values: CellValue[],
  columns: Record<Column, number>,
): Record<Column, CellValue> {
  return {
    date: values[columns.date],
    content: values[columns.content],
    amount: values[columns.amount],
    type: values[columns.type],
  };
}

/** Keeps `raw_data` bounded even for absurd rows. */
export const truncateRaw = (raw: string) => (raw.length > 4000 ? `${raw.slice(0, 4000)}…` : raw);
