import { expect, test } from 'vitest';
import type { RandomSource } from './random-source';
import {
  assessScheduleWarnings,
  defaultStartingDateTime,
  generateWorkingTimes,
} from './time-sequence';

function sequence(values: readonly number[]): RandomSource {
  let index = 0;
  return {
    next() {
      const value = values[index++];
      if (value === undefined) throw new Error('unexpected random call');
      return value;
    },
  };
}

test('draws the legacy 09:01:00–09:30:59 first time only on request, relative to the base', () => {
  const base = '10-07-2026 09:00:00 AM';
  expect(generateWorkingTimes(base, 1, sequence([]))).toEqual([base]);
  expect(generateWorkingTimes(base, 2, sequence([0, 0, 0]), 'random'))
    .toEqual(['10-07-2026 09:01:00 AM', '10-07-2026 09:01:50 AM']);
  expect(generateWorkingTimes(base, 1, sequence([0.99999, 0.99999]), 'random'))
    .toEqual(['10-07-2026 09:30:59 AM']);
  expect(generateWorkingTimes('10-07-2026 10:11:12 AM', 2, sequence([0, 0.9, 0.99]), 'random'))
    .toEqual(['10-07-2026 10:13:06 AM', '10-07-2026 10:14:36 AM']);
  expect(generateWorkingTimes(base, 0, sequence([]), 'random')).toEqual([]);
});

test('shifts random starts over lunch and weekends while keeping explicit times exact', () => {
  const friday = '10-07-2026 05:59:45 PM';
  expect(generateWorkingTimes(friday, 1, sequence([0, 0, 0, 0]), 'random'))
    .toEqual(['13-07-2026 09:01:00 AM']);
  expect(generateWorkingTimes('10-07-2026 11:59:15 AM', 1, sequence([0, 0, 0, 0]), 'random'))
    .toEqual(['10-07-2026 01:01:00 PM']);
  const saturday = '11-07-2026 12:00:55 PM';
  expect(generateWorkingTimes(saturday, 1, sequence([]), 'specified')).toEqual([saturday]);
  const [dateTime] = generateWorkingTimes(saturday, 1, sequence([0, 0, 0, 0]), 'random');
  expect(dateTime).toBe('13-07-2026 09:01:00 AM');
  const warnings = assessScheduleWarnings(saturday, [
    { dateTime, timeAnchor: 'random-start', timeSource: 'generated' },
  ], new Date(2026, 6, 15));
  expect(warnings[0].message).toContain('随机首条');
  expect(warnings[0].message).not.toContain('精确保留');
});

test('jumps from the morning period across lunch', () => {
  expect(generateWorkingTimes(
    '10-07-2026 11:59:50 AM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '10-07-2026 11:59:50 AM',
    '10-07-2026 01:01:00 PM',
  ]);
});

test('jumps after 18:00 from Friday to Monday', () => {
  expect(generateWorkingTimes(
    '10-07-2026 05:59:50 PM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '10-07-2026 05:59:50 PM',
    '13-07-2026 09:01:00 AM',
  ]);
});

test('uses inclusive 50-second and 90-second interval bounds', () => {
  expect(generateWorkingTimes(
    '10-07-2026 09:00:00 AM',
    2,
    sequence([0]),
  )).toEqual([
    '10-07-2026 09:00:00 AM',
    '10-07-2026 09:00:50 AM',
  ]);

  expect(generateWorkingTimes(
    '10-07-2026 09:00:00 AM',
    2,
    sequence([1 - Number.EPSILON]),
  )).toEqual([
    '10-07-2026 09:00:00 AM',
    '10-07-2026 09:01:30 AM',
  ]);
});

test('preserves a pre-09:00 starting time on the first record and schedules subsequent records in working hours', () => {
  expect(generateWorkingTimes(
    '10-07-2026 08:45:20 AM',
    2,
    sequence([0, 0, 0.5]),
  )).toEqual([
    '10-07-2026 08:45:20 AM',
    '10-07-2026 09:01:30 AM',
  ]);
});

test('rejects invalid real dates and returns no entries for count zero', () => {
  expect(generateWorkingTimes(
    '31-02-2026 09:00:00 AM',
    1,
    sequence([]),
  )).toEqual([]);
  expect(generateWorkingTimes(
    '10-07-2026 09:00:00 AM',
    0,
    sequence([]),
  )).toEqual([]);
});

test('rolls weekend defaultStartingDateTime back to the nearest prior Friday', () => {
  // 2026-07-11 is Saturday, 2026-07-12 is Sunday, 2026-07-10 is Friday
  expect(defaultStartingDateTime(new Date(2026, 6, 11, 14, 30, 0)))
    .toBe('10-07-2026 09:00:00 AM');
  expect(defaultStartingDateTime(new Date(2026, 6, 12, 10, 0, 0)))
    .toBe('10-07-2026 09:00:00 AM');
  expect(defaultStartingDateTime(new Date(2026, 6, 8, 16, 45, 0)))
    .toBe('08-07-2026 09:00:00 AM');
});

test('preserves an explicit weekend startingDateTime on the first record and moves subsequent records forward to Monday', () => {
  expect(generateWorkingTimes(
    '11-07-2026 09:30:00 AM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '11-07-2026 09:30:00 AM',
    '13-07-2026 09:01:00 AM',
  ]);
  expect(generateWorkingTimes(
    '12-07-2026 08:45:00 AM',
    1,
    sequence([]),
  )).toEqual(['12-07-2026 08:45:00 AM']);
});

test('preserves exact off-hours, 18:30, lunch, midnight, cross-day, and EU/US DST transition start times', () => {
  // 18:30:00 PM must never shift to next morning on record 0; record 1 moves to next working day
  expect(generateWorkingTimes(
    '10-07-2026 06:30:00 PM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '10-07-2026 06:30:00 PM',
    '13-07-2026 09:01:00 AM',
  ]);

  // Lunch hour 12:15:47 PM preserved on record 0; record 1 moves to afternoon 13:01+
  expect(generateWorkingTimes(
    '10-07-2026 12:15:47 PM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '10-07-2026 12:15:47 PM',
    '10-07-2026 01:01:00 PM',
  ]);

  // Midnight 12:00:00 AM (00:00:00) on Thursday preserved; record 1 moves to same day 09:01+
  expect(generateWorkingTimes(
    '09-07-2026 12:00:00 AM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '09-07-2026 12:00:00 AM',
    '09-07-2026 09:01:00 AM',
  ]);

  // Late night cross-day rollover on Thursday 11:59:50 PM -> Friday 09:01+ (does not skip Friday)
  expect(generateWorkingTimes(
    '09-07-2026 11:59:50 PM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '09-07-2026 11:59:50 PM',
    '10-07-2026 09:01:00 AM',
  ]);

  // Sunday 11:59:50 PM -> Monday 09:01+
  expect(generateWorkingTimes(
    '12-07-2026 11:59:50 PM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '12-07-2026 11:59:50 PM',
    '13-07-2026 09:01:00 AM',
  ]);

  // EU spring-forward DST Sunday (29-03-2026) and fall-back DST Sunday (25-10-2026)
  expect(generateWorkingTimes(
    '29-03-2026 02:30:15 AM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '29-03-2026 02:30:15 AM',
    '30-03-2026 09:01:00 AM',
  ]);
  expect(generateWorkingTimes(
    '25-10-2026 02:30:15 AM',
    2,
    sequence([0, 0, 0]),
  )).toEqual([
    '25-10-2026 02:30:15 AM',
    '26-10-2026 09:01:00 AM',
  ]);
});
