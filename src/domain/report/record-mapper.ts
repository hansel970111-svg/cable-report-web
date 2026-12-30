import {
  buildCableLabel,
  buildLimit,
  cableNumberFromCableLabel,
  isYellowCat5eType,
  type VerticalLabelFormat,
} from './cable-rules';
import {
  classifyImportedDateTime,
  isValidReportDateTime,
} from './date-time';
import { reportLength } from './length';
import type {
  CableImportRow,
  CableRecord,
  CableRecordTimeAnchor,
  CableRecordTimeSource,
  CableTimeIssue,
  CableType,
  FirstTimeMode,
} from './model';
import type { RandomSource } from './random-source';
import { generatedTimeAnchor, generateWorkingTimes } from './time-sequence';

export type RecordIdFactory = (row: CableImportRow, index: number) => string;

export type MapImportedRowsOptions = {
  cableType: CableType;
  verticalLabelFormat?: VerticalLabelFormat;
  startingDateTime: string;
  firstTimeMode?: FirstTimeMode;
  preserveLengths?: boolean;
  random: RandomSource;
  idFactory: RecordIdFactory;
};

export const defaultRecordIdFactory: RecordIdFactory = row =>
  `${row.source.sheetName}:${row.source.rowNumber}:${row.source.expansionIndex}`;

function normalizeCableNumber(cableNumber: string, cableType: CableType): string {
  if (cableType !== 'LC' || !cableNumber.includes('&')) {
    return cableNumber.replace(/^#/, '');
  }

  return cableNumber
    .split(/\s*&\s*/)
    .filter(Boolean)
    .map(segment => segment.replace(/^#/, ''))
    .join(' & ');
}

export function mapImportedRows(
  rows: readonly CableImportRow[],
  options: MapImportedRowsOptions,
): CableRecord[] {
  // Don't draw a random first timestamp for a row carrying its own time.
  const firstTimeMode = rows[0]?.dateTime?.trim() ? 'specified' : options.firstTimeMode;
  const generatedTimes = generateWorkingTimes(
    options.startingDateTime,
    rows.length,
    options.random,
    firstTimeMode,
  );

  return rows.map((row, index) => {
    const hasLengthIssue = row.lengthIssue !== undefined;
    const baseLength = row.length ?? 19;
    const length = hasLengthIssue
      ? 0
      : reportLength(baseLength, options.preserveLengths || row.lengthMode === 'exact'
        ? undefined : options.random);
    const highMargin = options.random.next() < 0.8;
    const nextMargin = Number(((highMargin ? 11 : 9) + options.random.next() * 2).toFixed(1));
    const cableLabel = buildCableLabel(row, options.cableType, options.verticalLabelFormat);
    const cableNumber = options.cableType === 'Cat 5e'
      || options.cableType === 'Cat 5e (Vertical Cabling)'
      ? cableNumberFromCableLabel(cableLabel, options.cableType)
      : normalizeCableNumber(row.cableNumber, options.cableType);

    const importedDateTime = row.dateTime?.trim() ?? '';
    const rawDateTime = row.rawDateTime?.trim() || undefined;
    let dateTime: string;
    let timeSource: CableRecordTimeSource;
    let timeAnchor: CableRecordTimeAnchor | undefined;
    let timeIssue: CableTimeIssue | undefined = row.timeIssue;

    if (importedDateTime.length > 0) {
      if (isValidReportDateTime(importedDateTime) && !timeIssue) {
        dateTime = importedDateTime;
        timeSource = 'imported';
      } else {
        const classified = classifyImportedDateTime(importedDateTime);
        if (classified.status === 'valid' && !timeIssue) {
          dateTime = classified.normalized;
          timeSource = 'imported';
        } else {
          dateTime = importedDateTime;
          timeSource = 'imported-invalid';
          timeIssue ??= classified.status === 'valid'
            ? undefined
            : {
                code: classified.code,
                message: classified.message,
                rawValue: rawDateTime ?? importedDateTime,
              };
        }
      }
    } else {
      dateTime = generatedTimes[index];
      timeSource = 'generated';
      timeAnchor = generatedTimeAnchor(index, firstTimeMode);
    }

    const isImportedInstrumentResult =
      row.resultSource === 'imported' && row.importedResult !== undefined;
    const result: 'PASS' | 'FAIL' = isImportedInstrumentResult
      ? row.importedResult!
      : options.cableType === 'Cat 5e' && isYellowCat5eType(row.cableTypeText)
        ? 'FAIL'
        : 'PASS';

    return {
      id: options.idFactory(row, index),
      cableLabel,
      cableNumber,
      limit: buildLimit(row, options.cableType),
      result,
      ...(isImportedInstrumentResult ? { resultSource: 'imported' as const } : {}),
      length,
      ...(row.lengthIssue ? { lengthIssue: row.lengthIssue } : {}),
      nextMargin: row.importedMargin ?? nextMargin,
      dateTime,
      ...(rawDateTime ? { rawDateTime } : {}),
      ...(timeIssue ? { timeIssue } : {}),
      timeSource,
      ...(timeAnchor ? { timeAnchor } : {}),
    };
  });
}
