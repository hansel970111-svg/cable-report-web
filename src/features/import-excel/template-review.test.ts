import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { importExcel } from './import-excel';
import { parseLength } from './cable-length';

type Sheet = [string, unknown[][]];
function book(sheets: Sheet[], configure?: (sheet: XLSX.WorkSheet) => void) {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of sheets) {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    configure?.(sheet);
    XLSX.utils.book_append_sheet(wb, sheet, name);
  }
  return {
    includeIntegrity: true,
    fileName: 'fixture.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' })),
  };
}
const header = ['线缆类型', '线号', '长度'];
describe('template variants and source integrity', () => {
  it('handles delayed and offset management cabling headings while retaining row provenance', () => {
    const source = book([['带外布线', [
      ['Title'], ['Revision'], [], ['Site'], ['', '线材类型', '线缆编号', '长度 (cm)'],
      ['', '红网', '007', 25],
    ]]]);
    const { rows, metadata } = importExcel(source, 'Cat 5e');
    expect(rows).toMatchObject([{ cableNumber: '007', length: 0.25, source: { rowNumber: 6 } }]);
    expect(metadata.integrity?.sheets).toMatchObject([{ recognized: 1, expanded: 1, imported: 1 }]);
  });

  it('skips source copies, quotes and totals without dropping actual repeated IDs on other sheets', () => {
    const data = [header, ['LC', '04', 22]];
    const { rows, metadata } = importExcel(book([
      ['Fiber', data], ['_Fiber Source', data], ['报价汇总', data],
      ['工程量汇总', data], ['Fiber 2', data],
    ]), 'LC');
    expect(rows.map(r => [r.source.sheetName, r.cableNumber])).toEqual([['Fiber', '04'], ['Fiber 2', '04']]);
    expect(metadata.integrity?.sheets.map(v => v.imported)).toEqual([1, 0, 0, 0, 1]);
  });

  it('preserves disjoint grouped headers and independent segment units', () => {
    const result = importExcel(book([['Cross', [
      ['A ODF', 'A 线号', '', 'Z ODF', 'Z 线号', '', 'Cable Type'],
      ['', '', 'Length (cm)', '', '', 'Length (m)'],
      ['ODF', '01', 300, 'ODF', '02', '1,5', 'LC'],
    ]]]), 'LC');
    expect(result.rows.map(r => [r.cableNumber, r.length, r.source.expansionIndex]))
      .toEqual([['01', 3, 0], ['02', 1.5, 1]]);
  });

  it('matches explicitly named endpoints even when length columns are reversed', () => {
    const result = importExcel(book([['Cross', [
      ['线缆类型', 'A端线号', 'Z端线号', 'Z端长度', 'A端长度'], ['LC', '01', '02', 24, 12],
    ]]]), 'LC');
    expect(result.rows.map(r => r.length)).toEqual([12, 24]);
  });

  it('uses a merged endpoint title without copying merged lengths into missing cells', () => {
    const result = importExcel(book([['Cross', [
      ['A端', '', 'Z端', '', '线缆类型'],
      ['线号', '长度', '线号', '长度'],
      ['1', 18, '2', 19, 'LC'], ['3', '', '4', 15, 'LC'],
    ]]], sheet => {
      sheet['!merges'] = ['A1:B1','C1:D1','E1:E2','B3:B4'].map(x => XLSX.utils.decode_range(x));
    }), 'LC');
    expect(result.rows.map(r => [r.cableNumber, r.length, r.lengthIssue?.code])).toEqual([
      ['1', 18, undefined],
      ['2', 19, undefined],
      ['3', null, 'LENGTH_MISSING'],
      ['4', 15, undefined],
    ]);
    expect(result.metadata.integrity?.sheets[0]).toMatchObject({
      recognized: 2, expanded: 4, imported: 4, skipped: 0, needsRepair: 1,
      issues: [{ row: 4, column: 'B', segment: 1 }],
    });
  });

  it('supports two separate ODF blocks with port columns between labels and measurements', () => {
    const gap = Array(10).fill('');
    const y = importExcel(book([['Cross', [
      ['ODF1', '线长', '线号', 'ODF2', '长度', ...gap, '线号', 'Cable Type'],
      ['A', 25, '1', 'Z', 28, ...gap, '2', 'LC'],
    ]]]), 'LC');
    expect(y.rows.map(row => row.length)).toEqual([25, 28]);
  });

  it('does not silently consume location or equipment rows', () => {
    expect(() => importExcel(book([['Equipment List', [header, ['LC', '01', 25]]]]), 'LC'))
      .toThrow(expect.objectContaining({ code: 'NO_MATCHING_ROWS' }));
  });

  it('counts valid, unmatched, missing-ID and repairable-length rows independently', () => {
    const result = importExcel(book([['OOB', [
      header, ['红', '01', 3], ['红', '02', ''], ['黄网', '03', '1,000'],
      ['红', '', 9], ['LC', '04', 20],
    ]]]), 'Cat 5e');
    expect(result.rows.map(r => [r.cableNumber, r.length, r.lengthIssue?.code ?? null])).toEqual([
      ['01', 3, null],
      ['02', null, 'LENGTH_MISSING'],
      ['03', null, 'LENGTH_AMBIGUOUS'],
    ]);
    expect(result.metadata.repairableLengthCount).toBe(2);
    expect(result.metadata.integrity?.sheets[0]).toMatchObject({
      recognized: 4, expanded: 3, imported: 3, needsRepair: 2, unmatched: 1, skipped: 1,
      issues: [{ row: 3, column: 'C' }, { row: 4, column: 'C' },
        { row: 5, column: 'B' }, { row: 6, column: 'A' }],
    });
  });

  it('retains the converted value without rounding to the displayed precision', () => {
    const y = importExcel(book([['Fiber', [
      ['Cable_Type', 'Cable ID', 'Length', 'Unit'], ['LCMM', '0001', 25.456, 'cm'],
    ]]]), 'LC');
    expect(y.rows[0].length).toBeCloseTo(0.25456, 9);
  });

  it('detects units in the Excel number format from the raw magnitude', () => {
    const y = importExcel(book([['Fiber', [header, ['LC', '03', 33.25]]]], sheet => {
      sheet.C2.z = '0.0"cm"';
    }), 'LC');
    expect(y.rows[0].length).toBeCloseTo(0.3325, 9);
  });

  it('supports the local vertical sheet name with existing QTY semantics', () => {
    const y = importExcel(book([['垂直布线表', [
      ['类型', '机柜', 'U位', '数量', '长度'], ['红', 'R1', '02', 2, 14],
    ]]]), 'Cat 5e (Vertical Cabling)');
    expect(y.rows.map(v => v.cableNumber)).toEqual(['R1-02-1', 'R1-02-2']);
    expect(y.metadata.integrity?.sheets[0].expanded).toBe(2);
  });

  it.each(['实测长度 (m)', '指定线长', 'Measured Length (m)', 'Fixed Length'])(
    'preserves an explicitly fixed reading from %s in old files', heading => {
      const result = importExcel(book([['Fiber', [
        ['类型', '线号', heading], ['LC', '0001', 74.2],
      ]]]), 'LC');
      expect(result.rows[0]).toMatchObject({ length: 74.2, lengthMode: 'exact' });
    },
  );

  it('preserves explicit measured lengths when expanding legacy vertical quantities', () => {
    const result = importExcel(book([['垂直布线表', [
      ['类型', '机柜', 'U位', '数量', '实测长度 (m)'], ['红', 'R1', '02', 2, 14],
    ]]]), 'Cat 5e (Vertical Cabling)');
    expect(result.rows.map(r => r.lengthMode)).toEqual(['exact', 'exact']);
  });

  it.each(['7/20', '<5m', '1,000', '2-8m'])('never guesses %s', value => {
    expect(parseLength(value)).toEqual({ error: 'LENGTH_AMBIGUOUS' });
  });
  it('rejects contradictory units and preserves explicit units on a measured description', () => {
    expect(parseLength(25, '长度 (cm)', 'mm')).toEqual({ error: 'LENGTH_AMBIGUOUS' });
    expect(parseLength('LC-LC 5m')).toEqual({ metres: 5 });
  });
});

describe('parallel reference sheets and legacy fibre layouts', () => {
  it('distinguishes a delayed interface request from a real sheet with individual lengths', () => {
    const data = book([['Fiber', [header, ['LC', '04', 22]]],
      ['Requests', [['Revision'], [], [], [], ['A端接口类型', 'B端接口类型', '临时标签'], ['LC', 'LC', 'T-1']]],
    ]);
    const result = importExcel(data, 'LC');
    expect(result.rows.map(r => r.cableNumber)).toEqual(['04']);
    expect(result.metadata.integrity?.sheets[1].issues[0].reason).toContain('仅有接口');
  });

  it.each(['MPO', 'LC'] as const)('uses explicit %s connectors when the type field describes the medium', type => {
    const data = book([['Fiber', [
      ['接口类型', '线缆类型', '线号', '长度'], [type, '多模', '007', 18],
    ]]]);
    const result = importExcel(data, type);
    expect(result.rows.map(r => [r.cableNumber, r.length, r.cableTypeText])).toEqual([['007', 18, '多模 ' + type]]);
  });

  it('never promotes conflicting endpoints to a single connector type', () => {
    const data = book([['Fiber', [
      ['A端接口类型', 'B端接口类型', '线缆类型', '线号', '长度'], ['MPO', 'LC', '单模', '08', 30],
    ]]]);
    for (const t of ['LC','MPO'] as const) {
      expect(() => importExcel(data, t)).toThrow(expect.objectContaining({ code: 'NO_MATCHING_ROWS' }));
    }
  });

  it('keeps an independently labelled intermediate hop and excludes the final end-to-end number', () => {
    const gap = Array(9).fill('');
    const data = book([['Cross', [
      ['A-ODF', '长度', '线号', 'Z-ODF', '长度', '线号', ...gap, '长度', '线号', '线缆类型', '长度', '线号'],
      ['A', 12, '01', 'B', 24, '02', ...gap, 32, '03', 'LC', 68, '99'],
    ]]]);
    const result = importExcel(data, 'LC');
    expect(result.rows.map(r => [r.cableNumber, r.length, r.source.expansionIndex]))
      .toEqual([['01', 12, 0], ['02', 24, 1], ['03', 32, 2]]);
  });
});

it('prefers the cable type over a simultaneous installation method header', () => {
  const x = importExcel(book([['Fiber', [
    ['布线类型', '线缆类型', '线长', '线号'], ['新增', '单模LC-LC', 22, '0007'],
  ]]]), 'LC');
  expect(x.rows).toMatchObject([{ cableNumber: '0007', length: 22 }]);
});

it('does not drop the remote hop based only on upper-level group headings', () => {
  const x = importExcel(book([['Cross', [
    ['ODF1', '', '', 'ODF2', '', '', 'Cable Type'],
    ['', '长度', '线号', '', '长度', '线号', '线缆类型', '长度', '线号'],
    ['A', 20, '03', 'Z', 10, '05', 'LC', 20, '09'],
  ]]]), 'LC');
  expect(x.rows.map(row => row.cableNumber)).toEqual(['03', '05', '09']);
});

it('stops collecting headers at the first measurement even if its label looks like a heading', () => {
  const x = importExcel(book([['Fiber', [
    ['线长', '线号', '临时标签', '备注'], [15, '01', 'SM LC', '数量'], [20, '02', 'SM LC', ''],
  ]]]), 'LC');
  expect(x.rows.map(r => [r.source.rowNumber, r.length])).toEqual([[2, 15], [3, 20]]);
});

describe('material totals and revised cable specifications', () => {
  it.each(['耗材统计', '耗材', '耗材汇总表', 'Consumables Summary'])('does not import %s as extra circuits', name => {
    const x = importExcel(book([
      ['Fiber', [header, ['LC', '04', 22]]],
      [name, [['线缆类型', '长度', '数量'], ['LC', 22, 8]]],
    ]), 'LC');
    expect(x.rows.map(r => [r.source.sheetName, r.cableNumber])).toEqual([['Fiber', '04']]);
    expect(x.metadata.integrity?.sheets[1]).toMatchObject({
      recognized: 0, imported: 0, issues: [{ reason: '内部源表或非线路汇总表' }],
    });
  });

  it('uses the updated type when supplied and the original type for unchanged links', () => {
    const x = book([['Fiber', [
      ['变更线缆类型', '线缆类型', '线号', '长度'],
      ['LC', 'MPO', '0001', 18], ['MPO', 'LC', '0002', 20], ['', 'LC', '0003', 22],
    ]]]);
    expect(importExcel(x, 'LC').rows.map(r => [r.cableNumber, r.length])).toEqual([['0001', 18], ['0003', 22]]);
    expect(importExcel(x, 'MPO').rows.map(r => r.cableNumber)).toEqual(['0002']);
  });

  it('recognizes a current type column preceding a later revised type and excludes unknown revisions', () => {
    const x = book([['Fiber', [
      ['线缆类型', '变更后线缆类型', '线号', '长度'],
      ['MPO', 'LC', '007', 18], ['LC', '待定', '008', 19],
    ]]]);
    expect(importExcel(x, 'LC').rows.map(r => r.cableNumber)).toEqual(['007']);
    expect(() => importExcel(x, 'MPO')).toThrow();
  });
});

it('does not treat a device note about a rack U position as a second header for route arithmetic', () => {
  const x = importExcel(book([['Fiber', [
    ['设备说明', 'ODF位置', '线长', '线长', '线缆类型'],
    ['设备在对应机柜，见 U位 标记', '', '', '', ''],
    ['设备在对应机柜，见 U位 标记', '', '', '', ''],
    ['设备在对应机柜，见 U位 标记', '', 15, 20, 'LC'],
  ]]]), 'LC');
  expect(x.rows).toMatchObject([{ source: { rowNumber: 4 }, length: 15 }]);
  expect(x.metadata.detectedColumns.length).not.toContain('+ 50m');
});
