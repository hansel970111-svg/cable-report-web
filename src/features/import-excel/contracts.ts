import type * as XLSX from 'xlsx';

import type { CableImportRow, CableType, ImportRule } from '@/domain/report/model';

export const SINGLE_TEMPLATE_SHEET = 'CAREGE 布线';

export const IMPORT_LIMITS = {
  maxBytes: 25 * 1024 * 1024,
  maxRecords: 10_000,
  maxQtyPerRow: 5_000,
} as const;

export type SheetVisibility = 'visible' | 'hidden' | 'veryHidden';

export type ExcelFileInput = {
  includeIntegrity?: boolean;
  includeHiddenSheets?: boolean;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
};

export type ImportSheetCheck = {
  sheetName: string;
  visibility?: SheetVisibility;
  recognized: number;
  expanded: number;
  imported: number;
  unmatched: number;
  skipped: number;
  /** Rows imported into the preview draft with length errors awaiting repair. */
  needsRepair?: number;
  /** Verified projections of a record already accounted for elsewhere. */
  linked?: number;
  /** Optional ODF slots with neither a number nor a length. */
  inactive?: number;
  issues: { row: number | null; column?: string; segment?: number; reason: string }[];
  omitted: number;
};

export type ImportIntegrity = { sheets: ImportSheetCheck[] };

export type TemplateProject = {
  site: string;
  cableType: CableType;
  startingDateTime?: string;
};

export type ImportExcelResult = {
  rows: CableImportRow[];
  metadata: {
    templateProject?: TemplateProject;
    integrity?: ImportIntegrity;
    sheetNames: string[];
    lengthWarnings?: string[];
    repairableLengthCount?: number;
    repairableTimeCount?: number;
    detectedColumns: Readonly<Record<string, string | null>>;
    rule: ImportRule;
  };
};

export type ImportLimits = {
  maxBytes: number;
  maxRecords: number;
  maxQtyPerRow: number;
};

export type WorkbookContext = {
  integrity?: ImportIntegrity;
  includeHiddenSheets?: boolean;
  sheetVisibilities?: readonly SheetVisibility[];
  workbook: XLSX.WorkBook;
  fileName: string;
  sheetNames: readonly string[];
};
