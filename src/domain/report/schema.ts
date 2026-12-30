import { z } from 'zod';
import { isValidReportDateTime } from './date-time';
import type { ApiError, CableRecord, CableType, ReportDraft } from './model';
import { isValidSite, normalizeSite } from './site';

// These bounds are the empirically verified safe widths of the fixed PDF
// template fields. Limit is additionally constrained by cable type below.
export const REPORT_FIELD_LIMITS = Object.freeze({
  cableLabel: 65,
  cableNumber: 65,
  site: 32,
  limit: 20,
  length: 99_999.9,
  nextMargin: 99.9,
});

const CABLE_IDENTIFIER_PATTERN = /^[A-Za-z0-9 #_/&().+:,\[\]@-]+$/;
const HAS_ALPHANUMERIC_PATTERN = /[A-Za-z0-9]/;
const CABLE_IDENTIFIER_MESSAGE =
  'Cable Label 仅支持英文字母、数字、空格以及 # - _ / & ( ) . + : , [ ] @。';

// The wide PDF layout reserves 202 pt at 5.5 pt minimum. These are the actual
// Carlito-Regular advance widths in thousandths of an em (fonts/Carlito-Regular.ttf,
// aligned with pdf_engine/layout.py). Keep validation deterministic on server,
// browser and desktop.
const LABEL_ADVANCES = new Map(
  ([
    [' ', 226.1], ['il', 229.5], ['j', 239.3], [',', 249.5],
    ['I', 252.0], ['.', 252.4], [':', 267.6], ['()', 303.2],
    ['f', 305.2], ['-', 306.2], ['[]', 306.6], ['J', 318.8],
    ['t', 335.0], ['r', 348.6], ['/', 386.2], ['s', 391.1],
    ['z', 395.0], ['L', 420.4], ['c', 422.9], ['x', 433.1],
    ['v', 451.7], ['y', 452.6], ['k', 454.6], ['FS', 459.5],
    ['Z', 468.3], ['g', 470.7], ['a', 479.0], ['TY', 487.3],
    ['E', 488.3], ['e', 497.6], ['#_+', 498.0], ['0123456789', 506.8],
    ['P', 516.6], ['X', 519.0], ['K', 519.5], ['bdhnpqu', 525.4],
    ['o', 527.3], ['C', 533.2], ['R', 543.0], ['B', 543.9],
    ['V', 567.4], ['A', 578.6], ['D', 615.2], ['H', 623.0],
    ['G', 630.9], ['U', 641.6], ['N', 645.5], ['O', 662.1],
    ['Q', 672.9], ['&', 682.1], ['w', 714.8], ['m', 798.8],
    ['M', 855.0], ['W', 889.6], ['@', 894.0],
  ] as const).flatMap(([characters, width]) =>
    [...characters].map(char => [char, width] as const)),
);

const LABEL_ADVANCES_ASCII = new Float64Array(128);
for (const [char, width] of LABEL_ADVANCES) {
  const code = char.charCodeAt(0);
  if (code < 128) LABEL_ADVANCES_ASCII[code] = width;
}

// Bitmask flags for ASCII identifier validation:
// bit 1 = allowed in CABLE_IDENTIFIER_PATTERN, bit 2 = ASCII alphanumeric.
const IDENTIFIER_CHAR_FLAGS = new Uint8Array(128);
for (let code = 48; code <= 57; code++) IDENTIFIER_CHAR_FLAGS[code] = 3; // 0-9
for (let code = 65; code <= 90; code++) IDENTIFIER_CHAR_FLAGS[code] = 3; // A-Z
for (let code = 97; code <= 122; code++) IDENTIFIER_CHAR_FLAGS[code] = 3; // a-z
for (const char of ' #_/&().+:,[]@-') {
  IDENTIFIER_CHAR_FLAGS[char.charCodeAt(0)] = 1;
}

const CARLITO_HASH_ADVANCE = 498.0;

export function fitsLabelColumn(value: string): boolean {
  // LC automatically prepends #. Reserve it here so isolated editor validation
  // has the same guarantee as a complete draft, even without the cable type.
  let advance = value.charCodeAt(0) === 35 ? 0 : CARLITO_HASH_ADVANCE;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 128) advance += LABEL_ADVANCES_ASCII[code];
    if (advance * 5.5 > 202_000) return false;
  }
  return true;
}

export const CableLabelSchema = z.string()
  .trim()
  .min(1, 'Cable Label 不能为空。')
  .max(REPORT_FIELD_LIMITS.cableLabel, `Cable Label 不能超过 ${REPORT_FIELD_LIMITS.cableLabel} 个字符。`)
  .regex(CABLE_IDENTIFIER_PATTERN, CABLE_IDENTIFIER_MESSAGE)
  .refine(
    value => HAS_ALPHANUMERIC_PATTERN.test(value),
    'Cable Label 至少要包含一个英文字母或数字。',
  )
  .refine(fitsLabelColumn, 'Cable Label 过宽，无法以至少 5.5 磅字号完整排入 PDF，请缩短标签。');

export const CableNumberSchema = z.string()
  .trim()
  .min(1, 'Cable Number 不能为空。')
  .max(REPORT_FIELD_LIMITS.cableNumber, `Cable Number 不能超过 ${REPORT_FIELD_LIMITS.cableNumber} 个字符。`)
  .regex(
    CABLE_IDENTIFIER_PATTERN,
    'Cable Number 仅支持英文字母、数字、空格以及 # - _ / & ( ) . + : , [ ] @。',
  )
  .refine(
    value => HAS_ALPHANUMERIC_PATTERN.test(value),
    'Cable Number 至少要包含一个英文字母或数字。',
  );

export const ReportSiteSchema = z.string()
  .transform(normalizeSite)
  .pipe(z.string()
    .min(1, '项目号 (Site) 不能为空。')
    .max(REPORT_FIELD_LIMITS.site, `项目号 (Site) 不能超过 ${REPORT_FIELD_LIMITS.site} 个字符。`)
    .refine(isValidSite, '项目号 (Site) 仅支持英文字母、数字、空格及 : - _ . /。'));

const ReportLimitSchema = z.string()
  .trim()
  .min(1, '测试标准 (Limit) 不能为空。')
  .max(REPORT_FIELD_LIMITS.limit, `测试标准 (Limit) 不能超过 ${REPORT_FIELD_LIMITS.limit} 个字符。`)
  .regex(
    CABLE_IDENTIFIER_PATTERN,
    '测试标准 (Limit) 仅支持英文字母、数字、空格以及 # - _ / & ( ) . + : , [ ] @。',
  )
  .refine(
    value => HAS_ALPHANUMERIC_PATTERN.test(value),
    '测试标准 (Limit) 至少要包含一个英文字母或数字。',
  );

const MPO_LIMIT_PATTERN = /^\d{1,4}GBASE-SR10$/;

export const CableTypeSchema: z.ZodType<CableType> = z.enum([
  'Cat 5e', 'Cat 5e (Vertical Cabling)', 'LC', 'MPO',
]);

const CableLengthIssueSchema = z.object({
  code: z.enum(['LENGTH_MISSING', 'LENGTH_INVALID', 'LENGTH_AMBIGUOUS']),
  message: z.string().min(1),
  location: z.string().optional(),
  rawValue: z.string().optional(),
});

const CableTimeIssueSchema = z.object({
  code: z.enum(['TIME_INVALID', 'TIME_AMBIGUOUS']),
  message: z.string().min(1),
  location: z.string().optional(),
  rawValue: z.string().optional(),
});

export const CableRecordSchema: z.ZodType<CableRecord> = z.object({
  id: z.string().min(1).max(200),
  cableLabel: CableLabelSchema,
  cableNumber: CableNumberSchema,
  limit: ReportLimitSchema,
  result: z.enum(['PASS', 'FAIL']),
  resultSource: z.enum(['simulated', 'imported']).optional(),
  length: z.number().finite()
    .min(0, '线缆长度不能小于 0 m。')
    .max(REPORT_FIELD_LIMITS.length, `线缆长度不能超过 ${REPORT_FIELD_LIMITS.length} m。`),
  lengthIssue: CableLengthIssueSchema.optional(),
  nextMargin: z.number().finite()
    .min(-REPORT_FIELD_LIMITS.nextMargin, `测试余量不能小于 -${REPORT_FIELD_LIMITS.nextMargin} dB。`)
    .max(REPORT_FIELD_LIMITS.nextMargin, `测试余量不能超过 ${REPORT_FIELD_LIMITS.nextMargin} dB。`),
  dateTime: z.string().refine(isValidReportDateTime, '测试时间格式无效。'),
  rawDateTime: z.string().optional(),
  timeIssue: CableTimeIssueSchema.optional(),
  timeSource: z.enum(['imported', 'imported-invalid', 'generated']).optional(),
  timeAnchor: z.enum(['random-start', 'specified-start', 'scheduled']).optional(),
});

export const ReportDraftSchema: z.ZodType<ReportDraft> = z.object({
  revision: z.number().int().nonnegative(), cableType: CableTypeSchema,
  site: ReportSiteSchema,
  records: z.array(CableRecordSchema).max(10_000, '报告记录不能超过 10000 条。'),
}).superRefine((draft, context) => {
  draft.records.forEach((record, index) => {
    if (record.lengthIssue) {
      context.addIssue({
        code: 'custom',
        path: ['records', index, 'length'],
        message: record.lengthIssue.message,
      });
    } else if (record.result === 'PASS' && Number(record.length.toFixed(1)) === 0) {
      context.addIssue({
        code: 'custom',
        path: ['records', index, 'length'],
        message: '合格记录的线缆长度不能显示为 0 m。',
      });
    }
    if (record.timeIssue || record.timeSource === 'imported-invalid') {
      context.addIssue({
        code: 'custom',
        path: ['records', index, 'dateTime'],
        message: record.timeIssue?.message ?? '测试时间格式无效或存在歧义，请修正。',
      });
    }
    let message: string | null = null;
    if (draft.cableType === 'Cat 5e'
        || draft.cableType === 'Cat 5e (Vertical Cabling)') {
      if (record.limit !== 'TIA - Cat 5e Channel') {
        message = 'Cat 5e 测试标准必须为 TIA - Cat 5e Channel。';
      }
    } else if (draft.cableType === 'LC') {
      if (record.limit !== 'Link Validation') {
        message = 'LC 测试标准必须为 Link Validation。';
      }
    } else if (!MPO_LIMIT_PATTERN.test(record.limit)) {
      message = 'MPO 测试标准必须为 1–4 位数字加 GBASE-SR10。';
    }

    if (message !== null) {
      context.addIssue({
        code: 'custom',
        path: ['records', index, 'limit'],
        message,
      });
    }
  });
});

const VALID_CABLE_TYPES = new Set<string>([
  'Cat 5e',
  'Cat 5e (Vertical Cabling)',
  'LC',
  'MPO',
]);

const VALID_LENGTH_ISSUE_CODES = new Set<string>([
  'LENGTH_MISSING',
  'LENGTH_INVALID',
  'LENGTH_AMBIGUOUS',
]);

const VALID_TIME_ISSUE_CODES = new Set<string>([
  'TIME_INVALID',
  'TIME_AMBIGUOUS',
]);

const VALID_TIME_SOURCES = new Set<string>([
  'imported',
  'imported-invalid',
  'generated',
]);

const VALID_TIME_ANCHORS = new Set<string>([
  'random-start',
  'specified-start',
  'scheduled',
]);

const VALID_RESULT_SOURCES = new Set<string>([
  'simulated',
  'imported',
]);

export function fastCableLabelValidationMessage(value: string): string | null {
  const trimmed = value.trim();
  const length = trimmed.length;
  if (length === 0) return 'Cable Label 不能为空。';
  if (length > REPORT_FIELD_LIMITS.cableLabel) {
    return `Cable Label 不能超过 ${REPORT_FIELD_LIMITS.cableLabel} 个字符。`;
  }
  let hasAlnum = false;
  let advance = trimmed.charCodeAt(0) === 35 ? 0 : CARLITO_HASH_ADVANCE;
  let fits = true;
  for (let index = 0; index < length; index++) {
    const code = trimmed.charCodeAt(index);
    if (code >= 128) return CABLE_IDENTIFIER_MESSAGE;
    const flags = IDENTIFIER_CHAR_FLAGS[code];
    if (flags === 0) return CABLE_IDENTIFIER_MESSAGE;
    if ((flags & 2) !== 0) hasAlnum = true;
    if (fits) {
      advance += LABEL_ADVANCES_ASCII[code];
      if (advance * 5.5 > 202_000) fits = false;
    }
  }
  if (!hasAlnum) {
    return 'Cable Label 至少要包含一个英文字母或数字。';
  }
  if (!fits) {
    return 'Cable Label 过宽，无法以至少 5.5 磅字号完整排入 PDF，请缩短标签。';
  }
  return null;
}

function fastCableNumberValidationMessage(value: string): string | null {
  const trimmed = value.trim();
  const length = trimmed.length;
  if (length === 0) return 'Cable Number 不能为空。';
  if (length > REPORT_FIELD_LIMITS.cableNumber) {
    return `Cable Number 不能超过 ${REPORT_FIELD_LIMITS.cableNumber} 个字符。`;
  }
  let hasAlnum = false;
  for (let index = 0; index < length; index++) {
    const code = trimmed.charCodeAt(index);
    if (code >= 128) {
      return 'Cable Number 仅支持英文字母、数字、空格以及 # - _ / & ( ) . + : , [ ] @。';
    }
    const flags = IDENTIFIER_CHAR_FLAGS[code];
    if (flags === 0) {
      return 'Cable Number 仅支持英文字母、数字、空格以及 # - _ / & ( ) . + : , [ ] @。';
    }
    if ((flags & 2) !== 0) hasAlnum = true;
  }
  if (!hasAlnum) {
    return 'Cable Number 至少要包含一个英文字母或数字。';
  }
  return null;
}

function fastLimitValidationMessage(
  value: string,
  cableType?: CableType,
): string | null {
  // Fast path for the canonical template limits without trimming or RegExp work.
  if (cableType === 'Cat 5e' || cableType === 'Cat 5e (Vertical Cabling)') {
    if (value === 'TIA - Cat 5e Channel') return null;
  } else if (cableType === 'LC') {
    if (value === 'Link Validation') return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return '测试标准 (Limit) 不能为空。';
  if (trimmed.length > REPORT_FIELD_LIMITS.limit) {
    return `测试标准 (Limit) 不能超过 ${REPORT_FIELD_LIMITS.limit} 个字符。`;
  }
  if (!CABLE_IDENTIFIER_PATTERN.test(trimmed)) {
    return '测试标准 (Limit) 仅支持英文字母、数字、空格以及 # - _ / & ( ) . + : , [ ] @。';
  }
  if (!HAS_ALPHANUMERIC_PATTERN.test(trimmed)) {
    return '测试标准 (Limit) 至少要包含一个英文字母或数字。';
  }
  if (cableType === 'Cat 5e' || cableType === 'Cat 5e (Vertical Cabling)') {
    if (trimmed !== 'TIA - Cat 5e Channel') {
      return 'Cat 5e 测试标准必须为 TIA - Cat 5e Channel。';
    }
  } else if (cableType === 'LC') {
    if (trimmed !== 'Link Validation') {
      return 'LC 测试标准必须为 Link Validation。';
    }
  } else if (cableType === 'MPO' && !MPO_LIMIT_PATTERN.test(trimmed)) {
    return 'MPO 测试标准必须为 1–4 位数字加 GBASE-SR10。';
  }
  return null;
}

export function cableLabelValidationMessage(value: string): string | null {
  return fastCableLabelValidationMessage(value);
}

export function recordLengthValidationMessage(
  record: Pick<CableRecord, 'length' | 'lengthIssue' | 'result'>,
): string | null {
  if (record.lengthIssue) return record.lengthIssue.message;
  if (!Number.isFinite(record.length) || record.length < 0) {
    return '线缆长度不能小于 0 m。';
  }
  if (record.length > REPORT_FIELD_LIMITS.length) {
    return `线缆长度不能超过 ${REPORT_FIELD_LIMITS.length} m。`;
  }
  if (record.result === 'PASS' && Number(record.length.toFixed(1)) === 0) {
    return '合格记录的线缆长度不能显示为 0 m。';
  }
  return null;
}

export function recordTimeValidationMessage(
  record: Pick<CableRecord, 'dateTime' | 'timeIssue' | 'timeSource'>,
): string | null {
  if (record.timeIssue) return record.timeIssue.message;
  if (record.timeSource === 'imported-invalid') {
    return '测试时间格式无效或存在歧义，请修正。';
  }
  if (!isValidReportDateTime(record.dateTime)) return '测试时间格式无效。';
  return null;
}

export function recordNonLengthValidationMessage(
  record: CableRecord,
  cableType?: CableType,
): string | null {
  const labelError = fastCableLabelValidationMessage(record.cableLabel);
  if (labelError !== null) return labelError;
  const timeError = recordTimeValidationMessage(record);
  if (timeError !== null) return timeError;
  return fastLimitValidationMessage(record.limit, cableType);
}

export function recordValidationMessage(
  record: CableRecord,
  cableType?: CableType,
): string | null {
  const lengthError = recordLengthValidationMessage(record);
  if (lengthError !== null) return lengthError;
  return recordNonLengthValidationMessage(record, cableType);
}

function fastDraftRecordValidationMessage(
  record: CableRecord,
  cableType: CableType,
): string | null {
  if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > 200) {
    return '报告数据无效，请检查后重试。';
  }
  const labelError = fastCableLabelValidationMessage(record.cableLabel);
  if (labelError !== null) return labelError;
  const numberError = fastCableNumberValidationMessage(record.cableNumber);
  if (numberError !== null) return numberError;
  const limitError = fastLimitValidationMessage(record.limit, cableType);
  if (limitError !== null) return limitError;
  if (record.result !== 'PASS' && record.result !== 'FAIL') {
    return '报告数据无效，请检查后重试。';
  }
  if (record.resultSource !== undefined && !VALID_RESULT_SOURCES.has(record.resultSource)) {
    return '报告数据无效，请检查后重试。';
  }
  const lengthError = recordLengthValidationMessage(record);
  if (lengthError !== null) return lengthError;
  if (record.lengthIssue !== undefined) {
    if (!VALID_LENGTH_ISSUE_CODES.has(record.lengthIssue.code)
        || typeof record.lengthIssue.message !== 'string'
        || record.lengthIssue.message.length === 0) {
      return '报告数据无效，请检查后重试。';
    }
  }
  if (!Number.isFinite(record.nextMargin)
      || record.nextMargin < -REPORT_FIELD_LIMITS.nextMargin) {
    return `测试余量不能小于 -${REPORT_FIELD_LIMITS.nextMargin} dB。`;
  }
  if (record.nextMargin > REPORT_FIELD_LIMITS.nextMargin) {
    return `测试余量不能超过 ${REPORT_FIELD_LIMITS.nextMargin} dB。`;
  }
  if (record.timeIssue !== undefined) {
    if (!VALID_TIME_ISSUE_CODES.has(record.timeIssue.code)
        || typeof record.timeIssue.message !== 'string'
        || record.timeIssue.message.length === 0) {
      return '报告数据无效，请检查后重试。';
    }
  }
  if (record.timeSource !== undefined && !VALID_TIME_SOURCES.has(record.timeSource)) {
    return '报告数据无效，请检查后重试。';
  }
  if (record.timeAnchor !== undefined && !VALID_TIME_ANCHORS.has(record.timeAnchor)) {
    return '报告数据无效，请检查后重试。';
  }
  const timeError = recordTimeValidationMessage(record);
  if (timeError !== null) return timeError;
  return null;
}

export function siteValidationMessage(value: string): string | null {
  const normalized = normalizeSite(value);
  if (normalized.length === 0) return '项目号 (Site) 不能为空。';
  if (normalized.length > REPORT_FIELD_LIMITS.site) {
    return `项目号 (Site) 不能超过 ${REPORT_FIELD_LIMITS.site} 个字符。`;
  }
  if (!isValidSite(normalized)) {
    return '项目号 (Site) 仅支持英文字母、数字、空格及 : - _ . /。';
  }
  return null;
}

export function reportDraftValidationMessage(draft: ReportDraft): string | null {
  if (!Number.isInteger(draft.revision) || draft.revision < 0) {
    return '报告数据无效，请检查后重试。';
  }
  if (!VALID_CABLE_TYPES.has(draft.cableType)) {
    return '报告数据无效，请检查后重试。';
  }
  const siteError = siteValidationMessage(draft.site);
  if (siteError !== null) return siteError;
  if (draft.records.length > 10_000) return '报告记录不能超过 10000 条。';

  for (let index = 0; index < draft.records.length; index++) {
    const recordError = fastDraftRecordValidationMessage(
      draft.records[index],
      draft.cableType,
    );
    if (recordError !== null) {
      return `第 ${index + 1} 条记录：${recordError}`;
    }
  }
  return null;
}

export const ApiErrorSchema: z.ZodType<ApiError> = z.object({
  error: z.object({
    code: z.string().min(1), message: z.string().min(1),
    field: z.string().optional(), retryable: z.boolean(),
  }),
});
