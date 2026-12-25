import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';

import { parseEmbeddedCableTypeLength } from './cable-length';
import { importExcel } from './import-excel';
import { isReferenceSheet } from './integrity';

function makeWorkbook(
  sheets: Array<[string, unknown[][]]>,
  configure?: (sheet: XLSX.WorkSheet, name: string) => void,
) {
  const workbook = XLSX.utils.book_new();
  for (const [name, rows] of sheets) {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    configure?.(sheet, name);
    XLSX.utils.book_append_sheet(workbook, sheet, name);
  }
  const bytes = new Uint8Array(
    XLSX.write(workbook, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer,
  );
  return {
    bytes,
    fileName: 'phase4-regression.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    includeIntegrity: true,
  };
}

describe('Phase-4 general optimizations and code-review boundary guards', () => {
  describe('BOM / numbered consumable sheets and PivotTable summaries', () => {
    it.each([
      '耗材统计1',
      '耗材统计2',
      '耗材统计(1)',
      '耗材汇总表2',
      'Consumables Summary 1',
    ])('treats numbered consumable summary sheet %s as reference sheet', name => {
      expect(isReferenceSheet(name)).toBe(true);
    });

    it('does not treat a real cabling sheet mentioning consumables area as a reference sheet', () => {
      expect(isReferenceSheet('耗材区布线表')).toBe(false);
    });

    it('skips numbered 耗材统计1 and PivotTable summary sheets while importing real cabling sheets', () => {
      const input = makeWorkbook([
        ['耗材统计1', [
          ['行标签', '长度', '求和项:数量'],
          ['LC-LC,SM', 10, 393],
          ['MPO,MM', 20, 152],
        ]],
        ['汇总透视', [
          ['行标签', '线缆类型', '长度', '求和项:数量'],
          ['LC-LC,SM', 'LC-LC,SM', 15, 88],
        ]],
        ['OOB Cabling', [
          ['A端设备', 'Z端设备', '线缆类型', '线号', '长度'],
          ['SW-1', 'SW-2', 'LC-LC,SM', '01', 12],
        ]],
      ]);

      const result = importExcel(input, 'LC');
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({ cableNumber: '01', length: 12 });
      expect(result.metadata.sheetNames).toEqual(['OOB Cabling']);
      expect(result.metadata.integrity?.sheets[0].issues[0]?.reason).toContain('非线路汇总表');
      expect(result.metadata.integrity?.sheets[1].issues[0]?.reason).toContain('透视汇总表');
    });
  });

  describe('Length-diff exclusion, disconnected side BOM truncation, and non-ODF dual-length guard', () => {
    it('ignores 长度差 / Length Diff columns instead of triggering sumFirstTwoPlus50 on non-ODF sheets', () => {
      const input = makeWorkbook([
        ['PSW-ASW Cabling', [
          ['A End', '', 'Z End', '', 'Cable Type', 'Length', 'QTY', 'Remark', ''],
          ['Device', 'Port', 'Device', 'Port', '', '', '', '', ''],
          ['设备名', '端口', '设备名', '端口', '线缆类型', '长度', '数量', '备注', '长度差'],
          ['PSW-1', 'Eth1/1', 'ASW-1', 'Eth1/49', 'MPO,MM,100G', 15, 1, 'ok', ''],
          ['PSW-1', 'Eth1/2', 'ASW-2', 'Eth1/49', 'MPO,MM,100G', 20, 1, 'ok', 5],
        ]],
      ]);

      const result = importExcel(input, 'MPO');
      expect(result.rows.map(r => [r.length, r.lengthIssue])).toEqual([
        [15, undefined],
        [20, undefined],
      ]);
    });

    it('truncates disconnected right-hand BOM summary columns so main Length is preserved', () => {
      const input = makeWorkbook([
        ['RPDU cabling', [
          ['A End', '', 'Z End', '', 'Cable Type', 'Length', 'QTY', 'Remark', '', '', '', ''],
          ['Device', 'Port', 'Device', 'Port', '', '', '', '', '', '', '', ''],
          ['设备名', '端口', '设备名', '端口', '线缆类型', '长度', '数量', '备注', '', '线缆类型', '线长', '数量'],
          ['SW-1', '1', 'rPDU-1', 'NET', 'RJ45 Cat5E (Red)', 40, 1, '', '', 'RJ45 Cat5E (Red)', 3, 634],
          ['SW-1', '2', 'rPDU-2', 'NET', 'RJ45 Cat5E (Red)', 45, 1, '', '', 'RJ45 Cat5E (Red)', '2台', 2],
          ['SW-1', '3', 'rPDU-3', 'NET', 'RJ45 Cat5E (Red)', 25, 1, '', '', '', '', ''],
        ]],
      ]);

      const result = importExcel(input, 'Cat 5e');
      expect(result.rows.map(r => [r.length, r.lengthIssue])).toEqual([
        [40, undefined],
        [45, undefined],
        [25, undefined],
      ]);
    });

    it('uses populated 长度 column when a plain non-ODF sheet has a 100%-empty duplicate Length column', () => {
      const input = makeWorkbook([
        ['OOB', [
          ['A End', 'Z End', 'Cable Type', 'Length', 'QTY', '路由', '长度', '线号'],
          ['A端设备', 'B端设备', '线缆类型', '长度', '数量', '路由', '长度', '线号'],
          ['ATS-1', 'OAW-1', '黄网', '', 1, '直连', 10, '#7'],
          ['ATS-1', 'OAW-2', '红网', '', 1, '直连', 15, '#8'],
        ]],
      ]);

      const result = importExcel(input, 'Cat 5e');
      expect(result.rows.map(r => [r.cableNumber, r.length, r.lengthIssue])).toEqual([
        ['#7', 10, undefined],
        ['#8', 15, undefined],
      ]);
    });
  });

  describe('ODF unused whole-sheet columns, variable-hop ODF sheets, and non-overlapping segment DP', () => {
    it('skips a 100%-empty middle ODF length column when >=2 populated ODF length columns exist', () => {
      const input = makeWorkbook([
        ['DSW-PSW', [
          ['A End', 'LC-LC SM patch cord', 'C2-2-ODF', 'C1-1-ODF', 'LC-LC SM patch cord', 'Z End', 'Cable Type', 'Length'],
          ['Device', 'length(m)', 'Port', 'Port', 'length(m)', 'Device', '', ''],
          ['设备名', '长度', '端口', '端口', '长度', '设备名', '线缆类型', '长度'],
          ['DSW-1', 10, '01', '01', '', 'PSW-1', 'LC-LC,SM', 5],
          ['DSW-1', 15, '02', '02', '', 'PSW-2', 'LC-LC,SM', 20],
        ]],
      ]);

      const result = importExcel(input, 'LC');
      expect(result.rows.map(r => [r.length, r.lengthIssue])).toEqual([
        [65, undefined],
        [85, undefined],
      ]);
    });

    it('still flags LENGTH_MISSING on a 2-column ODF sheet when the entire 2nd length column is blank', () => {
      const input = makeWorkbook([
        ['OOB Cross', [
          ['A End', 'ODF1', 'ODF2', 'Z End', 'Cable Type'],
          ['Device', 'length(m)', 'length(m)', 'Device', '线缆类型'],
          ['SW-1', 10, '', 'SW-2', 'LC-LC,SM'],
        ]],
      ]);

      const result = importExcel(input, 'LC');
      expect(result.rows[0].length).toBeNull();
      expect(result.rows[0].lengthIssue?.code).toBe('LENGTH_MISSING');
    });

    it('supports variable-hop 3-length ODF sheets (4-ODF rows and 2-ODF rows) while flagging 1-length rows', () => {
      const input = makeWorkbook([
        ['OOB crossing', [
          ['A End', 'A End - ODF', '', 'B End - ODF', '', 'Y End - ODF', '', 'Z End - ODF', '', 'Z End', 'Cable Type'],
          ['Device', 'Device', '线长', 'Device', '线长', 'Device', '线长', 'Device', '线长', 'Device', ''],
          ['设备名', '设备名', '', '设备名', '', '设备名', '', '设备名', '', '设备名', '线缆类型'],
          ['OBW-1', 'ODF-A', 15, 'ODF-B', '', 'ODF-Y', 15, 'ODF-Z', 25, 'OPW-1', '10G,LC-LC,SM'],
          ['OBW-2', 'ODF-A', 10, '', '', '', '', 'ODF-Z', 20, 'OPW-2', '1G,LC-LC,SM'],
          ['OBW-3', 'ODF-A', 10, '', '', '', '', 'ODF-Z', '', 'OPW-3', '1G,LC-LC,SM'],
        ]],
      ]);

      const result = importExcel(input, 'LC');
      expect(result.rows.map(r => [r.length, r.lengthIssue?.code ?? null])).toEqual([
        [80, null],
        [80, null],
        [null, 'LENGTH_MISSING'],
      ]);
    });

    it('pairs multi-segment ODF columns without crossing intervals when orphan blank OTN columns sit in between', () => {
      const input = makeWorkbook([
        ['Horizntal Cabling', [
          ['A End', 'OTN-1', 'length(m)', '线号', 'OTN-2', 'length(m)', 'ODF1', 'length(m)', '线号', 'ODF2', '线号', 'Z End', 'Cable Type', 'Length', '线号'],
          ['BSR-1', 'OTN-A', 25, '#5', 'OTN-B', '', 'ODF-1', 15, '#7', 'ODF-2', '', 'BSR-2', '100G SM LC', 10, '#11'],
        ]],
      ]);

      const result = importExcel(input, 'LC');
      expect(result.rows.map(r => [r.cableNumber, r.length, r.lengthIssue])).toEqual([
        ['#5', 25, undefined],
        ['#7', 15, undefined],
        ['#11', 10, undefined],
      ]);
    });
  });

  describe('Direct-connect rows inside mixed ODF sheets', () => {
    it('uses directColumn at cableTypeCol + 1 when all ODF columns are blank, and blocks when an ODF column is populated', () => {
      const input = makeWorkbook([
        ['Horizontal Cabling', [
          ['A End', 'ODF', 'A1-ODF', 'ODF2', 'B1-ODF', 'Z End', 'Cable Type', 'Length'],
          ['Device', 'length(m)', 'Device', 'length(m)', 'Device', 'Device', '', ''],
          ['设备名', 'length(m)', 'Device', 'length(m)', 'Device', '设备名', '线缆类型', '长度'],
          ['CSR-1', 5, 'ODF1', 10, 'ODF2', 'TSW-1', 'LC-LC,SM', 20],
          ['SW-1', '', '', '', '', 'SW-2', 'LC-LC,SM', 5],
          // Broken ODF row: lengthCols[0..1] are blank, but trailing ODF col B1-ODF is populated -> MUST NOT use directColumn!
          ['SW-3', '', '', '', 'ODF-B1', 'SW-4', 'LC-LC,SM', 5],
        ]],
      ]);

      const result = importExcel(input, 'LC');
      expect(result.rows.map(r => [r.length, r.lengthIssue?.code ?? null])).toEqual([
        [65, null],
        [5, null],
        [null, 'LENGTH_MISSING'],
      ]);
    });

    it('uses a mutually exclusive dedicated direct length column before Cable Type, never hijacking a 3rd ODF hop', () => {
      const input = makeWorkbook([
        ['水平', [
          ['A端设备', 'length(m)', 'A-ODF', 'B-ODF', 'length(m)', 'MPO- length(m)', 'B端设备', '线缆类型'],
          ['设备名', '长度', 'Device', 'Device', '长度', '长度', '设备名', '线缆类型'],
          ['SW-1', 10, 'ODF1', 'ODF2', 15, '', 'SW-2', 'LC-LC,SM'],
          ['SW-3', '', '', '', '', '20m', 'SW-4', 'MPO-MPO,MM'],
        ]],
      ]);

      const mpo = importExcel(input, 'MPO');
      expect(mpo.rows.map(r => [r.length, r.lengthIssue])).toEqual([[20, undefined]]);
      const lc = importExcel(input, 'LC');
      expect(lc.rows.map(r => [r.length, r.lengthIssue])).toEqual([[75, undefined]]);

      // Negative guard: when the 3rd length column co-occurs on the same row as
      // the first two ODF lengths, it is a 3rd hop and MUST NOT rescue a row missing cols 1-2.
      const coOccurring = makeWorkbook([
        ['水平', [
          ['A端设备', 'ODF1 length(m)', 'ODF2 length(m)', 'ODF3 length(m)', 'B端设备', '线缆类型'],
          ['设备名', '长度', '长度', '长度', '设备名', '线缆类型'],
          ['SW-1', 10, 15, 20, 'SW-2', 'LC-LC,SM'],
          ['SW-3', '', '', 25, 'SW-4', 'LC-LC,SM'],
        ]],
      ]);
      const lcCo = importExcel(coOccurring, 'LC');
      expect(lcCo.rows.map(r => [r.length, r.lengthIssue?.code ?? null])).toEqual([
        [75, null],
        [null, 'LENGTH_MISSING'],
      ]);
    });

    it('treats horizontal merge marked 直连 spanning the 2nd ODF length column as direct link without +50m', () => {
      const input = makeWorkbook([
        ['Horizontal cabling', [
          ['A端设备', 'length(m)', 'ODF1', 'ODF2', 'length(m)', 'B端设备', '线缆类型'],
          ['A端设备', 'length(m)', 'Device', 'Device', 'length(m)', 'B端设备', '线缆类型'],
          ['BSW-1', '15', '直连', '', '', 'BSW-2', 'MPO,MM'],
          ['BSW-3', '10', 'ODF-A', 'ODF-B', '20', 'BSW-4', 'MPO,MM'],
        ]],
      ], sheet => {
        sheet['!merges'] = [XLSX.utils.decode_range('C3:E3')];
      });

      const result = importExcel(input, 'MPO');
      expect(result.rows.map(r => [r.length, r.lengthIssue])).toEqual([
        [15, undefined],
        [80, undefined],
      ]);
    });
  });

  describe('Embedded length suffix in CABLE TYPE when no length column exists', () => {
    it('extracts unambiguous trailing patch-cord length suffixes and rejects km/range/ambiguous specs', () => {
      expect(parseEmbeddedCableTypeLength('MPO-SM-10M')).toBe(10);
      expect(parseEmbeddedCableTypeLength('SM-LC-15M')).toBe(15);
      expect(parseEmbeddedCableTypeLength('SM-LC-3M')).toBe(3);
      expect(parseEmbeddedCableTypeLength('RJ45 Cat5E(Red) 15m')).toBe(15);
      expect(parseEmbeddedCableTypeLength('MM-LC-2.5M')).toBe(2.5);
      // Negative boundaries: km reach, ranges, inequalities, zero, plain type
      expect(parseEmbeddedCableTypeLength('100G-SM/LC/10KM')).toBeNull();
      expect(parseEmbeddedCableTypeLength('SM-LC 10m/15m')).toBeNull();
      expect(parseEmbeddedCableTypeLength('SM-LC 5-10M')).toBeNull();
      expect(parseEmbeddedCableTypeLength('SM-LC <5m')).toBeNull();
      expect(parseEmbeddedCableTypeLength('MPO-SM-0M')).toBeNull();
      expect(parseEmbeddedCableTypeLength('LC-LC,SM')).toBeNull();
    });

    it('imports Port Map sheets using embedded CABLE TYPE length only when no length column exists', () => {
      const noLenCol = makeWorkbook([
        ['Port Map', [
          ['DEVICE NAME', 'RACK', 'PORT NO.', 'Z DEVICE', 'CABLE TYPE', 'QTY', 'CABLE NO.'],
          ['CORE-1', 'R01', 'Eth1/1', 'AGG-1', 'SM-LC-15M', 1, '49'],
          ['CORE-1', 'R01', 'Eth1/2', 'AGG-1', '100G-SM/LC/10KM', 1, '50'],
        ]],
      ]);
      const resNoCol = importExcel(noLenCol, 'LC');
      expect(resNoCol.rows.map(r => [r.cableNumber, r.length, r.lengthIssue?.code ?? null])).toEqual([
        ['49', 15, null],
        ['50', null, 'LENGTH_MISSING'],
      ]);

      // When a length column DOES exist, blank cell MUST remain LENGTH_MISSING (never backfilled from type)
      const withLenCol = makeWorkbook([
        ['Port Map', [
          ['DEVICE NAME', 'CABLE TYPE', 'Length', 'CABLE NO.'],
          ['CORE-1', 'SM-LC-15M', '', '49'],
        ]],
      ]);
      const resWithCol = importExcel(withLenCol, 'LC');
      expect(resWithCol.rows[0].length).toBeNull();
      expect(resWithCol.rows[0].lengthIssue?.code).toBe('LENGTH_MISSING');
    });
  });
});
