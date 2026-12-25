import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { ReportDraftSchema } from '@/domain/report/schema';
import { parseLength } from './cable-length';
import { IMPORT_LIMITS, importExcel } from './import-excel';

const vertical = 'Cat 5e (Vertical Cabling)';
const header = ['线缆类型', '线号', '线长'];
const riser = ['线缆类型', 'Rack', 'RU', 'QTY', 'Length'];
type Sheet = [string, unknown[][]];
function book(sheets: Sheet[], format: 'xls' | 'xlsx' = 'xlsx', offset = 'A1') {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of sheets) {
    const ws: XLSX.WorkSheet = {};
    XLSX.utils.sheet_add_aoa(ws, rows, { origin: offset });
    const range = XLSX.utils.decode_range(ws['!ref']!);
    ws['!ref'] = XLSX.utils.encode_range({ s: XLSX.utils.decode_cell(offset), e: range.e });
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return {
    fileName: 'test.' + format,
    mimeType: format === 'xls' ? 'application/vnd.ms-excel'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: new Uint8Array(XLSX.write(wb, { type: 'array', bookType: format })),
  };
}

describe('workbook identity and scope', () => {
  it.each(['Vertical Cabling', 'VerticalCabling', 'Vertical-Cabling', 'Vertical_Cabling'])(
    'keeps yellow out of YYBX %s but retains red and OOB console', name => {
      const input = book([
        ['OOB', [header, ['黄网', '1', 18]]],
        [name, [header, ['黄网', '2', 18], ['红', '3', 18]]],
        ['Workload', [header, ['红', '4', 18]]],
      ]);
      const imported = importExcel({ ...input, fileName: 'YYBX.xlsx' }, 'Cat 5e');
      expect(imported.rows.map(r => r.cableNumber)).toEqual(['1', '3']);
    },
  );

  it.each(['xls', 'xlsx'] as const)('keeps visible IDs and repeats in %s', format => {
    const input = book([['OOB', [
      header, ['红', { t: 'n', v: 7, z: '0000' }, 18], ['红', '7', 20],
    ]]], format, 'C5');
    expect(importExcel(input, 'Cat 5e').rows.map(r => r.cableNumber)).toEqual(['0007', '7']);
    for (const [type, marker] of [['Cat 5e', '红'], ['LC', 'LC']] as const) {
      const repeated = book([['OOB', [header, [marker, 'X7', 1], [marker, 'X7', 2]]]], format);
      expect(importExcel(repeated, type).rows.map(r => r.cableNumber)).toEqual(['X7', 'X7']);
    }
  });

  it('still numbers a sheet without a label column', () => {
    const input = book([['OOB', [['线缆类型', '线长'], ['红', 11], ['红', 13]]]]);
    expect(importExcel(input, 'Cat 5e').rows.map(r => r.cableNumber)).toEqual(['1', '2']);
  });

  it('retains both the valid ODF sibling and the repairable missing-length sibling with exact cell address', () => {
    const input = book([['Cross', [[...header, '线号', '线长'],
      ['LC', 'A', '', { t: 'n', v: 4, z: '000' }, '25 cm']]]], 'xlsx', 'C5');
    const result = importExcel(input, 'LC');
    expect(result.rows).toMatchObject([
      { cableNumber: '004', length: 0.25, source: { expansionIndex: 1 } },
      {
        cableNumber: 'A',
        length: null,
        lengthIssue: { code: 'LENGTH_MISSING', location: 'Cross!E6' },
        source: { expansionIndex: 0 },
      },
    ]);
    expect(result.metadata.repairableLengthCount).toBe(1);
    expect(result.metadata.lengthWarnings?.[0]).toContain('Cross!E6');
  });

  it('synchronizes sheet integrity counts when all ODF segments fall back to repairable drafts', () => {
    const input = book([
      ['Cross-A', [[...header, '线号', '线长'], ['LC', 'A1', '', 'A2', '']]],
      ['Cross-B', [[...header, '线号', '线长'], ['LC', 'B1', '', 'B2', '']]],
    ], 'xlsx');
    const result = importExcel({ ...input, includeIntegrity: true }, 'LC');

    expect(result.rows).toHaveLength(4);
    expect(result.rows.every(row => row.length === null && row.lengthIssue?.code === 'LENGTH_MISSING')).toBe(true);
    expect(result.metadata.repairableLengthCount).toBe(4);
    expect(result.metadata.integrity?.sheets).toEqual([
      expect.objectContaining({
        sheetName: 'Cross-A',
        recognized: 1,
        expanded: 2,
        imported: 2,
        skipped: 0,
        needsRepair: 2,
      }),
      expect.objectContaining({
        sheetName: 'Cross-B',
        recognized: 1,
        expanded: 2,
        imported: 2,
        skipped: 0,
        needsRepair: 2,
      }),
    ]);
  });

  it('expands across sheets once in workbook order with a shared record cap', () => {
    const input = book([
      ['Vertical Cabling Blank', [riser]],
      ['Vertical-Cabling A', [riser, ['红', { t: 'n', v: 7, z: '000' }, 'U32', 2, 14]]],
      ['Other', [riser, ['红', 'R2', 'U13', 4, 10]]],
      ['VerticalCabling B', [riser, ['红', 'R2', 'U34', 3, 20]]],
    ]);
    const result = importExcel(input, vertical);
    expect(result.metadata.sheetNames).toEqual(['Vertical-Cabling A', 'VerticalCabling B']);
    expect(result.rows.map(r => r.cableNumber)).toEqual([
      '007-32-1', '007-32-2', 'R2-34-1', 'R2-34-2', 'R2-34-3',
    ]);
    expect(result.rows.map(r => r.source.expansionIndex)).toEqual([0, 1, 0, 1, 2]);
    expect(result.rows.reduce((s, r) => s + r.length!, 0)).toBe(88);
    expect(() => importExcel(input, vertical, { ...IMPORT_LIMITS, maxRecords: 4 }))
      .toThrow(expect.objectContaining({ code: 'RECORD_LIMIT_EXCEEDED' }));
  });
});

describe('length integrity', () => {
  it.each([
    ['25cm', 0.25], ['1,5 m', 1.5], ['1,200.5', 1200.5], ['1.200,5 米', 1200.5],
    ['1 234,5', 1234.5], ['250毫米', 0.25], ['0.25km', 250], [1.234, 1.234],
  ])('converts %s to metres', (input, metres) => {
    expect(parseLength(input)).toEqual({ metres });
  });
  it('uses the unit in the header when omitted from a cell', () => {
    expect(parseLength(25, 'Length (cm)')).toEqual({ metres: 0.25 });
    expect(parseLength(10, '长度（毫米）')).toEqual({ error: 'LENGTH_INVALID' });
  });
  it.each([
    ['', 'LENGTH_MISSING'], ['unknown', 'LENGTH_INVALID'], ['1x2', 'LENGTH_INVALID'],
    [0, 'LENGTH_INVALID'], [-1, 'LENGTH_INVALID'], ['25yd', 'LENGTH_INVALID'],
    ['1,500', 'LENGTH_AMBIGUOUS'], ['1.500', 'LENGTH_AMBIGUOUS'],
  ])('imports %s as a repairable draft row with exact cell location and blocks generation', (input, code) => {
    const file = book([['OOB', [header, ['红', '7', input]]]], 'xlsx', 'C5');
    const result = importExcel({ ...file, includeIntegrity: true }, 'Cat 5e');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      cableNumber: '7',
      length: null,
      lengthIssue: {
        code,
        location: 'OOB!E6',
      },
    });
    expect(result.rows[0].lengthIssue?.message).toContain('OOB!E6');
    expect(result.metadata.repairableLengthCount).toBe(1);
    expect(result.metadata.integrity?.sheets[0]).toMatchObject({
      recognized: 1,
      expanded: 1,
      imported: 1,
      needsRepair: 1,
    });
    const draft = {
      site: 'LAB',
      cableType: 'Cat 5e' as const,
      revision: 1,
      records: [{
        id: '1',
        cableLabel: '#7',
        cableNumber: '7',
        limit: 'TIA - Cat 5e Channel',
        result: 'PASS' as const,
        length: 0,
        lengthIssue: result.rows[0].lengthIssue,
        nextMargin: 12,
        dateTime: '10-07-2026 10:00:00 AM',
      }],
    };
    expect(ReportDraftSchema.safeParse(draft).success).toBe(false);
  });

  it('disambiguates three-digit decimals/thousands from explicit unit or column context and accepts short patch cords', () => {
    expect(parseLength('12.500 m')).toEqual({ metres: 12.5 });
    expect(parseLength('12.500', 'Length (m)')).toEqual({ metres: 12.5 });
    expect(parseLength('1,500 mm')).toEqual({ metres: 1.5 });
    expect(parseLength('2.500', 'Length (mm)')).toEqual({ metres: 2.5 });
    expect(parseLength('5cm')).toEqual({ metres: 0.05 });

    const dotSheet = book([['OOB', [
      ['线缆类型', '线号', '长度'],
      ['红', '1', '1.5'],
      ['红', '2', '1.500'],
    ]]]);
    expect(importExcel(dotSheet, 'Cat 5e').rows.map(r => r.length)).toEqual([1.5, 1.5]);

    const commaSheet = book([['OOB', [
      ['线缆类型', '线号', '长度'],
      ['红', '1', '1,5'],
      ['红', '2', '1,500'],
    ]]]);
    expect(importExcel(commaSheet, 'Cat 5e').rows.map(r => r.length)).toEqual([1.5, 1.5]);
  });

  it('normalizes full-width punctuation in identifiers with an integrity note while keeping Chinese text blocked', () => {
    const file = book([['OOB', [
      header,
      ['红', '＃001（A）［1］', 10],
      ['红', '＃002（南桥）', 12],
    ]]]);
    const result = importExcel({ ...file, includeIntegrity: true }, 'Cat 5e');
    expect(result.rows.map(r => r.cableNumber)).toEqual(['#001(A)[1]', '#002(南桥)']);
    expect(result.metadata.integrity?.sheets[0].issues.some(
      issue => issue.reason.includes('全角符号规范化'),
    )).toBe(true);
    expect(ReportDraftSchema.safeParse({
      site: 'LAB',
      cableType: 'Cat 5e',
      revision: 1,
      records: [{
        id: '1', cableLabel: '#001(A)[1]', cableNumber: '001(A)[1]',
        limit: 'TIA - Cat 5e Channel', result: 'PASS', length: 10,
        nextMargin: 12, dateTime: '10-07-2026 10:00:00 AM',
      }],
    }).success).toBe(true);
    expect(ReportDraftSchema.safeParse({
      site: 'LAB',
      cableType: 'Cat 5e',
      revision: 1,
      records: [{
        id: '2', cableLabel: '#002(南桥)', cableNumber: '002(南桥)',
        limit: 'TIA - Cat 5e Channel', result: 'PASS', length: 12,
        nextMargin: 12, dateTime: '10-07-2026 10:00:00 AM',
      }],
    }).success).toBe(false);
  });
  it('rejects zero-metre PASS drafts at the shared boundary', () => {
    const draft = { site: 'LAB', cableType: 'LC', revision: 1, records: [{
      id: '1', cableLabel: '#1', cableNumber: '1', limit: 'Link Validation',
      result: 'PASS', length: 0, nextMargin: 12, dateTime: '10-07-2026 10:00:00 AM',
    }] };
    expect(ReportDraftSchema.safeParse(draft).success).toBe(false);
    draft.records[0].length = 1;
    expect(ReportDraftSchema.safeParse(draft).success).toBe(true);
  });
});
