import { cableNumberFromCableLabel } from '@/domain/report/cable-rules';
import type { ReportDraft } from '@/domain/report/model';
import {
  reportDraftValidationMessage,
  ReportDraftSchema,
} from '@/domain/report/schema';
import type {
  DraftChange,
  WorkflowAction,
  WorkflowModel,
  WorkflowSelection,
} from './model';

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const basename = (value: string): string =>
  value.trim().split(/[\\/]/).at(-1)?.trim() ?? '';

function currentEditableDraft(model: WorkflowModel): ReportDraft | null {
  switch (model.state.status) {
    case 'ready':
      return model.state.draft;
    case 'generating':
    case 'saving':
      return model.state.snapshot;
    case 'error':
      return model.recoverableDraft;
    default:
      return null;
  }
}

function generationStartDraft(model: WorkflowModel): ReportDraft | null {
  if (model.state.status === 'ready') return model.state.draft;
  if (model.state.status === 'error'
      && model.state.phase === 'generate'
      && model.state.retryable) {
    return model.recoverableDraft;
  }
  return null;
}

function withDraftChanges(
  draft: ReportDraft,
  overrides: Partial<Pick<ReportDraft, 'revision' | 'site' | 'records'>> = {},
): ReportDraft {
  return {
    ...draft,
    ...overrides,
    records: overrides.records ?? draft.records,
  };
}

export function createReportSnapshot(draft: ReportDraft): ReportDraft {
  const records = draft.records.map(record => Object.freeze({ ...record }));
  Object.freeze(records);
  return Object.freeze({ ...draft, records }) as ReportDraft;
}

export function createInitialWorkflowModel(
  selection: WorkflowSelection,
): WorkflowModel {
  return {
    revision: 0,
    selection: { ...selection },
    state: { status: 'idle' },
    recoverableDraft: null,
    announcement: null,
  };
}

export function canGenerateReport(model: WorkflowModel): boolean {
  return reportGenerationEligibility(model).canGenerate;
}

export type ReportGenerationEligibility = {
  canGenerate: boolean;
  reason: string | null;
};

export function reportGenerationEligibility(
  model: WorkflowModel,
): ReportGenerationEligibility {
  if (model.state.status !== 'ready') return { canGenerate: false, reason: null };
  const draft = model.state.draft;
  if (draft.revision !== model.revision) {
    return { canGenerate: false, reason: '报告内容已变化，请重新确认后生成。' };
  }
  if (draft.cableType !== model.selection.cableType) {
    return { canGenerate: false, reason: '线缆类型与当前报告不一致，请重新导入。' };
  }
  if (draft.site !== model.selection.site) {
    return { canGenerate: false, reason: '项目号与当前报告不一致，请重新确认。' };
  }
  if (draft.records.length === 0) return { canGenerate: false, reason: null };

  const reason = reportDraftValidationMessage(draft);
  return { canGenerate: reason === null, reason };
}

function toReadyModel(
  model: WorkflowModel,
  draft: ReportDraft,
  announcement: string | null,
): WorkflowModel {
  return {
    ...model,
    state: { status: 'ready', draft },
    recoverableDraft: draft,
    announcement,
  };
}

function applySiteChange(
  model: WorkflowModel,
  source: ReportDraft | null,
  value: string,
): WorkflowModel {
  if (model.selection.site === value && (source === null || source.site === value)) {
    return model;
  }

  const revision = model.revision + 1;
  const selection = { ...model.selection, site: value };
  if (source === null) {
    return {
      ...model,
      revision,
      selection,
      state: { status: 'idle' },
      recoverableDraft: null,
      announcement: null,
    };
  }

  const draft = withDraftChanges(source, { revision, site: value });
  return {
    ...toReadyModel(model, draft, null),
    revision,
    selection,
  };
}

function applyStartingDateTimeChange(
  model: WorkflowModel,
  source: ReportDraft | null,
  change: Extract<DraftChange, { kind: 'starting-date-time' }>,
): WorkflowModel {
  if (source === null) {
    if (model.selection.startingDateTime === change.value) return model;
    return {
      ...model,
      revision: model.revision + 1,
      selection: { ...model.selection, startingDateTime: change.value },
      state: { status: 'idle' },
      recoverableDraft: null,
      announcement: null,
    };
  }

  let recordsChanged = false;
  const records = source.records.map((record, index) => {
    const dateTime = change.dateTimes[index];
    const nextTimeSource = change.markAllGenerated ? 'generated' as const : record.timeSource;
    const nextTimeAnchor = change.timeAnchors ? change.timeAnchors[index] : record.timeAnchor;
    const clearingTimeIssue = Boolean(change.markAllGenerated && record.timeIssue !== undefined);
    const dateChanged = dateTime !== undefined && dateTime !== record.dateTime;
    const sourceChanged = change.markAllGenerated && record.timeSource !== 'generated';
    const anchorChanged = change.timeAnchors !== undefined && nextTimeAnchor !== record.timeAnchor;
    if (!dateChanged && !sourceChanged && !anchorChanged && !clearingTimeIssue) return record;
    recordsChanged = true;
    const { timeIssue: _clearedIssue, timeAnchor: _prevAnchor, ...rest } = record;
    void _clearedIssue;
    void _prevAnchor;
    return {
      ...rest,
      ...(!change.markAllGenerated && record.timeIssue ? { timeIssue: record.timeIssue } : {}),
      dateTime: dateTime ?? record.dateTime,
      ...(nextTimeSource !== undefined ? { timeSource: nextTimeSource } : {}),
      ...(nextTimeAnchor !== undefined ? { timeAnchor: nextTimeAnchor } : {}),
    };
  });
  const selectionChanged = model.selection.startingDateTime !== change.value;
  if (!selectionChanged && !recordsChanged) return model;

  const revision = model.revision + 1;
  const draft = withDraftChanges(source, { revision, records });
  return {
    ...toReadyModel(model, draft, null),
    revision,
    selection: { ...model.selection, startingDateTime: change.value },
  };
}

function applyDateTimeChange(
  model: WorkflowModel,
  source: ReportDraft | null,
  id: string,
  value: string,
): WorkflowModel {
  if (source === null) return model;

  let changed = false;
  const records = source.records.map(record => {
    if (record.id !== id) return record;
    if (record.dateTime === value
        && record.timeIssue === undefined
        && record.timeSource === 'imported'
        && record.timeAnchor === undefined) {
      return record;
    }
    changed = true;
    const { timeIssue: _clearedIssue, timeAnchor: _clearedAnchor, ...rest } = record;
    void _clearedIssue;
    void _clearedAnchor;
    return {
      ...rest,
      dateTime: value,
      timeSource: 'imported' as const,
    };
  });
  if (!changed) return model;

  const revision = model.revision + 1;
  const draft = withDraftChanges(source, { revision, records });
  return {
    ...toReadyModel(model, draft, null),
    revision,
  };
}

function applyCableLabelChanges(
  model: WorkflowModel,
  source: ReportDraft | null,
  values: ReadonlyMap<string, string>,
  deletedIds?: ReadonlySet<string>,
  lengths?: ReadonlyMap<string, number>,
): WorkflowModel {
  const hasDeletes = deletedIds !== undefined && deletedIds.size > 0;
  const hasLengths = lengths !== undefined && lengths.size > 0;
  if (source === null || (values.size === 0 && !hasDeletes && !hasLengths)) return model;

  let changed = false;
  let records: ReportDraft['records'][number][];
  if (!hasDeletes) {
    let copied: ReportDraft['records'][number][] | null = null;
    for (let index = 0; index < source.records.length; index++) {
      const record = source.records[index];
      let nextRecord = record;
      if (values.has(record.id)) {
        const rawCableLabel = values.get(record.id);
        if (rawCableLabel !== undefined) {
          const cableLabel = rawCableLabel.trim();
          const cableNumber = cableNumberFromCableLabel(cableLabel, source.cableType);
          if (nextRecord.cableLabel !== cableLabel || nextRecord.cableNumber !== cableNumber) {
            changed = true;
            nextRecord = { ...nextRecord, cableLabel, cableNumber };
          }
        }
      }
      if (hasLengths && lengths.has(record.id)) {
        const nextLength = lengths.get(record.id);
        if (nextLength !== undefined && Number.isFinite(nextLength)
            && (nextRecord.length !== nextLength || nextRecord.lengthIssue !== undefined)) {
          changed = true;
          const { lengthIssue: _cleared, ...rest } = nextRecord;
          void _cleared;
          nextRecord = { ...rest, length: nextLength };
        }
      }
      if (nextRecord !== record) {
        if (copied === null) copied = source.records.slice();
        copied[index] = nextRecord;
      }
    }
    if (!changed || copied === null) return model;
    records = copied;
  } else {
    records = [];
    for (let index = 0; index < source.records.length; index++) {
      const record = source.records[index];
      if (deletedIds.has(record.id)) {
        changed = true;
        continue;
      }
      let nextRecord = record;
      if (values.has(record.id)) {
        const rawCableLabel = values.get(record.id);
        if (rawCableLabel !== undefined) {
          const cableLabel = rawCableLabel.trim();
          const cableNumber = cableNumberFromCableLabel(cableLabel, source.cableType);
          if (nextRecord.cableLabel !== cableLabel || nextRecord.cableNumber !== cableNumber) {
            changed = true;
            nextRecord = { ...nextRecord, cableLabel, cableNumber };
          }
        }
      }
      if (hasLengths && lengths.has(record.id)) {
        const nextLength = lengths.get(record.id);
        if (nextLength !== undefined && Number.isFinite(nextLength)
            && (nextRecord.length !== nextLength || nextRecord.lengthIssue !== undefined)) {
          changed = true;
          const { lengthIssue: _cleared, ...rest } = nextRecord;
          void _cleared;
          nextRecord = { ...rest, length: nextLength };
        }
      }
      records.push(nextRecord);
    }
    if (!changed) return model;
  }

  const revision = model.revision + 1;
  const draft = withDraftChanges(source, { revision, records });
  return {
    ...toReadyModel(model, draft, null),
    revision,
  };
}

function applyLengthChanges(
  model: WorkflowModel,
  source: ReportDraft | null,
  values: ReadonlyMap<string, number>,
  announcement?: string,
): WorkflowModel {
  if (source === null || values.size === 0) return model;

  let changed = false;
  const records = source.records.map(record => {
    if (!values.has(record.id)) return record;
    const nextLength = values.get(record.id);
    if (nextLength === undefined || !Number.isFinite(nextLength)) return record;
    if (record.length === nextLength && record.lengthIssue === undefined) return record;
    changed = true;
    const { lengthIssue: _cleared, ...rest } = record;
    void _cleared;
    return { ...rest, length: nextLength };
  });
  if (!changed) return model;

  const revision = model.revision + 1;
  const draft = withDraftChanges(source, { revision, records });
  return {
    ...toReadyModel(model, draft, announcement ?? null),
    revision,
  };
}

function applyDelete(
  model: WorkflowModel,
  source: ReportDraft | null,
  id: string,
): WorkflowModel {
  if (source === null || !source.records.some(record => record.id === id)) {
    return model;
  }

  const revision = model.revision + 1;
  const records = source.records.filter(record => record.id !== id);
  const draft = withDraftChanges(source, { revision, records });
  return {
    ...toReadyModel(model, draft, null),
    revision,
  };
}

function applyDraftChange(
  model: WorkflowModel,
  change: DraftChange,
): WorkflowModel {
  const source = currentEditableDraft(model);
  switch (change.kind) {
    case 'site':
      return applySiteChange(model, source, change.value);
    case 'starting-date-time':
      return applyStartingDateTimeChange(model, source, change);
    case 'date-time':
      return applyDateTimeChange(model, source, change.id, change.value);
    case 'cable-labels':
      return applyCableLabelChanges(
        model,
        source,
        change.values,
        change.deletedIds,
        change.lengths,
      );
    case 'lengths':
      return applyLengthChanges(model, source, change.values, change.announcement);
    case 'delete':
      return applyDelete(model, source, change.id);
  }
}

function isCurrentImport(
  model: WorkflowModel,
  action: { requestId: string; revision: number },
): boolean {
  return model.state.status === 'importing'
    && model.state.requestId === action.requestId
    && model.state.revision === action.revision
    && model.revision === action.revision;
}

function isCurrentGeneration(
  model: WorkflowModel,
  action: { jobId: string; revision: number },
): model is WorkflowModel & {
  state: Extract<WorkflowModel['state'], { status: 'generating' }>;
} {
  return model.state.status === 'generating'
    && model.state.jobId === action.jobId
    && model.state.snapshot.revision === action.revision
    && model.revision === action.revision;
}

function isCurrentSave(
  model: WorkflowModel,
  action: { saveId: string; revision: number },
): model is WorkflowModel & {
  state: Extract<WorkflowModel['state'], { status: 'saving' }>;
} {
  return model.state.status === 'saving'
    && model.state.saveId === action.saveId
    && model.state.snapshot.revision === action.revision
    && model.revision === action.revision;
}

function handleSelectionChange(
  model: WorkflowModel,
  patch: Extract<WorkflowAction, { type: 'selection/changed' }>['patch'],
): WorkflowModel {
  const file = hasOwn(patch, 'file') && patch.file !== undefined
    ? patch.file
    : model.selection.file;
  const cableType = hasOwn(patch, 'cableType') && patch.cableType !== undefined
    ? patch.cableType
    : model.selection.cableType;
  const includeHiddenSheets = hasOwn(patch, 'includeHiddenSheets') && patch.includeHiddenSheets !== undefined
    ? patch.includeHiddenSheets
    : model.selection.includeHiddenSheets;
  if (Object.is(file, model.selection.file)
      && cableType === model.selection.cableType
      && Boolean(includeHiddenSheets) === Boolean(model.selection.includeHiddenSheets)) {
    return model;
  }

  return {
    revision: model.revision + 1,
    selection: {
      ...model.selection,
      file,
      cableType,
      ...(includeHiddenSheets ? { includeHiddenSheets: true } : { includeHiddenSheets: false }),
    },
    state: { status: 'idle' },
    recoverableDraft: null,
    announcement: null,
  };
}

function handleImportStarted(
  model: WorkflowModel,
  action: Extract<WorkflowAction, { type: 'import/started' }>,
): WorkflowModel {
  if (action.revision !== model.revision || action.requestId.length === 0) {
    return model;
  }
  if (model.selection.file === null) return model;
  if (model.state.status === 'generating' || model.state.status === 'saving') {
    return model;
  }
  const recoverableDraft = model.state.status === 'ready'
    ? model.state.draft
    : model.recoverableDraft;
  return {
    ...model,
    state: {
      status: 'importing',
      requestId: action.requestId,
      revision: action.revision,
    },
    recoverableDraft,
    announcement: null,
  };
}

function handleImportSucceeded(
  model: WorkflowModel,
  action: Extract<WorkflowAction, { type: 'import/succeeded' }>,
): WorkflowModel {
  if (!isCurrentImport(model, action)) return model;
  const draft = withDraftChanges(action.draft, {
    revision: model.revision,
    site: model.selection.site,
    records: action.draft.records,
  });
  draft.cableType = model.selection.cableType;
  // Legacy warnings can be capped, so only use them without a per-sheet breakdown.
  const warnings = action.integrity?.sheets?.length ? undefined : action.lengthWarnings;
  let repairableLengthCount = 0;
  let repairableTimeCount = 0;
  for (let index = 0; index < draft.records.length; index++) {
    const record = draft.records[index];
    if (record.lengthIssue !== undefined) repairableLengthCount++;
    if (record.timeIssue !== undefined || record.timeSource === 'imported-invalid') {
      repairableTimeCount++;
    }
  }
  const issueParts: string[] = [];
  if (repairableLengthCount > 0) issueParts.push(`${repairableLengthCount} 条存在长度异常`);
  if (repairableTimeCount > 0) issueParts.push(`${repairableTimeCount} 条存在时间异常`);
  const baseMessage = issueParts.length > 0
    ? `已导入 ${draft.records.length} 条记录，其中 ${issueParts.join('、')}，修复或删除后方可生成报告。`
    : `已导入 ${draft.records.length} 条记录。`;
  return toReadyModel(
    { ...model, draftIntegrity: action.integrity },
    draft,
    baseMessage + (warnings?.length
      ? `另有 ${warnings.length} 段因长度问题未导入。${warnings.slice(0, 3).join(' ')}`
      : ''),
  );
}

function handleGenerateStarted(
  model: WorkflowModel,
  action: Extract<WorkflowAction, { type: 'generate/started' }>,
): WorkflowModel {
  if (action.jobId.length === 0 || action.revision !== model.revision) return model;
  const source = generationStartDraft(model);
  if (source === null || source.records.length === 0) return model;
  if (source.revision !== model.revision || action.snapshot.revision !== model.revision) {
    return model;
  }
  if (action.snapshot.cableType !== model.selection.cableType) return model;
  if (action.snapshot.site !== model.selection.site) return model;
  if (!ReportDraftSchema.safeParse(source).success) return model;
  if (action.snapshot !== source && reportDraftValidationMessage(action.snapshot) !== null) {
    return model;
  }

  const snapshot = createReportSnapshot(source);
  return {
    ...model,
    state: { status: 'generating', snapshot, jobId: action.jobId },
    recoverableDraft: snapshot,
    announcement: null,
  };
}

function handleSaveStarted(
  model: WorkflowModel,
  action: Extract<WorkflowAction, { type: 'save/started' }>,
): WorkflowModel {
  if (action.revision !== model.revision
      || action.generationId.length === 0
      || action.saveId.length === 0
      || action.suggestedName.length === 0) {
    return model;
  }
  if (model.state.status !== 'error'
      || model.state.phase !== 'save'
      || !model.state.retryable) return model;
  const draft = model.recoverableDraft;
  if (draft === null || draft.revision !== action.revision) return model;
  if (draft.records.length === 0 || !ReportDraftSchema.safeParse(draft).success) {
    return model;
  }

  const snapshot = createReportSnapshot(draft);
  return {
    ...model,
    state: {
      status: 'saving',
      snapshot,
      generationId: action.generationId,
      saveId: action.saveId,
      suggestedName: action.suggestedName,
    },
    recoverableDraft: snapshot,
    announcement: null,
  };
}

export function workflowReducer(
  model: WorkflowModel,
  action: WorkflowAction,
): WorkflowModel {
  switch (action.type) {
    case 'selection/changed':
      return handleSelectionChange(model, action.patch);
    case 'draft/changed':
      return applyDraftChange(model, action.change);
    case 'error/dismissed':
      if (model.state.status !== 'error') return model;
      if (model.recoverableDraft !== null
          && model.recoverableDraft.revision === model.revision) {
        return toReadyModel(
          model,
          model.recoverableDraft,
          '已恢复上次报告。',
        );
      }
      return {
        ...model,
        state: { status: 'idle' },
        recoverableDraft: null,
        announcement: null,
      };
    case 'import/started':
      return handleImportStarted(model, action);
    case 'import/succeeded':
      return handleImportSucceeded(model, action);
    case 'import/failed':
      if (!isCurrentImport(model, action)) return model;
      return {
        ...model,
        state: {
          status: 'error',
          phase: 'import',
          integrity: action.integrity,
          message: action.message,
          retryable: action.retryable,
        },
        recoverableDraft: model.recoverableDraft,
        announcement: null,
      };
    case 'generate/started':
      return handleGenerateStarted(model, action);
    case 'generate/succeeded':
      if (!isCurrentGeneration(model, action)) return model;
      {
        const suggestedName = basename(action.suggestedName);
        if (action.saveId.trim().length === 0 || suggestedName.length === 0) {
          return {
            ...model,
            state: {
              status: 'error',
              phase: 'generate',
              message: '生成结果无效，请重试。',
              retryable: true,
            },
            recoverableDraft: model.state.snapshot,
            announcement: null,
          };
        }
        return {
          ...model,
          state: {
            status: 'saving',
            snapshot: model.state.snapshot,
            generationId: action.jobId,
            saveId: action.saveId,
            suggestedName,
          },
          recoverableDraft: model.state.snapshot,
          announcement: null,
        };
      }
    case 'operation/failed':
      if (action.phase === 'generate') {
        if (!isCurrentGeneration(model, action)) return model;
        return {
          ...model,
          state: {
            status: 'error',
            phase: 'generate',
            message: action.message,
            retryable: action.retryable,
          },
          recoverableDraft: model.state.snapshot,
          announcement: null,
        };
      }
      if (!isCurrentSave(model, action)) return model;
      return {
        ...model,
        state: {
          status: 'error',
          phase: 'save',
          message: action.message,
          retryable: action.retryable,
        },
        recoverableDraft: model.state.snapshot,
        announcement: null,
      };
    case 'operation/cancelled':
      if (action.phase === 'import') {
        if (!isCurrentImport(model, action)) return model;
        if (model.recoverableDraft !== null) {
          return toReadyModel(model, model.recoverableDraft, '已取消导入。');
        }
        return {
          ...model,
          state: { status: 'idle' },
          recoverableDraft: null,
          announcement: '已取消导入。',
        };
      }
      if (!isCurrentGeneration(model, action)) return model;
      return toReadyModel(model, model.state.snapshot, '已取消生成。');
    case 'save/started':
      return handleSaveStarted(model, action);
    case 'save/cancelled':
      if (!isCurrentSave(model, action)) return model;
      return toReadyModel(model, model.state.snapshot, '已取消保存。');
    case 'save/succeeded':
      if (!isCurrentSave(model, action)) return model;
      {
        const fileName = basename(action.fileName);
        if (fileName.length === 0) {
          return {
            ...model,
            state: {
              status: 'error',
              phase: 'save',
              message: '保存结果无效，请重试。',
              retryable: true,
            },
            recoverableDraft: model.state.snapshot,
            announcement: null,
          };
        }
        return toReadyModel(model, model.state.snapshot, `已保存 ${fileName}。`);
      }
  }
}
