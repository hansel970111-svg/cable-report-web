'use client';

import {
  memo,
  useCallback,
  useRef,
  useSyncExternalStore,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Trash2, Undo2 } from 'lucide-react';

import type { CableRecord, CableType } from '@/domain/report/model';
import { cableLabelValidationMessage } from '@/domain/report/schema';
import type { RecordDraftStore } from './record-draft-store';

export type VirtualRecordTableProps = {
  records: readonly CableRecord[];
  cableType?: CableType;
  draftStore: RecordDraftStore;
  editing: boolean;
  pendingDeletes?: ReadonlySet<string>;
  viewportHeight?: number;
  rowHeight?: number;
  overscan?: number;
  onDelete(id: string): void;
};

type VirtualRecordRowProps = {
  record: CableRecord;
  cableType?: CableType;
  recordIndex: number;
  start: number;
  size: number;
  draftStore: RecordDraftStore;
  editing: boolean;
  pendingDelete: boolean;
  onDelete(id: string): void;
};

const VirtualRecordRow = memo(function VirtualRecordRow({
  record,
  cableType,
  recordIndex,
  start,
  size,
  draftStore,
  editing,
  pendingDelete,
  onDelete,
}: VirtualRecordRowProps) {
  const subscribe = useCallback(
    (listener: () => void) => draftStore.subscribe(record.id, listener),
    [draftStore, record.id],
  );
  const getSnapshot = useCallback(
    () => draftStore.get(record.id) ?? record.cableLabel,
    [draftStore, record.cableLabel, record.id],
  );
  const cableLabel = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const inputId = `cable-label-${record.id}`;
  const errorId = `${inputId}-error`;
  const validationMessage = pendingDelete
    ? null
    : cableLabelValidationMessage(cableLabel);
  const isMpo = cableType === 'MPO';

  return (
    <div
      role="row"
      aria-rowindex={recordIndex + 2}
      data-record-id={record.id}
      data-pending-delete={pendingDelete ? 'true' : undefined}
      className={
        pendingDelete
          ? 'virtual-record-grid virtual-record-row virtual-record-row-pending-delete'
          : 'virtual-record-grid virtual-record-row'
      }
      style={{
        height: `${size}px`,
        transform: `translateY(${start}px)`,
      }}
    >
      <div role="cell" className="record-sequence">
        {recordIndex + 1}
      </div>
      <div role="cell" className="record-label-cell">
        {editing ? (
          pendingDelete ? (
            <span className="record-pending-delete-label" title={`${cableLabel}（待删除）`}>
              <span className="record-pending-delete-text">{cableLabel}</span>
              <span className="record-pending-delete-badge">待删除</span>
            </span>
          ) : (
            <>
              <label htmlFor={inputId} className="sr-only">
                {`第 ${recordIndex + 1} 条 Cable Label`}
              </label>
              <input
                id={inputId}
                className="record-label-input"
                value={cableLabel}
                required
                type="text"
                spellCheck={false}
                autoCapitalize="off"
                title={validationMessage ?? cableLabel}
                aria-invalid={validationMessage !== null}
                aria-describedby={validationMessage === null ? undefined : errorId}
                onChange={event => draftStore.set(record.id, event.target.value)}
              />
              {validationMessage !== null && (
                <span id={errorId} role="alert" className="sr-only">
                  {validationMessage}
                </span>
              )}
            </>
          )
        ) : (
          <span
            className="record-label-text"
            tabIndex={0}
            title={record.cableLabel}
            style={{ display: 'block', overflowX: 'auto', whiteSpace: 'pre' }}
          >
            {record.cableLabel}
          </span>
        )}
      </div>
      <div role="cell" className="record-secondary record-limit">
        {record.limit}
      </div>
      <div role="cell" className="record-secondary">
        {record.result}
      </div>
      <div
        role="cell"
        className={
          isMpo
            ? 'record-secondary record-number record-number-mpo'
            : 'record-secondary record-number'
        }
        title={isMpo ? 'MPO 模板在 PDF 中将长度输出为 -，汇总总长输出为 0 m' : undefined}
      >
        <span>{record.length.toFixed(1)} m</span>
        {isMpo && <span className="record-pdf-output-hint">PDF: -</span>}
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
      <div role="cell" className="record-time">
        {record.dateTime}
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
  viewportHeight = 560,
  rowHeight = 52,
  overscan = 20,
  onDelete,
}: VirtualRecordTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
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
          <div role="columnheader">序号</div>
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
            return (
              <VirtualRecordRow
                key={record.id}
                record={record}
                cableType={cableType}
                recordIndex={virtualRow.index}
                start={virtualRow.start}
                size={virtualRow.size}
                draftStore={draftStore}
                editing={editing}
                pendingDelete={Boolean(editing && pendingDeletes?.has(record.id))}
                onDelete={onDelete}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
