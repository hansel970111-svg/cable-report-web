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
  readCableNo,
  readCableType,
  linkTypeColumn,
  readCableSegments,
  readDateTime,
  readFirstSourceLabel,
  displayIdentifiers,
  readSheetRows,
  normalizeCell,
  normalizeIdentifierPunctuation,
  type DetectedColumns,
} from '../column-detection';
import { ImportExcelError, toImportExcelApiFailure } from '../errors';
import { createCheck, isReferenceSheet, recordError, recordIssue } from '../integrity';
import { readLength } from '../cable-length';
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
  const repairableOdfFallback: CableImportRow[] = [];
  const skipped: ImportExcelError[] = [];
  const projections = new PrintProjections(context.workbook.SheetNames);
  let unnumbered: ImportExcelError | undefined;
  let detectedColumns: DetectedColumns | null = null;
  let blocking: ImportExcelError | undefined;

  for (const [index, sheetName] of context.workbook.SheetNames.entries()) {
    const check = context.integrity?.sheets[index] ?? createCheck(sheetName);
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
      const dateTime = readDateTime(row, columns.dateTimeCol);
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
      // intermediate block. Never backfill a missing side from that column.
      const direct = columns.directColumn >= 0 && normalizeCell(row[columns.directColumn])
        && row.slice(columns.lengthCols[0], columns.lengthCols[1] + 1)
          .every(value => !normalizeCell(value) || /^(?:直连|direct)$/i.test(normalizeCell(value)));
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
        let lengthIssue: CableLengthIssue | undefined;
        try {
          length = candidate.lengthColumn === undefined
            ? readLength(row, direct ? [columns.directColumn] : columns.lengthCols,
              direct ? 'firstNumeric' : columns.lengthMode, columns.headers, source)
            : readLength(row, candidate.lengthColumn === null ? [] : [candidate.lengthColumn],
              'firstNumeric', columns.headers, source);
        } catch (error) {
          // Keep the valid sibling of an incomplete ODF segment, with a visible location.
          if (!(error instanceof ImportExcelError)) throw error;
          const issue = toLengthIssue(error);
          if (!issue) {
            check.skipped++;
            recordError(check, error, source.rowNumber, candidate.expansionIndex);
            blocking ??= error;
            continue;
          }
          if (columns.cableNoMode === 'expandSegments') {
            check.skipped++;
            recordError(check, error, source.rowNumber, candidate.expansionIndex);
            if (skipped.length < 100) skipped.push(error);
            if (repairableOdfFallback.length < limits.maxRecords) {
              if (!detectedColumns) detectedColumns = columns.detectedColumns;
              repairableOdfFallback.push({
                cableNumber,
                cableTypeText,
                length: null,
                lengthIssue: issue,
                dateTime,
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
            continue;
          }
          // Non-ODF rows with missing/invalid/ambiguous length enter the preview as
          // repairable drafts (blocking report generation until fixed or deleted).
          lengthIssue = issue;
          check.needsRepair = (check.needsRepair ?? 0) + 1;
          recordError(check, error, source.rowNumber);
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
          ...(lengthIssue ? { lengthIssue } : {}),
          dateTime,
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
  if (!rows.length && repairableOdfFallback.length) {
    if (context.integrity?.sheets) {
      const checksBySheet = new Map(
        context.integrity.sheets.map(sheetCheck => [sheetCheck.sheetName, sheetCheck]),
      );
      for (const fallbackRow of repairableOdfFallback) {
        const sheetCheck = checksBySheet.get(fallbackRow.source.sheetName);
        if (!sheetCheck) continue;
        if (sheetCheck.skipped > 0) sheetCheck.skipped -= 1;
        sheetCheck.needsRepair = (sheetCheck.needsRepair ?? 0) + 1;
        sheetCheck.imported += 1;
      }
    }
    if (options.sortByCableNumber) repairableOdfFallback.sort(compareCableNumbers);
    return {
      rows: repairableOdfFallback,
      ...(skipped.length ? { lengthWarnings: skipped.map(error => toImportExcelApiFailure(error).message) } : {}),
      detectedColumns: detectedColumns || {
        cableType: '未知',
        cableNo: options.generatedCableNo ? '自动序号' : '未知',
        length: null,
        dateTime: null,
      },
    };
  }
  if (!rows.length && skipped.length) throw skipped[0];
  if (!rows.length && unnumbered) throw unnumbered;
  if (options.sortByCableNumber) rows.sort(compareCableNumbers);

  return {
    rows,
    ...(skipped.length ? { lengthWarnings: skipped.map(error => toImportExcelApiFailure(error).message) } : {}),
    detectedColumns: detectedColumns || {
      cableType: '未知',
      cableNo: options.generatedCableNo ? '自动序号' : '未知',
      length: null,
      dateTime: null,
    },
  };
}
