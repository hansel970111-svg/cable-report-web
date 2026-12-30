import type { ImportIntegrity } from './contracts';

export type ImportExcelErrorCode =
  | 'INVALID_REPORT_TEMPLATE'
  | 'LENGTH_MISSING' | 'LENGTH_INVALID' | 'LENGTH_AMBIGUOUS'
  | 'UNSUPPORTED_EXCEL_FILE'
  | 'EXCEL_FILE_TOO_LARGE'
  | 'EXCEL_SHEET_TOO_LARGE'
  | 'EXCEL_PARSE_FAILED'
  | 'NO_MATCHING_ROWS'
  | 'ROW_EVIDENCE_CONFLICT'
  | 'ODF_SEGMENT_COLUMNS_INVALID'
  | 'QTY_LIMIT_EXCEEDED'
  | 'RECORD_LIMIT_EXCEEDED';

export type ImportExcelApiFailure = {
  integrity?: ImportIntegrity;
  status: 400 | 413;
  code: ImportExcelErrorCode;
  message: string;
  retryable: false;
  field?: string;
};

const PUBLIC_ERRORS: Readonly<Record<ImportExcelErrorCode, {
  status: 400 | 413;
  message: string;
  retryable: false;
  field?: string;
}>> = Object.freeze({
  INVALID_REPORT_TEMPLATE: {
    status: 400, message: '请检查报告模板。', retryable: false, field: 'file',
  },
  LENGTH_MISSING: { status: 400, message: '缺少长度，请填写有效长度。', retryable: false, field: 'length' },
  LENGTH_INVALID: { status: 400, message: '长度或单位无效，请填写不少于 0.05 m（按 0.1 m 精度显示）的正值。', retryable: false, field: 'length' },
  LENGTH_AMBIGUOUS: { status: 400, message: '长度数值、区间或单位有歧义，请核对后填写唯一的长度和单位。', retryable: false, field: 'length' },
  UNSUPPORTED_EXCEL_FILE: {
    status: 400,
    message: '仅支持有效的 .xls、.xlsx 或 .xlsm Excel 文件。',
    retryable: false,
    field: 'file',
  },
  EXCEL_FILE_TOO_LARGE: {
    status: 413,
    message: 'Excel 文件不能超过 25 MiB。',
    retryable: false,
    field: 'file',
  },
  EXCEL_SHEET_TOO_LARGE: {
    status: 413,
    message: 'Excel 工作表范围过大，请清理多余的空白行或列后重试。',
    retryable: false,
    field: 'file',
  },
  EXCEL_PARSE_FAILED: {
    status: 400,
    message: 'Excel 文件解析失败。',
    retryable: false,
    field: 'file',
  },
  ROW_EVIDENCE_CONFLICT: {
    status: 400,
    message: '线路或机柜依据不完整或有冲突，请按导入核对中的位置确认原始记录。',
    retryable: false, field: 'file',
  },
  NO_MATCHING_ROWS: {
    status: 400,
    message: '未找到与所选线缆类型匹配的记录。',
    retryable: false,
  },
  ODF_SEGMENT_COLUMNS_INVALID: {
    status: 400,
    message: '过 ODF 的工作表需要至少两列线号及各自对应的长度列。',
    retryable: false,
    field: 'file',
  },
  QTY_LIMIT_EXCEEDED: {
    status: 400,
    message: '单行 QTY 不能超过 5000。',
    retryable: false,
    field: 'QTY',
  },
  RECORD_LIMIT_EXCEEDED: {
    status: 400,
    message: '导入记录不能超过 10000 条。',
    retryable: false,
    field: 'records',
  },
});

export class ImportExcelError extends Error {
  integrity?: ImportIntegrity;

  constructor(
    readonly code: ImportExcelErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly field?: string,
    readonly location?: string,
    readonly rawValue?: string,
  ) {
    super(message);
    this.name = 'ImportExcelError';
  }
}

export function toImportExcelApiFailure(
  error: ImportExcelError,
): ImportExcelApiFailure {
  const definition = PUBLIC_ERRORS[error.code];
  return {
    status: definition.status,
    ...(error.integrity ? { integrity: error.integrity } : {}),
    code: error.code,
    message: error.location ? error.location + ' ' + definition.message : definition.message,
    retryable: definition.retryable,
    ...(definition.field ? { field: definition.field } : {}),
  };
}
