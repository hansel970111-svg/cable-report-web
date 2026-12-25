'use client';

import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { CableType } from '@/domain/report/model';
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
  includeHiddenSheets?: boolean;
  importing: boolean;
  operationInProgress: boolean;
  hasDraftRecords?: boolean;
  importedTimeCount?: number;
  onFileChange(file: File | null): void;
  onCableTypeChange(cableType: CableType): void;
  onIncludeHiddenSheetsChange?(include: boolean): void;
  onSiteChange(site: string): void;
  onStartingDateTimeChange(value: string): void;
  onResequenceAllDateTimes?: () => void;
  onImport(): Promise<void>;
  onCancel(): void;
};

export function ImportPanel({
  file,
  cableType,
  site,
  startingDateTime,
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
  onResequenceAllDateTimes,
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
            if (siteValidationMessage(site) !== null) return;
            void onImport();
          }}
        >
          <div className="report-field">
            <Label htmlFor="report-site">项目号 (Site)</Label>
            <Input
              id="report-site"
              value={site}
              onChange={event => onSiteChange(event.target.value)}
              placeholder="输入项目号"
              autoComplete="off"
              required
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
            <Label>起始测试时间</Label>
            <div className="report-date-time-row">
              <DateTimePicker
                value={startingDateTime}
                onChange={onStartingDateTimeChange}
                className="report-date-time-picker"
                disabled={operationInProgress}
              />
              {hasDraftRecords && onResequenceAllDateTimes && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={operationInProgress}
                  onClick={onResequenceAllDateTimes}
                >
                  用起始时间重排全部记录
                </Button>
              )}
            </div>
            {hasDraftRecords && importedTimeCount > 0 && (
              <p className="report-date-time-hint">
                当前有 {importedTimeCount} 条记录保留源表有效导入时间；修改起始时间默认仅重排自动生成时间的记录。
              </p>
            )}
          </div>

          <div className="report-field report-file-field">
            <Label htmlFor="report-excel-file">Excel 布线表</Label>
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
        </form>
      </CardContent>
    </Card>
  );
}
