import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';

import { isYellowCat5eType } from '@/domain/report/cable-rules';
import {
  classifyImportedDateTime,
  normalizeImportedDateTime,
} from '@/domain/report/date-time';
import { mapImportedRows } from '@/domain/report/record-mapper';
import { ReportDraftSchema } from '@/domain/report/schema';
import {
  assessScheduleWarnings,
  generateWorkingTimes,
} from '@/domain/report/time-sequence';
import { createImportExcelHandler } from '@/app/api/import-excel/handler';
import { importExcel, IMPORT_LIMITS } from './import-excel';

type SheetSpec = {
  name: string;
  rows: unknown[][];
  hidden?: 0 | 1 | 2;
};

function makeWorkbook(sheets: SheetSpec[], fileName = 'test.xlsx') {
  const workbook = XLSX.utils.book_new();
  const sheetMeta: XLSX.SheetProps[] = [];
  workbook.Workbook = { Sheets: sheetMeta };
  for (const sheet of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(sheet.rows);
    XLSX.utils.book_append_sheet(workbook, ws, sheet.name);
    sheetMeta.push({
      name: sheet.name,
      Hidden: sheet.hidden ?? 0,
    });
  }
  const bytes = new Uint8Array(
    XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }),
  );
  return {
    fileName,
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes,
    includeIntegrity: true,
  };
}

describe('M1: strict QTY validation & zero placeholder skipping across all strategies', () => {
  it('distinguishes no QTY column (default 1) from blank QTY cell (conflict) in Vertical Cabling', () => {
    const withoutQty = importExcel(makeWorkbook([{
      name: 'Vertical Cabling',
      rows: [
        ['Rack&Room', 'RU', '线缆类型', 'Length'],
        ['DE46', 'RU01', '红网', 25],
      ],
    }]), 'Cat 5e (Vertical Cabling)');
    expect(withoutQty.rows.map(r => r.cableNumber)).toEqual(['DE46-01-1']);

    expect(() => importExcel(makeWorkbook([{
      name: 'Vertical Cabling',
      rows: [
        ['Rack&Room', 'RU', '线缆类型', 'QTY', 'Length'],
        ['DE46', 'RU01', '红网', '', 25],
      ],
    }]), 'Cat 5e (Vertical Cabling)')).toThrow(expect.objectContaining({
      code: 'ROW_EVIDENCE_CONFLICT',
      location: 'Vertical Cabling!D2',
    }));
  });

  it.each(['Cat 5e', 'LC', 'MPO'] as const)(
    'skips explicit QTY=0 and unit-suffixed zero placeholders in %s sheets',
    cableType => {
      const sheetName = cableType === 'Cat 5e' ? 'OOB' : 'Fiber';
      const marker = cableType === 'Cat 5e' ? '红网' : cableType;
      const result = importExcel(makeWorkbook([{
        name: sheetName,
        rows: [
          ['线缆类型', '线号', '数量', '长度'],
          [marker, '#01', 1, 12],
          [marker, '#02', 0, 15],
          [marker, '#03', '0条', 18],
          [marker, '#04', '0 pcs', 20],
        ],
      }]), cableType);

      expect(result.rows.map(r => r.cableNumber)).toEqual(['#01']);
      expect(result.metadata.integrity?.sheets[0]).toMatchObject({
        recognized: 4,
        expanded: 1,
        imported: 1,
        skipped: 3,
      });
      const zeroNotes = result.metadata.integrity?.sheets[0].issues.filter(i => (
        i.reason.includes('零数量占位已跳过')
      ));
      expect(zeroNotes).toHaveLength(3);
    },
  );

  it('rejects non-integer/negative/ambiguous QTY in non-vertical sheets when present', () => {
    expect(() => importExcel(makeWorkbook([{
      name: 'OOB',
      rows: [
        ['线缆类型', '线号', '数量', '长度'],
        ['红网', '#01', '2.5', 12],
      ],
    }]), 'Cat 5e')).toThrow(expect.objectContaining({
      code: 'ROW_EVIDENCE_CONFLICT',
      location: 'OOB!C2',
    }));
  });

  it('prefers the cable-block QTY column over unrelated ODF block columns and ignores VLOOKUP device-model columns', () => {
    const withDeviceModelCol = importExcel(makeWorkbook([{
      name: 'OOB',
      rows: [
        ['线缆类型', '线号', '长度', '数量'],
        ['红网', '#01', 10, 'AC51-48C2G-F-RJ'],
        ['红网', '#02', 15, 'LS-12500R-2XL'],
        ['红网', '#03', 20, 'RG-S6930-2C'],
      ],
    }]), 'Cat 5e');
    expect(withDeviceModelCol.rows.map(r => r.cableNumber)).toEqual(['#01', '#02', '#03']);

    const withMultipleQtyHeaders = importExcel(makeWorkbook([{
      name: 'Cross',
      rows: [
        ['A-ODF', '长度', '线号', '数量', 'Z-ODF', '线缆类型', '长度', '线号', 'QTY'],
        ['ODF1', 10, '#01', 'OTN-SW-1_PORT-1', 'ODF2', 'LC', 12, '#02', 1],
        ['ODF1', 10, '#03', 'OTN-SW-1_PORT-2', 'ODF2', 'LC', 12, '#04', 0],
      ],
    }]), 'LC');
    expect(withMultipleQtyHeaders.rows.map(r => r.cableNumber)).toEqual(['#01', '#02']);

    const withRoutingTextUnderQty = importExcel(makeWorkbook([{
      name: 'OOB Cross',
      rows: [
        ['线缆类型', '线号', '长度', 'QTY'],
        ['LC', '#01', 20, '直连'],
        ['LC', '#02', 25, '南桥'],
        ['LC', '#03', 30, '北桥'],
      ],
    }]), 'LC');
    expect(withRoutingTextUnderQty.rows.map(r => r.cableNumber)).toEqual(['#01', '#02', '#03']);
  });
});

describe('M2: unified yellow Cat 5e classification & simulated vs instrument result separation', () => {
  it.each([
    ['黄网', true],
    ['黄网线', true],
    ['Cat5e黄网', true],
    ['Cat 5e Yellow', true],
    ['Cat5e Yellow', true],
    ['Cat5e(Yellow)', true],
    ['Cat5e（Yellow）', true],
    ['Cat 5e (Yellow)', true],
    ['Cat5e-Yellow', true],
    ['Cat5e_Yellow', true],
    ['Cat5e(黄)', true],
    ['Yellow Cat5e', true],
    ['RJ45 Cat 5e (Yellow)', true],
    ['RJ45 Yellow Copper', true],
    ['RJ45 黄网', true],
    ['Yellow', false],
    ['黄色', false],
    ['黄', false],
    ['Cat5e(Yellow) console', false],
    ['红网', false],
    ['Cat5e(Red)', false],
    ['Cat6(Yellow)', false],
    ['LC Yellow', false],
    ['OM3 Yellow', false],
  ] as const)('classifies %s as yellow Cat 5e = %s', (value, expected) => {
    expect(isYellowCat5eType(value)).toBe(expected);
  });

  it('keeps fallback Cat 5e sheet classification unified with (console) label and FAIL simulation', () => {
    const imported = importExcel(makeWorkbook([{
      name: 'Custom Copper Sheet',
      rows: [
        ['线缆类型', '线号', '长度'],
        ['Cat 5e Yellow', '01', 12],
        ['Cat5e黄网', '02', 14],
        ['RJ45 Yellow Copper', '03', 16],
        ['红网', '04', 18],
        ['Yellow', '05', 20],
      ],
    }]), 'Cat 5e');

    expect(imported.rows.map(r => r.cableNumber)).toEqual(['01', '02', '03', '04']);
    const mapped = mapImportedRows(imported.rows, {
      cableType: 'Cat 5e',
      startingDateTime: '10-07-2026 09:00:00 AM',
      random: { next: () => 0.5 },
      idFactory: (_row, idx) => `r-${idx + 1}`,
    });
    expect(mapped.map(r => [r.cableLabel, r.result])).toEqual([
      ['#01(console)', 'FAIL'],
      ['#02(console)', 'FAIL'],
      ['#03(console)', 'FAIL'],
      ['#04', 'PASS'],
    ]);
  });

  it('never overwrites an imported instrument result using cable color', () => {
    const mapped = mapImportedRows([
      {
        cableNumber: '01',
        cableTypeText: 'Cat 5e Yellow',
        length: 12,
        dateTime: '10-07-2026 09:00:00 AM',
        sourceLabel: null,
        bandwidth: null,
        importedResult: 'PASS',
        resultSource: 'imported',
        source: { sheetName: 'OOB', rowNumber: 2, expansionIndex: 0, rule: 'cat5e-oob' },
      },
    ], {
      cableType: 'Cat 5e',
      startingDateTime: '10-07-2026 09:00:00 AM',
      random: { next: () => 0.5 },
      idFactory: () => 'real-1',
    });

    expect(mapped[0].result).toBe('PASS');
    expect(mapped[0].resultSource).toBe('imported');
    expect(mapped[0].cableLabel).toBe('#01(console)');
  });
});

describe('M4: ODF missing/ambiguous lengths never silently drop rows across mixed sheets or record cap', () => {
  it('retains repairable ODF rows even when a normal sheet already imported valid rows', () => {
    const result = importExcel(makeWorkbook([
      {
        name: 'Normal Fiber',
        rows: [
          ['线缆类型', '线号', '长度'],
          ['LC', '#N1', 15],
        ],
      },
      {
        name: 'Cross ODF',
        rows: [
          ['线缆类型', '线号', '长度', '线号', '长度'],
          ['LC', '#O1', '', '#O2', '10/20m'],
          ['LC', '#O3', 20, '#O4', ''],
        ],
      },
    ]), 'LC');

    expect(result.rows.map(r => [r.cableNumber, r.length, r.lengthIssue?.code, r.source.sheetName])).toEqual([
      ['#N1', 15, undefined, 'Normal Fiber'],
      ['#O1', null, 'LENGTH_MISSING', 'Cross ODF'],
      ['#O2', null, 'LENGTH_AMBIGUOUS', 'Cross ODF'],
      ['#O3', 20, undefined, 'Cross ODF'],
      ['#O4', null, 'LENGTH_MISSING', 'Cross ODF'],
    ]);
    expect(result.metadata.repairableLengthCount).toBe(3);
    expect(result.metadata.integrity?.sheets[1]).toMatchObject({
      recognized: 2,
      expanded: 4,
      imported: 4,
      skipped: 0,
      needsRepair: 3,
    });

    // Draft validation MUST block premature full PDF generation until fixed
    const mapped = mapImportedRows(result.rows, {
      cableType: 'LC',
      startingDateTime: '10-07-2026 09:00:00 AM',
      random: { next: () => 0.5 },
      idFactory: (_r, idx) => `id-${idx}`,
    });
    expect(ReportDraftSchema.safeParse({
      revision: 1,
      cableType: 'LC',
      site: 'DE46',
      records: mapped,
    }).success).toBe(false);
  });

  it('throws RECORD_LIMIT_EXCEEDED rather than truncating repairable ODF rows above limit', () => {
    const rows: unknown[][] = [['线缆类型', '线号', '长度', '线号', '长度']];
    for (let i = 1; i <= 4; i++) {
      rows.push(['LC', `#A${i}`, '', `#B${i}`, '']);
    }
    expect(() => importExcel(
      makeWorkbook([{ name: 'Cross', rows }]),
      'LC',
      { ...IMPORT_LIMITS, maxRecords: 5 },
    )).toThrow(expect.objectContaining({ code: 'RECORD_LIMIT_EXCEEDED' }));
  });
});

describe('M5: hidden & veryHidden sheets skipped by default with explicit opt-in', () => {
  const hiddenWorkbook = () => makeWorkbook([
    {
      name: 'OOB',
      rows: [
        ['线缆类型', '线号', '长度'],
        ['红网', '#V1', 10],
      ],
      hidden: 0,
    },
    {
      name: 'OOB Hidden',
      rows: [
        ['线缆类型', '线号', '长度'],
        ['红网', '#H1', 12],
      ],
      hidden: 1,
    },
    {
      name: 'OOB VeryHidden',
      rows: [
        ['线缆类型', '线号', '长度'],
        ['红网', '#VH1', 14],
      ],
      hidden: 2,
    },
  ]);

  it('skips hidden and veryHidden sheets by default and annotates integrity visibility & reason', () => {
    const result = importExcel(hiddenWorkbook(), 'Cat 5e');
    expect(result.rows.map(r => r.cableNumber)).toEqual(['#V1']);
    expect(result.metadata.integrity?.sheets[1]).toMatchObject({
      sheetName: 'OOB Hidden',
      visibility: 'hidden',
      imported: 0,
    });
    expect(result.metadata.integrity?.sheets[1].issues[0].reason).toContain('隐藏工作表');
    expect(result.metadata.integrity?.sheets[2]).toMatchObject({
      sheetName: 'OOB VeryHidden',
      visibility: 'veryHidden',
      imported: 0,
    });
    expect(result.metadata.integrity?.sheets[2].issues[0].reason).toContain('深度隐藏工作表');
  });

  it('includes hidden and veryHidden sheets when explicitly opted in', () => {
    const result = importExcel({
      ...hiddenWorkbook(),
      includeHiddenSheets: true,
    }, 'Cat 5e');
    expect(result.rows.map(r => r.cableNumber)).toEqual(['#V1', '#H1', '#VH1']);
  });

  it('accepts includeHiddenSheets multipart field in the API handler', async () => {
    const wb = hiddenWorkbook();
    const handler = createImportExcelHandler({
      importExcel,
      authenticate: () => null,
    });

    const formData = new FormData();
    formData.set('file', new File([wb.bytes], wb.fileName, { type: wb.mimeType }));
    formData.set('cableType', 'Cat 5e');
    formData.set('includeHiddenSheets', 'true');
    const request = new Request('http://127.0.0.1/api/import-excel', {
      method: 'POST',
      headers: {
        'content-length': '1024',
        'x-carege-integrity': '1',
      },
      body: formData,
    });

    const response = await handler(request);
    expect(response.status).toBe(200);
    const json = await response.json() as { data: { rows: Array<{ cableNumber: string }> } };
    expect(json.data.rows.map(r => r.cableNumber)).toEqual(['#V1', '#H1', '#VH1']);
  });
});

describe('M6: timestamp normalization, preservation of raw values, and invalid/ambiguous isolation', () => {
  it.each([
    ['10-07-2026 09:15:30 AM', '10-07-2026 09:15:30 AM'],
    ['2026-07-10 14:30:05', '10-07-2026 02:30:05 PM'],
    ['2026/07/10 00:05:09', '10-07-2026 12:05:09 AM'],
    ['2026.07.10 09:05', '10-07-2026 09:05:00 AM'],
    ['2026-07-10T18:30:45+02:00', '10-07-2026 06:30:45 PM'],
    ['2026-07-10T18:30:45.500Z', '10-07-2026 06:30:45 PM'],
    ['10-07-2026 18:30:12', '10-07-2026 06:30:12 PM'],
    ['25/06/2026 09:00:00', '25-06-2026 09:00:00 AM'],
    ['07/07/2026 13:45:00', '07-07-2026 01:45:00 PM'],
  ] as const)('normalizes unambiguous timestamp %s -> %s', (input, expected) => {
    expect(normalizeImportedDateTime(input)).toBe(expected);
  });

  it.each([
    ['05/06/2026 09:00:00', 'TIME_AMBIGUOUS'],
    ['05.06.2026 09:00:00', 'TIME_AMBIGUOUS'],
    ['2026-07-10', 'TIME_AMBIGUOUS'],
    ['10-07-2026', 'TIME_AMBIGUOUS'],
    ['not-a-date', 'TIME_INVALID'],
    ['2026-02-30 09:00:00', 'TIME_INVALID'],
    ['2026-07-10 25:00:00', 'TIME_INVALID'],
  ] as const)('rejects ambiguous/invalid timestamp %s as %s', (input, expectedCode) => {
    expect(normalizeImportedDateTime(input)).toBeNull();
    const classified = classifyImportedDateTime(input);
    expect(classified.status).not.toBe('valid');
    if (classified.status !== 'valid') {
      expect(classified.code).toBe(expectedCode);
    }
  });

  it('never mislabels invalid or ambiguous imported timestamps as generated and blocks export', () => {
    const imported = importExcel(makeWorkbook([{
      name: 'OOB',
      rows: [
        ['线缆类型', '线号', '长度', '测试时间'],
        ['红网', '#01', 10, '2026-07-10 18:30:15'],
        ['红网', '#02', 12, '05/06/2026 09:00:00'],
        ['红网', '#03', 14, 'invalid-time'],
        ['红网', '#04', 16, ''],
      ],
    }]), 'Cat 5e');

    expect(imported.metadata.repairableTimeCount).toBe(2);
    expect(imported.rows[0].dateTime).toBe('10-07-2026 06:30:15 PM');
    expect(imported.rows[0].rawDateTime).toBe('2026-07-10 18:30:15');
    expect(imported.rows[1].timeIssue?.code).toBe('TIME_AMBIGUOUS');
    expect(imported.rows[2].timeIssue?.code).toBe('TIME_INVALID');

    const mapped = mapImportedRows(imported.rows, {
      cableType: 'Cat 5e',
      startingDateTime: '10-07-2026 09:00:00 AM',
      random: { next: () => 0 },
      idFactory: (_r, i) => `t-${i + 1}`,
    });

    expect(mapped[0]).toMatchObject({
      dateTime: '10-07-2026 06:30:15 PM',
      timeSource: 'imported',
      rawDateTime: '2026-07-10 18:30:15',
    });
    expect(mapped[1]).toMatchObject({
      dateTime: '05/06/2026 09:00:00',
      timeSource: 'imported-invalid',
      timeIssue: { code: 'TIME_AMBIGUOUS' },
    });
    expect(mapped[2]).toMatchObject({
      dateTime: 'invalid-time',
      timeSource: 'imported-invalid',
      timeIssue: { code: 'TIME_INVALID' },
    });
    expect(mapped[3].timeSource).toBe('generated');

    expect(ReportDraftSchema.safeParse({
      revision: 1,
      cableType: 'Cat 5e',
      site: 'DE46',
      records: mapped,
    }).success).toBe(false);
  });

  it('does not treat upper form metadata like 需求完工时间 over an interface-type column as a test timestamp', () => {
    const imported = importExcel(makeWorkbook([{
      name: 'Sheet1',
      rows: [
        ['施工内容', '布放尾纤', '需求完工时间', ''],
        ['A端设备', '线缆类型', 'B端接口类型', '线长'],
        ['SW1', '单模LC-LC', 'LC-双芯双股', 15],
      ],
    }]), 'LC');
    expect(imported.rows).toHaveLength(1);
    expect(imported.rows[0].dateTime).toBeNull();
    expect(imported.rows[0].timeIssue).toBeUndefined();
  });
});

describe('D1: schedule warnings for off-hours, weekend, future clock, and mixed time sources', () => {
  it('flags off-hours 18:30, weekend, later-than-generation-time, and mixed sources clearly', () => {
    const fixedNow = new Date(2026, 6, 10, 10, 0, 0); // 10-07-2026 10:00:00 AM local

    const offHoursTimes = generateWorkingTimes('10-07-2026 06:30:00 PM', 2, { next: () => 0 });
    expect(offHoursTimes).toEqual(['10-07-2026 06:30:00 PM', '13-07-2026 09:01:00 AM']);

    const warnings = assessScheduleWarnings(
      '10-07-2026 06:30:00 PM',
      [
        { dateTime: offHoursTimes[0], timeSource: 'generated', timeAnchor: 'specified-start' },
        { dateTime: offHoursTimes[1], timeSource: 'generated', timeAnchor: 'scheduled' },
      ],
      fixedNow,
    );
    expect(warnings.map(w => w.code)).toEqual([
      'OFF_HOURS_OR_WEEKEND_START',
      'LATER_THAN_GENERATION_TIME',
    ]);

    const weekendWarnings = assessScheduleWarnings(
      '04-07-2026 10:00:00 AM',
      [{ dateTime: '04-07-2026 10:00:00 AM', timeSource: 'generated', timeAnchor: 'specified-start' }],
      fixedNow,
    );
    expect(weekendWarnings.map(w => w.code)).toEqual(['OFF_HOURS_OR_WEEKEND_START']);

    const cleanPastWeekday = assessScheduleWarnings(
      '09-07-2026 09:30:00 AM',
      [
        { dateTime: '09-07-2026 09:30:00 AM', timeSource: 'generated', timeAnchor: 'specified-start' },
        { dateTime: '09-07-2026 09:31:00 AM', timeSource: 'generated', timeAnchor: 'scheduled' },
      ],
      fixedNow,
    );
    expect(cleanPastWeekday).toEqual([]);
  });
});
