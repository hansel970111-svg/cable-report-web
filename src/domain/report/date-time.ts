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
