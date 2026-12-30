'use client';

import {
  memo,
  useCallback,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertCircle, Trash2, Undo2 } from 'lucide-react';

import { classifyImportedDateTime } from '@/domain/report/date-time';
import type { CableRecord, CableType } from '@/domain/report/model';
import {
  cableLabelValidationMessage,
  REPORT_FIELD_LIMITS,
  recordTimeValidationMessage,
  recordValidationMessage,
} from '@/domain/report/schema';
import type { RecordDraftStore } from './record-draft-store';

export type VirtualRecordTableHandle = {
  scrollToIndex(index: number): void;
  clearInlineEdit(): void;
};

export type InlineEditState = {
  recordId: string;
  field: 'length' | 'dateTime';
  text: string;
  initial: string;
  error: string | null;
};

export type VirtualRecordTableProps = {
  records: readonly CableRecord[];
  cableType?: CableType;
  draftStore: RecordDraftStore;
  editing: boolean;
  pendingDeletes?: ReadonlySet<string>;
  recordErrors?: ReadonlyMap<string, string>;
  originalIndices?: readonly number[];
  selectedIds?: ReadonlySet<string>;
  highlightedRecordId?: string | null;
  viewportHeight?: number;
  rowHeight?: number;
  overscan?: number;
  tableRef?: Ref<VirtualRecordTableHandle>;
  onToggleSelect?(id: string): void;
  onToggleSelectAllVisible?(): void;
  onDraftLengthChange?(): void;
  onUpdateRecordLength?(id: string, metres: number): void;
  onUpdateRecordDateTime?(id: string, value: string): void;
  onInlineEditStateChange?(active: boolean, error: string | null): void;
  onDelete(id: string): void;
};

export function parseEditableLength(
  raw: string,
): { metres: number } | { error: string } {
  const trimmed = raw.trim().replace(/(?:m|米)$/i, '').trim();
  if (!trimmed) return { error: '请输入有效长度（如 7 或 12.5）。' };
  const normalized = trimmed.replace(',', '.');
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) {
    return { error: '长度格式无效，请输入正数（单位：m）。' };
  }
  const metres = Number(normalized);
  if (!Number.isFinite(metres) || metres < 0.05) {
    return { error: '长度必须不少于 0.05 m（按 0.1 m 精度显示）。' };
  }
  if (metres > REPORT_FIELD_LIMITS.length) {
    return { error: `线缆长度不能超过 ${REPORT_FIELD_LIMITS.length} m。` };
  }
  return { metres: Math.max(0.1, Number(metres.toFixed(1))) };
}

export function parseEditableDateTime(
  raw: string,
): { dateTime: string } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: '请输入测试时间（格式：DD-MM-YYYY HH:MM:SS AM/PM）。' };
  }
  const classified = classifyImportedDateTime(trimmed);
  if (classified.status === 'valid') {
    return { dateTime: classified.normalized };
  }
  return { error: classified.message };
}

function lengthIssueBadgeText(record: CableRecord): string {
  switch (record.lengthIssue?.code) {
    case 'LENGTH_MISSING':
      return '缺长度';
    case 'LENGTH_AMBIGUOUS':
      return '长度歧义';
    case 'LENGTH_INVALID':
      return '长度无效';
    default:
      return `${record.length.toFixed(1)} m`;
  }
}

function timeSourceTagText(record: CableRecord): string | null {
  if (record.timeSource === 'imported-invalid' || record.timeIssue) return '时间待修';
  if (record.timeSource === 'imported') return '源表导入';
  if (record.timeAnchor === 'random-start') return '随机首条';
  if (record.timeAnchor === 'specified-start') return '指定首条';
  if (record.timeSource === 'generated') return '排程';
  return null;
}

const NOOP_UNSUBSCRIBE = () => undefined;

type VirtualRecordRowProps = {
  record: CableRecord;
  cableType?: CableType;
  recordIndex: number;
  displayNumber: number;
  start: number;
  size: number;
  draftStore: RecordDraftStore;
  editing: boolean;
  pendingDelete: boolean;
  precomputedError?: string | null;
  selected: boolean;
  selectable: boolean;
  highlighted: boolean;
  activeInlineEdit: InlineEditState | null;
  onBeginInlineEdit?(recordId: string, field: 'length' | 'dateTime', initial: string): void;
  onChangeInlineEdit?(text: string): void;
  onCommitInlineEdit?(trigger: 'enter' | 'blur'): void;
  onCancelInlineEdit?(): void;
  onToggleSelect?(id: string): void;
  onDraftLengthChange?(): void;
  canInlineEditLength: boolean;
  canInlineEditDateTime: boolean;
  onDelete(id: string): void;
};

const VirtualRecordRow = memo(function VirtualRecordRow({
  record,
  cableType,
  recordIndex,
  displayNumber,
  start,
  size,
  draftStore,
  editing,
  pendingDelete,
  precomputedError,
  selected,
  selectable,
  highlighted,
  activeInlineEdit,
  onBeginInlineEdit,
  onChangeInlineEdit,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onToggleSelect,
  onDraftLengthChange,
  canInlineEditLength,
  canInlineEditDateTime,
  onDelete,
}: VirtualRecordRowProps) {
  const subscribe = useCallback(
    (listener: () => void) => (editing ? draftStore.subscribe(record.id, listener) : NOOP_UNSUBSCRIBE),
    [draftStore, editing, record.id],
  );
  const getSnapshot = useCallback(
    () => (editing ? (draftStore.get(record.id) ?? record.cableLabel) : record.cableLabel),
    [draftStore, editing, record.cableLabel, record.id],
  );
  const cableLabel = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const subscribeLength = useCallback(
    (listener: () => void) => (editing ? draftStore.subscribeLength(record.id, listener) : NOOP_UNSUBSCRIBE),
    [draftStore, editing, record.id],
  );
  const getLengthSnapshot = useCallback(
    () => (editing
      ? (draftStore.getLength(record.id)
        ?? (record.lengthIssue ? '' : record.length.toFixed(1)))
      : ''),
    [draftStore, editing, record.id, record.length, record.lengthIssue],
  );
  const draftLength = useSyncExternalStore(
    subscribeLength,
    getLengthSnapshot,
    getLengthSnapshot,
  );

  const inlineLengthEditing = !editing && !pendingDelete
    && activeInlineEdit?.recordId === record.id
    && activeInlineEdit.field === 'length';
  const inlineDateTimeEditing = !editing && !pendingDelete
    && activeInlineEdit?.recordId === record.id
    && activeInlineEdit.field === 'dateTime';

  const inputId = `cable-label-${record.id}`;
  const errorId = `${inputId}-error`;
  const lengthInputId = `cable-length-${record.id}`;
  const inlineLengthErrorId = `${lengthInputId}-error`;
  const dateTimeInputId = `cable-datetime-${record.id}`;
  const inlineDateTimeErrorId = `${dateTimeInputId}-error`;

  const labelValidationMessage = !editing || pendingDelete
    ? null
    : cableLabelValidationMessage(cableLabel);

  const editingLengthValidationMessage = (() => {
    if (!editing || pendingDelete) return null;
    const parsed = parseEditableLength(draftLength);
    if ('error' in parsed) {
      return record.lengthIssue ? record.lengthIssue.message : parsed.error;
    }
    return null;
  })();

  const readValidationMessage = pendingDelete || editing
    ? null
    : (precomputedError !== undefined
      ? precomputedError
      : recordValidationMessage(record, cableType));

  const rowErrorMessage = editing
    ? labelValidationMessage ?? editingLengthValidationMessage
    : readValidationMessage;
  const hasError = !pendingDelete && rowErrorMessage !== null;
  const isMpo = cableType === 'MPO';
  const timeValidationError = recordTimeValidationMessage(record);
  const timeTag = timeSourceTagText(record);

  const rowClasses = [
    'virtual-record-grid',
    'virtual-record-row',
    pendingDelete ? 'virtual-record-row-pending-delete' : '',
    hasError ? 'virtual-record-row-error' : '',
    highlighted ? 'virtual-record-row-highlighted' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      role="row"
      aria-rowindex={recordIndex + 2}
      data-record-id={record.id}
      data-pending-delete={pendingDelete ? 'true' : undefined}
      data-record-error={hasError ? 'true' : undefined}
      data-highlighted-record={highlighted ? 'true' : undefined}
      className={rowClasses}
      style={{
        height: `${size}px`,
        transform: `translateY(${start}px)`,
      }}
    >
      <div role="cell" className="record-sequence">
        {selectable && onToggleSelect && (
          <input
            type="checkbox"
            className="record-select-checkbox"
            checked={selected}
            aria-label={`勾选第 ${displayNumber} 条记录`}
            onChange={() => onToggleSelect(record.id)}
          />
        )}
        <span>{displayNumber}</span>
      </div>
      <div role="cell" className="record-label-cell">
        {editing ? (
          pendingDelete ? (
            <span className="record-pending-delete-label" title={`${cableLabel}（待删除）`}>
              <span className="record-pending-delete-text">{cableLabel}</span>
              <span className="record-pending-delete-badge">待删除</span>
            </span>
          ) : (
            <div className="record-label-stack">
              <label htmlFor={inputId} className="sr-only">
                {`第 ${displayNumber} 条 Cable Label`}
              </label>
              <input
                id={inputId}
                className="record-label-input"
                value={cableLabel}
                required
                type="text"
                spellCheck={false}
                autoCapitalize="off"
                title={labelValidationMessage ?? cableLabel}
                aria-invalid={labelValidationMessage !== null}
                aria-describedby={labelValidationMessage === null ? undefined : errorId}
                onChange={event => draftStore.set(record.id, event.target.value)}
              />
              {rowErrorMessage !== null && (
                <span
                  id={errorId}
                  role="alert"
                  className="record-error-message"
                  title={rowErrorMessage}
                >
                  {rowErrorMessage}
                </span>
              )}
            </div>
          )
        ) : (
          <div className="record-label-stack">
            <span
              className="record-label-text"
              tabIndex={0}
              title={record.cableLabel}
              style={{ display: 'block', overflowX: 'auto', whiteSpace: 'pre' }}
            >
              {record.cableLabel}
            </span>
            {readValidationMessage !== null && (
              <span
                className="record-error-message"
                title={readValidationMessage}
              >
                <AlertCircle aria-hidden="true" className="record-error-icon" />
                <span>{readValidationMessage}</span>
              </span>
            )}
          </div>
        )}
      </div>
      <div role="cell" className="record-secondary record-limit">
        {record.limit}
      </div>
      <div
        role="cell"
        className="record-secondary"
        title={record.resultSource === 'imported' ? '源表填写结果' : '软件模拟结果（非仪器实测）'}
      >
        {record.result}
      </div>
      <div
        role="cell"
        className={
          isMpo
            ? 'record-secondary record-number record-number-mpo'
            : 'record-secondary record-number'
        }
        title={
          record.lengthIssue
            ? record.lengthIssue.message
            : isMpo
              ? 'MPO 模板在 PDF 中将长度输出为 -，汇总总长输出为 0 m'
              : '点击直接编辑该行长度'
        }
      >
        {editing && !pendingDelete ? (
          <>
            <label htmlFor={lengthInputId} className="sr-only">
              {`第 ${displayNumber} 条长度 (m)`}
            </label>
            <input
              id={lengthInputId}
              className="record-length-input"
              type="text"
              inputMode="decimal"
              value={draftLength}
              placeholder="m"
              aria-invalid={editingLengthValidationMessage !== null}
              aria-describedby={editingLengthValidationMessage === null ? undefined : errorId}
              title={editingLengthValidationMessage ?? `${draftLength} m`}
              onChange={event => {
                draftStore.setLength(record.id, event.target.value);
                onDraftLengthChange?.();
              }}
            />
          </>
        ) : inlineLengthEditing && activeInlineEdit ? (
          <div className="record-inline-length-editor">
            <label htmlFor={lengthInputId} className="sr-only">
              {`编辑第 ${displayNumber} 条长度 (m)`}
            </label>
            <input
              id={lengthInputId}
              className="record-length-input"
              type="text"
              inputMode="decimal"
              autoFocus
              value={activeInlineEdit.text}
              placeholder="m"
              aria-invalid={activeInlineEdit.error !== null}
              aria-describedby={activeInlineEdit.error === null ? undefined : inlineLengthErrorId}
              title={activeInlineEdit.error ?? '按 Enter 确认，按 Esc 取消'}
              onChange={event => onChangeInlineEdit?.(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  onCommitInlineEdit?.('enter');
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  onCancelInlineEdit?.();
                }
              }}
              onBlur={() => onCommitInlineEdit?.('blur')}
            />
            {activeInlineEdit.error !== null && (
              <span
                id={inlineLengthErrorId}
                role="alert"
                className="record-inline-length-error"
                title={activeInlineEdit.error}
              >
                {activeInlineEdit.error}
              </span>
            )}
          </div>
        ) : canInlineEditLength && !pendingDelete ? (
          <button
            type="button"
            className={
              record.lengthIssue || (record.result === 'PASS' && Number(record.length.toFixed(1)) === 0)
                ? 'record-length-button record-length-button-error'
                : 'record-length-button'
            }
            aria-label={`编辑第 ${displayNumber} 条长度`}
            onClick={() => onBeginInlineEdit?.(
              record.id,
              'length',
              record.lengthIssue ? '' : record.length.toFixed(1),
            )}
          >
            <span>{lengthIssueBadgeText(record)}</span>
            {isMpo && !record.lengthIssue && (
              <span className="record-pdf-output-hint">PDF: -</span>
            )}
          </button>
        ) : (
          <>
            <span>{lengthIssueBadgeText(record)}</span>
            {isMpo && !record.lengthIssue && (
              <span className="record-pdf-output-hint">PDF: -</span>
            )}
          </>
        )}
      </div>
      <div
        role="cell"
        className={
          isMpo
            ? 'record-secondary record-number record-number-mpo'
            : 'record-secondary record-number'
        }
        title={isMpo ? 'MPO 模板在 PDF 中将余量输出为 -' : undefined}
      >
        <span>{record.nextMargin.toFixed(1)} dB</span>
        {isMpo && <span className="record-pdf-output-hint">PDF: -</span>}
      </div>
      <div
        role="cell"
        className="record-time"
        title={
          record.timeIssue
            ? `${record.timeIssue.message}${record.rawDateTime ? `（原始值：${record.rawDateTime}）` : ''}`
            : record.rawDateTime
              ? `原始导入值：${record.rawDateTime}`
              : canInlineEditDateTime
                ? '点击编辑该行测试时间'
                : undefined
        }
      >
        {inlineDateTimeEditing && activeInlineEdit ? (
          <div className="record-inline-time-editor">
            <label htmlFor={dateTimeInputId} className="sr-only">
              {`编辑第 ${displayNumber} 条测试时间`}
            </label>
            <input
              id={dateTimeInputId}
              className="record-time-input"
              type="text"
              autoFocus
              value={activeInlineEdit.text}
              placeholder="DD-MM-YYYY HH:MM:SS AM"
              aria-invalid={activeInlineEdit.error !== null}
              aria-describedby={activeInlineEdit.error === null ? undefined : inlineDateTimeErrorId}
              title={activeInlineEdit.error ?? '按 Enter 确认，按 Esc 取消'}
              onChange={event => onChangeInlineEdit?.(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  onCommitInlineEdit?.('enter');
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  onCancelInlineEdit?.();
                }
              }}
              onBlur={() => onCommitInlineEdit?.('blur')}
            />
            {activeInlineEdit.error !== null && (
              <span
                id={inlineDateTimeErrorId}
                role="alert"
                className="record-inline-length-error"
                title={activeInlineEdit.error}
              >
                {activeInlineEdit.error}
              </span>
            )}
          </div>
        ) : canInlineEditDateTime && !editing && !pendingDelete ? (
          <button
            type="button"
            className={
              timeValidationError !== null
                ? 'record-time-button record-time-button-error'
                : 'record-time-button'
            }
            aria-label={`编辑第 ${displayNumber} 条测试时间`}
            onClick={() => onBeginInlineEdit?.(record.id, 'dateTime', record.dateTime)}
          >
            <span className="record-time-value">{record.dateTime}</span>
            {timeTag && (
              <span className="record-time-source-tag">{timeTag}</span>
            )}
          </button>
        ) : (
          <div className="record-time-static">
            <span className="record-time-value">{record.dateTime}</span>
            {timeTag && (
              <span className="record-time-source-tag">{timeTag}</span>
            )}
          </div>
        )}
      </div>
      <div role="cell" className="record-action">
        <button
          type="button"
          className={
            pendingDelete
              ? 'record-delete-button record-undo-button'
              : 'record-delete-button'
          }
          aria-label={
            pendingDelete
              ? `撤销删除线缆 ${cableLabel}`
              : `删除线缆 ${cableLabel}`
          }
          title={pendingDelete ? '撤销删除' : '删除记录'}
          onClick={() => onDelete(record.id)}
        >
          {pendingDelete ? (
            <Undo2 aria-hidden="true" />
          ) : (
            <Trash2 aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
});

export function VirtualRecordTable({
  records,
  cableType,
  draftStore,
  editing,
  pendingDeletes,
  recordErrors,
  originalIndices,
  selectedIds,
  highlightedRecordId,
  viewportHeight = 560,
  rowHeight = 56,
  overscan = 8,
  tableRef,
  onToggleSelect,
  onToggleSelectAllVisible,
  onDraftLengthChange,
  onUpdateRecordLength,
  onUpdateRecordDateTime,
  onInlineEditStateChange,
  onDelete,
}: VirtualRecordTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const inlineEditRef = useRef<InlineEditState | null>(null);
  inlineEditRef.current = inlineEdit;
  const inlineCancellingRef = useRef(false);

  const updateInlineEdit = useCallback((next: InlineEditState | null) => {
    inlineEditRef.current = next;
    setInlineEdit(next);
    onInlineEditStateChange?.(next !== null, next?.error ?? null);
  }, [onInlineEditStateChange]);

  const handleBeginInlineEdit = useCallback((
    recordId: string,
    field: 'length' | 'dateTime',
    initial: string,
  ) => {
    if (editing) return;
    inlineCancellingRef.current = false;
    updateInlineEdit({
      recordId,
      field,
      text: initial,
      initial,
      error: null,
    });
  }, [editing, updateInlineEdit]);

  const handleChangeInlineEdit = useCallback((text: string) => {
    const current = inlineEditRef.current;
    if (!current) return;
    updateInlineEdit({ ...current, text, error: null });
  }, [updateInlineEdit]);

  const handleCommitInlineEdit = useCallback((trigger: 'enter' | 'blur') => {
    if (inlineCancellingRef.current) {
      inlineCancellingRef.current = false;
      return;
    }
    const current = inlineEditRef.current;
    if (!current) return;

    const targetRecord = records.find(item => item.id === current.recordId);
    if (!targetRecord) {
      updateInlineEdit(null);
      return;
    }

    if (current.field === 'length') {
      if (!onUpdateRecordLength) {
        updateInlineEdit(null);
        return;
      }
      const unmodified = current.text.trim() === current.initial.trim();
      if (unmodified && (trigger === 'blur' || !targetRecord.lengthIssue)) {
        updateInlineEdit(null);
        return;
      }
      const parsed = parseEditableLength(current.text);
      if ('error' in parsed) {
        updateInlineEdit({ ...current, error: parsed.error });
        return;
      }
      onUpdateRecordLength(current.recordId, parsed.metres);
      updateInlineEdit(null);
      return;
    }

    if (!onUpdateRecordDateTime) {
      updateInlineEdit(null);
      return;
    }
    const unmodified = current.text.trim() === current.initial.trim();
    const hasTimeError = recordTimeValidationMessage(targetRecord) !== null;
    if (unmodified && (trigger === 'blur' || !hasTimeError)) {
      updateInlineEdit(null);
      return;
    }
    const parsedTime = parseEditableDateTime(current.text);
    if ('error' in parsedTime) {
      updateInlineEdit({ ...current, error: parsedTime.error });
      return;
    }
    onUpdateRecordDateTime(current.recordId, parsedTime.dateTime);
    updateInlineEdit(null);
  }, [onUpdateRecordDateTime, onUpdateRecordLength, records, updateInlineEdit]);

  const handleCancelInlineEdit = useCallback(() => {
    inlineCancellingRef.current = true;
    updateInlineEdit(null);
  }, [updateInlineEdit]);

  // TanStack Virtual intentionally exposes a mutable virtualizer instance.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: records.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan,
    getItemKey: index => records[index].id,
    initialRect: { width: 1024, height: viewportHeight },
    observeElementRect: (instance, callback) => {
      const element = instance.scrollElement;
      if (!element) return;
      const measure = () => callback({
        width: element.clientWidth || 1024,
        height: element.clientHeight || viewportHeight,
      });
      measure();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    },
  });

  useImperativeHandle(tableRef, () => ({
    scrollToIndex(index: number) {
      if (index < 0 || index >= records.length) return;
      rowVirtualizer.scrollToIndex(index, { align: 'center' });
    },
    clearInlineEdit() {
      inlineCancellingRef.current = true;
      updateInlineEdit(null);
    },
  }), [records.length, rowVirtualizer, updateInlineEdit]);

  const selectable = Boolean(onToggleSelect);
  const allVisibleSelected = selectable && records.length > 0
    && records.every(record => selectedIds?.has(record.id));
  const effectiveInlineEdit = editing ? null : inlineEdit;

  return (
    <div
      role="table"
      aria-label="线缆记录预览"
      aria-colcount={8}
      aria-rowcount={records.length + 1}
      className="virtual-record-table"
    >
      <div role="rowgroup" className="virtual-record-header-group">
        <div role="row" aria-rowindex={1} className="virtual-record-grid virtual-record-header">
          <div role="columnheader" className="record-sequence-header">
            {selectable && onToggleSelectAllVisible && (
              <input
                type="checkbox"
                className="record-select-checkbox"
                checked={allVisibleSelected}
                aria-label="全选当前显示记录"
                onChange={onToggleSelectAllVisible}
              />
            )}
            <span>序号</span>
          </div>
          <div role="columnheader">Cable Label</div>
          <div role="columnheader" className="record-secondary">标准</div>
          <div role="columnheader" className="record-secondary">结果</div>
          <div role="columnheader" className="record-secondary">
            {cableType === 'MPO' ? '长度 (PDF -)' : '长度'}
          </div>
          <div role="columnheader" className="record-secondary">
            {cableType === 'MPO' ? '余量 (PDF -)' : '余量'}
          </div>
          <div role="columnheader">测试时间</div>
          <div role="columnheader">操作</div>
        </div>
      </div>
      <div
        ref={scrollRef}
        role="rowgroup"
        className="virtual-record-viewport"
        data-virtual-record-viewport="true"
        style={{ height: `${viewportHeight}px` }}
      >
        <div
          role="presentation"
          className="virtual-record-spacer"
          style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
        >
          {rowVirtualizer.getVirtualItems().map(virtualRow => {
            const record = records[virtualRow.index];
            const displayNumber = originalIndices?.[virtualRow.index] ?? (virtualRow.index + 1);
            return (
              <VirtualRecordRow
                key={record.id}
                record={record}
                cableType={cableType}
                recordIndex={virtualRow.index}
                displayNumber={displayNumber}
                start={virtualRow.start}
                size={virtualRow.size}
                draftStore={draftStore}
                editing={editing}
                pendingDelete={Boolean(editing && pendingDeletes?.has(record.id))}
                precomputedError={recordErrors ? (recordErrors.get(record.id) ?? null) : undefined}
                selected={Boolean(selectedIds?.has(record.id))}
                selectable={selectable}
                highlighted={highlightedRecordId === record.id}
                activeInlineEdit={
                  effectiveInlineEdit?.recordId === record.id ? effectiveInlineEdit : null
                }
                onBeginInlineEdit={handleBeginInlineEdit}
                onChangeInlineEdit={handleChangeInlineEdit}
                onCommitInlineEdit={handleCommitInlineEdit}
                onCancelInlineEdit={handleCancelInlineEdit}
                onToggleSelect={onToggleSelect}
                onDraftLengthChange={onDraftLengthChange}
                canInlineEditLength={Boolean(onUpdateRecordLength)}
                canInlineEditDateTime={Boolean(onUpdateRecordDateTime)}
                onDelete={onDelete}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
