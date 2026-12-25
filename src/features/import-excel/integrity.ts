import * as XLSX from 'xlsx';
import type { ImportSheetCheck } from './contracts';
import { ImportExcelError, toImportExcelApiFailure } from './errors';

export function createCheck(sheetName: string): ImportSheetCheck {
  return { sheetName, recognized: 0, expanded: 0, imported: 0, unmatched: 0, skipped: 0,
    issues: [], omitted: 0 };
}

export function recordIssue(
  sheet: ImportSheetCheck, reason: string, row: number | null = null,
  column?: number, segment?: number,
): void {
  if (sheet.issues.length >= 100) {
    sheet.omitted++;
    if (/线型不匹配|非红网线型/.test(reason)) return;
    const lessUrgent = sheet.issues.findIndex(item => /线型不匹配|非红网线型/.test(item.reason)
      || (/(?:冲突|不符|核对|确认|缺少)/.test(reason) && /不重复|自动序号/.test(item.reason)));
    if (lessUrgent < 0) return;
    sheet.issues.splice(lessUrgent, 1);
  }
  sheet.issues.push({ row, reason,
    ...(column !== undefined && column >= 0 ? { column: XLSX.utils.encode_col(column) } : {}),
    ...(segment === undefined ? {} : { segment: segment + 1 }),
  });
}

export function recordError(
  sheet: ImportSheetCheck, error: ImportExcelError, row: number | null,
  segment?: number,
): void {
  const match = error.location?.match(/!([A-Z]+)\d+$/);
  recordIssue(sheet, toImportExcelApiFailure(error).message, row,
    match ? XLSX.utils.decode_col(match[1]) : undefined, segment);
}

// These sheets describe materials, prices, device inventories or a previous stage,
// not separate physical cables. Never deduplicate by line number alone.
export function isReferenceSheet(name: string): boolean {
  const key = name.trim().replace(/[\s_-]/g, '');
  return name.trim().startsWith('_') || /^(?:耗材|consumables)(?:统计|汇总|清单|summary|list)?表?(?:\d+|\(\d+\)|（\d+）)?$|报价|工[作程]?量汇总|统计表|设备清单|材料清单|施工量验收|拆线施工汇总|^equipmentlist|^pricelist|^quotation|^offer$|^summary$|^bom$|^workload/i.test(key);
}
