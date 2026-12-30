import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';

import { defaultRecordIdFactory, mapImportedRows } from '@/domain/report/record-mapper';
import { toImportExcelApiFailure } from './errors';
import { importExcel, ImportExcelError } from './import-excel';

const blank = readFileSync('tests/fixtures/excel/carege-v1.xlsx');
const input = { fileName: 'renamed.xlsx', mimeType: '', includeIntegrity: true, bytes: blank };
const template = XLSX.read(blank, { cellNF: true, sheetStubs: true });
function load(details: unknown[][], project: unknown[] = ['lab-001', 'Cat 5e'], hidden = false) {
  const book = XLSX.read(blank);
  XLSX.utils.sheet_add_aoa(book.Sheets['CAREGE 项目'], [project], { origin: 'B6' });
  XLSX.utils.sheet_add_aoa(book.Sheets['线缆明细'], details, { origin: 'A2' });
  if (hidden) XLSX.utils.book_set_sheet_visibility(book, '线缆明细', 1);
  // A second plausible table in a note sheet is not a set of report rows.
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['线缆类型', '线号', '线长'], ['红', 'EXAMPLE', 12],
  ]), '补充说明');
  return importExcel({ ...input, bytes: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) }, 'MPO');
}

describe('downloadable single-sheet CAREGE template', () => {
  const bytes = readFileSync('public/templates/carege-v2.xlsx');
  function loadSingle(project: string[], rows: unknown[][]) {
    const book = XLSX.read(bytes);
    const sheet = book.Sheets['CAREGE 布线'];
    XLSX.utils.sheet_add_aoa(sheet, [project], { origin: 'A2' });
    XLSX.utils.sheet_add_aoa(sheet, rows, { origin: 'A5' });
    return importExcel({ ...input, bytes: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) }, 'MPO');
  }

  it('ships only the two project headers and five detail headers, with no records', () => {
    const book = XLSX.read(bytes, { cellNF: true, sheetStubs: true });
    expect(book.SheetNames).toEqual(['CAREGE 布线']);
    expect(book.Workbook?.Sheets?.[0]?.Hidden).toBe(0);
    const sheet = book.Sheets['CAREGE 布线'];
    expect(Object.keys(sheet).filter(key => sheet[key]?.v != null).map(key => sheet[key].v))
      .toEqual(['项目号 (Site) *', '线缆类型 *', '线号 *', '长度 (m) *', 'Cat 5e 黄网',
        '垂直数量 (QTY)', 'MPO 带宽 (G)']);
    for (const cell of ['A2', 'A5', 'A10004']) expect(sheet[cell].z).toBe('@');
    expect(() => importExcel({ ...input, bytes }, 'LC')).toThrow(/A2.*项目号/);
  });

  it('leaves the start on the page and uses the existing result and time rules', () => {
    const result = loadSingle(['lab-001', 'Cat 5e'], [['0007-A', 10.1, '是'], [], ['0009', 2.2]]);
    expect(result.metadata.templateProject).toStrictEqual({ site: 'LAB-001', cableType: 'Cat 5e' });
    expect(result.metadata.integrity?.sheets[0]).toMatchObject({ recognized: 2, imported: 2 });
    expect(result.rows.map(row => row.source.rowNumber)).toEqual([5, 7]);
    for (const row of result.rows) {
      expect(row.dateTime).toBeNull();
      expect(row).not.toHaveProperty('importedResult');
      expect(row).not.toHaveProperty('importedMargin');
    }
    const records = mapImportedRows(result.rows, {
      cableType: 'Cat 5e', startingDateTime: '07-07-2026 10:11:12 AM',
      random: { next: () => 0 }, idFactory: defaultRecordIdFactory,
    });
    expect(result.rows.map(row => row.length)).toEqual([10.1, 2.2]);
    expect(records[0]).toMatchObject({ cableLabel: '#0007-A(console)', length: 9.8,
      dateTime: '07-07-2026 10:11:12 AM', timeSource: 'generated', result: 'FAIL' });
    expect(records[1]).toMatchObject({ cableLabel: '#0009', length: 2.1, result: 'PASS' });
  });

  it.each(['Cat 5e', 'Cat 5e (Vertical Cabling)', 'LC', 'MPO'] as const)(
    'samples nominal %s lengths once per expanded record, with no input mutation', type => {
      const vertical = type === 'Cat 5e (Vertical Cabling)';
      const { rows } = loadSingle(['SITE', type], vertical
        ? [['0007A', 74, '', 3]]
        : [['0007A', 74], ['0007B', 74], ['0007C', 74]]);
      const original = structuredClone(rows);
      // Two time intervals, then (length, margin band, margin) for each row.
      const draws = [0, 0, 0, 0.1, 0.2, 0.5, 0.1, 0.2, 0.99999, 0.1, 0.2];
      const options = {
        cableType: type, startingDateTime: '07-07-2026 09:00:00 AM',
        random: { next: () => draws.shift()! }, idFactory: defaultRecordIdFactory,
      };
      const records = mapImportedRows(rows, options);
      expect(records.map(r => r.length)).toEqual([71.8, 74, 76.2]);
      expect(draws).toHaveLength(0);
      expect(rows).toEqual(original);
      if (vertical) expect(records.map(r => r.cableNumber)).toEqual(['0007A-1', '0007A-2', '0007A-3']);
      const exact = mapImportedRows(rows, {
        ...options, preserveLengths: true, random: { next: () => 0 },
      });
      expect(exact.map(r => r.length)).toEqual([74, 74, 74]);
    },
  );

  it('scales before rounding, clamps 5 cm and upper schema limit, and draws once for a paired LC label', () => {
    const { rows } = loadSingle(['LAB', 'LC'], [['0001-A & 0001-B', 10.05], ['0002', 0.05], ['0003', 99999.9]]);
    expect(rows.map(r => r.length)).toEqual([10.05, 0.05, 99999.9]);
    const draws = [0, 0, 0, 0.1, 0.2, 0, 0.1, 0.2, 0.99999, 0.1, 0.2];
    const records = mapImportedRows(rows, {
      cableType: 'LC', startingDateTime: '07-07-2026 09:00:00 AM',
      random: { next: () => draws.shift()! }, idFactory: defaultRecordIdFactory,
    });
    expect(records[0].cableLabel).toBe('#0001-A & #0001-B');
    expect(records.map(r => r.length)).toEqual([9.7, 0.1, 99999.9]);
  });

  it.each([
    [['LAB'], [['0007', 1]], /B2.*线缆类型/],
    [['LAB', 'LC'], [], /A5.*线号.*B5.*长度/],
    [['LAB', 'LC'], [['', 1]], /A5.*线号/],
    [['LAB', 'MPO'], [['007', 3], [], ['007A']], /B7.*长度/],
    [['LAB', 'MPO'], [['001', 0]], /B5.*长度/],
    [['LAB', 'LC'], [['001', 2, '是']], /C5.*黄网/],
    [['LAB', 'Cat 5e (Vertical Cabling)'], [['002', 1, '', 5001]], /D5.*数量/],
    [['LAB', 'MPO'], [['003', 1, '', '', 10000]], /E5.*带宽/],
  ] as const)('reports exact single-sheet cell for case %#', (project, rows, message) => {
    expect(() => loadSingle([...project], rows.map(row => [...row]))).toThrow(message);
  });
});

describe('compatibility with the original two-sheet CAREGE template', () => {
  it('simulates nominal rows while keeping supplied per-row test data fixed', () => {
    const { rows } = load([
      ['0001', 74], ['0002', 74, '', '', 0], ['0003', 74, '', 'PASS'],
      ['0004', 74, '2026-07-07 10:11:12'],
    ], ['LAB', 'LC', '2026-07-07 09:00:00']);
    const records = mapImportedRows(rows, {
      cableType: 'LC', startingDateTime: '07-07-2026 09:00:00 AM',
      random: { next: () => 0 }, idFactory: defaultRecordIdFactory,
    });
    expect(records.map(r => r.length)).toEqual([71.8, 74, 74, 74]);
    expect(records[1].nextMargin).toBe(0);
    expect(records[2].resultSource).toBe('imported');
    expect(records[3].timeSource).toBe('imported');
  });

  it('ships empty, with text identifiers and the public field names', () => {
    expect(template.SheetNames).toEqual(['CAREGE 项目', '线缆明细']);
    const sheet = template.Sheets['线缆明细'];
    expect(['B5', 'C5', 'D5'].map(key => template.Sheets['CAREGE 项目'][key].v))
      .toEqual(['项目号 (Site) *', '线缆类型 *', '起始测试时间']);
    expect('ABCDEFGH'.split('').map(col => sheet[col + '1'].v))
      .toEqual(['线号 *', '长度 (m) *', '测试时间', '测试结果', '测试余量 (dB)',
        'Cat 5e 黄网', '垂直数量 (QTY)', 'MPO 带宽 (G)']);
    expect(sheet.A2.z).toBe('@');
    expect(sheet.A10001.z).toBe('@');
    expect(() => importExcel(input, 'Cat 5e')).toThrow(/B6.*项目号/);
  });

  it('keeps entered values, skips empty lines and counts expanded records separately', () => {
    const result = load([
      ['0001-A', 12.5, '2026-07-07 15:06:07', 'FAIL', 0],
      ['  '],
      ['R02-009', 5, '', '', '', '', 3],
    ], ['lab-007', 'Cat 5e (Vertical Cabling)', '2026-07-07 09:00:00']);
    expect(result.metadata.templateProject).toEqual({
      site: 'LAB-007', cableType: 'Cat 5e (Vertical Cabling)',
      startingDateTime: '07-07-2026 09:00:00 AM',
    });
    expect(result.rows.map(row => row.cableNumber))
      .toEqual(['0001-A', 'R02-009-1', 'R02-009-2', 'R02-009-3']);
    expect(result.rows[0]).toMatchObject({
      length: 12.5, importedMargin: 0, dateTime: '07-07-2026 03:06:07 PM', importedResult: 'FAIL',
    });
    expect(result.metadata.integrity?.sheets[1]).toMatchObject({
      recognized: 2, expanded: 4, imported: 4,
    });
    expect(result.rows[3].source).toMatchObject({ rowNumber: 4, expansionIndex: 2 });
  });

  it('keeps entered lengths, zero margin and times while applying existing defaults to blanks', () => {
    const result = load([
      ['0007', 100, '', 'PASS', 0, '是'],
      ['0008A', 24, '2026-07-07 10:11:12', '', '', '是'],
    ], ['LAB', 'Cat 5e', '2026-07-07 09:00:00']);
    const project = result.metadata.templateProject!;
    const records = mapImportedRows(result.rows, {
      cableType: project.cableType, startingDateTime: project.startingDateTime!,
      random: { next: () => 0 }, idFactory: defaultRecordIdFactory,
    });
    expect(records[0]).toMatchObject({
      cableLabel: '#0007(console)', length: 100, nextMargin: 0, result: 'PASS',
      resultSource: 'imported', dateTime: '07-07-2026 09:00:00 AM', timeSource: 'generated',
    });
    expect(records[1]).toMatchObject({
      cableLabel: '#0008A(console)', length: 24, result: 'FAIL',
      dateTime: '07-07-2026 10:11:12 AM', timeSource: 'imported',
    });
  });

  it('uses the Excel wall clock for native dates and text pasted into date cells', () => {
    const book = XLSX.read(blank);
    const project = book.Sheets['CAREGE 项目'];
    const details = book.Sheets['线缆明细'];
    XLSX.utils.sheet_add_aoa(project, [['LAB-01', 'LC']], { origin: 'B6' });
    XLSX.utils.sheet_add_aoa(details, [['0001', 17.6], ['0002', 2.2]], { origin: 'A2' });
    const z = 'yyyy-mm-dd hh:mm:ss';
    project.D6 = { t: 'n', v: 46210 + 9 / 24, z };
    details.C2 = { t: 'n', v: 46210 + (11 * 3600 + 23 * 60 + 45) / 86400, z };
    details.C3 = { t: 's', v: '2026-07-07 11:24:46', z };
    const result = importExcel({ ...input, bytes: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) }, 'MPO');
    expect(result.metadata.templateProject?.startingDateTime).toBe('07-07-2026 09:00:00 AM');
    expect(result.rows.map(row => row.dateTime)).toEqual([
      '07-07-2026 11:23:45 AM', '07-07-2026 11:24:46 AM',
    ]);
  });

  it.each([
    [[], ['LAB', 'LC'], /A2.*线号.*长度/],
    [[['001', 2]], ['LAB'], /C6.*线缆类型/],
    [[['001', 2]], ['LAB', 'MPO', '2026-02-30 09:00'], /D6.*起始测试时间/],
    [[['', 1]], ['LAB', 'LC'], /A2.*线号/],
    [[['001', 1], [], ['007A']], ['LAB', 'LC'], /B4.*长度/],
    [[['001', 0]], ['LAB', 'Cat 5e'], /B2.*长度/],
    [[['001', 1, '2026-01-01']], ['LAB', 'LC'], /C2.*测试时间/],
    [[['001', 1, '', '???']], ['LAB', 'LC'], /D2.*测试结果/],
    [[['001', 1, '', '', 101]], ['LAB', 'LC'], /E2.*测试余量/],
    [[['001', 1, '', '', '', '是']], ['LAB', 'LC'], /F2.*黄网/],
    [[['001', 1, '', '', '', '', 5001]], ['LAB', 'Cat 5e (Vertical Cabling)'], /G2.*数量/],
    [[['001', 1, '', '', '', '', '', 10000]], ['LAB', 'MPO'], /H2.*带宽/],
    [[['W'.repeat(65), 1]], ['LAB', 'LC'], /A2.*线号/],
  ] as const)('reports public cell and field for case %#', (details, project, message) => {
    try {
      load(details.map(row => [...row]), [...project]);
      expect.fail('unexpected import');
    } catch (error) {
      if (!(error instanceof ImportExcelError)) throw error;
      expect(toImportExcelApiFailure(error).message).toMatch(message);
    }
  });

  it('does not silently import a hidden detail sheet', () => {
    expect(() => load([['0007', 2]], ['LAB', 'LC'], true)).toThrow(/线缆明细.*隐藏/);
  });
});
