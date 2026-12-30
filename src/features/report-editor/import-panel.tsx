'use client';

import { useEffect, useRef } from 'react';
import { Download, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { CableType, FirstTimeMode } from '@/domain/report/model';
import {
  REPORT_FIELD_LIMITS,
  siteValidationMessage,
} from '@/domain/report/schema';

const CABLE_TYPES: readonly CableType[] = [
  'Cat 5e',
  'Cat 5e (Vertical Cabling)',
  'LC',
  'MPO',
];
const SITE_INPUT_PATTERN = String.raw`[A-Za-z0-9: _.\/\-]+`;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export type ImportPanelProps = {
  file: File | null;
  cableType: CableType;
  site: string;
  startingDateTime: string;
  firstTimeMode: FirstTimeMode;
  preserveLengths: boolean;
  onPreserveLengthsChange(preserve: boolean): void;
  includeHiddenSheets?: boolean;
  importing: boolean;
  operationInProgress: boolean;
  hasDraftRecords?: boolean;
  importedTimeCount?: number;
  onFileChange(file: File | null): void;
  onCableTypeChange(cableType: CableType): void;
  onIncludeHiddenSheetsChange?(include: boolean): void;
  onSiteChange(site: string): void;
  onStartingDateTimeChange(value: string, firstTimeMode?: FirstTimeMode): void;
  onImport(): Promise<void>;
  onCancel(): void;
};

export function ImportPanel({
  file,
  cableType,
  site,
  startingDateTime,
  firstTimeMode,
  preserveLengths,
  onPreserveLengthsChange,
  includeHiddenSheets = false,
  importing,
  operationInProgress,
  hasDraftRecords = false,
  importedTimeCount = 0,
  onFileChange,
  onCableTypeChange,
  onIncludeHiddenSheetsChange,
  onSiteChange,
  onStartingDateTimeChange,
  onImport,
  onCancel,
}: ImportPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const siteErrorId = 'report-site-error';
  // Keep the initial form quiet. Once the user enters anything, surface a
  // schema-aligned error immediately (including whitespace-only input).
  const siteIssue = site.length === 0 ? null : siteValidationMessage(site);

  useEffect(() => {
    if (file === null && fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, [file]);

  return (
    <Card className="report-editor-card">
      <CardHeader>
        <CardTitle>导入 Excel 布线表</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="report-import-form"
          onSubmit={event => {
            event.preventDefault();
            if (siteIssue !== null) return;
            void onImport();
          }}
        >
          <div className="report-field">
            <Label htmlFor="report-site">项目号 (Site)</Label>
            <Input
              id="report-site"
              value={site}
              onChange={event => onSiteChange(event.target.value)}
              placeholder="使用报告模板时自动读取"
              autoComplete="off"
              required={file === null}
              maxLength={REPORT_FIELD_LIMITS.site}
              pattern={SITE_INPUT_PATTERN}
              aria-invalid={siteIssue !== null}
              aria-describedby={siteIssue === null ? undefined : siteErrorId}
            />
            {siteIssue !== null && (
              <p id={siteErrorId} role="alert" className="report-field-error">
                {siteIssue}
              </p>
            )}
          </div>

          <div className="report-field">
            <Label htmlFor="report-cable-type">线缆类型</Label>
            <select
              id="report-cable-type"
              className="report-native-select"
              value={cableType}
              onChange={event => onCableTypeChange(event.target.value as CableType)}
            >
              {CABLE_TYPES.map(type => (
                <option key={type} value={type}>{type}</option>
              ))}
            </select>
          </div>

          <div className="report-field report-date-time-field">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Label>起始测试时间</Label>
              <div role="radiogroup" aria-label="首条时间方式" className="flex flex-wrap gap-3 text-sm">
                {(['random', 'specified'] as const).map(mode => (
                  <label key={mode} className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="first-time-mode"
                      className="accent-foreground"
                      checked={firstTimeMode === mode}
                      disabled={operationInProgress}
                      onChange={() => onStartingDateTimeChange(startingDateTime, mode)}
                    />
                    {mode === 'random' ? '随机首条' : '指定首条'}
                  </label>
                ))}
              </div>
            </div>
            <DateTimePicker
              value={startingDateTime}
              onChange={onStartingDateTimeChange}
              className="report-date-time-picker"
              disabled={operationInProgress}
            />
            {firstTimeMode === 'random' && (
              <span className="report-date-time-hint">
                基准后随机延迟 1 分 00 秒至 30 分 59 秒，非工作时段顺延
              </span>
            )}
            {hasDraftRecords && importedTimeCount > 0 && (
              <p className="report-date-time-hint">
                当前有 {importedTimeCount} 条记录保留导入或手动设置的时间。
              </p>
            )}
          </div>

          <div className="report-field report-file-field">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Label htmlFor="report-excel-file">Excel 布线表</Label>
              <p className="report-file-meta">
                单页模板自动读取项目号和线缆类型，测试时间按上方设置排程。
              </p>
              <Button className="ml-auto" type="button" variant="outline" size="sm" onClick={() => {
                const link = document.createElement('a');
                link.href = '/templates/carege-v2.xlsx';
                link.download = 'CAREGE-单页报告模板.xlsx';
                link.click();
              }}>
                <Download aria-hidden="true" />
                下载 Excel 模板
              </Button>
            </div>
            <div className="report-file-control">
              <Input
                ref={fileInputRef}
                id="report-excel-file"
                type="file"
                accept=".xls,.xlsx,.xlsm,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel.sheet.macroenabled.12"
                onChange={event => onFileChange(event.target.files?.[0] ?? null)}
              />
              {file !== null && (
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label="清除 Excel 文件"
                  onClick={() => {
                    if (fileInputRef.current) fileInputRef.current.value = '';
                    onFileChange(null);
                  }}
                >
                  <X aria-hidden="true" />
                </Button>
              )}
            </div>
            {file !== null && (
              <p className="report-file-meta" data-selected-file={file.name}>
                已选择：{file.name}（{formatFileSize(file.size)}）
              </p>
            )}
          </div>

          <div className="report-import-footer">
            <div className="report-import-options">
              <label className="report-hidden-sheets-option">
                <input
                  type="checkbox"
                  checked={preserveLengths}
                  disabled={operationInProgress}
                  onChange={event => onPreserveLengthsChange(event.target.checked)}
                />
                <span>导入时保留原表长度（实测或指定值） 标称长度默认逐条 ±3% 模拟，精度 0.1 m</span>
              </label>
              {onIncludeHiddenSheetsChange && (
                <label className="report-hidden-sheets-option">
                  <input
                    type="checkbox"
                    checked={includeHiddenSheets}
                    disabled={operationInProgress}
                    onChange={event => onIncludeHiddenSheetsChange(event.target.checked)}
                  />
                  <span>包含隐藏/深度隐藏工作表（默认跳过，勾选后纳入导入）</span>
                </label>
              )}
            </div>

            <div className="report-import-actions">
              <Button type="submit" disabled={file === null || operationInProgress}>
                加载并导入
              </Button>
              {importing && (
                <>
                  <span role="status" aria-label="导入状态">正在导入 Excel…</span>
                  <Button type="button" variant="outline" onClick={onCancel}>
                    取消导入
                  </Button>
                </>
              )}
            </div>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
