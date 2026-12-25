import * as XLSX from 'xlsx';
import { normalizeCell, type ExcelRow } from './column-detection';
import type { ImportSheetCheck } from './contracts';
import { ImportExcelError } from './errors';
import { recordIssue } from './integrity';

export function conflict(check: ImportSheetCheck, row: number, column: number, reason: string, segment?: number) {
  check.skipped++;
  recordIssue(check, reason, row, column, segment);
  return new ImportExcelError('ROW_EVIDENCE_CONFLICT', reason, false, 'file',
    check.sheetName + '!' + XLSX.utils.encode_col(column) + row);
}

function port(value: string) {
  return value.replace(/^THGigabitEthernet(?=\d+\/)/i, '200GE');
}

// Require a shared worksheet family, an explicitly marked print view,
// the same individual wire ID, type and both devices, locations and ports.
// Identical IDs on ordinary worksheets remain independent.
export class PrintProjections {
  private readonly entries = new Map<string, {
    first: string; row: number; print: boolean; length: number; ports: string; copies: Set<string>;
  }>();
  private readonly eligible: boolean;
  constructor(names: string[]) {
    this.eligible = names.some(name => /可打|打印版|print\s*view/i.test(name));
  }

  identity(headers: ExcelRow, sheet: string) {
    if (!this.eligible) return;
    const family = sheet.toLowerCase().replace(/[\s_-]/g, '').match(/^(horizontalcabling|oobcabling|水平布线|带外布线)/)?.[0];
    if (!family) return;
    const fields = [/^a端?设备(?:名称)?$/, /^a端?位置$/, /^a端?端口$/, /^[bz]端?设备(?:名称)?$/, /^[bz]端?位置$/, /^[bz]端?端口$/]
      .map(pattern => headers.findIndex(h => pattern.test(normalizeCell(h).toLowerCase().replace(/[\s_-]/g,''))));
    if (fields.some(c => c < 0)) return;
    return { family, fields, print: /可打|打印版|print\s*view/i.test(sheet) };
  }

  match(identity: ReturnType<PrintProjections['identity']>, row: ExcelRow, type: string, id: string,
    length: number, check: ImportSheetCheck, line: number, column: number) {
    if (!identity) return;
    const fields = identity.fields.map(i => normalizeCell(row[i]));
    if (!fields.every(Boolean)) return;
    const [a, rack, ap, z, remote, zp] = fields;
    const key = JSON.stringify([identity.family, id, type, a, rack, z, remote]);
    const ports = JSON.stringify([port(ap), port(zp)]);
    const prev = this.entries.get(key);
    if (!prev) {
      this.entries.set(key, { first:check.sheetName, row:line, print:identity.print, length, ports, copies:new Set() });
      return;
    }
    if (prev.first === check.sheetName || prev.print === identity.print || prev.copies.has(check.sheetName)) return;
    const other = prev.first + ' 第 ' + prev.row + ' 行';
    if (prev.length !== length || prev.ports !== ports) {
      return conflict(check, line, column, '打印表与 ' + other + ' 的线长或端口冲突，请人工核对');
    }
    prev.copies.add(check.sheetName);
    check.linked = (check.linked ?? 0) + 1;
    recordIssue(check, '已与 ' + other + ' 同线号、线型、两端及长度关联，不重复计数', line, column);
    return true;
  }
}
