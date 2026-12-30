import type * as XLSX from 'xlsx';

import { buildCableLabel } from '@/domain/report/cable-rules';
import { isValidReportDateTime } from '@/domain/report/date-time';
import type { CableImportRow, CableType, ImportRule } from '@/domain/report/model';
import {
  CableLabelSchema, CableNumberSchema, CableTypeSchema, REPORT_FIELD_LIMITS,
  ReportSiteSchema,
} from '@/domain/report/schema';
import { parseLength } from './cable-length';
import {
  displayIdentifiers, normalizeCell, parseStrictPositiveIntQty, readDateTimeEntry,
  readSheetRows, sheetVisibilityAt,
} from './column-detection';
import {
  SINGLE_TEMPLATE_SHEET as SINGLE_SHEET,
  type ImportExcelResult, type ImportLimits, type TemplateProject, type WorkbookContext,
} from './contracts';
import { ImportExcelError } from './errors';

const PROJECT = 'CAREGE 项目';
const DETAILS = '线缆明细';
const VERSION = 'CAREGE 报告模板 v1';
const PROJECT_FIELDS = ['项目号 (Site) *', '线缆类型 *', '起始测试时间'];
const REQUIRED = ['线号 *', '长度 (m) *'];
const TYPE_FIELDS = ['Cat 5e 黄网', '垂直数量 (QTY)', 'MPO 带宽 (G)'];
const LEGACY_FIELDS = ['测试时间', '测试结果', '测试余量 (dB)'];
const SINGLE_FIELDS = [...REQUIRED, ...TYPE_FIELDS];
const DETAIL_FIELDS = [...REQUIRED, ...LEGACY_FIELDS, ...TYPE_FIELDS];
const RULES: Record<CableType, ImportRule> = {
  'Cat 5e': 'cat5e-oob', 'Cat 5e (Vertical Cabling)': 'vertical-cabling',
  LC: 'lc', MPO: 'mpo',
};

// Only fixed sheet/field names, grid positions and validation messages are public.
function invalid(position: string, reason: string): never {
  const message = position + ' ' + reason;
  throw new ImportExcelError('INVALID_REPORT_TEMPLATE', message, false, 'file', message);
}

function requireSheet(context: WorkbookContext, name: string): XLSX.WorkSheet {
  const index = context.sheetNames.indexOf(name);
  if (index < 0) invalid(name, '缺少工作表，请保留模板中的工作表名。');
  if (!context.includeHiddenSheets && sheetVisibilityAt(context, index) !== 'visible') {
    invalid(name, '工作表已隐藏，请先取消隐藏或勾选包含隐藏工作表。');
  }
  return context.workbook.Sheets[name];
}

function checkHeader(sheet: XLSX.WorkSheet, name: string, fields: string[], row: number, offset: number) {
  fields.forEach((field, index) => {
    const address = String.fromCharCode(65 + offset + index) + row;
    if (sheet[address]?.v !== field) invalid(name + '!' + address, '请保留表头「' + field + '」。');
  });
}

function readTime(cell: XLSX.CellObject | undefined, position: string) {
  // SheetJS stores Excel wall-clock fields in UTC on the raw cell. Its JSON
  // conversion can shift these or turn pasted text in date-formatted cells
  // into Invalid Date. Use the same raw representation for project and rows.
  const raw = cell?.v;
  const value = raw instanceof Date && Number.isFinite(raw.getTime())
    ? new Date(Math.round(raw.getTime() / 1000) * 1000).toISOString().slice(0, 19)
    : raw;
  const entry = readDateTimeEntry([value], 0, position);
  if (entry.timeIssue || (entry.dateTime && !isValidReportDateTime(entry.dateTime))) {
    invalid(position, '请填写有效日期和时间，格式为 YYYY-MM-DD HH:MM:SS。');
  }
  return entry.dateTime;
}

function readProject(context: WorkbookContext, single: boolean): TemplateProject {
  const name = single ? SINGLE_SHEET : PROJECT;
  const sheet = requireSheet(context, name);
  if (single) {
    checkHeader(sheet, name, PROJECT_FIELDS.slice(0, 2), 1, 0);
  } else {
    if (sheet.B2?.v !== VERSION) invalid(PROJECT + '!B2', '模板版本不符，请重新下载。');
    checkHeader(sheet, name, PROJECT_FIELDS, 5, 1);
  }
  const siteAddress = single ? 'A2' : 'B6';
  const typeAddress = single ? 'B2' : 'C6';
  const siteCell = sheet[siteAddress];
  if (siteCell?.t === 'e') invalid(name + '!' + siteAddress + ' 项目号', '单元格含错误值。');
  const site = ReportSiteSchema.safeParse(normalizeCell(
    siteCell?.t === 'n' ? siteCell.w || siteCell.v : siteCell?.v,
  ));
  if (!site.success) invalid(name + '!' + siteAddress, site.error.issues[0].message);
  const type = CableTypeSchema.safeParse(normalizeCell(sheet[typeAddress]?.v));
  if (!type.success) invalid(name + '!' + typeAddress + ' 线缆类型', '请从下拉列表选择线缆类型。');
  // Never send a start-time override for single-sheet templates. The workflow
  // keeps the page's current time, including seconds, and schedules all rows.
  const startingDateTime = single ? null : readTime(sheet.D6, PROJECT + '!D6 起始测试时间');
  return {
    site: site.data, cableType: type.data,
    ...(startingDateTime ? { startingDateTime } : {}),
  };
}

// A template is a single explicit report. Never run free-form recognition on
// instructions or additional sheets, even if a template field is missing.
export function importReportTemplate(
  context: WorkbookContext, limits: ImportLimits,
): ImportExcelResult | null {
  const { Sheets } = context.workbook;
  const single = !!Sheets[SINGLE_SHEET] || context.sheetNames.some(name =>
    Sheets[name]?.A1?.v === PROJECT_FIELDS[0] && Sheets[name]?.B1?.v === PROJECT_FIELDS[1]
      && Sheets[name]?.A4?.v === SINGLE_FIELDS[0]);
  const hasDetailHeaders = Sheets[DETAILS]?.A1?.v === DETAIL_FIELDS[0]
    && Sheets[DETAILS]?.H1?.v === DETAIL_FIELDS[7];
  if (!single && !Sheets[PROJECT] && !hasDetailHeaders
      && !context.sheetNames.some(name => Sheets[name]?.B2?.v === VERSION)) return null;

  const templateProject = readProject(context, single);
  const { cableType } = templateProject;
  const rule = RULES[cableType];
  const sheetName = single ? SINGLE_SHEET : DETAILS;
  const sheet = requireSheet(context, sheetName);
  const fields = single ? SINGLE_FIELDS : DETAIL_FIELDS;
  const headerRow = single ? 4 : 1;
  const typeStart = fields.length - TYPE_FIELDS.length;
  checkHeader(sheet, sheetName, fields, headerRow, 0);
  const { rows: data } = readSheetRows(sheet);
  const rows: CableImportRow[] = [];
  const check = context.integrity?.sheets.find(item => item.sheetName === sheetName);

  for (let index = headerRow; index < data.length; index++) {
    const rowNumber = index + 1;
    const row = displayIdentifiers(sheet, data[index], rowNumber, 0, [0]);
    const where = (col: number) => sheetName + '!' + String.fromCharCode(65 + col)
      + rowNumber + ' ' + fields[col];
    for (let col = 0; col < fields.length; col++) {
      const cell = sheet[String.fromCharCode(65 + col) + rowNumber];
      if (cell?.t === 'e' || (cell?.f && cell.v == null)) {
        invalid(where(col), '单元格没有有效值，请检查公式或粘贴为值。');
      }
    }
    if (!row.slice(0, fields.length).some(value => normalizeCell(value))) continue;
    const number = normalizeCell(row[0]);
    const [yellow, qtyText, bandwidthText] = row.slice(typeStart).map(normalizeCell);
    const identifier = CableNumberSchema.safeParse(number);
    if (!identifier.success) invalid(where(0), identifier.error.issues[0].message);
    const length = parseLength(row[1], REQUIRED[1].replace(' *', ''));
    if ('error' in length || length.metres > REPORT_FIELD_LIMITS.length) {
      invalid(where(1), '请填写 0.05 至 99999.9 的长度数值，单位为 m。');
    }
    const dateTime = single ? null : readTime(sheet['C' + rowNumber], where(2));
    const result = single ? '' : normalizeCell(row[3]).toUpperCase();
    const marginText = single ? '' : normalizeCell(row[4]);
    if (result && result !== 'PASS' && result !== 'FAIL') invalid(where(3), '请选择 PASS 或 FAIL。');
    const margin = Number(marginText.replace(',', '.'));
    if (marginText && (!/^[+-]?\d+(?:[.,]\d+)?$/.test(marginText)
        || Math.abs(margin) > REPORT_FIELD_LIMITS.nextMargin)) {
      invalid(where(4), '请填写 -99.9 至 99.9 的余量数值，单位为 dB。');
    }
    if (yellow && (cableType !== 'Cat 5e' || !['是', '否'].includes(yellow))) {
      invalid(where(typeStart), '仅 Cat 5e 可选「是」或「否」，其他类型请留空。');
    }
    let count = 1;
    if (qtyText) {
      if (rule !== 'vertical-cabling') invalid(where(typeStart + 1), '仅垂直布线可填写数量。');
      const qty = parseStrictPositiveIntQty(row[typeStart + 1]);
      if (qty.kind !== 'positive' || qty.qty > limits.maxQtyPerRow) {
        invalid(where(typeStart + 1), '请填写 1 至 ' + limits.maxQtyPerRow + ' 的整数。');
      }
      count = qty.qty;
    }
    if (rows.length + count > limits.maxRecords) {
      invalid(where(qtyText ? typeStart + 1 : 0), '展开后记录超过 ' + limits.maxRecords + ' 条。');
    }
    const bandwidth = bandwidthText.toUpperCase().replace(/G$/, '');
    if (bandwidthText && (rule !== 'mpo' || !/^[1-9]\d{0,3}$/.test(bandwidth))) {
      invalid(where(typeStart + 2), '仅 MPO 可填 1 至 9999 的整数，单位为 G。');
    }

    if (check) check.recognized++;
    // V1 may carry test data entered for this row. Its recorded values must
    // survive import. V2 and blank test fields carry nominal lengths only.
    const recorded = Boolean(dateTime || result || marginText);
    for (let expansionIndex = 0; expansionIndex < count; expansionIndex++) {
      // Shield a literal MPO prefix from legacy free-form type stripping.
      const cableNumber = qtyText ? number + '-' + (expansionIndex + 1)
        : rule === 'mpo' && !number.startsWith('#') ? '#' + number : number;
      const item: CableImportRow = {
        cableNumber,
        cableTypeText: yellow === '是' ? 'Cat 5e Yellow' : cableType,
        length: length.metres,
        ...(recorded ? { lengthMode: 'exact' as const } : {}),
        dateTime, sourceLabel: null, bandwidth: bandwidth ? bandwidth + 'G' : null,
        ...(marginText ? { importedMargin: margin } : {}),
        ...(result === 'PASS' || result === 'FAIL'
          ? { importedResult: result, resultSource: 'imported' as const } : {}),
        source: { sheetName, rowNumber, expansionIndex, rule },
      };
      const label = CableLabelSchema.safeParse(buildCableLabel(item, cableType, 'full'));
      if (!label.success) invalid(where(0), label.error.issues[0].message);
      rows.push(item);
    }
  }
  if (!rows.length) {
    const first = headerRow + 1;
    invalid(sheetName + '!A' + first + ' 线号 / B' + first + ' 长度', '请至少填写一条线缆明细。');
  }
  if (check) check.expanded = check.imported = rows.length;
  return {
    rows,
    metadata: {
      templateProject, rule, sheetNames: [sheetName],
      detectedColumns: {
        cableNo: REQUIRED[0], length: REQUIRED[1],
        ...(!single ? { dateTime: LEGACY_FIELDS[0], result: LEGACY_FIELDS[1], margin: LEGACY_FIELDS[2] } : {}),
        yellow: TYPE_FIELDS[0], qty: TYPE_FIELDS[1], bandwidth: TYPE_FIELDS[2],
      },
      ...(context.integrity ? { integrity: context.integrity } : {}),
    },
  };
}
