import {
  formatReportDateTime,
  isOutsideWorkingHoursReportDateTime,
  isWeekendReportDateTime,
  localDateToWallClockUtcMs,
  parseReportDateTime,
  reportDateTimeToUtcMs,
  type ReportDateTimeParts,
} from './date-time';
import type { CableRecord, CableRecordTimeAnchor, FirstTimeMode } from './model';
import type { RandomSource } from './random-source';

type WorkingTime = {
  day: number;
  month: number;
  year: number;
  hour: number;
  minute: number;
  second: number;
};

type CalendarDate = Pick<WorkingTime, 'year' | 'month' | 'day'>;

function toWorkingTime(parts: ReportDateTimeParts): WorkingTime {
  let hour = parts.hour % 12;
  if (parts.ampm === 'PM') hour += 12;
  return { ...parts, hour };
}

function formatWorkingTime(value: WorkingTime): string {
  const ampm = value.hour >= 12 ? 'PM' : 'AM';
  const hour = value.hour % 12 || 12;
  return formatReportDateTime({ ...value, hour, ampm });
}

function toUtcDate(value: CalendarDate): Date {
  return new Date(Date.UTC(value.year, value.month - 1, value.day));
}

function fromUtcDate(date: Date): CalendarDate {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function isWeekendDate(value: CalendarDate): boolean {
  const dayOfWeek = toUtcDate(value).getUTCDay();
  return dayOfWeek === 0 || dayOfWeek === 6;
}

export function normalizeToNearestPriorWeekday(date: Date): Date {
  const normalized = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  );
  while (normalized.getDay() === 0 || normalized.getDay() === 6) {
    normalized.setDate(normalized.getDate() - 1);
  }
  return normalized;
}

export function defaultStartingDateTime(now: Date = new Date()): string {
  const weekday = normalizeToNearestPriorWeekday(now);
  return formatReportDateTime({
    day: weekday.getDate(),
    month: weekday.getMonth() + 1,
    year: weekday.getFullYear(),
    hour: 9,
    minute: 0,
    second: 0,
    ampm: 'AM',
  });
}

function addCalendarDays(value: CalendarDate, days: number): CalendarDate {
  const date = toUtcDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return fromUtcDate(date);
}

function nextWorkingDate(value: CalendarDate): CalendarDate {
  const date = toUtcDate(value);
  do {
    date.setUTCDate(date.getUTCDate() + 1);
  } while (date.getUTCDay() === 0 || date.getUTCDay() === 6);
  return fromUtcDate(date);
}

function startOfPeriod(
  date: CalendarDate,
  hour: number,
  random: RandomSource,
): WorkingTime {
  return {
    ...date,
    hour,
    minute: Math.floor(random.next() * 5) + 1,
    second: Math.floor(random.next() * 60),
  };
}

function moveIntoWorkingHours(
  value: WorkingTime,
  random: RandomSource,
): WorkingTime {
  if (isWeekendDate(value)) {
    return startOfPeriod(nextWorkingDate(value), 9, random);
  }
  const timeInMinutes = value.hour * 60 + value.minute;
  if (timeInMinutes < 9 * 60) {
    return startOfPeriod(value, 9, random);
  }
  if (timeInMinutes >= 12 * 60 && timeInMinutes < 13 * 60) {
    return startOfPeriod(value, 13, random);
  }
  if (timeInMinutes >= 18 * 60) {
    return startOfPeriod(nextWorkingDate(value), 9, random);
  }
  return value;
}

function addInterval(value: WorkingTime, seconds: number): WorkingTime {
  let second = value.second + seconds;
  let minute = value.minute;
  let hour = value.hour;
  let carryDays = 0;

  while (second >= 60) {
    second -= 60;
    minute += 1;
  }
  while (minute >= 60) {
    minute -= 60;
    hour += 1;
  }
  while (hour >= 24) {
    hour -= 24;
    carryDays += 1;
  }

  const nextDate = carryDays > 0 ? addCalendarDays(value, carryDays) : value;
  return {
    year: nextDate.year,
    month: nextDate.month,
    day: nextDate.day,
    hour,
    minute,
    second,
  };
}

export function generatedTimeAnchor(
  index: number,
  mode: FirstTimeMode = 'specified',
): CableRecordTimeAnchor {
  if (index !== 0) return 'scheduled';
  return mode === 'random' ? 'random-start' : 'specified-start';
}

// Explicit starts (including replays) retain the exact second, even outside
// working hours. Only the editor opts into the legacy random first start.
export function generateWorkingTimes(
  startingDateTime: string,
  count: number,
  random: RandomSource,
  mode: FirstTimeMode = 'specified',
): string[] {
  if (count <= 0) return [];

  const parsed = parseReportDateTime(startingDateTime);
  if (!parsed) return [];

  let current = toWorkingTime(parsed);
  if (mode === 'random') {
    // The original 09:01:00–09:30:59 window, relative to the selected base.
    const minutes = 1 + Math.floor(random.next() * 30);
    const seconds = Math.floor(random.next() * 60);
    current = moveIntoWorkingHours(addInterval(current, minutes * 60 + seconds), random);
  }
  const times = [formatWorkingTime(current)];

  for (let index = 1; index < count; index += 1) {
    const interval = Math.floor(random.next() * 41) + 50;
    current = moveIntoWorkingHours(addInterval(current, interval), random);
    times.push(formatWorkingTime(current));
  }

  return times;
}

export type ScheduleWarningCode =
  | 'OFF_HOURS_OR_WEEKEND_START'
  | 'LATER_THAN_GENERATION_TIME'
  | 'MIXED_TIME_SOURCE_CONFLICT';

export type ScheduleWarning = {
  code: ScheduleWarningCode;
  message: string;
};

/**
 * Assesses schedule boundary warnings that require explicit operator confirmation
 * before exporting a PDF report (off-hours/weekend start, timestamps later than
 * current clock, or mixed imported vs generated sources with ordering conflict).
 */
export function assessScheduleWarnings(
  startingDateTime: string,
  records: readonly Pick<CableRecord, 'dateTime' | 'timeSource' | 'timeAnchor'>[],
  now: Date = new Date(),
): ScheduleWarning[] {
  if (records.length === 0) return [];
  const warnings: ScheduleWarning[] = [];

  const hasGenerated = records.some(record => record.timeSource !== 'imported' && record.timeSource !== 'imported-invalid');
  const hasImported = records.some(record => record.timeSource === 'imported');

  if (hasGenerated && parseReportDateTime(startingDateTime)) {
    const weekend = isWeekendReportDateTime(startingDateTime);
    const offHours = isOutsideWorkingHoursReportDateTime(startingDateTime);
    if (weekend || offHours) {
      warnings.push({
        code: 'OFF_HOURS_OR_WEEKEND_START',
        message: records.some(record => record.timeAnchor === 'random-start')
          ? `起始基准（${startingDateTime}）位于工作时段外，随机首条已按工作日时段排程。请核对预览时间。`
          : weekend
          ? `指定起始时间（${startingDateTime}）位于周末：首条将精确保留该时间，后续排程将顺延至下一工作日 09:00 后。`
          : `指定起始时间（${startingDateTime}）位于非常规工作时段（09:00–12:00 / 13:00–18:00 外）：首条将精确保留该时间，后续排程将按工作日时段递增。`,
      });
    }
  }

  const nowWallClockMs = localDateToWallClockUtcMs(now);
  let latestFuture: string | null = null;
  let latestFutureMs = nowWallClockMs;
  let prevMs: number | null = null;
  let hasOrderInversion = false;

  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    const ms = reportDateTimeToUtcMs(record.dateTime);
    if (ms === null) continue;
    if (ms > latestFutureMs) {
      latestFutureMs = ms;
      latestFuture = record.dateTime;
    }
    if (prevMs !== null && ms < prevMs) {
      hasOrderInversion = true;
    }
    prevMs = ms;
  }

  if (latestFuture !== null) {
    warnings.push({
      code: 'LATER_THAN_GENERATION_TIME',
      message: `记录中存在晚于当前系统生成时刻的测试时间（最晚 ${latestFuture}），请核对日期/时区语义后再导出。`,
    });
  }

  if (hasImported && hasGenerated) {
    warnings.push({
      code: 'MIXED_TIME_SOURCE_CONFLICT',
      message: hasOrderInversion
        ? '当前草稿同时包含导入或手动设置的时间与排程生成时间，且记录间存在时间倒序，请核对。'
        : '当前草稿同时包含源表导入时间与排程生成时间，请确认时间来源一致后再导出。',
    });
  } else if (hasOrderInversion) {
    warnings.push({
      code: 'MIXED_TIME_SOURCE_CONFLICT',
      message: '当前草稿中的记录测试时间存在倒序，请核对。',
    });
  }

  return warnings;
}
