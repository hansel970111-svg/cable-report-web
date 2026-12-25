import { normalizeCell, type ExcelRow } from './column-detection';
import type { ImportSheetCheck } from './contracts';
import { ImportExcelError } from './errors';
import { recordIssue } from './integrity';
import { conflict } from './link-evidence';

type Source = { check: ImportSheetCheck; row: number; column: number };
type Summary = Source & { qty: number; rack: string };
type Detail = Source & { port: string | null };

export const isRackStatus = (value: string) =>
  /^(?:新建设备|在线设备|已有设备|利旧设备|新建|无信息|待确认|待定|无|n\/a|new device|existing device)$/i.test(value);

function named(headers: ExcelRow, pattern: RegExp, row: ExcelRow) {
  const idx = headers.findIndex(h => pattern.test(normalizeCell(h).replace(/[\s_-]/g, '')));
  return idx < 0 ? '' : normalizeCell(row[idx]);
}

export function endpointIdentity(headers: ExcelRow, row: ExcelRow, ru: string, type: string, length: number) {
  const device = named(headers, /^(?:A端?设备(?:名称)?|AEnd|ADevice|Device)$/i, row);
  if (!device || !ru || isRackStatus(device)) return '';
  return JSON.stringify([device, ru, type.trim().toLowerCase(), length]);
}

export function destinationPort(headers: ExcelRow, row: ExcelRow) {
  const device = named(headers, /^(?:[BZ]端?设备(?:名称)?|[BZ]Device)$/i, row);
  const port = named(headers, /^(?:[BZ]端?端口|[BZ]Port)$/i, row);
  return device && port && !isRackStatus(device) && !isRackStatus(port)
    ? JSON.stringify([device, port]) : null;
}

// A status describes a device, not a rack. Resolve only exact cross-sheet
// projections, independent of worksheet order. Z is used to distinguish
// detail records, never to supply an A-end identity or a length.
export class RiserEvidence {
  private summaries = new Map<string, Summary | null>();
  private details = new Map<string, Detail[]>();

  summary(key: string, value: Summary) {
    if (key) this.summaries.set(key, this.summaries.has(key) ? null : value);
  }

  detail(key: string, value: Detail) {
    const group = this.details.get(key);
    if (group) group.push(value);
    else this.details.set(key, [value]);
  }

  reconcile() {
    let first: ImportExcelError | undefined;
    for (const [key, children] of this.details) {
      const parent = this.summaries.get(key);
      const ports = new Set(children.map(c => c.port));
      const reference = parent && parent.check.sheetName + ' 第 ' + parent.row + ' 行';
      let reason = '';
      if (!parent || children.some(c => c.check === parent.check)) {
        reason = 'A 端位置为空或仅为设备状态，无法按设备、U 位、线型及长度唯一匹配其他表的机柜，请核对';
      } else if (parent.qty !== children.length) {
        reason = 'A 端关联至 ' + reference + '，QTY ' + parent.qty + ' 与端口明细 '
          + children.length + ' 不符，请核对';
        recordIssue(parent.check, reason, parent.row, parent.column);
      } else if (ports.has(null) || ports.size !== children.length) {
        reason = 'A 端关联至 ' + reference + '，明细端口缺失或重复，请核对';
        recordIssue(parent.check, reason, parent.row, parent.column);
      }
      for (const { check, row, column } of children) {
        if (reason) {
          const error = conflict(check, row, column, reason);
          first ??= error;
        } else {
          check.linked = (check.linked ?? 0) + 1;
          recordIssue(check, '已与 ' + reference + ' 的 A 端机柜及数量核对，不重复展开', row, column);
        }
      }
    }
    return first;
  }
}
