import * as XLSX from 'xlsx';

import type {
  CableImportRow,
  CableLengthIssue,
  CableLengthIssueCode,
  CableType,
  ImportRule,
} from '@/domain/report/model';
import type { ImportLimits, WorkbookContext } from '../contracts';
import {
  detectLengthDecimalSeparator,
  detectSheetColumns,
  isCreationDate,
  parseStrictPositiveIntQty,
  readCableNo,
  readCableType,
  linkTypeColumn,
  readCableSegments,
  readDateTimeEntry,
  readFirstSourceLabel,
  displayIdentifiers,
  readSheetRows,
  normalizeCell,
  normalizeIdentifierPunctuation,
  sheetVisibilityAt,
  type DetectedColumns,
} from '../column-detection';
import { ImportExcelError, toImportExcelApiFailure } from '../errors';
import { createCheck, isReferenceSheet, recordError, recordIssue } from '../integrity';
import { parseEmbeddedCableTypeLength, readLength, readLengthEntry } from '../cable-length';
import { conflict, PrintProjections } from '../link-evidence';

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

export interface ExcelImportStrategy {
  readonly cableType: CableType;
  extract(workbook: WorkbookContext, limits: ImportLimits): CableImportRow[];
}

export type StrategyExtraction = {
  rows: CableImportRow[];
  detectedColumns: DetectedColumns;
  lengthWarnings?: string[];
};

export interface DetailedExcelImportStrategy extends ExcelImportStrategy {
  extractWithMetadata(
    workbook: WorkbookContext,
    limits: ImportLimits,
  ): StrategyExtraction;
}

type CollectMatchingRowsOptions = {
  rule: ImportRule;
  sheetFilter: (sheetName: string) => boolean;
  typeMatcher: (value: unknown, sheetName: string) => boolean;
  generatedCableNo?: (sequence: number) => string;
  bandwidth?: (cableTypeText: string, sourceLabel: string) => string | null;
  expandOdfSegments?: boolean | 'paired';
  sortByCableNumber?: boolean;
};

const cableNumberCollator = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
});

function compareCableNumbers(first: CableImportRow, second: CableImportRow): number {
  const firstNumber = first.cableNumber.trim().replace(/^#/, '');
  const secondNumber = second.cableNumber.trim().replace(/^#/, '');
  return cableNumberCollator.compare(firstNumber, secondNumber);
}

export function defineStrategy(
  cableType: CableType,
  extractWithMetadata: DetailedExcelImportStrategy['extractWithMetadata'],
): DetailedExcelImportStrategy {
  return {
    cableType,
    extract: (workbook, limits) => extractWithMetadata(workbook, limits).rows,
    extractWithMetadata,
  };
}

export function recordLimitExceeded(maxRecords: number): ImportExcelError {
  return new ImportExcelError(
    'RECORD_LIMIT_EXCEEDED',
    `Excel import exceeds the ${maxRecords}-record limit.`,
    false,
    'records',
  );
}

export function collectMatchingRows(
  context: WorkbookContext,
  limits: ImportLimits,
  options: CollectMatchingRowsOptions,
): StrategyExtraction {
  const rows: CableImportRow[] = [];
  const lengthWarningErrors: ImportExcelError[] = [];
  const projections = new PrintProjections(context.workbook.SheetNames);
  let unnumbered: ImportExcelError | undefined;
  let detectedColumns: DetectedColumns | null = null;
  let blocking: ImportExcelError | undefined;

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
    if (isReferenceSheet(sheetName) || !options.sheetFilter(sheetName)) {
      recordIssue(check, isReferenceSheet(sheetName) ? '内部源表或非线路汇总表' : '不在本线型的工作表范围内');
      continue;
    }

    const worksheet = context.workbook.Sheets[sheetName];
    const { rows: sheetRows, firstRowNumber, firstColumn } = readSheetRows(worksheet);
    if (!sheetRows.length) {
      recordIssue(check, '空工作表');
      continue;
    }

    const typeMatcher = (value: unknown) => options.typeMatcher(value, sheetName);
    let columns;
    try {
      columns = detectSheetColumns(sheetRows, sheetName, typeMatcher, {
        expandOdfSegments: options.expandOdfSegments,
      });
    } catch (error) {
      if (!(error instanceof ImportExcelError) || error.code !== 'ODF_SEGMENT_COLUMNS_INVALID') throw error;
      blocking ??= error;
      const base = detectSheetColumns(sheetRows, sheetName, typeMatcher);
      if (base) {
        for (let r = base.headerRowCount; r < sheetRows.length; r++) {
          const typeCol = linkTypeColumn(sheetRows[r], base.cableTypeCol, base.revisedTypeCol);
          if (!typeMatcher(readCableType(sheetRows[r], typeCol, base.connectorCols))) continue;
          check.recognized++;
          check.skipped++;
          recordIssue(check, 'ODF 线号与长度列不成对，需核对两端及分段', firstRowNumber + r,
            firstColumn + typeCol);
        }
      } else recordError(check, error, null);
      continue;
    }
    if (!columns) {
      recordIssue(check, '未识别有效的线缆类型与线号或长度表头');
      continue;
    }

    // Skip Excel PivotTable BOM summary sheets (e.g. 行标签 + 求和项:数量) with
    // no endpoint/device/cable-number columns so summary counts never enter.
    const hasPivotRowLabel = columns.headers.some(h => /^(?:行标签|row\s*labels?)$/i.test(normalizeCell(h)));
    const hasPivotAggregate = columns.headers.some(h => /^(?:求和项|计数项|sum\s+of|count\s+of)[:：\s]/i.test(normalizeCell(h)));
    const hasDeviceOrEndpointHeader = columns.headers.some(h => /设备|device|端口|port|位置|rack|机柜/i.test(normalizeCell(h)));
    if (hasPivotRowLabel && hasPivotAggregate && !hasDeviceOrEndpointHeader && columns.cableNoCols.length === 0) {
      recordIssue(check, '透视汇总表（非逐条线路明细），未导入');
      continue;
    }

    if (!columns.lengthCols.length && !columns.cableNoCols.length
      && /接口类型|interface\s*type/i.test(normalizeCell(columns.headers[columns.cableTypeCol]))) {
      // A request page can contain endpoints and temporary stickers without
      // any line-level measurement fields. Keep it visible as a reference.
      recordIssue(check, '仅有接口信息，无逐线线号及长度列，未作为线路导入');
      continue;
    }
    const created = columns.headers.findIndex(isCreationDate);
    if (created >= 0) {
      recordIssue(check, columns.dateTimeCol < 0
        ? '创建日期不是测试时间，预览将使用界面起始时间生成模拟时间'
        : '已区分创建日期与测试时间，按测试时间列校验', null, firstColumn + created);
    }
    const ends = [/^a端?设备(?:名称)?$/, /^[zb]端?设备(?:名称)?$/].map(pattern =>
      columns.headers.findIndex(h => pattern.test(normalizeCell(h).replace(/[\s_-]/g, '').toLowerCase())));
    const identity = projections.identity(columns.headers, sheetName);
    const autoLinks = new Set<string>();
    const mergedIds = new Map<string, number>();
    const shared = new Map<number, { start: number; end: number; length: number; type: string }>();
    const decimalSeparators = new Map<number, '.' | ',' | null>();
    const candidateLengthColumns = new Set<number>([
      ...columns.lengthCols,
      ...(columns.directColumn >= 0 ? [columns.directColumn] : []),
      ...columns.cableSegmentColumns.flatMap(segment => (
        segment.lengthColumn !== null ? [segment.lengthColumn, segment.lengthColumn + 1] : []
      )),
    ]);
    for (const lengthColumn of candidateLengthColumns) {
      decimalSeparators.set(
        lengthColumn,
        detectLengthDecimalSeparator(sheetRows, columns.headerRowCount, lengthColumn),
      );
    }
    if (options.expandOdfSegments === 'paired' && columns.cableNoMode === 'expandSegments') {
      for (const {s, e} of worksheet['!merges'] ?? []) {
        if (s.c === e.c && e.r > s.r && columns.cableNoCols.includes(s.c - firstColumn)) {
          mergedIds.set([s.r + 1, s.c].join('/'), e.r + 1);
        }
      }
    }
    for (let rowIndex = columns.headerRowCount; rowIndex < sheetRows.length; rowIndex++) {
      const row = sheetRows[rowIndex];
      const typeCol = linkTypeColumn(row, columns.cableTypeCol, columns.revisedTypeCol);
      const cableTypeText = readCableType(row, typeCol, columns.connectorCols);
      const source = {
        sheetName,
        rowNumber: firstRowNumber + rowIndex,
        firstColumn,
        worksheet,
        decimalSeparators,
      };
      if (!cableTypeText || !typeMatcher(cableTypeText)) {
        if (cableTypeText || columns.cableNoCols.some(c => normalizeCell(row[c]))) {
          check.unmatched++;
          recordIssue(check, cableTypeText ? '线型不匹配' : '线型缺失', source.rowNumber,
            firstColumn + typeCol);
        }
        continue;
      }
      check.recognized++;
      if (columns.qtyCol >= 0) {
        const parsedQty = parseStrictPositiveIntQty(row[columns.qtyCol]);
        if (parsedQty.kind === 'zero') {
          check.skipped++;
          recordIssue(check, '零数量占位已跳过（QTY=0）', source.rowNumber,
            firstColumn + columns.qtyCol);
          continue;
        }
        if (parsedQty.kind === 'invalid') {
          const error = conflict(check, source.rowNumber, firstColumn + columns.qtyCol,
            '数量（QTY）格式无效，仅支持明确的正整数或 0 占位，请核对原始记录');
          blocking ??= error;
          continue;
        }
      }
      if (columns.singlePatch) {
        recordIssue(check, '单端 ODF 明细，按已标明的线号及本段长度计一次',
          source.rowNumber, firstColumn + columns.cableNoCol);
      }
      if (columns.automaticEndpoints.length && columns.connectorCols.length
        && cableTypeText !== normalizeCell(row[typeCol])) {
        const points = columns.automaticEndpoints.map(c => normalizeCell(row[c]));
        const key = JSON.stringify(points);
        const missing = points.indexOf('');
        if (missing !== -1 || autoLinks.has(key)) {
          const error = conflict(check, source.rowNumber,
            firstColumn + columns.automaticEndpoints[Math.max(missing, 0)],
            '接口及介质已匹配，但端点缺失或重复，请核对后确认线号');
          blocking ??= error;
          continue;
        }
        autoLinks.add(key);
        recordIssue(check, '按接口及介质匹配，无独立线号列，沿用端点逐行自动序号',
          source.rowNumber, firstColumn + columns.connectorCols[0]);
      }
      const identifiers = displayIdentifiers(worksheet, row, source.rowNumber, firstColumn, columns.cableNoCols);
      const sourceLabel = readFirstSourceLabel(row, columns.sourceLabelCols);
      const dateTimeLocation = columns.dateTimeCol >= 0
        ? `${sheetName}!${XLSX.utils.encode_cell({ r: source.rowNumber - 1, c: firstColumn + columns.dateTimeCol })}`
        : undefined;
      const dateTimeEntry = readDateTimeEntry(row, columns.dateTimeCol, dateTimeLocation);
      if (dateTimeEntry.timeIssue) {
        recordIssue(check, dateTimeEntry.timeIssue.message, source.rowNumber,
          firstColumn + columns.dateTimeCol);
      }
      const dateTime = dateTimeEntry.dateTime;
      const bandwidth = options.bandwidth?.(cableTypeText, sourceLabel) ?? null;
      const hasCableNumberColumn = columns.cableNoCols.length > 0;
      const candidates = columns.cableNoMode === 'expandSegments'
        ? readCableSegments(identifiers, columns.cableSegmentColumns, columns.cableTypeCol,
          columns.sourceLabelCols, columns.separateTerminal, columns.headers)
        : [{
            cableNumber: hasCableNumberColumn
              ? readCableNo(identifiers, columns.cableNoCols)
              : options.generatedCableNo?.(rows.length + 1) || '',
            lengthColumn: undefined,
            expansionIndex: 0,
          }];

      // A route may be direct or cross-connected on the same worksheet.
      // Permit the dedicated line length only for a completely unused
      // intermediate block (including every ODF column). Never backfill a
      // missing side from that column.
      const isDirectMarkerOrBlank = (value: unknown) => {
        const text = normalizeCell(value);
        return !text || /^(?:直连|direct|同包间|直接连接)$/i.test(text);
      };
      const directBlockStart = columns.lengthCols.length >= 2
        ? Math.min(columns.lengthCols[0], columns.lengthCols[1])
        : -1;
      const directBlockEnd = columns.lengthCols.length >= 2
        ? Math.max(columns.lengthCols[0], columns.lengthCols[1])
        : -1;
      const direct = columns.directColumn >= 0 && normalizeCell(row[columns.directColumn])
        && directBlockStart >= 0
        && row.slice(directBlockStart, directBlockEnd + 1).every(isDirectMarkerOrBlank)
        && columns.odfHeaderCols.every(col => isDirectMarkerOrBlank(row[col]));
      // When a worksheet horizontally merges the entire intermediate ODF block
      // (including one of the two ODF length columns) with an explicit
      // direct-connect marker such as "直连", treat the non-merged length column
      // as the complete direct link length without adding the +50 m allowance.
      let directMergedLengthCol = -1;
      if (
        !direct
        && columns.cableNoMode !== 'expandSegments'
        && columns.lengthMode === 'sumFirstTwoPlus50'
        && columns.lengthCols.length >= 2
      ) {
        const [lenA, lenB] = columns.lengthCols[0] < columns.lengthCols[1]
          ? [columns.lengthCols[0], columns.lengthCols[1]]
          : [columns.lengthCols[1], columns.lengthCols[0]];
        const isInDirectHorizontalMerge = (col: number, excludeCol: number) => (
          (worksheet['!merges'] ?? []).some(merge => {
            const absRow = source.rowNumber - 1;
            const absCol = firstColumn + col;
            const absExclude = firstColumn + excludeCol;
            if (merge.e.c <= merge.s.c) return false;
            if (absRow < merge.s.r || absRow > merge.e.r) return false;
            if (absCol < merge.s.c || absCol > merge.e.c) return false;
            if (absExclude >= merge.s.c && absExclude <= merge.e.c) return false;
            const topLeftCell = worksheet[XLSX.utils.encode_cell(merge.s)];
            const bannerText = normalizeCell(topLeftCell?.v ?? topLeftCell?.w);
            return /^(?:直连|direct|同包间|直接连接)$/i.test(bannerText);
          })
        );
        if (normalizeCell(row[lenA]) && !normalizeCell(row[lenB]) && isInDirectHorizontalMerge(lenB, lenA)) {
          directMergedLengthCol = lenA;
        } else if (normalizeCell(row[lenB]) && !normalizeCell(row[lenA]) && isInDirectHorizontalMerge(lenA, lenB)) {
          directMergedLengthCol = lenB;
        }
      }
      const directMergedOdf = directMergedLengthCol >= 0;
      // In an MPO template a single direct cable following unused ODF
      // columns is still the original, unexpanded row (index zero).
      // A populated ODF endpoint or orphan measurement keeps slot indexing.
      const directMpo = options.expandOdfSegments === 'paired' && candidates.length > 1
        && candidates.filter(c => c.cableNumber).length === 1
        && candidates.every(c => c.cableNumber || (c.lengthColumn != null && !normalizeCell(row[c.lengthColumn])))
        && columns.headers.every((h, i) => !/odf/i.test(normalizeCell(h)) || !normalizeCell(row[i]));
      for (const candidate of candidates) {
        const idColumn = columns.cableSegmentColumns[candidate.expansionIndex]?.cableNoColumn
          ?? columns.cableNoCol;
        if (!candidate.cableNumber) {
          // A fan-out may use a vertically merged ID for the common lead.
          // Reconcile only an already imported anchor in this exact column.
          const lead = shared.get(idColumn);
          const lengthColumn = candidate.lengthColumn;
          if (lead && source.rowNumber <= lead.end && lengthColumn != null
            && candidates.some(other => other.cableNumber)) {
            if (normalizeCell(row[lengthColumn])) {
              try {
                const reading = readLength(row, [lengthColumn], 'firstNumeric', columns.headers, source);
                if (lead.type !== cableTypeText || lead.length !== reading) {
                  const error = conflict(check, source.rowNumber, firstColumn + lengthColumn,
                    '合并线号对应的线型或分段长度冲突，请人工核对', candidate.expansionIndex);
                  blocking ??= error;
                  continue;
                }
              } catch (error) {
                if (!(error instanceof ImportExcelError)) throw error;
                check.skipped++;
                recordError(check, error, source.rowNumber, candidate.expansionIndex);
                blocking ??= error;
                continue;
              }
            } else if (lead.type !== cableTypeText) {
              const error = conflict(check, source.rowNumber, firstColumn + typeCol,
                '合并线号对应的线型冲突，请人工核对', candidate.expansionIndex);
              blocking ??= error;
              continue;
            }
            check.linked = (check.linked ?? 0) + 1;
            recordIssue(check, '共用第 ' + lead.start + ' 行合并线号，不重复计数', source.rowNumber,
              firstColumn + idColumn, candidate.expansionIndex);
            continue;
          }
          // A sparse multi-hop row can have physically unused slots. A lone
          // measurement or a lone ID is still an error, never a spare slot.
          if (candidate.lengthColumn != null && !normalizeCell(row[candidate.lengthColumn])
            && candidates.some(other => other.cableNumber)) {
            check.inactive = (check.inactive ?? 0) + 1;
            continue;
          }
          const labelColumn = idColumn;
          // Distinguish an empty template from a real link requiring a
          // number. If another row can be imported, keep the visible warning.
          if (!unnumbered && labelColumn >= 0 && !candidates.some(c => c.cableNumber)
            && (ends.every(c => c >= 0 && normalizeCell(row[c]))
              || columns.lengthCols.some(c => normalizeCell(row[c])))) {
            unnumbered = conflict(check, source.rowNumber, firstColumn + labelColumn,
              '显式线号为空，未自动补号，请核实线路及对应长度', candidate.expansionIndex);
          } else {
            check.skipped++;
            recordIssue(check, '显式线号为空，未自动补号', source.rowNumber,
              firstColumn + labelColumn, candidate.expansionIndex);
          }
          continue;
        }
        check.expanded++;
        const normalizedNumber = normalizeIdentifierPunctuation(candidate.cableNumber);
        const cableNumber = normalizedNumber.value;
        if (normalizedNumber.changed) {
          recordIssue(
            check,
            '已将线号中的全角符号规范化为半角字符',
            source.rowNumber,
            idColumn >= 0 ? firstColumn + idColumn : undefined,
            columns.cableNoMode === 'expandSegments' ? candidate.expansionIndex : undefined,
          );
        }
        let length: number | null = null;
        let lengthMode: CableImportRow['lengthMode'];
        let lengthIssue: CableLengthIssue | undefined;
        let usedEmbeddedTypeLength = false;
        try {
          if (candidate.lengthColumn === undefined && columns.lengthCols.length === 0) {
            const embeddedLength = parseEmbeddedCableTypeLength(cableTypeText);
            if (embeddedLength !== null) {
              length = embeddedLength;
              usedEmbeddedTypeLength = true;
            } else {
              length = readLength(row, [], columns.lengthMode, columns.headers, source);
            }
          } else {
            const reading = candidate.lengthColumn === undefined
              ? readLengthEntry(
                row,
                direct
                  ? [columns.directColumn]
                  : directMergedOdf
                    ? [directMergedLengthCol]
                    : columns.lengthCols,
                direct || directMergedOdf ? 'firstNumeric' : columns.lengthMode,
                columns.headers,
                source,
              )
              : readLengthEntry(row, candidate.lengthColumn === null ? [] : [candidate.lengthColumn],
                'firstNumeric', columns.headers, source);
            length = reading.metres;
            lengthMode = reading.lengthMode;
          }
        } catch (error) {
          if (!(error instanceof ImportExcelError)) throw error;
          const issue = toLengthIssue(error);
          if (!issue) {
            check.skipped++;
            recordError(check, error, source.rowNumber, candidate.expansionIndex);
            blocking ??= error;
            continue;
          }
          // Retain both ODF and non-ODF rows with missing/invalid/ambiguous length as
          // repairable preview drafts (blocking PDF export until fixed or deleted).
          lengthIssue = issue;
          check.needsRepair = (check.needsRepair ?? 0) + 1;
          const segmentIndex = columns.cableNoMode === 'expandSegments'
            ? candidate.expansionIndex
            : undefined;
          recordError(check, error, source.rowNumber, segmentIndex);
          if (columns.cableNoMode === 'expandSegments' && lengthWarningErrors.length < 100) {
            lengthWarningErrors.push(error);
          }
        }
        if (directMergedOdf && length !== null) {
          recordIssue(check, '同表直连行（中间 ODF 区域合并标明直连），按首段直连长度计一次',
            source.rowNumber, firstColumn + directMergedLengthCol);
        }
        if (usedEmbeddedTypeLength) {
          recordIssue(check, '工作表无独立长度列，已从线缆类型规格后缀提取明确长度',
            source.rowNumber, firstColumn + typeCol);
        }

        if (candidate.lengthColumn != null
          && candidate.lengthColumn !== columns.cableSegmentColumns[candidate.expansionIndex]?.lengthColumn) {
          recordIssue(check, '采用本段明确填写的新线长，原线长未重复计入', source.rowNumber,
            firstColumn + candidate.lengthColumn, candidate.expansionIndex);
        }
        if (length !== null) {
          const projection = idColumn >= 0 && projections.match(identity, row, cableTypeText,
            cableNumber, length, check, source.rowNumber, firstColumn + idColumn);
          if (projection) {
            if (projection instanceof ImportExcelError) blocking ??= projection;
            continue;
          }
        }
        if (!detectedColumns) detectedColumns = columns.detectedColumns;
        if (rows.length >= limits.maxRecords) {
          const error = recordLimitExceeded(limits.maxRecords);
          recordError(check, error, source.rowNumber, candidate.expansionIndex);
          throw error;
        }
        const end = mergedIds.get([source.rowNumber, firstColumn + idColumn].join('/'));
        if (end && length !== null) {
          shared.set(idColumn, { start: source.rowNumber, end, length, type: cableTypeText });
        }
        check.imported++;
        rows.push({
          cableNumber,
          cableTypeText,
          length,
          ...(lengthMode ? { lengthMode } : {}),
          ...(lengthIssue ? { lengthIssue } : {}),
          dateTime,
          ...(dateTimeEntry.rawDateTime ? { rawDateTime: dateTimeEntry.rawDateTime } : {}),
          ...(dateTimeEntry.timeIssue ? { timeIssue: dateTimeEntry.timeIssue } : {}),
          sourceLabel: sourceLabel || null,
          bandwidth,
          source: {
            sheetName,
            rowNumber: firstRowNumber + rowIndex,
            expansionIndex: directMpo ? 0 : candidate.expansionIndex,
            rule: options.rule,
          },
        });
      }
    }
  }

  if (blocking) throw blocking;
  if (!rows.length && unnumbered) throw unnumbered;
  if (options.sortByCableNumber) rows.sort(compareCableNumbers);

  return {
    rows,
    ...(lengthWarningErrors.length
      ? { lengthWarnings: lengthWarningErrors.map(error => toImportExcelApiFailure(error).message) }
      : {}),
    detectedColumns: detectedColumns || {
      cableType: '未知',
      cableNo: options.generatedCableNo ? '自动序号' : '未知',
      length: null,
      dateTime: null,
    },
  };
}
