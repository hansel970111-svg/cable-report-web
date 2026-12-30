import * as XLSX from 'xlsx';
import { ImportExcelError } from './errors';
import type { ExcelRow, LengthMode } from './column-detection';

const factors = new Map([
  ['m', 1], ['米', 1], ['km', 1000], ['千米', 1000], ['公里', 1000],
  ['cm', 0.01], ['厘米', 0.01], ['mm', 0.001], ['毫米', 0.001],
  ['ft', 0.3048], ['英尺', 0.3048], ['feet', 0.3048], ['foot', 0.3048],
  ['centimeters', 0.01], ['centimetres', 0.01], ['meter', 1], ['metre', 1],
  ['meters', 1], ['metres', 1], ['mtr', 1], ['mtrs', 1],
  ['millimeter', 0.001], ['millimetre', 0.001], ['centimeter', 0.01], ['centimetre', 0.01],
  ['millimeters', 0.001], ['millimetres', 0.001],
]);
type Failure = 'LENGTH_MISSING' | 'LENGTH_INVALID' | 'LENGTH_AMBIGUOUS';
type Reading = { metres: number } | { error: Failure };

export type ParseLengthContext = {
  decimalSeparator?: '.' | ',' | null;
};

const MIN_PATCH_CORD_METRES = 0.05;

function parseTextNumber(
  text: string,
  explicitUnit: string | undefined,
  decimalSeparator: '.' | ',' | null | undefined,
): number | Failure {
  if (/^\d+$/.test(text)) return Number(text);
  // A single separator followed by three digits can denote either grouping or decimals.
  // Disambiguate safely only when column conventions or explicit unit context make it clear.
  if (/^[1-9]\d{0,2}[.,]\d{3}$/.test(text)) {
    const separator = text.includes('.') ? '.' : ',';
    if (decimalSeparator && separator === decimalSeparator) {
      return Number(text.replace(',', '.'));
    }
    if (explicitUnit && factors.get(explicitUnit) === 0.001) {
      // e.g. "1,500 mm" or "2.500 mm" -> 1500 mm (1.5 m), never 0.0015 m
      return Number(text.replace(/[.,]/g, ''));
    }
    if (
      explicitUnit
      && factors.get(explicitUnit) === 1
      && separator === '.'
      && /^[1-9]\d{1,2}\.\d{3}$/.test(text)
    ) {
      // e.g. "12.500 m" or "12.500" in an explicit (m) column -> 12.5 m (not 12.5 km)
      return Number(text);
    }
    return 'LENGTH_AMBIGUOUS';
  }
  if (/^\d+[.,]\d+$/.test(text)) return Number(text.replace(',', '.'));
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) return Number(text.replaceAll(',', ''));
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(text)) {
    return Number(text.replaceAll('.', '').replace(',', '.'));
  }
  if (/^\d{1,3}( \d{3})+([.,]\d+)?$/.test(text)) {
    return Number(text.replaceAll(' ', '').replace(',', '.'));
  }
  return 'LENGTH_INVALID';
}

function headingUnit(header: unknown): string | undefined {
  const name = String(header).normalize('NFKC').toLowerCase().trim();
  const match = name.match(/(?:^|[\s(\[/]|长度|线长|缆长|length)\s*([a-z]+|千米|公里|厘米|毫米|米|英尺)\s*[)\]]?$/);
  return match && factors.has(match[1]) ? match[1] : undefined;
}

export function parseLength(
  value: unknown,
  header: unknown = '',
  otherUnit = '',
  context?: ParseLengthContext,
): Reading {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { error: 'LENGTH_MISSING' };
  }
  const heading = String(header).normalize('NFKC').trim().toLowerCase();
  const headerUnit = headingUnit(header);
  const external = otherUnit.trim().toLowerCase();
  if (external && !factors.has(external)) return { error: 'LENGTH_INVALID' };
  if (external && headerUnit && factors.get(external) !== factors.get(headerUnit)) {
    return { error: 'LENGTH_AMBIGUOUS' };
  }
  let explicitUnit = external || headerUnit;
  let unit = explicitUnit || 'm';
  let magnitude: number;
  if (typeof value === 'number') {
    magnitude = value;
  } else if (typeof value === 'string') {
    const text = value.normalize('NFKC').trim().replace(/[\u00a0\u202f]/g, ' ');
    if (/^(?:[<>~约≈≤≥]|[\d.,]+\s*(?:[a-z]+|千米|公里|厘米|毫米|米|英尺)?\s*(?:\/|~|至|或|-)\s*\d)/i.test(text)) return { error: 'LENGTH_AMBIGUOUS' };
    const match = /^(\d[\d., ]*)([a-z]+|千米|公里|厘米|毫米|米|英尺)?$/i
      .exec(text.replace(/^(?:LC[-/]LC|MPO[-/]MPO|CAT\s*5E|RJ45\s+(?:RED|YELLOW)\s+COPPER)\s+(?=\d[\d., ]*(?:m|cm|mm|米)$)/i, ''));
    if (!match) return { error: 'LENGTH_INVALID' };
    if (match[2]) {
      const inlineUnit = match[2].toLowerCase();
      if ((external && factors.get(external) !== factors.get(inlineUnit))
        || (headerUnit && factors.get(headerUnit) !== factors.get(inlineUnit))) return { error: 'LENGTH_AMBIGUOUS' };
      unit = inlineUnit;
      explicitUnit = inlineUnit;
    }
    const number = parseTextNumber(
      match[1].trimEnd(),
      explicitUnit,
      context?.decimalSeparator,
    );
    if (typeof number === 'string') return { error: number };
    magnitude = number;
  } else return { error: 'LENGTH_INVALID' };

  if (!headerUnit && /[(（\[]\s*(?:yd|in|inch|inches|yard|yards|feet|mi)\s*[)）\]]$/i.test(heading)) {
    return { error: 'LENGTH_INVALID' };
  }
  const factor = factors.get(unit) ?? NaN;
  const metres = factor === 0.01 ? magnitude / 100
    : factor === 0.001 ? magnitude / 1000 : magnitude * factor;
  // Accept valid short patch cords down to 0.05 m (5 cm); record mapping clamps
  // positive lengths to at least 0.1 m so PASS rows never emit 0 m.
  if (!Number.isFinite(metres) || metres < MIN_PATCH_CORD_METRES) {
    return { error: 'LENGTH_INVALID' };
  }
  return { metres };
}

export function readLengthEntry(
  row: ExcelRow,
  columns: number[],
  mode: LengthMode,
  headers: ExcelRow,
  source: {
    sheetName: string;
    rowNumber: number;
    firstColumn: number;
    worksheet?: XLSX.WorkSheet;
    decimalSeparators?: ReadonlyMap<number, '.' | ',' | null>;
  },
): { metres: number; lengthMode?: 'exact' } {
  const values: number[] = [];
  const fail = (error: Failure, column?: number): never => {
    const address = column === undefined
      ? '第 ' + source.rowNumber + ' 行（未找到长度列）'
      : XLSX.utils.encode_col(source.firstColumn + column) + source.rowNumber;
    const rawValue = column !== undefined && row[column] != null
      ? String(row[column]).trim()
      : undefined;
    throw new ImportExcelError(
      error,
      error,
      false,
      'length',
      source.sheetName + '!' + address,
      rawValue || undefined,
    );
  };
  if (columns.length === 0) return fail('LENGTH_MISSING');
  const candidateColumns = mode === 'sumFirstTwoPlus50' && columns.length <= 2
    ? columns.slice(0, 2)
    : columns;
  let firstMissingColumn: number | undefined;
  for (const column of candidateColumns) {
    const cell = source.worksheet?.[XLSX.utils.encode_cell({
      r: source.rowNumber - 1, c: source.firstColumn + column,
    })];
    if (cell?.t === 'e') return fail('LENGTH_INVALID', column);
    const unitColumn = headers.findIndex((value, i) => Math.abs(column - i) === 1
      && /^(?:长度单位|线长单位|单位|length\s*unit|units?)$/i.test(String(value).trim()));
    const unit = unitColumn >= 0 ? String(row[unitColumn] ?? '').trim() : '';
    // A numeric cell stores its magnitude independently of its display precision.
    const formatUnit = typeof cell?.z === 'string'
      ? cell.z.match(/^[#0.,]+\s*"([A-Za-z]+|厘米|毫米|千米|米|英尺)"\s*$/)?.[1]?.toLowerCase()
      : undefined;
    if (unit && formatUnit && factors.get(unit.toLowerCase()) !== factors.get(formatUnit)) {
      return fail('LENGTH_AMBIGUOUS', column);
    }
    const reading = parseLength(
      row[column],
      headers[column],
      unit || formatUnit,
      { decimalSeparator: source.decimalSeparators?.get(column) ?? null },
    );
    if ('error' in reading) {
      if (reading.error === 'LENGTH_MISSING') {
        if (firstMissingColumn === undefined) firstMissingColumn = column;
        if (mode === 'firstNumeric' || candidateColumns.length > 2) continue;
      }
      return fail(reading.error, column);
    }
    if (mode === 'firstNumeric') {
      // Only the header of the cell actually selected can establish an
      // explicit length. A timestamp or a decimal part alone cannot.
      const heading = String(headers[column]).normalize('NFKC').toLowerCase();
      const exact = /(?:实测|实际|指定|固定|精确|测量)(?:线缆|光缆|电缆)?(?:长度|线长|缆长)|(?:长度|线长|缆长)\s*[(\[]?(?:实测|指定|固定|精确)|\b(?:measured|fixed|exact|actual)\b/.test(heading);
      return exact ? { metres: reading.metres, lengthMode: 'exact' } : reading;
    }
    values.push(reading.metres);
    if (values.length === 2) return { metres: values[0] + values[1] + 50 };
  }
  return fail('LENGTH_MISSING', firstMissingColumn ?? columns[0]);
}

export function readLength(...args: Parameters<typeof readLengthEntry>): number {
  return readLengthEntry(...args).metres;
}

// Extract an explicit patch-cord length suffix from a cable-type spec such as
// "MPO-SM-10M" or "SM-LC-15M" ONLY when the worksheet has no length column at
// all. Rejects km optical reach ratings (e.g. "100G-SM/LC/10KM"), speeds, and
// any ambiguous/range/multi-length specs (e.g. "SM-LC 10m/15m", "SM-LC 5-10M").
export function parseEmbeddedCableTypeLength(cableTypeText: string): number | null {
  const normalized = cableTypeText.normalize('NFKC').trim();
  if (/(?:[<>~约≈≤≥]\s*\d|\d+(?:\.\d+)?\s*(?:m|cm|mm|ft|米)?\s*(?:\/|~|至|或|-)\s*\d+(?:\.\d+)?\s*(?:m|cm|mm|ft|米)\b)/i.test(normalized)) {
    return null;
  }
  const match = /(?:^|(?<![\d.])[-_\s/])(\d+(?:\.\d+)?)\s*(m|cm|mm|ft|米)$/i.exec(normalized);
  if (!match) return null;
  const reading = parseLength(`${match[1]}${match[2]}`);
  return 'metres' in reading ? reading.metres : null;
}
