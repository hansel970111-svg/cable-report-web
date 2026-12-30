import type { CableType } from '@/domain/report/model';
import {
  IMPORT_LIMITS,
  type ExcelFileInput,
  type ImportExcelResult,
  type ImportLimits,
} from './contracts';
import { ImportExcelError } from './errors';
import { createCheck } from './integrity';
import { importReportTemplate } from './report-template';
import { cat5eOobStrategy } from './strategies/cat5e-oob';
import { lcStrategy } from './strategies/lc';
import { mpoStrategy } from './strategies/mpo';
import {
  type DetailedExcelImportStrategy,
  type ExcelImportStrategy,
} from './strategies/strategy';
import { verticalCablingStrategy } from './strategies/vertical-cabling';
import { readWorkbook } from './workbook-reader';

const detailedStrategies: Readonly<Record<CableType, DetailedExcelImportStrategy>> =
  Object.freeze({
    'Cat 5e': cat5eOobStrategy,
    'Cat 5e (Vertical Cabling)': verticalCablingStrategy,
    LC: lcStrategy,
    MPO: mpoStrategy,
  });

export const excelStrategies: Readonly<Record<CableType, ExcelImportStrategy>> =
  detailedStrategies;

export function importExcel(
  input: ExcelFileInput,
  cableType: CableType,
  limits: ImportLimits = IMPORT_LIMITS,
): ImportExcelResult {
  const workbook = readWorkbook(input, limits);
  if (input.includeIntegrity) {
    workbook.integrity = {
      sheets: workbook.sheetNames.map((name, index) => {
        const check = createCheck(name);
        const visibility = workbook.sheetVisibilities?.[index];
        if (visibility && visibility !== 'visible') check.visibility = visibility;
        return check;
      }),
    };
  }
  let extraction;
  try {
    const template = importReportTemplate(workbook, limits);
    if (template) return template;
    extraction = detailedStrategies[cableType].extractWithMetadata(workbook, limits);
    if (!extraction.rows.length) {
      throw new ImportExcelError(
        'NO_MATCHING_ROWS',
        `No matching rows were found for ${cableType}.`,
        false,
      );
    }
  } catch (error) {
    if (error instanceof ImportExcelError) error.integrity = workbook.integrity;
    throw error;
  }

  const matchedSheetNames = new Set(
    extraction.rows.map(row => row.source.sheetName),
  );
  const repairableLengthCount = extraction.rows.filter(
    row => row.lengthIssue !== undefined,
  ).length;
  const repairableTimeCount = extraction.rows.filter(
    row => row.timeIssue !== undefined,
  ).length;

  return {
    rows: extraction.rows,
    metadata: {
      ...(workbook.integrity ? { integrity: workbook.integrity } : {}),
      sheetNames: workbook.workbook.SheetNames.filter(sheetName => (
        matchedSheetNames.has(sheetName)
      )),
      detectedColumns: extraction.detectedColumns,
      ...(extraction.lengthWarnings ? { lengthWarnings: extraction.lengthWarnings } : {}),
      ...(repairableLengthCount > 0 ? { repairableLengthCount } : {}),
      ...(repairableTimeCount > 0 ? { repairableTimeCount } : {}),
      rule: extraction.rows[0].source.rule,
    },
  };
}

export { IMPORT_LIMITS, ImportExcelError };
export type {
  ExcelFileInput,
  ImportExcelResult,
  ImportLimits,
  ExcelImportStrategy,
};
