import * as XLSX from 'xlsx';

import {
  classifyImportedDateTime,
  formatReportDateTime,
} from '@/domain/report/date-time';
import type { CableTimeIssue } from '@/domain/report/model';
import type { SheetVisibility, WorkbookContext } from './contracts';
import { ImportExcelError } from './errors';

export type ExcelRow = unknown[];

export type SheetRowsContext = {
  rows: ExcelRow[];
  firstRowNumber: number;
  firstColumn: number;
};

export type DetectedColumns = Readonly<Record<string, string | null>>;

export type CableSegmentColumns = {
  cableNoColumn: number;
  lengthColumn: number | null;
  isOdfSegment: boolean;
};

export type LengthMode = 'firstNumeric' | 'sumFirstTwoPlus50';
export type CableNoMode = 'firstNonEmpty' | 'expandSegments';

export type SheetColumnDetectionOptions = {
  expandOdfSegments?: boolean | 'paired';
};

export type SheetColumnProfile = {
  headerRowCount: number;
  headers: ExcelRow;
  cableTypeCol: number;
  revisedTypeCol: number;
  connectorCols: number[];
  automaticEndpoints: number[];
  directColumn: number;
  odfHeaderCols: number[];
  separateTerminal: boolean;
  singlePatch: boolean;
  cableNoCol: number;
  cableNoCols: number[];
  cableNoMode: CableNoMode;
  cableSegmentColumns: CableSegmentColumns[];
  lengthCols: number[];
  lengthMode: LengthMode;
  qtyCol: number;
  dateTimeCol: number;
  sourceLabelCols: number[];
  detectedColumns: DetectedColumns;
};

export type VerticalColumnProfile = {
  headerRowIndex: number;
  headers: ExcelRow;
  cableTypeCol: number;
  qtyCol: number;
  lengthCols: number[];
  dateTimeCol: number;
  rackRoomCol: number;
  ruCol: number;
};

export function normalizeCell(value: unknown): string {
  return String(value ?? '').trim();
}

export function normalizeLower(value: unknown): string {
  return normalizeCell(value).toLowerCase();
}

const MAX_SHEET_ROWS = 20_000;
const MAX_SHEET_COLUMNS = 256;
const MAX_SHEET_CELLS = 2_000_000;
const MAX_NON_EMPTY_CELLS = 200_000;
const CELL_KEY_PATTERN = /^[A-Z]{1,3}[1-9]\d*$/;

function parseDeclaredSheetRange(reference: string | undefined): XLSX.Range | null {
  if (!reference) return null;

  let range: XLSX.Range;
  try {
    range = XLSX.utils.decode_range(reference);
  } catch {
    throw new ImportExcelError(
      'EXCEL_PARSE_FAILED',
      'The Excel worksheet range is invalid.',
      false,
      'file',
    );
  }

  const coordinates = [range.s.r, range.s.c, range.e.r, range.e.c];
  if (
    coordinates.some(value => !Number.isSafeInteger(value) || value < 0)
    || range.e.r < range.s.r
    || range.e.c < range.s.c
  ) {
    throw new ImportExcelError(
      'EXCEL_PARSE_FAILED',
      'The Excel worksheet range is invalid.',
      false,
      'file',
    );
  }

  return range;
}

function isNonEmptyCell(cell: unknown): boolean {
  if (!cell || typeof cell !== 'object') return false;
  const record = cell as XLSX.CellObject;
  if (record.t === 'z') return false;
  if (record.t === 'e') return true;
  if (record.v !== undefined && record.v !== null) {
    if (typeof record.v !== 'string') return true;
    if (record.v.trim().length > 0) return true;
  }
  return typeof record.w === 'string' && record.w.trim().length > 0;
}

function assertSafeSheetRange(
  reference: string | undefined,
  worksheet?: XLSX.WorkSheet,
): XLSX.Range | null {
  const declared = parseDeclaredSheetRange(reference);
  if (!worksheet) {
    if (declared) assertSafeRangeBounds(declared);
    return declared;
  }

  let nonEmptyCount = 0;
  let minRow = Number.POSITIVE_INFINITY;
  let maxRow = -1;
  let minCol = Number.POSITIVE_INFINITY;
  let maxCol = -1;

  for (const key of Object.keys(worksheet)) {
    if (key.startsWith('!') || !CELL_KEY_PATTERN.test(key)) continue;
    if (!isNonEmptyCell(worksheet[key])) continue;
    nonEmptyCount++;
    if (nonEmptyCount > MAX_NON_EMPTY_CELLS) {
      throw new ImportExcelError(
        'EXCEL_SHEET_TOO_LARGE',
        'The Excel worksheet contains too many populated cells to import safely.',
        false,
        'file',
      );
    }
    const address = XLSX.utils.decode_cell(key);
    if (address.r < minRow) minRow = address.r;
    if (address.r > maxRow) maxRow = address.r;
    if (address.c < minCol) minCol = address.c;
    if (address.c > maxCol) maxCol = address.c;
  }

  if (nonEmptyCount === 0) return null;

  const effectiveRange: XLSX.Range = {
    s: { r: minRow, c: minCol },
    e: { r: maxRow, c: maxCol },
  };
  assertSafeRangeBounds(effectiveRange);
  return effectiveRange;
}

function assertSafeRangeBounds(range: XLSX.Range): void {
  const rowCount = range.e.r - range.s.r + 1;
  const columnCount = range.e.c - range.s.c + 1;
  if (
    rowCount > MAX_SHEET_ROWS
    || columnCount > MAX_SHEET_COLUMNS
    || rowCount * columnCount > MAX_SHEET_CELLS
  ) {
    throw new ImportExcelError(
      'EXCEL_SHEET_TOO_LARGE',
      'The Excel worksheet range is too large to import safely.',
      false,
      'file',
    );
  }
}

export function readSheetRows(
  worksheet: XLSX.WorkSheet,
  maximumRows?: number,
): SheetRowsContext {
  const reference = worksheet['!ref'];
  const effectiveRange = assertSafeSheetRange(reference, worksheet);
  if (!effectiveRange) {
    return { rows: [], firstRowNumber: 1, firstColumn: 0 };
  }
  const selectedRange = maximumRows !== undefined
    ? {
        s: effectiveRange.s,
        e: {
          r: Math.min(effectiveRange.e.r, effectiveRange.s.r + maximumRows - 1),
          c: effectiveRange.e.c,
        },
      }
    : effectiveRange;
  const rows = XLSX.utils.sheet_to_json(worksheet, {
    header: 1, defval: '', range: selectedRange,
  }) as ExcelRow[];
  // A merged endpoint heading applies only to child *headings*. Never copy
  // a merged data cell to a second record or borrow another row's length.
  for (const { s, e } of worksheet['!merges'] ?? []) {
    if (s.r !== e.r || s.c === e.c || s.r < effectiveRange.s.r || s.r - effectiveRange.s.r >= 29
      || s.c < effectiveRange.s.c || e.c > effectiveRange.e.c) continue;
    const i = s.r - effectiveRange.s.r;
    const parent = headerKey(rows[i]?.[s.c - effectiveRange.s.c]);
    const side = parent.match(/^(?:odf)?([abz])(?:端|odf|end)?$/)?.[1];
    if (!side || !rows[i + 1]) continue;
    for (let c = s.c; c <= e.c; c++) {
      const col = c - effectiveRange.s.c;
      const value = rows[i + 1][col];
      if ((isCableNo(value) || isLength(value)) && !segmentSide(value)) {
        rows[i + 1][col] = side.toUpperCase() + '端' + normalizeCell(value);
      }
    }
  }
  return {
    rows,
    firstRowNumber: effectiveRange.s.r + 1,
    firstColumn: effectiveRange.s.c,
  };
}

const FULLWIDTH_IDENTIFIER_MAP: Readonly<Record<string, string>> = Object.freeze({
  '（': '(',
  '）': ')',
  '【': '[',
  '】': ']',
  '［': '[',
  '］': ']',
  '，': ',',
  '：': ':',
  '．': '.',
  '－': '-',
  '—': '-',
  '–': '-',
  '＿': '_',
  '／': '/',
  '＋': '+',
  '＆': '&',
  '＃': '#',
  '＠': '@',
  '\u3000': ' ',
});

export function normalizeIdentifierPunctuation(
  raw: string,
): { value: string; changed: boolean } {
  let changed = false;
  let result = '';
  for (const ch of raw) {
    const mapped = FULLWIDTH_IDENTIFIER_MAP[ch];
    if (mapped !== undefined) {
      result += mapped;
      changed = true;
      continue;
    }
    const code = ch.charCodeAt(0);
    // Full-width ASCII digits (０-９) and Latin letters (Ａ-Ｚ, ａ-ｚ)
    if (
      (code >= 0xff10 && code <= 0xff19)
      || (code >= 0xff21 && code <= 0xff3a)
      || (code >= 0xff41 && code <= 0xff5a)
    ) {
      result += String.fromCharCode(code - 0xfee0);
      changed = true;
      continue;
    }
    result += ch;
  }
  return { value: changed ? result.trim() : raw, changed };
}

export function detectLengthDecimalSeparator(
  rows: ExcelRow[],
  startRow: number,
  column: number,
): '.' | ',' | null {
  if (column < 0) return null;
  let dotDecimal = 0;
  let commaDecimal = 0;
  let dotThousands = 0;
  let commaThousands = 0;

  for (let i = startRow; i < rows.length; i++) {
    const raw = rows[i]?.[column];
    if (typeof raw !== 'string') continue;
    const text = raw.normalize('NFKC').trim().replace(/[\u00a0\u202f]/g, ' ');
    const match = /^(\d[\d., ]*)(?:[a-z]+|千米|公里|厘米|毫米|米|英尺)?$/i.exec(text);
    if (!match) continue;
    const num = match[1].trimEnd();
    if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(num) || /^\d{1,3}(?:,\d{3}){2,}$/.test(num)) {
      commaThousands++;
    } else if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(num) || /^\d{1,3}(?:\.\d{3}){2,}$/.test(num)) {
      dotThousands++;
    } else if (/^(?:0\.\d+|\d+\.\d{1,2}|\d+\.\d{4,})$/.test(num)) {
      dotDecimal++;
    } else if (/^(?:0,\d+|\d+,\d{1,2}|\d+,\d{4,})$/.test(num)) {
      commaDecimal++;
    }
  }

  if ((dotDecimal > 0 || commaThousands > 0) && commaDecimal === 0 && dotThousands === 0) {
    return '.';
  }
  if ((commaDecimal > 0 || dotThousands > 0) && dotDecimal === 0 && commaThousands === 0) {
    return ',';
  }
  return null;
}

function findColumn(
  headers: ExcelRow,
  matcher: (headerLower: string, header: string) => boolean,
): number {
  for (let index = 0; index < headers.length; index++) {
    const header = normalizeCell(headers[index]);
    if (header && matcher(header.toLowerCase(), header)) return index;
  }

  return -1;
}

function findColumns(
  headers: ExcelRow,
  matcher: (headerLower: string, header: string) => boolean,
): number[] {
  const columns: number[] = [];

  headers.forEach((rawHeader, index) => {
    const header = normalizeCell(rawHeader);
    if (header && matcher(header.toLowerCase(), header)) columns.push(index);
  });

  return columns;
}

function headerKey(value: unknown): string {
  return normalizeLower(value).normalize('NFKC').replace(/[\s._-]+/g, '');
}

function isRevisedType(value: unknown): boolean {
  return /^(?:变更后?线缆类型|revisedcabletype|updatedcabletype)$/.test(headerKey(value));
}

export function linkTypeColumn(row: ExcelRow, type: number, revision: number): number {
  return revision >= 0 && normalizeCell(row[revision]) ? revision : type;
}

function isCableType(value: unknown): boolean {
  const key = headerKey(value);
  return isRevisedType(value) || /^(?:(?:线缆|线材|光缆|跳线|线|布线)类型|类型|cabletype|cablingtype|typeofcable|type|线型)(?:[(:/]|$)/.test(key)
    || /^(?:线缆类型cabletype|cabletype线缆类型)$/.test(key);
}

function findCableTypeColumn(headers: ExcelRow): number {
  // The installation method (布线类型) can coexist with the actual medium.
  const explicit = findColumn(headers, value => isCableType(value)
    && /^(?:线缆类型|cabletype|typeofcable)/.test(headerKey(value)));
  if (explicit >= 0) return explicit;
  const primary = findColumn(headers, value => isCableType(value) && !/^(?:type|类型)$/.test(headerKey(value)));
  if (primary >= 0) return primary;
  const generic = findColumn(headers, isCableType);
  if (generic >= 0) return generic;
  return findColumn(headers, value => /接口类型|interfacetype/.test(headerKey(value)));
}

function isCableNo(value: unknown): boolean {
  const key = headerKey(value);
  return !/临时|正式标签|项目编号|对端线号|^\[|^【/.test(key)
    && /^(?:(?:odf)?(?:[abz]端?|端|第?\d+段|segment\d+|odf\d*|[abz]odf))?(?:旧线号|线号|线缆编号|线材编号|线缆号|缆号|线缆标签|cableno|cablenumber|cableid|cablelabel(?:ling|ing)?|cable#|linkid)(?:$|[#:/(\d]|[abz]端?$|线号|cable)/.test(key);
}

function findCableNoColumn(headers: ExcelRow): number {
  return findColumn(headers, isCableNo);
}

function findCableNoColumns(headers: ExcelRow): number[] {
  return findColumns(headers, isCableNo);
}

function isLength(value: unknown): boolean {
  const key = headerKey(value);
  if (/^(?:长度单位|线长单位|lengthunits?|unitoflength)$/.test(key)) return false;
  return key.length <= 42 && !/报价|单价|建议|说明|统计|不得|要求|上限|合计|最大|最小|备注|长度差|线长差|缆长差|lengthdiff|lengthdelta|example|note/.test(key)
    && (/线长|缆长|长度|length/.test(key)
      || /^(?:cablelen|len|布线距离|线缆距离)(?:$|[(/]|cm|mm|km|m|米)/.test(key));
}

// Assemble only a contiguous band of heading rows. No forward filling of data,
// quantities or measurements, even if the workbook uses merged cells below it.
function headerBand(rows: ExcelRow[]): { headers: ExcelRow; start: number; end: number } | null {
  const top = rows.slice(0, 30);
  const fields = top.map(row => ({
    type: findCableTypeColumn(row), data: hasCableDataHeaders(row),
    primary: row.some(isCableType),
    // Device descriptions often mention a rack's U position. Treat only
    // standalone field names as a reason to extend a header into the data.
    secondary: findQtyColumn(row) >= 0 || row.some(value =>
      /^(?:[azb]端?)?(?:机柜)?(?:ru|u位(?:置)?)$/.test(headerKey(value))),
  }));
  let anchor = fields.findIndex(f => f.primary);
  if (anchor < 0) anchor = fields.findIndex(f => f.data);
  if (anchor < 0) return null;
  let start = anchor;
  let end = anchor;
  for (let n = Math.max(0, anchor - 3); n <= Math.min(anchor + 3, top.length - 1); n++) {
    const field = fields[n];
    if (n > anchor && findLengthColumns(top[anchor]).some(c =>
      typeof top[n][c] === 'number' || /^\d+(?:[.,]\d+)?\s*(?:m|cm|mm|米)?$/i.test(normalizeCell(top[n][c]))
    )) break;
    const nearType = fields[anchor].type;
    const typeCell = normalizeCell(top[n][nearType]);
    if (n > anchor && nearType >= 0 && typeCell && field.type < 0
      && !/^(?:cable|线缆|type|类型|规格|cabling)$/i.test(typeCell)) break;
    if (field.type >= 0 || field.data || field.secondary) {
      start = Math.min(start, n);
      end = Math.max(end, n);
    }
  }
  const headers: ExcelRow = [];
  for (const row of top.slice(start, end + 1)) {
    row.forEach((value, i) => {
      if (!normalizeCell(value)) return;
      const previous = headers[i];
      if (isCableType(previous) && !isCableType(value)) return;
      if (isLength(previous) && (!isLength(value) || /\b(?:cm|km|mm|ft)\b|厘米|毫米|千米/i.test(String(previous)))) return;
      if (isCableNo(previous) && !isCableNo(value)) return;
      if (!previous || isCableType(value) || isCableNo(value) || isLength(value)
        || findQtyColumn([value]) === 0 || findRuColumn([value]) === 0 || findRackRoomColumn([value]) === 0
        || findDateTimeColumn([value]) === 0 || isSourceLabelHeader(normalizeLower(value))) {
        headers[i] = value;
      }
    });
  }
  // Truncate a disconnected right-hand BOM/consumable summary table separated by
  // at least one blank header column (e.g. main cabling table A..L, blank M,
  // side summary N=线缆类型, O=线长, P=数量) so it never hijacks main columns.
  const mainCableTypeCol = findCableTypeColumn(headers);
  if (mainCableTypeCol >= 0) {
    for (let col = mainCableTypeCol + 2; col < headers.length; col++) {
      const key = headerKey(headers[col]);
      if (!/^(?:线缆类型|cabletype|typeofcable)$/.test(key) || isRevisedType(headers[col])) continue;
      let blankGapCol = -1;
      for (let gap = mainCableTypeCol + 1; gap < col; gap++) {
        if (!normalizeCell(headers[gap])) {
          blankGapCol = gap;
          break;
        }
      }
      if (blankGapCol < 0) continue;
      const mainHasLength = headers.slice(0, blankGapCol).some(isLength);
      const sideHasEndpointOrOdf = headers.slice(col).some(h => (
        /设备|device|端口|port|位置|rack|odf/i.test(headerKey(h))
      ));
      if (mainHasLength && !sideHasEndpointOrOdf) {
        headers.length = col;
        break;
      }
    }
  }
  // Multi-level templates often use "Cable labelling" as a group over
  // several sticker fields. It is not itself a per-link line number.
  if (end > start) {
    headers.forEach((v, i) => {
      if (/^cablelabell?ing$/.test(headerKey(v))
        && !isCableNo(top[end][i])) headers[i] = '';
    });
    const segmentHeaders = top.slice(start, end + 1).reverse()
      .find(row => findLengthColumns(row).length >= 2);
    if (segmentHeaders) {
      // Prefer complete sibling measurements over an upper-level total.
      headers.forEach((v, i) => {
        // A numbered, adjacent pair on the parent row is a real last hop
        // (or a direct link). An unnumbered overall total is not.
        const paired = top.slice(start, end + 1).some(row =>
          isLength(row[i]) && (isCableNo(row[i + 1]) || isCableNo(row[i - 1])));
        if (isLength(v) && !isLength(segmentHeaders[i]) && !paired) headers[i] = '';
      });
    }
  }
  return { headers, start, end };
}

function segmentSide(value: unknown): string | undefined {
  const key = headerKey(value);
  const prefix = key.match(/^(?:odf)?([abz])(?:端|odf|线号|线长|长度|cable|length)/);
  if (prefix) return prefix[1];
  return key.match(/^(?:odf|segment|第)(\d+)/)?.[1]
    ?? key.match(/(?:线号|线长|长度|cableno|cablelabel|length)([abz]|\d+)(?:端|\(|$)/)?.[1];
}

function getLengthColumnPriority(value: unknown): number {
  const headerLower = normalizeLower(value);

  if (headerLower.includes('线长')) return 0;
  if (headerLower === 'length' || headerLower.includes('length (m)')) return 1;
  if (headerLower === '长度') return 2;
  if (headerLower.includes('长度') && !headerLower.includes('距离')) return 3;
  if (headerLower.includes('length')) return 4;
  return 5;
}

const MAX_ODF_SEGMENT_COLUMN_GAP = 8;
const MAX_ODF_SEGMENT_CONTEXT_COLUMN_GAP = 8;

type CableSegmentPairing = {
  segments: CableSegmentColumns[];
  headerPriority: number;
  columnDistance: number;
};

function preferCableSegmentPairing(
  first: CableSegmentPairing,
  second: CableSegmentPairing,
): CableSegmentPairing {
  if (first.segments.length !== second.segments.length) {
    return first.segments.length > second.segments.length ? first : second;
  }
  if (first.headerPriority !== second.headerPriority) {
    return first.headerPriority < second.headerPriority ? first : second;
  }
  if (first.columnDistance !== second.columnDistance) {
    return first.columnDistance < second.columnDistance ? first : second;
  }

  return first;
}

// A revision adjacent to its original measurement describes the same
// physical hop, never another length for the ordered ODF matching.
function isLengthRevision(headers: ExcelRow, index: number) {
  return /^(?:线长|长度|length)$/.test(headerKey(headers[index - 1]))
    && /^(?:新线长|新长度|变更后线长|变更后长度|revisedlength|updatedlength|newlength)$/.test(headerKey(headers[index]));
}

function pairCableSegmentColumns(
  headers: ExcelRow,
  cableNoColumns: number[],
  lengthColumns: number[],
): CableSegmentColumns[] {
  const orderedCableNoColumns = [...cableNoColumns]
    .sort((first, second) => first - second);
  const orderedLengthColumns = [...lengthColumns]
    .filter(c => !isLengthRevision(headers, c))
    .filter(c => !/总长|总线长|合计|total|overall|endtoend/.test(headerKey(headers[c])))
    .sort((first, second) => first - second);
  const cache = new Map<string, CableSegmentPairing>();
  // Explicit side designations outrank distance and may be in reverse order.
  const sides = orderedCableNoColumns.map(c => segmentSide(headers[c]));
  const lengthSides = orderedLengthColumns.map(c => segmentSide(headers[c]));
  if (sides.length > 1 && sides.every(Boolean) && lengthSides.some(Boolean)) {
    const named = sides.map(side => orderedLengthColumns.filter((_, n) => lengthSides[n] === side));
    if (new Set(sides).size !== sides.length || named.some(matches => matches.length !== 1)) return [];
    return orderedCableNoColumns.map((cableNoColumn, i) => ({
      cableNoColumn, lengthColumn: named[i][0], isOdfSegment: false,
    }));
  }
  // Old bilingual ODF layouts can place the second line number beyond the
  // remote device/port block. Require one ordered pair per distinct block.
  if (orderedCableNoColumns.length >= 2 && orderedCableNoColumns.length === orderedLengthColumns.length
    && headers.some(h => /odf/i.test(normalizeCell(h)))
    && orderedCableNoColumns.every((id, i) => {
      const length = orderedLengthColumns[i];
      return Math.abs(id - length) <= 16 && (i === 0
        || Math.min(id, length) > Math.max(orderedCableNoColumns[i-1], orderedLengthColumns[i-1]));
    })) {
    return orderedCableNoColumns.map((cableNoColumn, i) => ({
      cableNoColumn, lengthColumn: orderedLengthColumns[i], isOdfSegment: false,
    }));
  }

  const pairFrom = (
    cableNoIndex: number,
    lengthIndex: number,
    minColumn: number,
  ): CableSegmentPairing => {
    if (
      cableNoIndex === orderedCableNoColumns.length
      || lengthIndex === orderedLengthColumns.length
    ) {
      return { segments: [], headerPriority: 0, columnDistance: 0 };
    }

    const cacheKey = `${cableNoIndex}:${lengthIndex}:${minColumn}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    let best = preferCableSegmentPairing(
      pairFrom(cableNoIndex + 1, lengthIndex, minColumn),
      pairFrom(cableNoIndex, lengthIndex + 1, minColumn),
    );
    const cableNoColumn = orderedCableNoColumns[cableNoIndex];
    const lengthColumn = orderedLengthColumns[lengthIndex];
    const pairStart = Math.min(cableNoColumn, lengthColumn);
    const pairEnd = Math.max(cableNoColumn, lengthColumn);
    const distance = pairEnd - pairStart;

    if (distance <= MAX_ODF_SEGMENT_COLUMN_GAP && pairStart >= minColumn) {
      const remainder = pairFrom(cableNoIndex + 1, lengthIndex + 1, pairEnd + 1);
      best = preferCableSegmentPairing(best, {
        segments: [{ cableNoColumn, lengthColumn, isOdfSegment: false }, ...remainder.segments],
        headerPriority: getLengthColumnPriority(headers[lengthColumn]) + remainder.headerPriority,
        columnDistance: distance + remainder.columnDistance,
      });
    }

    cache.set(cacheKey, best);
    return best;
  };

  return pairFrom(0, 0, 0).segments;
}

function findOdfSegmentCableNoColumns(
  headers: ExcelRow,
  cableNoColumns: number[],
): number[] {
  const columnsWithOdfContext = cableNoColumns.filter(column => (
    headers
      .slice(Math.max(0, column - MAX_ODF_SEGMENT_CONTEXT_COLUMN_GAP), column)
      .some(header => normalizeLower(header).includes('odf'))
  ));

  return columnsWithOdfContext;
}

function findLengthColumns(headers: ExcelRow): number[] {
  const columns = findColumns(headers, isLength);

  return columns.sort((first, second) => {
    const firstPriority = getLengthColumnPriority(headers[first]);
    const secondPriority = getLengthColumnPriority(headers[second]);
    return firstPriority - secondPriority || first - second;
  });
}

export function isCreationDate(value: unknown): boolean {
  return /^(?:(?:表单|工单|订单|项目)?创建(?:日期|时间)|creat(?:ed|ion)(?:date|time|datetime))$/.test(headerKey(value));
}

function isNonTestScheduleHeader(value: unknown): boolean {
  return isCreationDate(value)
    || /^(?:(?:需求|计划|预计|要求|期望|目标)?(?:完工|完成|交付|截止|施工|上线|到货)(?:日期|时间)|(?:due|deadline|completion|delivery|target)(?:date|time|datetime)?)$/.test(headerKey(value));
}

function findDateTimeColumn(headers: ExcelRow): number {
  const test = findColumn(headers, h => /^(?:测试日期|测试时间|测试日期及时间|testdate|testtime|testdatetime)$/.test(headerKey(h)));
  if (test >= 0) return test;
  return findColumn(headers, headerLower => !isNonTestScheduleHeader(headerLower) && (
    headerLower.includes('date & time')
    || headerLower.includes('datetime')
    || headerLower === 'date'
    || headerLower === 'time'
    || headerLower.includes('日期')
    || headerLower.includes('时间')
    || headerLower === '测试时间'
  ));
}

function findQtyColumn(headers: ExcelRow): number {
  return findColumn(headers, headerLower => (
    headerLower === 'qty'
    || headerLower === 'quantity'
    || headerLower.includes('数量')
  ));
}

function findCableQtyColumn(
  headers: ExcelRow,
  cableTypeCol: number,
  rows: ExcelRow[],
  startRow: number,
): number {
  const candidates = findColumns(headers, value => {
    const key = headerKey(value);
    if (!key) return false;
    return /^(?:qty|quantity|cableqty|cablequantity|数量|线缆数量|线材数量|光缆数量|跳线数量|布线数量)$/.test(key);
  });
  if (candidates.length === 0) return -1;

  const isMislabeledNonQuantityColumn = (column: number): boolean => {
    let populated = 0;
    let numericLike = 0;
    let nonQtyTextLike = 0;
    const limit = Math.min(rows.length, startRow + 80);
    for (let i = startRow; i < limit; i++) {
      const raw = rows[i]?.[column];
      const text = normalizeCell(raw);
      if (!text) continue;
      populated++;
      if (typeof raw === 'number' || /^[+-]?\d/.test(text.normalize('NFKC'))) {
        numericLike++;
      } else if (
        /^[A-Za-z][A-Za-z0-9_./-]*[-_/][A-Za-z0-9_./-]+$/.test(text)
        || /^(?:直连|direct|[东西南北中]+桥|上走线|下走线|桥架)$/i.test(text)
      ) {
        nonQtyTextLike++;
      }
    }
    return populated >= 3 && numericLike === 0 && nonQtyTextLike === populated;
  };

  const validCandidates = candidates.filter(col => !isMislabeledNonQuantityColumn(col));
  if (validCandidates.length === 0) return -1;
  if (validCandidates.length === 1) return validCandidates[0];

  // Prefer the QTY column associated with the cable-type block (after cableTypeCol
  // and closest to it) rather than an unrelated intermediate ODF block column.
  const afterType = validCandidates.filter(col => col > cableTypeCol);
  if (afterType.length > 0) {
    return afterType.sort((a, b) => (a - cableTypeCol) - (b - cableTypeCol))[0];
  }
  return validCandidates.sort((a, b) => (
    Math.abs(a - cableTypeCol) - Math.abs(b - cableTypeCol)
  ))[0];
}

const EXPLICIT_ZERO_QTY_PATTERN =
  /^0+(?:\.0+)?(?:\s*(?:条|根线?|线|套|对|个|pcs?|ea|units?|cables?|links?))?$/i;

export function isExplicitZeroQty(raw: unknown): boolean {
  if (typeof raw === 'number') return raw === 0;
  const text = normalizeCell(raw).normalize('NFKC').trim();
  if (!text) return false;
  return EXPLICIT_ZERO_QTY_PATTERN.test(text);
}

export type StrictQtyParseResult =
  | { kind: 'empty' }
  | { kind: 'zero' }
  | { kind: 'positive'; qty: number }
  | { kind: 'invalid'; rawValue: string };

export function parseStrictPositiveIntQty(raw: unknown): StrictQtyParseResult {
  if (raw === null || raw === undefined) return { kind: 'empty' };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { kind: 'invalid', rawValue: String(raw) };
    if (raw === 0) return { kind: 'zero' };
    if (Number.isInteger(raw) && raw >= 1) return { kind: 'positive', qty: raw };
    return { kind: 'invalid', rawValue: String(raw) };
  }
  const rawText = normalizeCell(raw);
  if (!rawText) return { kind: 'empty' };
  const normalized = rawText.normalize('NFKC').trim();
  if (EXPLICIT_ZERO_QTY_PATTERN.test(normalized)) return { kind: 'zero' };
  if (/^[1-9]\d*$/.test(normalized)) {
    const qty = Number.parseInt(normalized, 10);
    if (Number.isSafeInteger(qty) && qty >= 1) {
      return { kind: 'positive', qty };
    }
  }
  return { kind: 'invalid', rawValue: rawText };
}

export function sheetVisibilityAt(
  context: WorkbookContext,
  sheetIndex: number,
): SheetVisibility {
  const cached = context.sheetVisibilities?.[sheetIndex];
  if (cached) return cached;
  const hidden = context.workbook.Workbook?.Sheets?.[sheetIndex]?.Hidden;
  if (hidden === 2) return 'veryHidden';
  if (hidden === 1) return 'hidden';
  return 'visible';
}

function findRackRoomColumn(headers: ExcelRow): number {
  return findColumn(headers, headerLower => (
    headerLower.includes('rack&room')
    || headerLower.includes('rack room')
    || headerLower.includes('rack')
    || headerLower.includes('机柜')
    || headerLower.includes('机房')
    || headerLower.includes('包间')
  ));
}

function findRuColumn(headers: ExcelRow): number {
  return findColumn(headers, headerLower => (
    headerLower === 'ru' || headerLower.includes('u位')
  ));
}

function isSourceLabelHeader(headerLower: string): boolean {
  return headerLower.includes('临时标签') || headerLower.includes('source label');
}

function findSourceLabelColumns(headers: ExcelRow): number[] {
  return findColumns(headers, headerLower => isSourceLabelHeader(headerLower));
}

export function matchesRedCableType(value: unknown): boolean {
  const text = normalizeCell(value);
  return text.includes('红') || text.toLowerCase().includes('red');
}

export function detectVerticalColumns(rows: ExcelRow[]): VerticalColumnProfile | null {
  let bestProfile: VerticalColumnProfile | null = null;
  let bestScore = -1;

  const band = headerBand(rows);
  for (let headerRowIndex = 0; headerRowIndex < Math.min(rows.length, 30); headerRowIndex++) {
    const headers = headerRowIndex === band?.end ? band.headers : rows[headerRowIndex] || [];
    const cableTypeCol = findCableTypeColumn(headers);
    if (cableTypeCol < 0 || (band && headerRowIndex < band.end)) continue;

    const qtyCol = findQtyColumn(headers);
    const lengthCols = findLengthColumns(headers);
    const dateTimeCol = findDateTimeColumn(headers);
    const rackRoomCol = findRackRoomColumn(headers);
    const ruCol = findRuColumn(headers);

    let redMatches = 0;
    for (
      let rowIndex = headerRowIndex + 1;
      rowIndex < Math.min(rows.length, headerRowIndex + 120);
      rowIndex++
    ) {
      if (matchesRedCableType(rows[rowIndex]?.[cableTypeCol])) redMatches++;
    }

    const score = redMatches * 10
      + (qtyCol >= 0 ? 3 : 0)
      + lengthCols.length * 2
      + (rackRoomCol >= 0 ? 2 : 0)
      + (ruCol >= 0 ? 2 : 0)
      + (dateTimeCol >= 0 ? 1 : 0);

    if (score > bestScore) {
      bestScore = score;
      bestProfile = {
        headerRowIndex,
        headers,
        cableTypeCol,
        qtyCol,
        lengthCols,
        dateTimeCol,
        rackRoomCol,
        ruCol,
      };
    }
  }

  return bestProfile;
}

// Keep quantities, lengths and timestamps typed. Only identifiers use Excel's displayed text.
export function displayIdentifiers(
  worksheet: XLSX.WorkSheet, row: ExcelRow, rowNumber: number,
  firstColumn: number, columns: number[],
): ExcelRow {
  let result = row;
  for (const index of columns) {
    if (index < 0 || typeof row[index] !== 'number') continue;
    const cell = worksheet[XLSX.utils.encode_cell({ r: rowNumber - 1, c: firstColumn + index })];
    if (!cell?.w?.trim()) continue;
    if (result === row) result = row.slice();
    result[index] = cell.w;
  }
  return result;
}

export function isVerticalCablingSheetName(sheetName: string): boolean {
  return /verticalcabling|垂直布线|竖向布线/.test(headerKey(sheetName));
}

function combineColumnNames(headers: ExcelRow, columns: number[]): string | null {
  const names = columns.map(column => normalizeCell(headers[column])).filter(Boolean);
  return names.length > 0 ? names.join(', ') : null;
}

function hasCableDataHeaders(headers: ExcelRow): boolean {
  return findCableNoColumn(headers) >= 0
    || findLengthColumns(headers).length > 0
    || findDateTimeColumn(headers) >= 0
    || findSourceLabelColumns(headers).length > 0;
}

export function isYYBXWorkbook(context: WorkbookContext): boolean {
  if (/yybx/i.test(context.fileName)) return true;

  let inspected = 0;
  for (let index = 0; index < context.workbook.SheetNames.length && inspected < 5; index++) {
    if (!context.includeHiddenSheets && sheetVisibilityAt(context, index) !== 'visible') {
      continue;
    }
    inspected++;
    const sheetName = context.workbook.SheetNames[index];
    const rows = readSheetRows(context.workbook.Sheets[sheetName], 30).rows;
    for (const row of rows) {
      if (row.some(cell => /yybx/i.test(normalizeCell(cell)))) return true;
    }
  }

  return false;
}

export function isWorkloadSheet(sheetName: string): boolean {
  return headerKey(sheetName).includes('workload');
}

export function isBeforeWorkloadSheet(
  context: WorkbookContext,
  sheetName: string,
): boolean {
  if (isWorkloadSheet(sheetName)) return false;

  const sheetIndex = context.workbook.SheetNames.indexOf(sheetName);
  const workloadIndex = context.workbook.SheetNames.findIndex(isWorkloadSheet);
  return workloadIndex < 0 || sheetIndex < workloadIndex;
}

function inferCableTypeColumn(
  rows: ExcelRow[],
  headers: ExcelRow,
  startRow: number,
  typeMatcher: (value: unknown) => boolean,
): number {
  const width = Math.max(
    ...rows.slice(0, Math.min(rows.length, 20)).map(row => row.length),
    0,
  );
  let bestColumn = -1;
  let bestMatches = 0;

  for (let column = 0; column < width; column++) {
    const headerLower = normalizeLower(headers[column]);
    if (headerLower && !isSourceLabelHeader(headerLower)) continue;

    let matches = 0;
    for (
      let rowIndex = startRow;
      rowIndex < Math.min(rows.length, startRow + 80);
      rowIndex++
    ) {
      if (typeMatcher(rows[rowIndex]?.[column])) matches++;
    }

    if (matches > bestMatches) {
      bestColumn = column;
      bestMatches = matches;
    }
  }

  return bestMatches > 0 ? bestColumn : -1;
}

function inferCableNoColumnAfterType(
  rows: ExcelRow[],
  headers: ExcelRow,
  cableTypeColumn: number,
  startRow: number,
): number {
  const candidateColumn = cableTypeColumn + 1;
  if (normalizeCell(headers[candidateColumn])) return -1;

  let numericValues = 0;
  for (
    let rowIndex = startRow;
    rowIndex < Math.min(rows.length, startRow + 80);
    rowIndex++
  ) {
    if (/^\d/.test(normalizeCell(rows[rowIndex]?.[candidateColumn]))) numericValues++;
  }

  return numericValues > 0 ? candidateColumn : -1;
}

// In older fibre tables "Cable Type" is the medium, while separate endpoint
// columns specify the connector. Do not infer LC/MPO from a medium alone.
export function readCableType(row: ExcelRow, type: number, connectors: number[]): string {
  const value = normalizeCell(row[type]);
  if (!/^(?:单模|多模|single[- ]?mode|multi[- ]?mode|sm|mm)$/i.test(value)) return value;
  const nonempty = connectors.map(c => normalizeCell(row[c]).toUpperCase()).filter(Boolean);
  if (!nonempty.length || !nonempty.every(v => /^(?:LC|MPO)$/.test(v) && v === nonempty[0])) {
    return value;
  }
  return value + ' ' + nonempty[0];
}

// Distinguish an explicitly documented, single-sided patch list from a
// broken two-sided ODF layout. Neither a lone ODF heading nor a spare
// length without its own ID qualifies, even when the sheet has stickers.
function isSinglePatchList(headers: ExcelRow, data: ExcelRow[], labels: number[],
  wire: number, length: number, matches: (row: ExcelRow) => boolean): boolean {
  const keys = headers.map(headerKey);
  const odf = keys.filter(k => /^[abz]端?odf设备$/.test(k));
  if (odf.length !== 1 || !labels.length || /总长|总体|total|overall/.test(keys[length])) return false;
  const side = odf[0][0];
  const required = [/^a端?设备(?:名称)?$/, /^a端?端口(?:名称)?$/, /^[bz]端?设备(?:名称)?$/,
    /^[bz]端?端口(?:名称)?$/, /^路由$/].map(pattern => keys.findIndex(k => pattern.test(k)));
  for (const field of ['设备','位置','端口']) {
    required.push(keys.findIndex(k => k === side + 'odf' + field || k === side + '端odf' + field));
  }
  if (required.includes(-1)) return false;
  const remote = keys.flatMap((k,i) => k.includes('odf') && !k.startsWith(side) ? [i] : []);
  return data.every(row => !matches(row) || (
    [...required, wire, length].every(c => normalizeCell(row[c]))
    && labels.some(c => normalizeCell(row[c])) && !remote.some(c => normalizeCell(row[c]))
  ));
}

export function detectSheetColumns(
  rows: ExcelRow[],
  sheetName: string,
  typeMatcher: (value: unknown) => boolean,
  options: SheetColumnDetectionOptions = {},
): SheetColumnProfile | null {
  const band = headerBand(rows);
  if (!band || !hasCableDataHeaders(band.headers)) return null;
  const { headers: primaryHeaders } = band;
  const headerRows = rows.slice(band.start, band.end + 1);
  const firstHeaders = headerRows[0];
  const headerRowCount = band.end + 1;
  let cableTypeCol = findCableTypeColumn(primaryHeaders);
  let inferredCableTypeColumn = false;

  if (cableTypeCol === -1) {
    cableTypeCol = inferCableTypeColumn(rows, primaryHeaders, headerRowCount, typeMatcher);
    inferredCableTypeColumn = cableTypeCol >= 0;
  }

  if (cableTypeCol === -1) return null;

  const explicitCableNoColumns = findCableNoColumns(primaryHeaders).filter(column => {
    // Older exports include optional, never populated inventory columns.
    // Preserve existing numbering only when the entire optional field is blank.
    if (!/^(?:cableid|线缆编号|线材编号|linkid)$/.test(headerKey(primaryHeaders[column]))) return true;
    return rows.some((row, i) => i >= headerRowCount && normalizeCell(row[column]));
  });
  const explicitCableNoColumn = explicitCableNoColumns[0] ?? -1;
  const inferredCableNoColumn = inferredCableTypeColumn
    ? inferCableNoColumnAfterType(rows, primaryHeaders, cableTypeCol, headerRowCount)
    : -1;
  const cableNoCol = explicitCableNoColumn >= 0
    ? explicitCableNoColumn
    : inferredCableNoColumn >= 0
      ? inferredCableNoColumn
      : -1;
  const cableNoCols = explicitCableNoColumns.length > 0
    ? explicitCableNoColumns
    : inferredCableNoColumn >= 0
      ? [inferredCableNoColumn]
      : [];
  const lengthCols = findLengthColumns(primaryHeaders);
  const revisedTypeCol = findColumn(primaryHeaders, isRevisedType);
  // Some older link lists have no wire-ID column. They qualify for the
  // existing sequence rule only when individual links can be distinguished.
  const endpointCols = [/^a端?位置$/, /^a端?端口$/, /^[bz]端?位置$/, /^[bz]端?端口$/]
    .map(pattern => findColumn(primaryHeaders, v => pattern.test(headerKey(v))));
  const orderCol = findColumn(primaryHeaders, v => headerKey(v) === '布线编号');
  const automaticEndpoints = !cableNoCols.length && lengthCols.length === 1
    && endpointCols.every(c => c >= 0)
    && (orderCol < 0 || !rows.some((row, i) => i >= headerRowCount && normalizeCell(row[orderCol])))
    ? endpointCols : [];
  const connectorCols = (cableNoCols.length || automaticEndpoints.length) && lengthCols.length
    ? findColumns(primaryHeaders, value => /(?:接口类型|interfacetype|connectortype)$/.test(headerKey(value)))
      .filter(c => c !== cableTypeCol)
    : [];
  const primaryDateTimeColumn = findDateTimeColumn(primaryHeaders);
  const dateTimeCol = primaryDateTimeColumn >= 0
    ? primaryDateTimeColumn
    : headerRows.reduce<number>((column, headers) => {
        if (column >= 0) return column;
        const found = findDateTimeColumn(headers);
        if (found < 0) return -1;
        // Do not borrow an upper form metadata label (e.g. "需求完工时间") when the
        // actual table column header below it is a different field (e.g. "B端接口类型").
        const bottomHeader = normalizeCell(primaryHeaders[found]);
        if (bottomHeader && findDateTimeColumn([bottomHeader]) < 0) return -1;
        return found;
      }, -1);
  const qtyCol = findCableQtyColumn(primaryHeaders, cableTypeCol, rows, headerRowCount);
  const sourceLabelCols = [...new Set(headerRows.flatMap(findSourceLabelColumns))];

  const isCrossSheet = /cross|交叉布线|过配线架|过\s*odf/i.test(sheetName);
  const structuralHeaders = headerRows.flat();
  const hasOdfColumns = structuralHeaders
    .some(header => /odf/i.test(normalizeCell(header))
      && !/^odf\d*[-_.]\w+[-_.]\w+/i.test(normalizeCell(header)));
  const isOdfPath = (options.expandOdfSegments === true
    || (options.expandOdfSegments === 'paired' && cableNoCols.length > 1 && lengthCols.length > 1))
    && (isCrossSheet || hasOdfColumns || /(?:^|[ _-])ODF(?:$|[ _-])/i.test(sheetName) && cableNoCols.length > 1);
  // An ODF group banner may cover the whole route. Only the leaf label
  // row establishes whether the final number is a redundant route total.
  const labelHeaders = [...headerRows].reverse().find(row =>
    cableNoCols.length > 0 && cableNoCols.every(column => isCableNo(row[column])));
  const odfSegmentCableNoCols = isOdfPath && hasOdfColumns
    ? findOdfSegmentCableNoColumns(labelHeaders ?? primaryHeaders, cableNoCols)
    : [];
  const hasSegmentStructure = cableNoCols.length > 1 || lengthCols.length > 1;
  const hasMatchingCableNumberRows = rows
    .slice(headerRowCount)
    .some(row => (
      typeMatcher(readCableType(row, linkTypeColumn(row, cableTypeCol, revisedTypeCol), connectorCols))
      && cableNoCols.some(column => normalizeCell(row[column]))
    ));
  // Some bridge layouts reserve both a spare measurement and a blank
  // end-to-end ID. Only discard the two *whole* unused columns together.
  // Never take a measurement from a different segment on a sparse row.
  const used = (column: number) => rows.some((row, i) => i >= headerRowCount && normalizeCell(row[column]));
  const bridge = cableNoCols.length - 2;
  const spare = isOdfPath && bridge >= 2 && lengthCols.length === cableNoCols.length
    && cableNoCols[bridge + 1] > cableTypeCol && cableNoCols[bridge] < cableTypeCol
    && lengthCols[bridge + 1] === cableNoCols[bridge] + 1
    && lengthCols[bridge] < cableNoCols[bridge]
    && used(cableNoCols[bridge]) && used(lengthCols[bridge + 1])
    && !used(cableNoCols[bridge + 1]) && !used(lengthCols[bridge]);
  const cableSegmentColumns = isOdfPath
    ? pairCableSegmentColumns(primaryHeaders, spare ? cableNoCols.slice(0, -1) : cableNoCols,
      spare ? lengthCols.filter((_, n) => n !== bridge) : lengthCols).map(segment => ({
        ...segment,
        isOdfSegment: odfSegmentCableNoCols.includes(segment.cableNoColumn),
      }))
    : [];
  const hasCompleteSegmentColumns = cableSegmentColumns.length >= 2;
  const singlePatch = isOdfPath && hasMatchingCableNumberRows && !isCrossSheet
    && cableNoCols.length === 1 && lengthCols.length === 1
    && isSinglePatchList(primaryHeaders, rows.slice(headerRowCount), sourceLabelCols,
      cableNoCols[0], lengthCols[0], row =>
        typeMatcher(readCableType(row, linkTypeColumn(row, cableTypeCol, revisedTypeCol), connectorCols)));
  if (
    isOdfPath
    && hasMatchingCableNumberRows
    && (hasOdfColumns || hasSegmentStructure)
    && !hasCompleteSegmentColumns && !singlePatch
  ) {
    throw new ImportExcelError(
      'ODF_SEGMENT_COLUMNS_INVALID',
      'ODF worksheets must provide two Cable Label columns with matching lengths.',
      false,
      'file',
    );
  }
  const cableNoMode: CableNoMode = hasCompleteSegmentColumns
    ? 'expandSegments'
    : 'firstNonEmpty';
  const hasOdfOrCrossStructure = isCrossSheet || hasOdfColumns;
  // Prune 100%-empty duplicate/unused length columns on non-segment sheets ONLY
  // when safe: on ODF/Cross sheets keep all columns unless >=2 populated length
  // columns remain; on plain non-ODF sheets keep all unless >=1 populated exists.
  let effectiveLengthCols = lengthCols;
  if (!hasCompleteSegmentColumns && lengthCols.length >= 2) {
    const populatedLengthCols = lengthCols.filter(used);
    if (populatedLengthCols.length < lengthCols.length) {
      if (hasOdfOrCrossStructure && populatedLengthCols.length >= 2) {
        effectiveLengthCols = populatedLengthCols;
      } else if (!hasOdfOrCrossStructure && populatedLengthCols.length >= 1) {
        effectiveLengthCols = populatedLengthCols;
      }
    }
  }
  const shouldSumSegmentLengths = !hasCompleteSegmentColumns
    && hasOdfOrCrossStructure
    && (isCrossSheet || (
      (band.end > band.start || hasOdfColumns && band.end > 0)
      && headerRows.some(row => findLengthColumns(row).length >= 2)
    ));
  const lengthMode: LengthMode = shouldSumSegmentLengths && effectiveLengthCols.length >= 2
    ? 'sumFirstTwoPlus50'
    : 'firstNumeric';
  const odfHeaderCols = primaryHeaders
    .map((_, col) => col)
    .filter(col => headerRows.some(row => {
      const text = normalizeCell(row[col]);
      return /odf/i.test(text) && !/^odf\d*[-_.]\w+[-_.]\w+/i.test(text);
    }));
  let directColumn = -1;
  if (cableNoCols.length === 0 && lengthMode === 'sumFirstTwoPlus50') {
    const beforeTypeLengthCols = effectiveLengthCols
      .filter(col => col < cableTypeCol)
      .sort((a, b) => a - b);
    if (
      effectiveLengthCols.length === 2
      && beforeTypeLengthCols.length === 2
      && headerRows.some(row => isCableType(row[cableTypeCol])
        && findQtyColumn([row[cableTypeCol + 1]]) === 0
        && /^(?:长度|线长|length)(?:m|cm|mm|米)?$/.test(headerKey(row[cableTypeCol + 2])))
    ) {
      directColumn = cableTypeCol + 2;
    } else if (
      beforeTypeLengthCols.length === 2
      && headerRows.some(row => isLength(row[cableTypeCol + 1]))
    ) {
      // Dedicated direct-link length column immediately following Cable Type
      // when both ODF length columns sit before Cable Type and are unused on a row.
      directColumn = cableTypeCol + 1;
    } else if (
      beforeTypeLengthCols.length === 3
      && effectiveLengthCols.length === 3
      && !odfHeaderCols.includes(beforeTypeLengthCols[2])
      && rows.slice(headerRowCount).some(row => (
        normalizeCell(row[beforeTypeLengthCols[2]])
        && !normalizeCell(row[beforeTypeLengthCols[0]])
        && !normalizeCell(row[beforeTypeLengthCols[1]])
      ))
      && !rows.slice(headerRowCount).some(row => (
        normalizeCell(row[beforeTypeLengthCols[2]])
        && (normalizeCell(row[beforeTypeLengthCols[0]]) || normalizeCell(row[beforeTypeLengthCols[1]]))
      ))
    ) {
      // Separate dedicated direct/MPO length column strictly mutually exclusive
      // with the two ODF length columns across the entire worksheet.
      directColumn = beforeTypeLengthCols[2];
    }
  }
  if (directColumn >= 0) {
    primaryHeaders[directColumn] = headerRows.find(row => isLength(row[directColumn]))?.[directColumn]
      ?? primaryHeaders[directColumn];
    if (effectiveLengthCols.length > 2 && effectiveLengthCols.includes(directColumn)) {
      effectiveLengthCols = effectiveLengthCols.filter(col => col !== directColumn);
    }
  }
  const separateTerminal = cableSegmentColumns.length >= 5
    && primaryHeaders.filter(h => /odf位置/.test(headerKey(h))).length >= 4
    && headerKey(primaryHeaders[cableTypeCol + 1]) === '路由';
  const lengthName = combineColumnNames(primaryHeaders, effectiveLengthCols);
  const cableNoName = combineColumnNames(primaryHeaders, cableNoCols);

  return {
    headerRowCount,
    headers: primaryHeaders,
    cableTypeCol,
    revisedTypeCol,
    connectorCols,
    automaticEndpoints,
    directColumn,
    odfHeaderCols,
    separateTerminal,
    singlePatch,
    cableNoCol,
    cableNoCols,
    cableNoMode,
    cableSegmentColumns,
    lengthCols: effectiveLengthCols,
    lengthMode,
    qtyCol,
    dateTimeCol,
    sourceLabelCols,
    detectedColumns: {
      cableType: normalizeCell(firstHeaders[cableTypeCol])
        || headerRows.slice(1).map(headers => normalizeCell(headers[cableTypeCol])).find(Boolean)
        || `推断列 ${XLSX.utils.encode_col(cableTypeCol)}`,
      cableNo: cableNoName
        || (cableNoCol >= 0 ? `推断列 ${XLSX.utils.encode_col(cableNoCol)}` : '自动序号'),
      length: lengthName
        ? (lengthMode === 'sumFirstTwoPlus50' ? `${lengthName} + 50m` : lengthName)
        : null,
      dateTime: dateTimeCol >= 0
        ? normalizeCell(primaryHeaders[dateTimeCol])
          || headerRows
            .map(headers => normalizeCell(headers[dateTimeCol]))
            .find(Boolean)
          || null
        : null,
    },
  };
}

export function readFirstCableNo(row: ExcelRow, columns: number[]): string {
  for (const column of columns) {
    const value = normalizeCell(row[column]);
    if (value) return value;
  }

  return '';
}

export function readCableNo(
  row: ExcelRow,
  columns: number[],
): string {
  return readFirstCableNo(row, columns);
}

export type CableSegment = {
  cableNumber: string;
  lengthColumn: number | null;
  expansionIndex: number;
};

export function readCableSegments(
  row: ExcelRow,
  columns: CableSegmentColumns[],
  typeColumn = -1,
  labelColumns: number[] = [],
  separateTerminal = false,
  headers: ExcelRow = [],
): CableSegment[] {
  const populatedOdfSegments = columns.filter(({ cableNoColumn, isOdfSegment }) => (
    isOdfSegment && normalizeCell(row[cableNoColumn])
  ));
  const expandedColumns = columns.map((segment, expansionIndex) => ({
    ...segment,
    expansionIndex,
  }));
  // A sticker may confirm a wire identity. Its descriptive text never
  // supplies the measured length. Match the entire ID, including zeroes.
  const stickers = new Set(labelColumns.flatMap(column =>
    normalizeCell(row[column]).match(/(?:^|\s)#[\w.-]+(?=\s|$)/g)?.map(s => s.trim()) ?? []));
  const ids = columns.map(c => normalizeCell(row[c.cableNoColumn])).filter(Boolean);
  const perLink = ids.length >= 3 && new Set(ids).size === ids.length
    && (ids.every(id => stickers.has(id)) || (separateTerminal && ids.length === columns.length));
  const selectedColumns = populatedOdfSegments.length >= 2 && !perLink
    ? expandedColumns.filter(segment => segment.isOdfSegment
      // Intermediate hops may be more than eight columns from the last ODF
      // heading. Retain their own paired IDs before the end-to-end fields.
      || (segment.cableNoColumn < typeColumn && segment.lengthColumn !== null
        && segment.lengthColumn < typeColumn))
    : expandedColumns;

  return selectedColumns.map(({ cableNoColumn, lengthColumn, expansionIndex }) => {
    const revised = lengthColumn !== null && isLengthRevision(headers, lengthColumn + 1)
      && normalizeCell(row[lengthColumn + 1]);
    return {
      cableNumber: normalizeCell(row[cableNoColumn]),
      lengthColumn: revised && lengthColumn !== null ? lengthColumn + 1 : lengthColumn,
      expansionIndex,
    };
  });
}

function formatDateTime(date: Date): string {
  const rounded = date.getMilliseconds() >= 500
    ? new Date(date.getTime() + (1000 - date.getMilliseconds()))
    : date;
  const day = rounded.getDate();
  const month = rounded.getMonth() + 1;
  const year = rounded.getFullYear();
  let hours = rounded.getHours();
  const minutes = rounded.getMinutes();
  const seconds = rounded.getSeconds();
  const ampm: 'AM' | 'PM' = hours >= 12 ? 'PM' : 'AM';
  hours %= 12;
  hours = hours || 12;

  return formatReportDateTime({
    day,
    month,
    year,
    hour: hours,
    minute: minutes,
    second: seconds,
    ampm,
  });
}

export type ReadDateTimeResult = {
  dateTime: string | null;
  rawDateTime?: string;
  timeIssue?: CableTimeIssue;
};

export function readDateTimeEntry(
  row: ExcelRow,
  dateTimeColumn: number,
  location?: string,
): ReadDateTimeResult {
  if (dateTimeColumn < 0) return { dateTime: null };

  const rawDateTime = row[dateTimeColumn];
  if (rawDateTime === null || rawDateTime === undefined || rawDateTime === '') {
    return { dateTime: null };
  }

  if (rawDateTime instanceof Date) {
    if (Number.isNaN(rawDateTime.getTime()) || rawDateTime.getFullYear() < 2000) {
      const rawText = String(rawDateTime);
      return {
        dateTime: rawText,
        rawDateTime: rawText,
        timeIssue: {
          code: 'TIME_INVALID',
          message: location
            ? `${location} Excel 日期值无效，请核对测试时间。`
            : 'Excel 日期值无效，请核对测试时间。',
          ...(location ? { location } : {}),
          rawValue: rawText,
        },
      };
    }
    return { dateTime: formatDateTime(rawDateTime) };
  }

  if (typeof rawDateTime === 'number') {
    const parsed = Number.isFinite(rawDateTime)
      ? XLSX.SSF.parse_date_code(rawDateTime)
      : null;
    if (parsed && parsed.y >= 2000) {
      return {
        dateTime: formatDateTime(new Date(
          parsed.y,
          parsed.m - 1,
          parsed.d,
          parsed.H,
          parsed.M,
          Math.floor(parsed.S),
        )),
      };
    }
    const rawText = String(rawDateTime);
    return {
      dateTime: rawText,
      rawDateTime: rawText,
      timeIssue: {
        code: 'TIME_INVALID',
        message: location
          ? `${location} 数值时间无法解析为有效日期时间，请核对。`
          : '数值时间无法解析为有效日期时间，请核对。',
        ...(location ? { location } : {}),
        rawValue: rawText,
      },
    };
  }

  const rawText = normalizeCell(rawDateTime);
  if (!rawText) return { dateTime: null };

  const classified = classifyImportedDateTime(rawText);
  if (classified.status === 'valid') {
    return {
      dateTime: classified.normalized,
      ...(classified.normalized !== rawText ? { rawDateTime: rawText } : {}),
    };
  }

  return {
    dateTime: rawText,
    rawDateTime: rawText,
    timeIssue: {
      code: classified.code,
      message: location ? `${location} ${classified.message}` : classified.message,
      ...(location ? { location } : {}),
      rawValue: rawText,
    },
  };
}

export function readDateTime(row: ExcelRow, dateTimeColumn: number): string | null {
  return readDateTimeEntry(row, dateTimeColumn).dateTime;
}

export function readFirstSourceLabel(row: ExcelRow, columns: number[]): string {
  for (const column of columns) {
    const value = normalizeCell(row[column]);
    if (value) return value;
  }

  return '';
}
