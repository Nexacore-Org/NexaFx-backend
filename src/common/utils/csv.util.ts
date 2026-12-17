/**
 * CSV escaping shared by the compliance and reporting exports.
 *
 * Free-text fields (SAR narratives, rule names, …) contain commas, quotes and
 * newlines that would break row/column alignment, and a value beginning with
 * `=`, `+`, `-` or `@` is executed as a formula by spreadsheet software, so it
 * is prefixed with a single quote.
 */

/** Characters a spreadsheet treats as the start of a formula. */
const FORMULA_PREFIXES = ['=', '+', '-', '@', '\t', '\r'];

/**
 * Neutralises spreadsheet formula injection by prefixing a single quote when
 * the trimmed value starts with a formula character.
 */
export function sanitizeSpreadsheetCell<T>(value: T): T | string {
  if (typeof value !== 'string') {
    return value;
  }

  const trimmed = value.trim();
  if (trimmed.length > 0 && FORMULA_PREFIXES.includes(trimmed[0])) {
    return `'${value}`;
  }

  return value;
}

/** Quotes one CSV field, always, so embedded separators cannot shift a column. */
export function escapeCsvField(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const neutralised = String(sanitizeSpreadsheetCell(raw));
  return `"${neutralised.replace(/"/g, '""')}"`;
}

/** Joins fields into one escaped CSV row. */
export function toCsvRow(values: readonly unknown[]): string {
  return values.map(escapeCsvField).join(',');
}
