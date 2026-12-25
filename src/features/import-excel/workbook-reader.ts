import * as XLSX from 'xlsx';

import type {
  ExcelFileInput,
  ImportLimits,
  SheetVisibility,
  WorkbookContext,
} from './contracts';
import { ImportExcelError } from './errors';

const XLS_MIME = 'application/vnd.ms-excel';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLSM_MIME = 'application/vnd.ms-excel.sheet.macroenabled.12';
const GENERIC_BINARY_MIME = 'application/octet-stream';
const OLE = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_PREFIXES = [
  Uint8Array.from([0x50, 0x4b, 0x03, 0x04]),
  Uint8Array.from([0x50, 0x4b, 0x05, 0x06]),
  Uint8Array.from([0x50, 0x4b, 0x07, 0x08]),
] as const;

type SupportedExcelExtension = '.xls' | '.xlsx' | '.xlsm';

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return bytes.byteLength >= prefix.byteLength && prefix.every(
    (value, index) => bytes[index] === value,
  );
}

function excelExtension(fileName: string): SupportedExcelExtension | null {
  const normalized = fileName.toLowerCase();
  if (normalized.endsWith('.xlsx')) return '.xlsx';
  if (normalized.endsWith('.xlsm')) return '.xlsm';
  if (normalized.endsWith('.xls')) return '.xls';
  return null;
}

function isRelaxedMime(mimeType: string): boolean {
  return mimeType === '' || mimeType === GENERIC_BINARY_MIME;
}

function hasMatchingMimeAndMagic(
  input: ExcelFileInput,
  extension: SupportedExcelExtension,
) {
  const normalizedMime = input.mimeType.trim().toLowerCase();
  if (extension === '.xls') {
    const mimeMatches = normalizedMime === XLS_MIME || isRelaxedMime(normalizedMime);
    return mimeMatches && startsWith(input.bytes, OLE);
  }

  const hasZipMagic = ZIP_PREFIXES.some(prefix => startsWith(input.bytes, prefix));
  if (!hasZipMagic) return false;

  if (extension === '.xlsx') {
    return normalizedMime === XLSX_MIME || isRelaxedMime(normalizedMime);
  }

  return normalizedMime === XLSM_MIME
    || normalizedMime === XLSX_MIME
    || isRelaxedMime(normalizedMime);
}

export function readWorkbook(
  input: ExcelFileInput,
  limits: ImportLimits,
): WorkbookContext {
  if (input.bytes.byteLength > limits.maxBytes) {
    throw new ImportExcelError(
      'EXCEL_FILE_TOO_LARGE',
      `Excel file exceeds the ${limits.maxBytes}-byte limit.`,
      false,
      'file',
    );
  }

  const extension = excelExtension(input.fileName);
  if (!extension || !hasMatchingMimeAndMagic(input, extension)) {
    throw new ImportExcelError(
      'UNSUPPORTED_EXCEL_FILE',
      'Only valid .xls, .xlsx, and .xlsm Excel workbooks are supported.',
      false,
      'file',
    );
  }

  try {
    const workbook = XLSX.read(input.bytes, { type: 'array', cellDates: true, cellNF: true, bookVBA: false, cellHTML: false });
    const workbookSheets = workbook.Workbook?.Sheets ?? [];
    const sheetVisibilities: SheetVisibility[] = workbook.SheetNames.map((_, index) => {
      const hidden = workbookSheets[index]?.Hidden;
      if (hidden === 2) return 'veryHidden';
      if (hidden === 1) return 'hidden';
      return 'visible';
    });
    return {
      workbook,
      fileName: input.fileName,
      sheetNames: [...workbook.SheetNames],
      sheetVisibilities,
      ...(input.includeHiddenSheets ? { includeHiddenSheets: true } : {}),
    };
  } catch {
    throw new ImportExcelError(
      'EXCEL_PARSE_FAILED',
      'Unable to parse the Excel workbook.',
      false,
      'file',
    );
  }
}
