import { describe, expect, it } from 'vitest';
import { buildCableLabel, cableNumberFromCableLabel, defaultLimitForCableType } from './cable-rules';
import { mapImportedRows, type MapImportedRowsOptions } from './record-mapper';
import type { CableImportRow, CableType, ReportDraft } from './model';
import {
  CableLabelSchema,
  CableNumberSchema,
  ReportDraftSchema,
  reportDraftValidationMessage,
} from './schema';

function draftFor(cableType: CableType, cableLabel: string): ReportDraft {
  return {
    revision: 1, cableType, site: 'EX-00',
    records: [{
      id: 'label-1', cableLabel,
      cableNumber: cableNumberFromCableLabel(cableLabel, cableType),
      limit: defaultLimitForCableType(cableType),
      length: 10, result: 'PASS', nextMargin: 1,
      dateTime: '10-07-2026 09:00:00 AM',
    }],
  };
}

function row(cableNumber: string): CableImportRow {
  return {
    cableNumber, cableTypeText: '黄网', length: 10,
    dateTime: null, sourceLabel: null, bandwidth: null,
    source: { sheetName: 'Sample', rowNumber: 1, expansionIndex: 0, rule: 'cat5e-oob' },
  };
}

describe('long cable identifiers', () => {
  it.each([
    ['Cat 5e', '#0000(console)'],
    ['Cat 5e', '#AAA-A0-000-A00-0.AA00-A0-000-A00_00.AA00-00(console)'],
    ['Cat 5e (Vertical Cabling)', 'A0-0.AA00-A00.00.AA00-00-00'],
    ['LC', '#AAA-A-A0-A0-A0-0.AA00-A0-0-A00_00.AA00-Aaaaaaaa00'],
    ['MPO', '#AAA-AA-AAA-A0-0.AA00-A0-0-A00_0.AA00-AaaaaaaAaaaaaaAaaaaaaa 0/00'],
  ] as const)('preserves %s label %s and its number', (type, label) => {
    const draft = draftFor(type, label);
    expect(ReportDraftSchema.parse(draft)).toEqual(draft);
  });

  it('retains leading zeros and the console suffix exactly once', () => {
    const number = '0000-R01_0007/0003';
    const label = '#' + number + '(console)';
    expect(buildCableLabel(row(number), 'Cat 5e')).toBe(label);
    expect(buildCableLabel(row(label), 'Cat 5e')).toBe(label);
    expect(cableNumberFromCableLabel(label, 'Cat 5e')).toBe(number);
  });

  it('keeps campus, rack, port and zeros in full mode and preserves legacy defaults', () => {
    const options: MapImportedRowsOptions = {
      cableType: 'Cat 5e (Vertical Cabling)', startingDateTime: '10-07-2026 09:00:00 AM',
      random: { next: () => 0.5 }, idFactory: (_, index) => String(index),
    };
    const labels = ['ZZ000_A0-1_A07-24-1', 'ZZ001_A0-1_A07-24-10', '0000_R00_01.0000.AA00-00-00'];
    const rows = labels.map((label, index) => row(index === 0 ? label : '#' + label));
    const full = mapImportedRows(rows, { ...options, verticalLabelFormat: 'full' });
    expect(full.map(record => [record.cableLabel, record.cableNumber]))
      .toEqual(labels.map(label => [label, label]));
    expect(ReportDraftSchema.parse({
      revision: 1, cableType: options.cableType, site: 'EX-00', records: full,
    }).records).toEqual(full);

    const legacy = mapImportedRows(rows, { ...options, verticalLabelFormat: 'legacy' });
    expect(legacy).toEqual(mapImportedRows(rows, options));
    expect(legacy.map(record => record.cableLabel))
      .toEqual(['A0-1_A07-24-1', 'A07-24-10', 'R00_01.0000.AA00-00-00']);

    const [tooLong] = mapImportedRows([row('0000_' + '0'.repeat(61))], {
      ...options, verticalLabelFormat: 'full',
    });
    expect(tooLong.cableLabel).toHaveLength(66);
    expect(CableLabelSchema.safeParse(tooLong.cableLabel).success).toBe(false);
  });

  it('checks both the character limit and the printed width including the LC prefix', () => {
    const exact = '0'.repeat(65);
    expect(CableNumberSchema.parse(exact)).toBe(exact);
    expect(CableNumberSchema.safeParse(exact + '0').success).toBe(false);
    expect(ReportDraftSchema.parse(draftFor('LC', exact)).records[0].cableLabel).toBe(exact);
    expect(reportDraftValidationMessage(draftFor('LC', exact + '0')))
      .toContain('第 1 条记录：Cable Label 不能超过 65 个字符');
    expect(CableLabelSchema.parse('W'.repeat(40))).toBe('W'.repeat(40));
    expect(reportDraftValidationMessage(draftFor('LC', 'W'.repeat(41))))
      .toContain('第 1 条记录：Cable Label 过宽');
    expect(CableLabelSchema.safeParse('#00001234-R03_0001/07(中文)').success).toBe(false);
  });
});
