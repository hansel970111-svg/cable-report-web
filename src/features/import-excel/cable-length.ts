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

function parseTextNumber(text: string): number | Failure {
  if (/^\d+$/.test(text)) return Number(text);
  // A single separator followed by three digits can denote either grouping or decimals.
  if (/^[1-9]\d{0,2}[.,]\d{3}$/.test(text)) return 'LENGTH_AMBIGUOUS';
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

export function parseLength(value: unknown, header: unknown = '', otherUnit = ''): Reading {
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
  let unit = external || headerUnit || 'm';
  let magnitude: number;
  if (typeof value === 'number') {
    magnitude = value;
  } else if (typeof value === 'string') {
    const text = value.normalize('NFKC').trim().replace(/[\u00a0\u202f]/g, ' ');
    if (/^(?:[<>~约≈≤≥]|[\d.,]+\s*(?:[a-z]+|千米|公里|厘米|毫米|米|英尺)?\s*(?:\/|~|至|或|-)\s*\d)/i.test(text)) return { error: 'LENGTH_AMBIGUOUS' };
    const match = /^(\d[\d., ]*)([a-z]+|千米|公里|厘米|毫米|米|英尺)?$/i
      .exec(text.replace(/^(?:LC[-/]LC|MPO[-/]MPO|CAT\s*5E|RJ45\s+(?:RED|YELLOW)\s+COPPER)\s+(?=\d[\d., ]*(?:m|cm|mm|米)$)/i, ''));
    if (!match) return { error: 'LENGTH_INVALID' };
    const number = parseTextNumber(match[1].trimEnd());
    if (typeof number === 'string') return { error: number };
    magnitude = number;
    if (match[2]) {
      unit = match[2].toLowerCase();
      if ((external && factors.get(external) !== factors.get(unit))
        || (headerUnit && factors.get(headerUnit) !== factors.get(unit))) return { error: 'LENGTH_AMBIGUOUS' };
    }
  } else return { error: 'LENGTH_INVALID' };

  if (!headerUnit && /[(（\[]\s*(?:yd|in|inch|inches|yard|yards|feet|mi)\s*[)）\]]$/i.test(heading)) {
    return { error: 'LENGTH_INVALID' };
  }
  const factor = factors.get(unit) ?? NaN;
  const metres = factor === 0.01 ? magnitude / 100
    : factor === 0.001 ? magnitude / 1000 : magnitude * factor;
  // The existing ±3% mapping rounds to tenths of a metre. Never emit zero after rounding.
  if (!Number.isFinite(metres) || metres <= 0 || Number((metres * 0.97).toFixed(1)) <= 0) {
    return { error: 'LENGTH_INVALID' };
  }
  return { metres };
}

export function readLength(
  row: ExcelRow,
  columns: number[],
  mode: LengthMode,
  headers: ExcelRow,
  source: { sheetName: string; rowNumber: number; firstColumn: number; worksheet?: XLSX.WorkSheet },
): number {
  const values: number[] = [];
  const fail = (error: Failure, column?: number): never => {
    const address = column === undefined
      ? '第 ' + source.rowNumber + ' 行（未找到长度列）'
      : XLSX.utils.encode_col(source.firstColumn + column) + source.rowNumber;
    throw new ImportExcelError(error, error, false, 'length', source.sheetName + '!' + address);
  };
  if (columns.length === 0) return fail('LENGTH_MISSING');
  for (const column of mode === 'sumFirstTwoPlus50' ? columns.slice(0, 2) : columns) {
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
    const reading = parseLength(row[column], headers[column], unit || formatUnit);
    if ('error' in reading) {
      if (mode === 'firstNumeric' && reading.error === 'LENGTH_MISSING') continue;
      return fail(reading.error, column);
    }
    if (mode === 'firstNumeric') return reading.metres;
    values.push(reading.metres);
  }
  if (mode === 'sumFirstTwoPlus50' && values.length === 2) return values[0] + values[1] + 50;
  return fail('LENGTH_MISSING', columns[0]);
}
