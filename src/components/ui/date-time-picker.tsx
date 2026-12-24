'use client';

import * as React from 'react';
import { CalendarIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import {
  formatReportDateTime,
  parseReportDateTime,
  type ReportDateTimeParts,
} from '@/domain/report/date-time';
import { normalizeToNearestPriorWeekday } from '@/domain/report/time-sequence';
import { cn } from '@/lib/utils';

interface DateTimePickerProps {
  value: string; // 格式: DD-MM-YYYY HH:MM:SS AM/PM
  onChange: (value: string) => void;
  className?: string;
  disabled?: boolean;
}

function defaultParts(): ReportDateTimeParts {
  const weekday = normalizeToNearestPriorWeekday(new Date());
  return {
    day: weekday.getDate(),
    month: weekday.getMonth() + 1,
    year: weekday.getFullYear(),
    hour: 9,
    minute: 0,
    second: 0,
    ampm: 'AM',
  };
}

function parseValue(val: string): ReportDateTimeParts {
  if (!val || typeof val !== 'string') return defaultParts();
  return parseReportDateTime(val.trim()) ?? defaultParts();
}

function to12Hour(hour24: number): { hour: number; ampm: 'AM' | 'PM' } {
  const ampm: 'AM' | 'PM' = hour24 >= 12 ? 'PM' : 'AM';
  const hour = hour24 % 12 || 12;
  return { hour, ampm };
}

function parseFlexibleDateTime(
  raw: string,
  fallbackDate: Pick<ReportDateTimeParts, 'day' | 'month' | 'year'>,
): ReportDateTimeParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const canonical = parseReportDateTime(trimmed.toUpperCase());
  if (canonical) return canonical;

  // DD-MM-YYYY or DD/MM/YYYY with 12h or 24h time
  const dmy = trimmed.match(
    /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i,
  );
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    const rawHour = Number(dmy[4]);
    const minute = Number(dmy[5]);
    const second = dmy[6] !== undefined ? Number(dmy[6]) : 0;
    const meridian = dmy[7]?.toUpperCase() as 'AM' | 'PM' | undefined;
    const { hour, ampm } = meridian
      ? { hour: rawHour, ampm: meridian }
      : rawHour >= 0 && rawHour <= 23
        ? to12Hour(rawHour)
        : { hour: -1, ampm: 'AM' as const };
    const candidate = formatReportDateTime({
      day, month, year, hour, minute, second, ampm,
    });
    return parseReportDateTime(candidate);
  }

  // YYYY-MM-DD or YYYY/MM/DD with 12h or 24h time
  const ymd = trimmed.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i,
  );
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    const rawHour = Number(ymd[4]);
    const minute = Number(ymd[5]);
    const second = ymd[6] !== undefined ? Number(ymd[6]) : 0;
    const meridian = ymd[7]?.toUpperCase() as 'AM' | 'PM' | undefined;
    const { hour, ampm } = meridian
      ? { hour: rawHour, ampm: meridian }
      : rawHour >= 0 && rawHour <= 23
        ? to12Hour(rawHour)
        : { hour: -1, ampm: 'AM' as const };
    const candidate = formatReportDateTime({
      day, month, year, hour, minute, second, ampm,
    });
    return parseReportDateTime(candidate);
  }

  // Time-only: HH:MM:SS [AM|PM]
  const timeOnly = trimmed.match(
    /^(\d{1,2}):(\d{2}):(\d{2})(?:\s*(AM|PM))?$/i,
  );
  if (timeOnly) {
    const rawHour = Number(timeOnly[1]);
    const minute = Number(timeOnly[2]);
    const second = Number(timeOnly[3]);
    const meridian = timeOnly[4]?.toUpperCase() as 'AM' | 'PM' | undefined;
    const { hour, ampm } = meridian
      ? { hour: rawHour, ampm: meridian }
      : rawHour >= 0 && rawHour <= 23
        ? to12Hour(rawHour)
        : { hour: -1, ampm: 'AM' as const };
    const candidate = formatReportDateTime({
      ...fallbackDate, hour, minute, second, ampm,
    });
    return parseReportDateTime(candidate);
  }

  return null;
}

function clampSexagesimal(raw: string, fallback: number): number {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return fallback;
  const parsed = Number.parseInt(digits, 10);
  if (Number.isNaN(parsed) || parsed < 0) return 0;
  if (parsed > 59) return 59;
  return parsed;
}

export function DateTimePicker({ value, onChange, className, disabled }: DateTimePickerProps) {
  // 使用 ref 来追踪最新的 value，避免闭包陷阱
  const valueRef = React.useRef(value);
  React.useEffect(() => {
    valueRef.current = value;
  }, [value]);

  const [minuteDraft, setMinuteDraft] = React.useState<string | null>(null);
  const [secondDraft, setSecondDraft] = React.useState<string | null>(null);

  const parsed = parseValue(value);
  const parseLatestValue = () => parseValue(valueRef.current);

  const selectedDate = new Date(parsed.year, parsed.month - 1, parsed.day);
  const formatDisplayDate = `${parsed.day.toString().padStart(2, '0')}-${parsed.month.toString().padStart(2, '0')}-${parsed.year}`;

  const commitParts = (next: ReportDateTimeParts) => {
    const formatted = formatReportDateTime(next);
    valueRef.current = formatted;
    onChange(formatted);
  };

  const tryApplyPastedDateTime = (text: string): boolean => {
    const latest = parseLatestValue();
    const full = parseFlexibleDateTime(text, latest);
    if (!full) return false;
    setMinuteDraft(null);
    setSecondDraft(null);
    commitParts(full);
    return true;
  };

  const handleDateChange = (date: Date | undefined) => {
    if (!date) return;
    const latest = parseLatestValue();
    commitParts({
      ...latest,
      day: date.getDate(),
      month: date.getMonth() + 1,
      year: date.getFullYear(),
    });
  };

  const handleHourChange = (hour: string) => {
    const newHour = Number.parseInt(hour, 10);
    const latest = parseLatestValue();
    commitParts({ ...latest, hour: newHour });
  };

  const handleSexagesimalInputChange = (
    field: 'minute' | 'second',
    rawValue: string,
  ) => {
    if (tryApplyPastedDateTime(rawValue)) return;

    const digits = rawValue.replace(/\D/g, '').slice(0, 2);
    if (field === 'minute') {
      setMinuteDraft(digits);
    } else {
      setSecondDraft(digits);
    }

    if (digits.length === 2) {
      const numeric = Number.parseInt(digits, 10);
      if (numeric >= 0 && numeric <= 59) {
        const latest = parseLatestValue();
        commitParts({ ...latest, [field]: numeric });
      }
    }
  };

  const commitSexagesimalDraft = (field: 'minute' | 'second') => {
    const draft = field === 'minute' ? minuteDraft : secondDraft;
    if (field === 'minute') {
      setMinuteDraft(null);
    } else {
      setSecondDraft(null);
    }
    if (draft === null) return;
    const latest = parseLatestValue();
    const clamped = clampSexagesimal(draft, latest[field]);
    commitParts({ ...latest, [field]: clamped });
  };

  const handleAmPmChange = (ampm: string) => {
    const latest = parseLatestValue();
    commitParts({ ...latest, ampm: ampm === 'PM' ? 'PM' : 'AM' });
  };

  const handleContainerPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const pasted = event.clipboardData?.getData('text') ?? '';
    if (tryApplyPastedDateTime(pasted)) {
      event.preventDefault();
    }
  };

  const hours = Array.from({ length: 12 }, (_, i) => i + 1);
  const minuteValue = minuteDraft ?? parsed.minute.toString().padStart(2, '0');
  const secondValue = secondDraft ?? parsed.second.toString().padStart(2, '0');

  return (
    <div
      className={cn('flex gap-2 items-center', className)}
      onPaste={handleContainerPaste}
    >
      {/* 日期选择器 */}
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            className={cn(
              'w-[140px] justify-start text-left font-normal',
              !selectedDate && 'text-muted-foreground',
            )}
            disabled={disabled}
            aria-label="日期"
          >
            <CalendarIcon className="mr-2 h-4 w-4" />
            {formatDisplayDate}
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar
            mode="single"
            selected={selectedDate}
            onSelect={handleDateChange}
            disabled={(date) => {
              // 禁用周末（周六=6, 周日=0）和未来日期
              const day = date.getDay();
              const today = new Date();
              today.setHours(23, 59, 59, 999);
              return day === 0 || day === 6 || date > today;
            }}
            initialFocus
          />
        </PopoverContent>
      </Popover>

      {/* 时间选择器 */}
      <div className="flex items-center gap-1">
        {/* 小时 */}
        <Select
          value={parsed.hour.toString()}
          onValueChange={handleHourChange}
          disabled={disabled}
        >
          <SelectTrigger className="w-[66px]" aria-label="小时">
            <SelectValue placeholder="时" />
          </SelectTrigger>
          <SelectContent>
            {hours.map((h) => (
              <SelectItem key={h} value={h.toString()}>
                {h.toString().padStart(2, '0')}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <span className="text-sm font-bold" aria-hidden="true">:</span>

        {/* 分钟 - 输入框 */}
        <Input
          type="text"
          inputMode="numeric"
          value={minuteValue}
          onFocus={() => setMinuteDraft(parsed.minute.toString().padStart(2, '0'))}
          onChange={(e) => handleSexagesimalInputChange('minute', e.target.value)}
          onBlur={() => commitSexagesimalDraft('minute')}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commitSexagesimalDraft('minute');
            }
          }}
          disabled={disabled}
          className="w-[56px] h-9 text-center"
          placeholder="分"
          aria-label="分钟"
        />

        <span className="text-sm font-bold" aria-hidden="true">:</span>

        {/* 秒 - 输入框 */}
        <Input
          type="text"
          inputMode="numeric"
          value={secondValue}
          onFocus={() => setSecondDraft(parsed.second.toString().padStart(2, '0'))}
          onChange={(e) => handleSexagesimalInputChange('second', e.target.value)}
          onBlur={() => commitSexagesimalDraft('second')}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commitSexagesimalDraft('second');
            }
          }}
          disabled={disabled}
          className="w-[56px] h-9 text-center"
          placeholder="秒"
          aria-label="秒"
        />
      </div>

      {/* AM/PM 选择器 */}
      <Select
        value={parsed.ampm}
        onValueChange={handleAmPmChange}
        disabled={disabled}
      >
        <SelectTrigger className="w-[74px]" aria-label="上午或下午">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="AM">AM</SelectItem>
          <SelectItem value="PM">PM</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

export {
  generateDecreasingTimes,
  generateIncreasingTimes,
} from '@/lib/timeUtils';
