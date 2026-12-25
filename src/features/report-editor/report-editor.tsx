'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import { ArrowDownCircle, Ruler, Search } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import type { ReportDraft } from '@/domain/report/model';
import {
  recordLengthValidationMessage,
  recordNonLengthValidationMessage,
  siteValidationMessage,
} from '@/domain/report/schema';
import { assessScheduleWarnings } from '@/domain/report/time-sequence';
import { UpdateDialog } from '@/features/app-update/update-dialog';
import type { WorkflowState } from '@/features/report-workflow/model';
import type { ReportWorkflowServices } from '@/features/report-workflow/services';
import {
  useReportWorkflow,
  type BulkLengthMode,
} from '@/features/report-workflow/use-report-workflow';
import { APP_VERSION } from '@/lib/app-version';
import { ImportIntegrityPanel } from './import-integrity-panel';
import { ImportPanel } from './import-panel';
import { createRecordDraftStore } from './record-draft-store';
import { ReportActions } from './report-actions';
import {
  parseEditableLength,
  VirtualRecordTable,
  type VirtualRecordTableHandle,
} from './virtual-record-table';
import { WorkflowAlert } from './workflow-alert';

const NO_RECORDS: ReportDraft['records'] = [];
const BROWSER_MODE_ATTRIBUTE = 'data-dev-browser-mode';

type RecordFilterMode = 'all' | 'anomalies' | 'fail';
type BulkLengthScope = 'missing' | 'all' | 'filtered' | 'selected';

function browserModeSnapshot(): boolean {
  return typeof document !== 'undefined'
    && document.documentElement.dataset.devBrowserMode === 'true';
}

function serverBrowserModeSnapshot(): boolean {
  return false;
}

function subscribeToBrowserMode(listener: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => undefined;
  }

  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [BROWSER_MODE_ATTRIBUTE],
  });
  return () => observer.disconnect();
}

function visibleDraft(
  state: WorkflowState,
  recoverableDraft: ReportDraft | null,
): ReportDraft | null {
  switch (state.status) {
    case 'ready':
      return state.draft;
    case 'generating':
    case 'saving':
      return state.snapshot;
    case 'error':
      return recoverableDraft;
    case 'idle':
    case 'importing':
      return null;
  }
}

export type ReportEditorProps = {
  services: ReportWorkflowServices;
};

export function ReportEditor({ services }: ReportEditorProps) {
  const workflow = useReportWorkflow({ services });
  const draftStore = useMemo(() => createRecordDraftStore(), []);
  const [editing, setEditing] = useState(false);
  const [batchEditError, setBatchEditError] = useState<string | null>(null);
  const [pendingDeletes, setPendingDeletes] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [filterMode, setFilterMode] = useState<RecordFilterMode>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [highlightedRecordId, setHighlightedRecordId] = useState<string | null>(null);
  const [anomalyCursor, setAnomalyCursor] = useState(-1);

  const [bulkPanelOverride, setBulkPanelOverride] = useState<boolean | null>(null);
  const [bulkScope, setBulkScope] = useState<BulkLengthScope>('missing');
  const [bulkLengthInput, setBulkLengthInput] = useState('');
  const [bulkLengthMode, setBulkLengthMode] = useState<BulkLengthMode>('exact');
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [inlineEditState, setInlineEditState] = useState<{
    active: boolean;
    error: string | null;
  }>({ active: false, error: null });
  const [scheduleConfirmedKey, setScheduleConfirmedKey] = useState<string | null>(null);

  const shellRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<VirtualRecordTableHandle>(null);
  const pendingScrollIdRef = useRef<string | null>(null);

  const { state } = workflow;
  const draft = visibleDraft(state, workflow.model.recoverableDraft);
  const records = draft?.records ?? NO_RECORDS;
  const cableType = draft?.cableType;
  const allRecordsVerifiedValid = workflow.canGenerate
    && state.status === 'ready'
    && state.draft === draft;

  const summary = useMemo(() => {
    let passCount = 0;
    let failCount = 0;
    let importedResultCount = 0;
    let totalLength = 0;
    let importedTimeCount = 0;
    const anomalyIds = new Set<string>();
    const anomalyOrder: string[] = [];
    const lengthAnomalyIds = new Set<string>();
    const errorById = new Map<string, string>();

    if (allRecordsVerifiedValid) {
      for (let index = 0; index < records.length; index++) {
        const record = records[index];
        if (record.result === 'PASS') passCount++;
        else failCount++;
        if (record.resultSource === 'imported') importedResultCount++;
        if (Number.isFinite(record.length)) totalLength += record.length;
        if (record.timeSource === 'imported') importedTimeCount++;
      }
    } else {
      for (let index = 0; index < records.length; index++) {
        const record = records[index];
        if (record.result === 'PASS') passCount++;
        else failCount++;
        if (record.resultSource === 'imported') importedResultCount++;
        if (!record.lengthIssue && Number.isFinite(record.length)) {
          totalLength += record.length;
        }
        if (record.timeSource === 'imported') importedTimeCount++;
        const lengthError = recordLengthValidationMessage(record);
        if (lengthError !== null) {
          lengthAnomalyIds.add(record.id);
          anomalyIds.add(record.id);
          anomalyOrder.push(record.id);
          errorById.set(record.id, lengthError);
          continue;
        }
        const otherError = recordNonLengthValidationMessage(record, cableType);
        if (otherError !== null) {
          anomalyIds.add(record.id);
          anomalyOrder.push(record.id);
          errorById.set(record.id, otherError);
        }
      }
    }

    return {
      passCount,
      failCount,
      importedResultCount,
      totalLength,
      importedTimeCount,
      anomalyIds,
      anomalyOrder,
      lengthAnomalyIds,
      errorById,
    };
  }, [allRecordsVerifiedValid, cableType, records]);

  const filteredView = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (filterMode === 'all' && query.length === 0) {
      return {
        filteredRecords: records,
        originalIndices: undefined as readonly number[] | undefined,
      };
    }

    const filteredRecords: ReportDraft['records'][number][] = [];
    const originalIndices: number[] = [];

    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      if (filterMode === 'anomalies' && !summary.anomalyIds.has(record.id)) continue;
      if (filterMode === 'fail' && record.result !== 'FAIL') continue;
      if (query && !record.cableLabel.toLowerCase().includes(query)) continue;
      filteredRecords.push(record);
      originalIndices.push(index + 1);
    }

    return { filteredRecords, originalIndices };
  }, [filterMode, records, searchQuery, summary.anomalyIds]);

  const validSelectedIds = useMemo(() => {
    if (selectedIds.size === 0) return selectedIds;
    const recordIdSet = new Set(records.map(record => record.id));
    let allPresent = true;
    for (const id of selectedIds) {
      if (!recordIdSet.has(id)) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) return selectedIds;
    const next = new Set<string>();
    for (const id of selectedIds) {
      if (recordIdSet.has(id)) next.add(id);
    }
    return next;
  }, [records, selectedIds]);

  const importFailed = state.status === 'error' && state.phase === 'import';
  const integrity = importFailed
    ? state.integrity
    : draft && workflow.model.draftIntegrity;
  const scheduleWarnings = useMemo(
    () => (draft ? assessScheduleWarnings(workflow.selection.startingDateTime, records) : []),
    [draft, records, workflow.selection.startingDateTime],
  );
  const scheduleKey = draft
    ? `${draft.revision}:${workflow.selection.startingDateTime}:${scheduleWarnings.map(w => w.code).join(',')}`
    : null;
  const scheduleConfirmationRequired = scheduleWarnings.length > 0
    && scheduleConfirmedKey !== scheduleKey;
  const effectiveCanGenerate = workflow.canGenerate
    && !inlineEditState.active
    && !scheduleConfirmationRequired;
  const inlineBlockReason = inlineEditState.active
    ? (inlineEditState.error
      ? `当前行内编辑无效（${inlineEditState.error}），请修正后按 Enter 确认，或按 Esc 取消后再生成报告。`
      : '当前存在未提交的行内编辑，请按 Enter 确认或按 Esc 取消后再生成报告。')
    : null;
  const scheduleBlockReason = scheduleConfirmationRequired
    ? '当前测试时间存在时段/跨日/来源提醒，请先核对并勾选确认后再生成报告。'
    : null;
  const generationBlockReason = siteValidationMessage(workflow.selection.site) === null
    ? (workflow.generationBlockReason ?? inlineBlockReason ?? scheduleBlockReason)
    : null;
  const operationInProgress = workflow.state.status === 'importing'
    || workflow.state.status === 'generating'
    || workflow.state.status === 'saving';
  const browserDevelopmentMode = useSyncExternalStore(
    subscribeToBrowserMode,
    browserModeSnapshot,
    serverBrowserModeSnapshot,
  );

  useEffect(() => {
    shellRef.current?.setAttribute('data-cable-editor-ready', 'true');
  }, []);

  const bulkPanelOpen = bulkPanelOverride ?? (summary.lengthAnomalyIds.size > 0);

  // Execute deferred scroll after filter/search resets to reveal a jumped anomaly.
  useEffect(() => {
    const targetId = pendingScrollIdRef.current;
    if (!targetId) return;
    const visibleIndex = filteredView.filteredRecords.findIndex(
      record => record.id === targetId,
    );
    if (visibleIndex >= 0) {
      pendingScrollIdRef.current = null;
      tableRef.current?.scrollToIndex(visibleIndex);
    }
  }, [filteredView.filteredRecords]);

  const handleInlineEditStateChange = useCallback((active: boolean, error: string | null) => {
    setInlineEditState(previous => (
      previous.active === active && previous.error === error
        ? previous
        : { active, error }
    ));
  }, []);

  const leaveEditing = useCallback(() => {
    tableRef.current?.clearInlineEdit();
    draftStore.clear();
    setPendingDeletes(new Set());
    setBatchEditError(null);
    setEditing(false);
  }, [draftStore]);

  const clearBatchEditError = useCallback(() => {
    setBatchEditError(previous => (previous === null ? null : null));
  }, []);

  const resetPreviewControls = useCallback(() => {
    tableRef.current?.clearInlineEdit();
    setFilterMode('all');
    setSearchQuery('');
    setSelectedIds(new Set());
    setHighlightedRecordId(null);
    setAnomalyCursor(-1);
    setBulkPanelOverride(null);
    setBulkScope('missing');
    setBulkError(null);
    setScheduleConfirmedKey(null);
  }, []);

  const cancelEditingForSelection = useCallback(() => {
    tableRef.current?.clearInlineEdit();
    draftStore.clear();
    setPendingDeletes(new Set());
    setBatchEditError(null);
    setEditing(false);
    resetPreviewControls();
  }, [draftStore, resetPreviewControls]);

  const togglePendingDelete = useCallback((id: string) => {
    setPendingDeletes(previous => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const toggleSelectRecord = useCallback((id: string) => {
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectAllVisible = useCallback(() => {
    setSelectedIds(previous => {
      const visibleIds = filteredView.filteredRecords.map(record => record.id);
      const allSelected = visibleIds.length > 0
        && visibleIds.every(id => previous.has(id));
      const next = new Set(previous);
      if (allSelected) {
        visibleIds.forEach(id => next.delete(id));
      } else {
        visibleIds.forEach(id => next.add(id));
      }
      return next;
    });
  }, [filteredView.filteredRecords]);

  const jumpToNextAnomaly = useCallback(() => {
    const order = summary.anomalyOrder;
    if (order.length === 0) return;
    const nextCursor = (anomalyCursor + 1) % order.length;
    const targetId = order[nextCursor];
    setAnomalyCursor(nextCursor);
    setHighlightedRecordId(targetId);

    const visibleIndex = filteredView.filteredRecords.findIndex(
      record => record.id === targetId,
    );
    if (visibleIndex >= 0) {
      tableRef.current?.scrollToIndex(visibleIndex);
      return;
    }

    // Target anomaly is hidden by current filter/search: switch to show it cleanly.
    pendingScrollIdRef.current = targetId;
    if (searchQuery.trim().length > 0) setSearchQuery('');
    if (filterMode === 'fail') setFilterMode('all');
  }, [anomalyCursor, filterMode, filteredView.filteredRecords, searchQuery, summary.anomalyOrder]);

  const resolveBulkTargetIds = useCallback((scope: BulkLengthScope): ReadonlySet<string> => {
    switch (scope) {
      case 'missing':
        return summary.lengthAnomalyIds;
      case 'all':
        return new Set(records.map(record => record.id));
      case 'filtered':
        return new Set(filteredView.filteredRecords.map(record => record.id));
      case 'selected':
        return validSelectedIds;
    }
  }, [filteredView.filteredRecords, records, summary.lengthAnomalyIds, validSelectedIds]);

  const handleApplyBulkLength = useCallback(() => {
    const parsed = parseEditableLength(bulkLengthInput);
    if ('error' in parsed) {
      setBulkError(parsed.error);
      return;
    }
    const targetIds = resolveBulkTargetIds(bulkScope);
    if (targetIds.size === 0) {
      setBulkError(
        bulkScope === 'missing'
          ? '当前没有缺失或异常长度的记录。'
          : bulkScope === 'selected'
            ? '请先在表格左侧勾选需要批量设长度的记录。'
            : '当前范围内没有可修改的记录。',
      );
      return;
    }
    setBulkError(null);
    tableRef.current?.clearInlineEdit();
    workflow.applyBulkLength(targetIds, parsed.metres, bulkLengthMode);
  }, [bulkLengthInput, bulkLengthMode, bulkScope, resolveBulkTargetIds, workflow]);

  const handleSaveBatchEditing = useCallback(() => {
    const labelSnapshot = draftStore.dirtyLabelSnapshot();
    const lengthSnapshot = draftStore.dirtyLengthSnapshot();
    const parsedLengths = new Map<string, number>();
    const invalidLengths: Array<{ id: string; error: string }> = [];
    if (lengthSnapshot.size > 0) {
      const recordById = new Map(records.map(record => [record.id, record]));
      lengthSnapshot.forEach((rawLength, id) => {
        if (pendingDeletes.has(id)) return;
        const existingRecord = recordById.get(id);
        // If a row already entered as a missing/invalid-length draft and the user
        // leaves its input blank, keep the existing repairable lengthIssue intact
        // so other valid batch edits can still be saved safely.
        if (rawLength.trim() === '' && existingRecord?.lengthIssue !== undefined) {
          return;
        }
        const parsed = parseEditableLength(rawLength);
        if ('metres' in parsed) {
          parsedLengths.set(id, parsed.metres);
        } else {
          invalidLengths.push({ id, error: parsed.error });
        }
      });
    }
    if (invalidLengths.length > 0) {
      const firstInvalid = invalidLengths[0];
      setBatchEditError(
        `仍有 ${invalidLengths.length} 条长度输入无效（${firstInvalid.error}），请修正后再保存，或取消编辑放弃更改。`,
      );
      setHighlightedRecordId(firstInvalid.id);
      const visibleIndex = filteredView.filteredRecords.findIndex(
        record => record.id === firstInvalid.id,
      );
      if (visibleIndex >= 0) {
        tableRef.current?.scrollToIndex(visibleIndex);
      } else {
        pendingScrollIdRef.current = firstInvalid.id;
        if (searchQuery.trim().length > 0) setSearchQuery('');
        if (filterMode !== 'all') setFilterMode('all');
      }
      return;
    }
    setBatchEditError(null);
    tableRef.current?.clearInlineEdit();
    workflow.applyCableLabels(
      labelSnapshot,
      pendingDeletes,
      parsedLengths.size > 0 ? parsedLengths : undefined,
    );
    draftStore.clear();
    setPendingDeletes(new Set());
    setEditing(false);
  }, [draftStore, filterMode, filteredView.filteredRecords, pendingDeletes, records, searchQuery, workflow]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    if (editing) {
      event.preventDefault();
      leaveEditing();
      return;
    }
    if (workflow.state.status === 'importing'
        || workflow.state.status === 'generating'
        || workflow.state.status === 'error') {
      event.preventDefault();
      workflow.cancel();
    }
  }, [editing, leaveEditing, workflow]);

  const bulkTargetCount = resolveBulkTargetIds(bulkScope).size;

  return (
    <div
      ref={shellRef}
      className="report-editor-shell"
      data-cable-editor-ready="false"
      onKeyDown={handleKeyDown}
    >
      <header className="report-editor-header">
        <p className="report-editor-eyebrow">无模板预加载 · 直接导入</p>
        <h1>线缆测试报告编辑器</h1>
        <p>导入 Excel、校对记录，然后生成并保存 PDF 报告。</p>
      </header>

      <UpdateDialog currentVersion={APP_VERSION} />

      {browserDevelopmentMode && (
        <div role="status" aria-label="运行模式" className="browser-mode-banner">
          浏览器开发模式
        </div>
      )}

      <ImportPanel
        file={workflow.selection.file}
        cableType={workflow.selection.cableType}
        site={workflow.selection.site}
        startingDateTime={workflow.selection.startingDateTime}
        includeHiddenSheets={Boolean(workflow.selection.includeHiddenSheets)}
        importing={workflow.state.status === 'importing'}
        operationInProgress={operationInProgress}
        hasDraftRecords={records.length > 0}
        importedTimeCount={summary.importedTimeCount}
        onFileChange={file => {
          cancelEditingForSelection();
          workflow.selectFile(file);
        }}
        onCableTypeChange={cableType => {
          cancelEditingForSelection();
          workflow.selectCableType(cableType);
        }}
        onIncludeHiddenSheetsChange={include => {
          cancelEditingForSelection();
          workflow.setIncludeHiddenSheets(include);
        }}
        onSiteChange={workflow.changeSite}
        onStartingDateTimeChange={value => {
          tableRef.current?.clearInlineEdit();
          workflow.changeStartingDateTime(value);
        }}
        onResequenceAllDateTimes={() => {
          tableRef.current?.clearInlineEdit();
          workflow.resequenceAllDateTimes();
        }}
        onImport={async () => {
          cancelEditingForSelection();
          await workflow.importSelected();
        }}
        onCancel={workflow.cancel}
      />

      <WorkflowAlert
        state={workflow.state}
        announcement={workflow.model.announcement}
        validationMessage={generationBlockReason}
        onRetry={workflow.retry}
        onDismiss={workflow.cancel}
      />

      {integrity && (
        <ImportIntegrityPanel
          key={importFailed ? 'failure' : 'draft'}
          integrity={integrity}
          failed={importFailed}
        />
      )}

      {importFailed && draft !== null && (
        <p className="text-sm text-muted-foreground">下方预览仍为上次导入的报告。</p>
      )}

      {draft !== null && (
        <Card className="report-editor-card report-preview-card">
          <CardHeader className="report-preview-header">
            <div>
              <CardTitle>报告预览</CardTitle>
              <p>
                {records.length} 条线缆记录
                {editing && pendingDeletes.size > 0
                  ? `（待删除 ${pendingDeletes.size} 条，保存后生效）`
                  : ''}
              </p>
              {draft.cableType === 'MPO' && (
                <p className="report-mpo-preview-note">
                  MPO 模板按规范在 PDF 中将单条长度、余量输出为 -，汇总总长输出为 0 m。
                </p>
              )}
            </div>
            <ReportActions
              state={workflow.state}
              recordCount={records.length}
              editing={editing}
              canGenerate={effectiveCanGenerate}
              onBeginEditing={() => {
                tableRef.current?.clearInlineEdit();
                draftStore.clear();
                setPendingDeletes(new Set());
                setBatchEditError(null);
                setEditing(true);
              }}
              onSaveEditing={handleSaveBatchEditing}
              onCancelEditing={leaveEditing}
              onGenerate={async () => {
                if (!effectiveCanGenerate) return;
                await workflow.generateAndSave();
              }}
              onCancelOperation={workflow.cancel}
            />
          </CardHeader>
          <CardContent className="report-preview-content">
            {editing && batchEditError !== null && (
              <div role="alert" className="workflow-error report-batch-edit-error">
                <p>{batchEditError}</p>
              </div>
            )}
            {scheduleWarnings.length > 0 && !editing && (
              <div role="region" aria-label="时间边界确认" className="report-schedule-warning">
                <p className="report-schedule-warning-title">测试时间边界与来源提醒</p>
                <ul className="report-schedule-warning-list">
                  {scheduleWarnings.map(warning => (
                    <li key={warning.code}>{warning.message}</li>
                  ))}
                </ul>
                <label className="report-schedule-confirm">
                  <input
                    type="checkbox"
                    checked={!scheduleConfirmationRequired}
                    onChange={event => {
                      setScheduleConfirmedKey(event.target.checked ? scheduleKey : null);
                    }}
                  />
                  <span>
                    已核对以上时间设置，确认按当前预览首条时间（{records[0]?.dateTime}）及排程导出报告
                  </span>
                </label>
              </div>
            )}
            {records.length > 0 && (
              <>
                <div
                  role="region"
                  aria-label="记录汇总"
                  className="report-summary-bar"
                >
                  <span className="report-summary-chip">
                    总条数 <strong>{records.length}</strong>
                  </span>
                  <span className="report-summary-chip report-summary-chip-pass">
                    PASS <strong>{summary.passCount}</strong>
                  </span>
                  <span className="report-summary-chip report-summary-chip-fail">
                    FAIL <strong>{summary.failCount}</strong>
                  </span>
                  <span className="report-summary-chip">
                    结果口径{' '}
                    <strong>
                      {summary.importedResultCount > 0
                        ? `实测 ${summary.importedResultCount} / 模拟 ${records.length - summary.importedResultCount}`
                        : '软件模拟（非仪器实测）'}
                    </strong>
                  </span>
                  <span className="report-summary-chip">
                    预计总长度{' '}
                    <strong>{summary.totalLength.toFixed(1)} m</strong>
                    {draft.cableType === 'MPO' && (
                      <span className="report-summary-mpo-note">（PDF 输出 - / 0 m）</span>
                    )}
                  </span>
                  <span
                    className={
                      summary.anomalyOrder.length > 0
                        ? 'report-summary-chip report-summary-chip-error'
                        : 'report-summary-chip'
                    }
                  >
                    异常条数 <strong>{summary.anomalyOrder.length}</strong>
                  </span>
                </div>

                <div className="report-preview-toolbar">
                  <div
                    role="group"
                    aria-label="记录筛选"
                    className="report-filter-group"
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={filterMode === 'all' ? 'default' : 'outline'}
                      aria-pressed={filterMode === 'all'}
                      onClick={() => setFilterMode('all')}
                    >
                      全部 ({records.length})
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={filterMode === 'anomalies' ? 'default' : 'outline'}
                      aria-pressed={filterMode === 'anomalies'}
                      onClick={() => setFilterMode('anomalies')}
                    >
                      仅异常 ({summary.anomalyOrder.length})
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={filterMode === 'fail' ? 'default' : 'outline'}
                      aria-pressed={filterMode === 'fail'}
                      onClick={() => setFilterMode('fail')}
                    >
                      仅 FAIL ({summary.failCount})
                    </Button>
                  </div>

                  <div className="report-search-box">
                    <Search aria-hidden="true" className="report-search-icon" />
                    <Input
                      type="search"
                      aria-label="搜索 Cable Label"
                      placeholder="按 Cable Label 搜索…"
                      value={searchQuery}
                      onChange={event => setSearchQuery(event.target.value)}
                      className="report-search-input"
                    />
                  </div>

                  <div className="report-toolbar-actions">
                    {summary.anomalyOrder.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={jumpToNextAnomaly}
                      >
                        <ArrowDownCircle aria-hidden="true" />
                        定位下一条异常
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant={bulkPanelOpen ? 'default' : 'outline'}
                      disabled={operationInProgress || editing}
                      aria-expanded={bulkPanelOpen}
                      onClick={() => {
                        setBulkPanelOverride(!bulkPanelOpen);
                        setBulkError(null);
                      }}
                    >
                      <Ruler aria-hidden="true" />
                      批量改长度
                    </Button>
                  </div>
                </div>

                {bulkPanelOpen && !editing && (
                  <div
                    role="region"
                    aria-label="批量改长度工具"
                    className="report-bulk-length-panel"
                  >
                    <div className="report-bulk-length-controls">
                      <label className="report-bulk-field">
                        <span>作用范围</span>
                        <select
                          aria-label="批量改长度范围"
                          className="report-native-select"
                          value={bulkScope}
                          onChange={event => {
                            setBulkScope(event.target.value as BulkLengthScope);
                            setBulkError(null);
                          }}
                        >
                          <option value="missing">
                            仅缺失/异常行 ({summary.lengthAnomalyIds.size})
                          </option>
                          <option value="all">全部记录 ({records.length})</option>
                          <option value="filtered">
                            当前筛选结果 ({filteredView.filteredRecords.length})
                          </option>
                          <option value="selected">
                            已勾选记录 ({validSelectedIds.size})
                          </option>
                        </select>
                      </label>

                      <label className="report-bulk-field">
                        <span>目标长度 (m)</span>
                        <Input
                          type="text"
                          inputMode="decimal"
                          aria-label="批量目标长度 (m)"
                          placeholder="例如 7"
                          value={bulkLengthInput}
                          onChange={event => {
                            setBulkLengthInput(event.target.value);
                            if (bulkError) setBulkError(null);
                          }}
                          onKeyDown={event => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              handleApplyBulkLength();
                            }
                          }}
                        />
                      </label>

                      <label className="report-bulk-field">
                        <span>数值模式</span>
                        <select
                          aria-label="长度数值模式"
                          className="report-native-select"
                          value={bulkLengthMode}
                          onChange={event => setBulkLengthMode(event.target.value as BulkLengthMode)}
                        >
                          <option value="exact">保持精确输入值</option>
                          <option value="jitter">启用 ±3% 模拟浮动</option>
                        </select>
                      </label>

                      <div className="report-bulk-submit">
                        <Button
                          type="button"
                          size="sm"
                          disabled={operationInProgress}
                          onClick={handleApplyBulkLength}
                        >
                          应用长度 ({bulkTargetCount} 条)
                        </Button>
                      </div>
                    </div>

                    <p className="report-bulk-length-hint">
                      {bulkLengthMode === 'exact'
                        ? '精确模式：按输入值直接写入（保留 0.1 m 精度），不叠加随机浮动。'
                        : '模拟浮动模式：在输入值基础上叠加 ±3% 随机浮动（至少 0.1 m），贴近仪表实测分布。'}
                    </p>
                    {bulkError !== null && (
                      <p className="report-field-error">{bulkError}</p>
                    )}
                  </div>
                )}
              </>
            )}

            {records.length === 0 ? (
              <div role="status" aria-label="预览状态" className="report-empty-state">
                暂无线缆记录
              </div>
            ) : filteredView.filteredRecords.length === 0 ? (
              <div role="status" aria-label="筛选结果" className="report-empty-state">
                当前筛选或搜索条件下没有匹配的线缆记录。
              </div>
            ) : (
              <VirtualRecordTable
                tableRef={tableRef}
                records={filteredView.filteredRecords}
                originalIndices={filteredView.originalIndices}
                cableType={draft.cableType}
                draftStore={draftStore}
                editing={editing}
                pendingDeletes={editing ? pendingDeletes : undefined}
                recordErrors={summary.errorById}
                selectedIds={validSelectedIds}
                highlightedRecordId={highlightedRecordId}
                onToggleSelect={toggleSelectRecord}
                onToggleSelectAllVisible={toggleSelectAllVisible}
                onDraftLengthChange={clearBatchEditError}
                onUpdateRecordLength={(id, metres) => workflow.updateRecordLength(id, metres, 'exact')}
                onUpdateRecordDateTime={workflow.updateRecordDateTime}
                onInlineEditStateChange={handleInlineEditStateChange}
                onDelete={editing ? togglePendingDelete : workflow.deleteRecord}
              />
            )}
          </CardContent>
        </Card>
      )}

      {draft === null && workflow.state.status === 'idle' && (
        <div className="report-welcome-state">
          选择 Excel 布线表并开始导入。
        </div>
      )}

    </div>
  );
}
