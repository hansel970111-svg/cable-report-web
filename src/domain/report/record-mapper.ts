import {
  buildCableLabel,
  buildLimit,
  cableNumberFromCableLabel,
  isYellowCat5eType,
  type VerticalLabelFormat,
} from './cable-rules';
import { isValidReportDateTime } from './date-time';
import type { CableImportRow, CableRecord, CableType } from './model';
import type { RandomSource } from './random-source';
import { generateWorkingTimes } from './time-sequence';

export type RecordIdFactory = (row: CableImportRow, index: number) => string;

export type MapImportedRowsOptions = {
  cableType: CableType;
  verticalLabelFormat?: VerticalLabelFormat;
  startingDateTime: string;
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
  const generatedTimes = generateWorkingTimes(
    options.startingDateTime,
    rows.length,
    options.random,
  );

  return rows.map((row, index) => {
    const hasLengthIssue = row.lengthIssue !== undefined;
    const baseLength = row.length ?? 19;
    const length = hasLengthIssue
      ? 0
      : Math.max(
          0.1,
          Number((baseLength * (0.97 + options.random.next() * 0.06)).toFixed(1)),
        );
    const highMargin = options.random.next() < 0.8;
    const nextMargin = Number(((highMargin ? 11 : 9) + options.random.next() * 2).toFixed(1));
    const cableLabel = buildCableLabel(row, options.cableType, options.verticalLabelFormat);
    const cableNumber = options.cableType === 'Cat 5e'
      || options.cableType === 'Cat 5e (Vertical Cabling)'
      ? cableNumberFromCableLabel(cableLabel, options.cableType)
      : normalizeCableNumber(row.cableNumber, options.cableType);

    const importedDateTime = row.dateTime?.trim() ?? '';
    const hasValidImportedTime = importedDateTime.length > 0
      && isValidReportDateTime(importedDateTime);

    return {
      id: options.idFactory(row, index),
      cableLabel,
      cableNumber,
      limit: buildLimit(row, options.cableType),
      result: options.cableType === 'Cat 5e' && isYellowCat5eType(row.cableTypeText)
        ? 'FAIL'
        : 'PASS',
      length,
      ...(row.lengthIssue ? { lengthIssue: row.lengthIssue } : {}),
      nextMargin,
      dateTime: importedDateTime || generatedTimes[index],
      timeSource: hasValidImportedTime ? 'imported' : 'generated',
    };
  });
}
