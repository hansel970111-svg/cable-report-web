export type ReportDateTimeParts = {
  day: number; month: number; year: number;
  hour: number; minute: number; second: number; ampm: 'AM' | 'PM';
};

const PATTERN = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) (AM|PM)$/;

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return month >= 1 && month <= 12 ? 31 : 0;
  }
}

function twoDigitNumber(input: string, offset: number): number {
  const first = input.charCodeAt(offset) - 48;
  const second = input.charCodeAt(offset + 1) - 48;
  if (first < 0 || first > 9 || second < 0 || second > 9) return -1;
  return first * 10 + second;
}

export function parseReportDateTime(input: string): ReportDateTimeParts | null {
  const match = PATTERN.exec(input);
  if (!match) return null;
  const parts: ReportDateTimeParts = {
    day: Number(match[1]), month: Number(match[2]), year: Number(match[3]),
    hour: Number(match[4]), minute: Number(match[5]), second: Number(match[6]),
    ampm: match[7] as 'AM' | 'PM',
  };
  if (parts.year < 2000 || parts.hour < 1 || parts.hour > 12 ||
      parts.minute < 0 || parts.minute > 59 || parts.second < 0 || parts.second > 59) return null;
  const maxDay = daysInMonth(parts.year, parts.month);
  if (maxDay === 0 || parts.day < 1 || parts.day > maxDay) return null;
  return parts;
}

export function formatReportDateTime(parts: ReportDateTimeParts): string {
  const two = (value: number) => String(value).padStart(2, '0');
  return `${two(parts.day)}-${two(parts.month)}-${parts.year} ${two(parts.hour)}:${two(parts.minute)}:${two(parts.second)} ${parts.ampm}`;
}

export function isValidReportDateTime(input: string): boolean {
  // Fast zero-allocation validator for "DD-MM-YYYY HH:MM:SS AM|PM" (22 chars).
  if (typeof input !== 'string' || input.length !== 22) return false;
  if (input.charCodeAt(2) !== 45 || input.charCodeAt(5) !== 45
      || input.charCodeAt(10) !== 32 || input.charCodeAt(13) !== 58
      || input.charCodeAt(16) !== 58 || input.charCodeAt(19) !== 32
      || input.charCodeAt(21) !== 77) {
    return false;
  }
  const mer = input.charCodeAt(20);
  if (mer !== 65 && mer !== 80) return false; // 'A' or 'P'

  const day = twoDigitNumber(input, 0);
  const month = twoDigitNumber(input, 3);
  const yearHigh = twoDigitNumber(input, 6);
  const yearLow = twoDigitNumber(input, 8);
  const hour = twoDigitNumber(input, 11);
  const minute = twoDigitNumber(input, 14);
  const second = twoDigitNumber(input, 17);
  if (day < 1 || month < 1 || month > 12 || yearHigh < 20 || yearLow < 0
      || hour < 1 || hour > 12 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return false;
  }
  const year = yearHigh * 100 + yearLow;
  return day <= daysInMonth(year, month);
}

function buildCanonicalFromParts(
  day: number,
  month: number,
  year: number,
  rawHour: number,
  minute: number,
  second: number,
  meridian?: 'AM' | 'PM',
): string | null {
  if (year < 2000 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const maxDay = daysInMonth(year, month);
  if (maxDay === 0 || day < 1 || day > maxDay) return null;

  let hour: number;
  let ampm: 'AM' | 'PM';
  if (meridian) {
    if (rawHour < 1 || rawHour > 12) return null;
    hour = rawHour;
    ampm = meridian;
  } else {
    if (rawHour < 0 || rawHour > 23) return null;
    ampm = rawHour >= 12 ? 'PM' : 'AM';
    hour = rawHour % 12 || 12;
  }

  const formatted = formatReportDateTime({
    day,
    month,
    year,
    hour,
    minute,
    second,
    ampm,
  });
  return isValidReportDateTime(formatted) ? formatted : null;
}

const CANONICAL_OR_HYPHEN_DMY =
  /^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i;

const UNAMBIGUOUS_YMD =
  /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+)(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,9})?(?:\s*(AM|PM))?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?$/i;

const SLASH_OR_DOT_DMY =
  /^(\d{1,2})([/.])(\d{1,2})\2(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i;

const DATE_ONLY_PATTERN =
  /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})$/;

/**
 * Normalizes unambiguous text timestamps to canonical "DD-MM-YYYY HH:MM:SS AM|PM".
 * Ambiguous slash/dot dates (e.g. "05/06/2026 09:00:00"), date-only strings,
 * and invalid values return null so they are never silently guessed.
 */
export function normalizeImportedDateTime(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFKC')
    .replace(/[\u00a0\u202f\u3000]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return null;

  if (isValidReportDateTime(cleaned)) return cleaned;

  const ymd = UNAMBIGUOUS_YMD.exec(cleaned);
  if (ymd) {
    return buildCanonicalFromParts(
      Number(ymd[3]),
      Number(ymd[2]),
      Number(ymd[1]),
      Number(ymd[4]),
      Number(ymd[5]),
      ymd[6] !== undefined ? Number(ymd[6]) : 0,
      ymd[7]?.toUpperCase() as 'AM' | 'PM' | undefined,
    );
  }

  const hyphenDmy = CANONICAL_OR_HYPHEN_DMY.exec(cleaned);
  if (hyphenDmy) {
    return buildCanonicalFromParts(
      Number(hyphenDmy[1]),
      Number(hyphenDmy[2]),
      Number(hyphenDmy[3]),
      Number(hyphenDmy[4]),
      Number(hyphenDmy[5]),
      hyphenDmy[6] !== undefined ? Number(hyphenDmy[6]) : 0,
      hyphenDmy[7]?.toUpperCase() as 'AM' | 'PM' | undefined,
    );
  }

  const slashOrDot = SLASH_OR_DOT_DMY.exec(cleaned);
  if (slashOrDot) {
    const first = Number(slashOrDot[1]);
    const second = Number(slashOrDot[3]);
    // Slash/dot numeric dates where both parts <= 12 and distinct (e.g. 05/06/2026)
    // are ambiguous between DD/MM and MM/DD; refuse to guess.
    if (first <= 12 && second <= 12 && first !== second) return null;
    if (first > 12 && second <= 12) {
      return buildCanonicalFromParts(
        first,
        second,
        Number(slashOrDot[4]),
        Number(slashOrDot[5]),
        Number(slashOrDot[6]),
        slashOrDot[7] !== undefined ? Number(slashOrDot[7]) : 0,
        slashOrDot[8]?.toUpperCase() as 'AM' | 'PM' | undefined,
      );
    }
    if (first === second && first >= 1 && first <= 12) {
      return buildCanonicalFromParts(
        first,
        second,
        Number(slashOrDot[4]),
        Number(slashOrDot[5]),
        Number(slashOrDot[6]),
        slashOrDot[7] !== undefined ? Number(slashOrDot[7]) : 0,
        slashOrDot[8]?.toUpperCase() as 'AM' | 'PM' | undefined,
      );
    }
    return null;
  }

  return null;
}

export type ImportedDateTimeClassification =
  | { status: 'valid'; normalized: string }
  | { status: 'ambiguous'; code: 'TIME_AMBIGUOUS'; message: string }
  | { status: 'invalid'; code: 'TIME_INVALID'; message: string };

export function classifyImportedDateTime(raw: string): ImportedDateTimeClassification {
  const normalized = normalizeImportedDateTime(raw);
  if (normalized !== null) {
    return { status: 'valid', normalized };
  }

  const cleaned = String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\u00a0\u202f\u3000]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');

  if (DATE_ONLY_PATTERN.test(cleaned)) {
    return {
      status: 'ambiguous',
      code: 'TIME_AMBIGUOUS',
      message: '测试时间仅包含日期、缺少具体时分秒，请补充为 DD-MM-YYYY HH:MM:SS AM/PM。',
    };
  }

  const slashOrDot = SLASH_OR_DOT_DMY.exec(cleaned);
  if (slashOrDot) {
    const first = Number(slashOrDot[1]);
    const second = Number(slashOrDot[3]);
    if (first >= 1 && first <= 12 && second >= 1 && second <= 12 && first !== second) {
      return {
        status: 'ambiguous',
        code: 'TIME_AMBIGUOUS',
        message: '日期月/日顺序存在歧义，请确认后修改为 DD-MM-YYYY HH:MM:SS AM/PM。',
      };
    }
  }

  return {
    status: 'invalid',
    code: 'TIME_INVALID',
    message: '测试时间格式无效，请修改为 DD-MM-YYYY HH:MM:SS AM/PM。',
  };
}

export function reportDateTimeTo24Hour(parts: ReportDateTimeParts): number {
  let hour = parts.hour % 12;
  if (parts.ampm === 'PM') hour += 12;
  return hour;
}

/**
 * Converts a canonical report timestamp into a timezone-neutral wall-clock epoch
 * (milliseconds in UTC) for deterministic ordering and comparison without DST drift.
 */
export function reportDateTimeToUtcMs(input: string): number | null {
  const parts = parseReportDateTime(input);
  if (!parts) return null;
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    reportDateTimeTo24Hour(parts),
    parts.minute,
    parts.second,
  );
}

export function localDateToWallClockUtcMs(date: Date): number {
  return Date.UTC(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
  );
}

export function isWeekendReportDateTime(input: string): boolean {
  const parts = parseReportDateTime(input);
  if (!parts) return false;
  const dayOfWeek = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  return dayOfWeek === 0 || dayOfWeek === 6;
}

export function isOutsideWorkingHoursReportDateTime(input: string): boolean {
  const parts = parseReportDateTime(input);
  if (!parts) return false;
  const minutes = reportDateTimeTo24Hour(parts) * 60 + parts.minute;
  const inMorning = minutes >= 9 * 60 && minutes < 12 * 60;
  const inAfternoon = minutes >= 13 * 60 && minutes < 18 * 60;
  return !inMorning && !inAfternoon;
}
