import * as XLSX from 'xlsx';

import type { CableImportRow, CableLengthIssue, CableLengthIssueCode } from '@/domain/report/model';
import {
  detectLengthDecimalSeparator,
  detectVerticalColumns,
  matchesRedCableType,
  normalizeCell,
  normalizeIdentifierPunctuation,
  parseStrictPositiveIntQty,
  readDateTimeEntry,
  displayIdentifiers,
  isVerticalCablingSheetName,
  readSheetRows,
  sheetVisibilityAt,
  type DetectedColumns,
  type ExcelRow,
  type VerticalColumnProfile,
} from '../column-detection';
import { createCheck, isReferenceSheet, recordError, recordIssue } from '../integrity';
import { readLengthEntry } from '../cable-length';
import { conflict } from '../link-evidence';
import { destinationPort, endpointIdentity, isRackStatus, RiserEvidence } from '../vertical-evidence';
import { ImportExcelError, toImportExcelApiFailure } from '../errors';
import { defineStrategy, recordLimitExceeded, type StrategyExtraction } from './strategy';

function isLengthIssueCode(code: string): code is CableLengthIssueCode {
  return code === 'LENGTH_MISSING' || code === 'LENGTH_INVALID' || code === 'LENGTH_AMBIGUOUS';
}

function toLengthIssue(error: ImportExcelError): CableLengthIssue | null {
  if (!isLengthIssueCode(error.code)) return null;
  return {
    code: error.code,
    message: toImportExcelApiFailure(error).message,
    ...(error.location ? { location: error.location } : {}),
    ...(error.rawValue ? { rawValue: error.rawValue } : {}),
  };
}

function normalizeVerticalRu(value: unknown): string {
  const text = normalizeCell(value);
  if (!text) return '';

  const match = text.match(/\d{1,2}/);
  return match ? match[0] : text;
}

function verticalRackRoomContainsRu(rackRoom: string, ru: string): boolean {
  if (!rackRoom || !ru) return false;

  const escapedRu = ru.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`[-_]${escapedRu}(?:$|[._\\s-])`).test(rackRoom);
}

function buildVerticalCableBase(row: ExcelRow, rackRoomColumn: number, ruColumn: number) {
  const rackRoom = normalizeCell(row[rackRoomColumn]);
  if (!rackRoom) return '';

  const ru = normalizeVerticalRu(row[ruColumn]);
  if (ru && !verticalRackRoomContainsRu(rackRoom, ru)) return `${rackRoom}-${ru}`;
  return rackRoom;
}

function buildVerticalCableBaseWithFallback(
  row: ExcelRow,
  rackRoomColumn: number,
  ruColumn: number,
): string {
  return buildVerticalCableBase(row, rackRoomColumn, ruColumn)
    || normalizeCell(row[0])
    || normalizeCell(row[4]);
}

function detectedVerticalColumns(profile: VerticalColumnProfile): DetectedColumns {
  const rackRoomColumn = profile.rackRoomCol >= 0 ? profile.rackRoomCol : 1;
  const ruColumn = profile.ruCol >= 0 ? profile.ruCol : 2;

  return {
    cableType: normalizeCell(profile.headers[profile.cableTypeCol]),
    cableNo: normalizeCell(profile.headers[rackRoomColumn]) || 'B列',
    ru: normalizeCell(profile.headers[ruColumn]) || 'C列',
    qty: profile.qtyCol >= 0 ? normalizeCell(profile.headers[profile.qtyCol]) : null,
    length: profile.lengthCols.length > 0
      ? profile.lengthCols.map(column => normalizeCell(profile.headers[column])).join(', ')
      : null,
    dateTime: profile.dateTimeCol >= 0
      ? normalizeCell(profile.headers[profile.dateTimeCol])
      : null,
  };
}

function emptyExtraction(): StrategyExtraction {
  return {
    rows: [],
    detectedColumns: {
      cableType: '未知', cableNo: '未知', ru: null, qty: null, length: null, dateTime: null,
    },
  };
}

export const verticalCablingStrategy = defineStrategy(
  'Cat 5e (Vertical Cabling)',
  (context, limits) => {
    const rows: CableImportRow[] = [];
    let detectedColumns: DetectedColumns | undefined;
    let blocking: ImportExcelError | undefined;
    const evidence = new RiserEvidence();
    let pendingRows = 0;
    for (const [index, sheetName] of context.workbook.SheetNames.entries()) {
      const check = context.integrity?.sheets[index] ?? createCheck(sheetName);
      const visibility = sheetVisibilityAt(context, index);
      if (visibility !== 'visible') {
        check.visibility = visibility;
        if (!context.includeHiddenSheets) {
          recordIssue(
            check,
            visibility === 'veryHidden'
              ? '深度隐藏工作表（默认不导入，如需纳入请勾选包含隐藏工作表）'
              : '隐藏工作表（默认不导入，如需纳入请勾选包含隐藏工作表）',
          );
          continue;
        }
        recordIssue(
          check,
          visibility === 'veryHidden'
            ? '已按选择纳入深度隐藏工作表'
            : '已按选择纳入隐藏工作表',
        );
      }
      if (!isVerticalCablingSheetName(sheetName) || isReferenceSheet(sheetName)) {
        recordIssue(check, '不在垂直布线工作表范围内');
        continue;
      }
      const worksheet = context.workbook.Sheets[sheetName];
      const { rows: sheetRows, firstRowNumber, firstColumn } = readSheetRows(worksheet);
      const columns = detectVerticalColumns(sheetRows);
      if (!columns) {
        recordIssue(check, sheetRows.length ? '未识别垂直布线表头' : '空工作表');
        continue;
      }
      const decimalSeparators = new Map<number, '.' | ',' | null>(
        columns.lengthCols.map(column => [
          column,
          detectLengthDecimalSeparator(sheetRows, columns.headerRowIndex + 1, column),
        ]),
      );
      for (let rowIndex = columns.headerRowIndex + 1; rowIndex < sheetRows.length; rowIndex++) {
        const row = sheetRows[rowIndex];
        const cableTypeText = normalizeCell(row[columns.cableTypeCol]);
        const rowNumber = firstRowNumber + rowIndex;
        if (!matchesRedCableType(cableTypeText)) {
          if (cableTypeText || normalizeCell(row[columns.rackRoomCol])) {
            check.unmatched++;
            recordIssue(check, cableTypeText ? '非红网线型' : '线型缺失', rowNumber,
              firstColumn + columns.cableTypeCol);
          }
          continue;
        }
        check.recognized++;

        let qty = 1;
        let hasExplicitPositiveIntQty = false;
        if (columns.qtyCol >= 0) {
          const parsedQty = parseStrictPositiveIntQty(row[columns.qtyCol]);
          if (parsedQty.kind === 'zero') {
            check.skipped++;
            recordIssue(check, '零数量占位已跳过（QTY=0）', rowNumber, firstColumn + columns.qtyCol);
            continue;
          }
          if (parsedQty.kind === 'empty') {
            const error = conflict(
              check,
              rowNumber,
              firstColumn + columns.qtyCol,
              '垂直布线存在数量（QTY）列但该行数量为空，无法确定展开条数，请核对原始记录',
            );
            blocking ??= error;
            continue;
          }
          if (parsedQty.kind === 'invalid') {
            const error = conflict(
              check,
              rowNumber,
              firstColumn + columns.qtyCol,
              '垂直布线数量（QTY）格式无效，仅支持明确的正整数或 0 占位，禁止截断或默认按 1 处理',
            );
            blocking ??= error;
            continue;
          }
          qty = parsedQty.qty;
          hasExplicitPositiveIntQty = true;
        }

        const aPosition = columns.headers.findIndex(v => /^A端?(位置|机柜)$/i.test(normalizeCell(v)));
        const rackRoomColumn = aPosition >= 0 ? aPosition : columns.rackRoomCol >= 0 ? columns.rackRoomCol : 1;
        const ruColumn = columns.ruCol >= 0 ? columns.ruCol : 2;
        let identifiers = displayIdentifiers(worksheet, row, rowNumber, firstColumn,
          [rackRoomColumn, ruColumn, 0, 4]);
        const original = normalizeCell(identifiers[rackRoomColumn]);
        const rack = original.replace(/\t+(?=[._-])|(?<=[._-])\t+/g, '');
        if (original !== rack) {
          identifiers = identifiers.slice();
          identifiers[rackRoomColumn] = rack;
          recordIssue(check, '机柜分隔符旁的制表符已清理，保留完整机柜标识', rowNumber,
            firstColumn + rackRoomColumn);
        }
        const rawCableBase = buildVerticalCableBaseWithFallback(identifiers, rackRoomColumn, ruColumn);
        const normalizedBase = normalizeIdentifierPunctuation(rawCableBase);
        const cableBase = normalizedBase.value;
        if (normalizedBase.changed) {
          recordIssue(check, '已将线号中的全角符号规范化为半角字符', rowNumber,
            firstColumn + rackRoomColumn);
        }
        const needsRack = isRackStatus(rack) || (!rack && aPosition >= 0);
        if (!needsRack && !cableBase) {
          check.skipped++;
          recordIssue(check, '缺少机柜或可用标识', rowNumber, firstColumn + rackRoomColumn);
          continue;
        }

        if (qty > limits.maxQtyPerRow) {
          recordIssue(check, '单行数量超过展开上限', rowNumber, firstColumn + columns.qtyCol);
          throw new ImportExcelError(
            'QTY_LIMIT_EXCEEDED',
            `QTY exceeds the ${limits.maxQtyPerRow}-record per-row limit.`,
            false,
            'QTY',
          );
        }
        check.expanded += qty;
        if (rows.length + qty > limits.maxRecords) {
          recordIssue(check, '累计数量超过报告上限', rowNumber);
          throw recordLimitExceeded(limits.maxRecords);
        }

        detectedColumns ??= detectedVerticalColumns(columns);
        let length: number | null = null;
        let lengthMode: CableImportRow['lengthMode'];
        let lengthIssue: CableLengthIssue | undefined;
        try {
          const reading = readLengthEntry(row, columns.lengthCols, 'firstNumeric', columns.headers,
            { sheetName, rowNumber, firstColumn, worksheet, decimalSeparators });
          length = reading.metres;
          lengthMode = reading.lengthMode;
        } catch (error) {
          if (!(error instanceof ImportExcelError)) throw error;
          const issue = toLengthIssue(error);
          if (!issue || needsRack) {
            blocking ??= error;
            check.skipped += qty;
            recordError(check, error, rowNumber);
            continue;
          }
          lengthIssue = issue;
          check.needsRepair = (check.needsRepair ?? 0) + qty;
          recordError(check, error, rowNumber);
        }
        if (length !== null) {
          const key = endpointIdentity(columns.headers, identifiers, normalizeCell(identifiers[ruColumn]),
            cableTypeText, length);
          if (needsRack) {
            if (++pendingRows > limits.maxRecords) throw recordLimitExceeded(limits.maxRecords);
            evidence.detail(qty === 1 ? key : '', {
              check, row:rowNumber, column:firstColumn + rackRoomColumn, port:destinationPort(columns.headers, identifiers),
            });
            continue;
          }
          if (rack && key && hasExplicitPositiveIntQty) {
            evidence.summary(key, { check, row:rowNumber, column:firstColumn + columns.qtyCol, rack, qty });
          }
        }
        const dateTimeLocation = columns.dateTimeCol >= 0
          ? `${sheetName}!${XLSX.utils.encode_cell({ r: rowNumber - 1, c: firstColumn + columns.dateTimeCol })}`
          : undefined;
        const dateTimeEntry = readDateTimeEntry(row, columns.dateTimeCol, dateTimeLocation);
        if (dateTimeEntry.timeIssue) {
          recordIssue(check, dateTimeEntry.timeIssue.message, rowNumber,
            firstColumn + columns.dateTimeCol);
        }
        check.imported += qty;
        for (let expansionIndex = 0; expansionIndex < qty; expansionIndex++) {
          rows.push({
            cableNumber: `${cableBase}-${expansionIndex + 1}`,
            cableTypeText,
            length,
            ...(lengthMode ? { lengthMode } : {}),
            ...(lengthIssue ? { lengthIssue } : {}),
            dateTime: dateTimeEntry.dateTime,
            ...(dateTimeEntry.rawDateTime ? { rawDateTime: dateTimeEntry.rawDateTime } : {}),
            ...(dateTimeEntry.timeIssue ? { timeIssue: dateTimeEntry.timeIssue } : {}),
            sourceLabel: null,
            bandwidth: null,
            source: {
              sheetName,
              rowNumber: firstRowNumber + rowIndex,
              expansionIndex,
              rule: 'vertical-cabling',
            },
          });
        }
      }
    }

    const mismatch = evidence.reconcile();
    if (blocking) throw blocking;
    if (mismatch) throw mismatch;
    return detectedColumns ? { rows, detectedColumns } : emptyExtraction();
  },
);
