'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { cableNumberFromCableLabel } from '@/domain/report/cable-rules';
import { normalizeImportedDateTime } from '@/domain/report/date-time';
import type {
  CableRecordTimeAnchor,
  CableType,
  ReportDraft,
} from '@/domain/report/model';
import {
  defaultRecordIdFactory,
  mapImportedRows,
  type RecordIdFactory,
} from '@/domain/report/record-mapper';
import {
  mathRandomSource,
  type RandomSource,
} from '@/domain/report/random-source';
import {
  defaultStartingDateTime,
  generateWorkingTimes,
} from '@/domain/report/time-sequence';
import type { ImportIntegrity } from '@/features/import-excel/contracts';
import type { WorkflowAction, WorkflowModel, WorkflowSelection } from './model';
import {
  createInitialWorkflowModel,
  reportGenerationEligibility,
  workflowReducer,
} from './reducer';
import type { ReportWorkflowServices } from './services';
import type { GeneratedReport } from './save-contract';

type OperationKind = 'import' | 'generate' | 'save';

export type UseReportWorkflowOptions = {
  services: ReportWorkflowServices;
  initialSelection?: Partial<WorkflowSelection>;
  random?: RandomSource;
  idFactory?: RecordIdFactory;
  createOperationId?: (kind: OperationKind) => string;
};

export type BulkLengthMode = 'exact' | 'jitter';

export type ReportWorkflow = {
  model: WorkflowModel;
  state: WorkflowModel['state'];
  selection: WorkflowSelection;
  canGenerate: boolean;
  generationBlockReason: string | null;
  selectFile(file: File | null): void;
  selectCableType(cableType: CableType): void;
  setIncludeHiddenSheets(include: boolean): void;
  changeSite(site: string): void;
  changeStartingDateTime(value: string): void;
  resequenceAllDateTimes(): void;
  updateRecordDateTime(id: string, value: string): void;
  applyCableLabels(
    values: ReadonlyMap<string, string>,
    deletedIds?: ReadonlySet<string>,
    lengths?: ReadonlyMap<string, number>,
  ): void;
  updateRecordLength(id: string, metres: number, mode?: BulkLengthMode): void;
  applyBulkLength(
    targetIds: ReadonlySet<string>,
    metres: number,
    mode: BulkLengthMode,
  ): number;
  deleteRecord(id: string): void;
  importSelected(): Promise<void>;
  generateAndSave(): Promise<void>;
  retry(): Promise<void>;
  cancel(): void;
};

type ImportOperation = {
  requestId: string;
  revision: number;
  controller: AbortController;
};

type GenerateOperation = {
  generationId: string;
  revision: number;
  controller: AbortController;
};

type SaveOperation = {
  saveId: string;
  generationId: string;
  revision: number;
};

type GeneratedPdfCache = {
  generationId: string;
  revision: number;
  bytes: ArrayBuffer;
  suggestedName: string;
};

type PublicFailure = {
  integrity?: ImportIntegrity;
  message: string;
  retryable: boolean;
};

function initialSelection(
  override: Partial<WorkflowSelection> | undefined,
): WorkflowSelection {
  return {
    file: override?.file ?? null,
    cableType: override?.cableType ?? 'Cat 5e',
    site: override?.site ?? '',
    startingDateTime: override?.startingDateTime ?? defaultStartingDateTime(),
    includeHiddenSheets: override?.includeHiddenSheets ?? false,
  };
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'name' in error
    && error.name === 'AbortError';
}

function publicFailure(
  error: unknown,
  fallback: string,
  defaultRetryable = true,
): PublicFailure {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as Partial<PublicFailure>;
    if (typeof candidate.message === 'string'
        && candidate.message.trim().length > 0
        && typeof candidate.retryable === 'boolean') {
      return {
        message: candidate.message,
        integrity: candidate.integrity,
        retryable: candidate.retryable,
      };
    }
  }
  return { message: fallback, retryable: defaultRetryable };
}

function basename(value: string): string {
  return value.trim().split(/[\\/]/).at(-1)?.trim() ?? '';
}

function editableDraft(model: WorkflowModel): ReportDraft | null {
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

function isOwnedImport(
  mounted: boolean,
  current: ImportOperation | null,
  operation: ImportOperation,
): boolean {
  return mounted && current === operation;
}

function isOwnedGeneration(
  mounted: boolean,
  current: GenerateOperation | null,
  operation: GenerateOperation,
): boolean {
  return mounted && current === operation;
}

function isOwnedSave(
  mounted: boolean,
  current: SaveOperation | null,
  operation: SaveOperation,
): boolean {
  return mounted && current === operation;
}

export function useReportWorkflow(
  options: UseReportWorkflowOptions,
): ReportWorkflow {
  const [model, setModel] = useState<WorkflowModel>(
    () => createInitialWorkflowModel(initialSelection(options.initialSelection)),
  );
  const modelRef = useRef(model);

  const mountedRef = useRef(true);
  const servicesRef = useRef(options.services);
  const randomRef = useRef(options.random ?? mathRandomSource);
  const idFactoryRef = useRef(options.idFactory ?? defaultRecordIdFactory);
  const createOperationIdRef = useRef(options.createOperationId);
  const operationSequenceRef = useRef(0);

  useEffect(() => {
    modelRef.current = model;
  }, [model]);

  useEffect(() => {
    servicesRef.current = options.services;
    randomRef.current = options.random ?? mathRandomSource;
    idFactoryRef.current = options.idFactory ?? defaultRecordIdFactory;
    createOperationIdRef.current = options.createOperationId;
  }, [
    options.services,
    options.random,
    options.idFactory,
    options.createOperationId,
  ]);

  const importOperationRef = useRef<ImportOperation | null>(null);
  const generateOperationRef = useRef<GenerateOperation | null>(null);
  const saveOperationRef = useRef<SaveOperation | null>(null);
  const generatedPdfRef = useRef<GeneratedPdfCache | null>(null);

  const dispatch = useCallback((action: WorkflowAction): WorkflowModel => {
    const current = modelRef.current;
    const next = workflowReducer(current, action);
    if (next === current) return current;
    modelRef.current = next;
    setModel(next);
    return next;
  }, []);

  const nextOperationId = useCallback((kind: OperationKind): string => {
    const injected = createOperationIdRef.current;
    if (injected) return injected(kind);
    operationSequenceRef.current += 1;
    const randomPart = globalThis.crypto?.randomUUID?.()
      ?? Math.random().toString(36).slice(2);
    return `${kind}-${operationSequenceRef.current}-${randomPart}`;
  }, []);

  const invalidateForMutation = useCallback(() => {
    const importOperation = importOperationRef.current;
    importOperationRef.current = null;
    importOperation?.controller.abort();

    const generateOperation = generateOperationRef.current;
    generateOperationRef.current = null;
    generateOperation?.controller.abort();

    saveOperationRef.current = null;
    generatedPdfRef.current = null;
  }, []);

  const startSave = useCallback(async (
    cache: GeneratedPdfCache,
    source: 'generation' | 'retry',
  ): Promise<void> => {
    if (!mountedRef.current || saveOperationRef.current !== null) return;
    if (cache.revision !== modelRef.current.revision) return;

    const saveId = nextOperationId('save');
    const operation: SaveOperation = {
      saveId,
      generationId: cache.generationId,
      revision: cache.revision,
    };
    saveOperationRef.current = operation;

    const next = source === 'generation'
      ? dispatch({
          type: 'generate/succeeded',
          jobId: cache.generationId,
          revision: cache.revision,
          saveId,
          suggestedName: cache.suggestedName,
        })
      : dispatch({
          type: 'save/started',
          generationId: cache.generationId,
          saveId,
          revision: cache.revision,
          suggestedName: cache.suggestedName,
        });

    if (next.state.status !== 'saving'
        || next.state.saveId !== saveId
        || next.state.generationId !== cache.generationId) {
      if (saveOperationRef.current === operation) saveOperationRef.current = null;
      return;
    }

    const services = servicesRef.current;
    try {
      const result = await services.savePdf({
        bytes: cache.bytes,
        suggestedName: cache.suggestedName,
      });
      if (!isOwnedSave(
        mountedRef.current,
        saveOperationRef.current,
        operation,
      )) return;

      if (result.status === 'saved') {
        const fileName = basename(result.fileName);
        if (fileName.length === 0) {
          dispatch({
            type: 'operation/failed',
            phase: 'save',
            saveId,
            revision: cache.revision,
            message: '保存结果无效，请重试。',
            retryable: true,
          });
          return;
        }
        generatedPdfRef.current = null;
        dispatch({
          type: 'save/succeeded',
          saveId,
          revision: cache.revision,
          fileName,
        });
        return;
      }
      if (result.status === 'cancelled') {
        generatedPdfRef.current = null;
        dispatch({
          type: 'save/cancelled',
          saveId,
          revision: cache.revision,
        });
        return;
      }

      if (!result.retryable) generatedPdfRef.current = null;
      dispatch({
        type: 'operation/failed',
        phase: 'save',
        saveId,
        revision: cache.revision,
        message: result.message.trim() || '保存失败，请重试。',
        retryable: result.retryable,
      });
    } catch (error) {
      if (!isOwnedSave(
        mountedRef.current,
        saveOperationRef.current,
        operation,
      )) return;
      const failure = publicFailure(error, '保存失败，请重试。');
      if (!failure.retryable) generatedPdfRef.current = null;
      dispatch({
        type: 'operation/failed',
        phase: 'save',
        saveId,
        revision: cache.revision,
        message: failure.message,
        retryable: failure.retryable,
      });
    } finally {
      if (saveOperationRef.current === operation) saveOperationRef.current = null;
    }
  }, [dispatch, nextOperationId]);

  const startImport = useCallback(async (): Promise<void> => {
    if (!mountedRef.current || importOperationRef.current !== null) return;
    const current = modelRef.current;
    const selection = current.selection;
    if (selection.file === null) return;

    const requestId = nextOperationId('import');
    const operation: ImportOperation = {
      requestId,
      revision: current.revision,
      controller: new AbortController(),
    };
    importOperationRef.current = operation;
    const next = dispatch({
      type: 'import/started',
      requestId,
      revision: operation.revision,
    });
    if (next.state.status !== 'importing'
        || next.state.requestId !== requestId) {
      importOperationRef.current = null;
      operation.controller.abort();
      return;
    }
    generatedPdfRef.current = null;

    const services = servicesRef.current;
    const random = randomRef.current;
    const idFactory = idFactoryRef.current;
    try {
      const result = selection.includeHiddenSheets
        ? await services.importExcel(
            selection.file,
            selection.cableType,
            operation.controller.signal,
            { includeHiddenSheets: true },
          )
        : await services.importExcel(
            selection.file,
            selection.cableType,
            operation.controller.signal,
          );
      if (!isOwnedImport(
        mountedRef.current,
        importOperationRef.current,
        operation,
      )) return;

      const records = mapImportedRows(result.rows, {
        verticalLabelFormat: 'full',
        cableType: selection.cableType,
        startingDateTime: selection.startingDateTime,
        random,
        idFactory,
      });
      if (!isOwnedImport(
        mountedRef.current,
        importOperationRef.current,
        operation,
      )) return;

      dispatch({
        type: 'import/succeeded',
        integrity: result.metadata.integrity,
        lengthWarnings: result.metadata.lengthWarnings,
        requestId,
        revision: operation.revision,
        draft: {
          revision: operation.revision,
          cableType: selection.cableType,
          site: selection.site,
          records,
        },
      });
    } catch (error) {
      if (!isOwnedImport(
        mountedRef.current,
        importOperationRef.current,
        operation,
      )) return;
      if (isAbortError(error)) {
        dispatch({
          type: 'operation/cancelled',
          phase: 'import',
          requestId,
          revision: operation.revision,
        });
        return;
      }
      const failure = publicFailure(error, 'Excel 导入失败，请重试。');
      dispatch({
        type: 'import/failed',
        integrity: failure.integrity,
        requestId,
        revision: operation.revision,
        message: failure.message,
        retryable: failure.retryable,
      });
    } finally {
      if (importOperationRef.current === operation) importOperationRef.current = null;
    }
  }, [dispatch, nextOperationId]);

  const startGeneration = useCallback(async (
    draft: ReportDraft,
  ): Promise<void> => {
    if (!mountedRef.current
        || generateOperationRef.current !== null
        || saveOperationRef.current !== null) return;
    if (draft.revision !== modelRef.current.revision) return;

    const generationId = nextOperationId('generate');
    const operation: GenerateOperation = {
      generationId,
      revision: draft.revision,
      controller: new AbortController(),
    };
    generateOperationRef.current = operation;
    const next = dispatch({
      type: 'generate/started',
      jobId: generationId,
      revision: operation.revision,
      snapshot: draft,
    });
    if (next.state.status !== 'generating'
        || next.state.jobId !== generationId) {
      generateOperationRef.current = null;
      operation.controller.abort();
      return;
    }
    const snapshot = next.state.snapshot;
    const services = servicesRef.current;
    let report: GeneratedReport;
    try {
      report = await services.generateReport(
        snapshot,
        operation.controller.signal,
      );
      if (!isOwnedGeneration(
        mountedRef.current,
        generateOperationRef.current,
        operation,
      )) return;
      const suggestedName = basename(report.suggestedName);
      if (!(report.bytes instanceof ArrayBuffer)
          || report.bytes.byteLength === 0
          || suggestedName.length === 0) {
        generatedPdfRef.current = null;
        dispatch({
          type: 'operation/failed',
          phase: 'generate',
          jobId: generationId,
          revision: operation.revision,
          message: '生成结果无效，请重试。',
          retryable: true,
        });
        return;
      }
      report = { ...report, suggestedName };
    } catch (error) {
      if (!isOwnedGeneration(
        mountedRef.current,
        generateOperationRef.current,
        operation,
      )) return;
      generatedPdfRef.current = null;
      if (isAbortError(error)) {
        dispatch({
          type: 'operation/cancelled',
          phase: 'generate',
          jobId: generationId,
          revision: operation.revision,
        });
        return;
      }
      const failure = publicFailure(error, '报告生成失败，请重试。');
      dispatch({
        type: 'operation/failed',
        phase: 'generate',
        jobId: generationId,
        revision: operation.revision,
        message: failure.message,
        retryable: failure.retryable,
      });
      return;
    } finally {
      if (generateOperationRef.current === operation) {
        generateOperationRef.current = null;
      }
    }

    if (!mountedRef.current || modelRef.current.state.status !== 'generating') return;
    if (modelRef.current.state.jobId !== generationId
        || modelRef.current.revision !== operation.revision) return;

    const cache: GeneratedPdfCache = {
      generationId,
      revision: operation.revision,
      bytes: report.bytes,
      suggestedName: report.suggestedName,
    };
    generatedPdfRef.current = cache;
    await startSave(cache, 'generation');
  }, [dispatch, nextOperationId, startSave]);

  const selectFile = useCallback((file: File | null) => {
    if (Object.is(modelRef.current.selection.file, file)) return;
    invalidateForMutation();
    dispatch({ type: 'selection/changed', patch: { file } });
  }, [dispatch, invalidateForMutation]);

  const selectCableType = useCallback((cableType: CableType) => {
    if (modelRef.current.selection.cableType === cableType) return;
    invalidateForMutation();
    dispatch({ type: 'selection/changed', patch: { cableType } });
  }, [dispatch, invalidateForMutation]);

  const setIncludeHiddenSheets = useCallback((include: boolean) => {
    if (Boolean(modelRef.current.selection.includeHiddenSheets) === include) return;
    invalidateForMutation();
    dispatch({ type: 'selection/changed', patch: { includeHiddenSheets: include } });
  }, [dispatch, invalidateForMutation]);

  const changeSite = useCallback((site: string) => {
    if (modelRef.current.selection.site === site) return;
    invalidateForMutation();
    dispatch({ type: 'draft/changed', change: { kind: 'site', value: site } });
  }, [dispatch, invalidateForMutation]);

  const changeStartingDateTime = useCallback((value: string) => {
    const current = modelRef.current;
    if (current.selection.startingDateTime === value) return;
    const source = editableDraft(current);
    let dateTimes: readonly string[] = [];
    let timeAnchors: readonly (CableRecordTimeAnchor | undefined)[] | undefined;
    if (source !== null) {
      const isPreservedSource = (sourceKind?: string) =>
        sourceKind === 'imported' || sourceKind === 'imported-invalid';
      const generatedCount = source.records.filter(
        record => !isPreservedSource(record.timeSource),
      ).length;
      const generated = generatedCount > 0
        ? generateWorkingTimes(value, generatedCount, randomRef.current)
        : [];
      let generatedCursor = 0;
      const anchors: (CableRecordTimeAnchor | undefined)[] = [];
      dateTimes = source.records.map(record => {
        if (isPreservedSource(record.timeSource)) {
          anchors.push(undefined);
          return record.dateTime;
        }
        const anchorIndex = generatedCursor;
        const nextTime = generated[generatedCursor++];
        anchors.push(anchorIndex === 0 ? 'specified-start' : 'scheduled');
        return nextTime ?? value;
      });
      timeAnchors = anchors;
    }
    invalidateForMutation();
    dispatch({
      type: 'draft/changed',
      change: { kind: 'starting-date-time', value, dateTimes, timeAnchors },
    });
  }, [dispatch, invalidateForMutation]);

  const resequenceAllDateTimes = useCallback(() => {
    const current = modelRef.current;
    const source = editableDraft(current);
    if (source === null || source.records.length === 0) return;
    const value = current.selection.startingDateTime;
    const generated = generateWorkingTimes(
      value,
      source.records.length,
      randomRef.current,
    );
    const dateTimes = generated.length === source.records.length
      ? generated
      : source.records.map(() => value);
    const timeAnchors: CableRecordTimeAnchor[] = source.records.map((_, index) => (
      index === 0 ? 'specified-start' : 'scheduled'
    ));
    invalidateForMutation();
    dispatch({
      type: 'draft/changed',
      change: {
        kind: 'starting-date-time',
        value,
        dateTimes,
        timeAnchors,
        markAllGenerated: true,
      },
    });
  }, [dispatch, invalidateForMutation]);

  const updateRecordDateTime = useCallback((id: string, value: string) => {
    const source = editableDraft(modelRef.current);
    if (source === null || !source.records.some(record => record.id === id)) return;
    const normalized = normalizeImportedDateTime(value);
    if (normalized === null) return;
    invalidateForMutation();
    dispatch({
      type: 'draft/changed',
      change: { kind: 'date-time', id, value: normalized },
    });
  }, [dispatch, invalidateForMutation]);

  const applyCableLabels = useCallback((
    values: ReadonlyMap<string, string>,
    deletedIds?: ReadonlySet<string>,
    lengths?: ReadonlyMap<string, number>,
  ) => {
    const source = editableDraft(modelRef.current);
    const pendingDeletes = deletedIds && deletedIds.size > 0
      ? new Set(deletedIds)
      : undefined;
    const validLengths = lengths && lengths.size > 0
      ? new Map(lengths)
      : undefined;
    if (source === null || (values.size === 0 && !pendingDeletes && !validLengths)) return;
    const normalizedValues = new Map<string, string>();
    values.forEach((value, id) => normalizedValues.set(id, value.trim()));
    let hasChanges = false;
    for (let index = 0; index < source.records.length; index++) {
      const record = source.records[index];
      if (pendingDeletes?.has(record.id)) {
        hasChanges = true;
        break;
      }
      const value = normalizedValues.get(record.id);
      if (value !== undefined
          && (record.cableLabel !== value
            || record.cableNumber !== cableNumberFromCableLabel(
              value,
              source.cableType,
            ))) {
        hasChanges = true;
        break;
      }
      const nextLength = validLengths?.get(record.id);
      if (nextLength !== undefined
          && (record.length !== nextLength || record.lengthIssue !== undefined)) {
        hasChanges = true;
        break;
      }
    }
    if (!hasChanges) return;
    invalidateForMutation();
    dispatch({
      type: 'draft/changed',
      change: {
        kind: 'cable-labels',
        values: normalizedValues,
        lengths: validLengths,
        deletedIds: pendingDeletes,
      },
    });
  }, [dispatch, invalidateForMutation]);

  const computeAssignedLength = useCallback((
    metres: number,
    mode: BulkLengthMode,
  ): number => {
    if (mode === 'jitter') {
      const jittered = metres * (0.97 + randomRef.current.next() * 0.06);
      return Math.max(0.1, Number(jittered.toFixed(1)));
    }
    return Math.max(0.1, Number(metres.toFixed(1)));
  }, []);

  const updateRecordLength = useCallback((
    id: string,
    metres: number,
    mode: BulkLengthMode = 'exact',
  ) => {
    const source = editableDraft(modelRef.current);
    if (source === null || !Number.isFinite(metres) || metres <= 0) return;
    if (!source.records.some(record => record.id === id)) return;
    const assigned = computeAssignedLength(metres, mode);
    invalidateForMutation();
    dispatch({
      type: 'draft/changed',
      change: {
        kind: 'lengths',
        values: new Map([[id, assigned]]),
      },
    });
  }, [computeAssignedLength, dispatch, invalidateForMutation]);

  const applyBulkLength = useCallback((
    targetIds: ReadonlySet<string>,
    metres: number,
    mode: BulkLengthMode,
  ): number => {
    const source = editableDraft(modelRef.current);
    if (source === null || targetIds.size === 0 || !Number.isFinite(metres) || metres <= 0) {
      return 0;
    }
    const values = new Map<string, number>();
    for (const record of source.records) {
      if (!targetIds.has(record.id)) continue;
      values.set(record.id, computeAssignedLength(metres, mode));
    }
    if (values.size === 0) return 0;
    const baseDisplay = Math.max(0.1, Number(metres.toFixed(1))).toFixed(1);
    const announcement = mode === 'jitter'
      ? `已将 ${values.size} 条记录长度设为约 ${baseDisplay} m（±3% 模拟浮动）。`
      : `已将 ${values.size} 条记录长度设为 ${baseDisplay} m（精确值）。`;
    invalidateForMutation();
    dispatch({
      type: 'draft/changed',
      change: {
        kind: 'lengths',
        values,
        announcement,
      },
    });
    return values.size;
  }, [computeAssignedLength, dispatch, invalidateForMutation]);

  const deleteRecord = useCallback((id: string) => {
    const source = editableDraft(modelRef.current);
    if (source === null || !source.records.some(record => record.id === id)) return;
    invalidateForMutation();
    dispatch({ type: 'draft/changed', change: { kind: 'delete', id } });
  }, [dispatch, invalidateForMutation]);

  const generateAndSave = useCallback(async (): Promise<void> => {
    const current = modelRef.current;
    if (!reportGenerationEligibility(current).canGenerate
        || current.state.status !== 'ready') return;
    await startGeneration(current.state.draft);
  }, [startGeneration]);

  const retry = useCallback(async (): Promise<void> => {
    const current = modelRef.current;
    if (current.state.status !== 'error' || !current.state.retryable) return;

    if (current.state.phase === 'import') {
      await startImport();
      return;
    }
    if (current.state.phase === 'generate') {
      if (current.recoverableDraft !== null) {
        await startGeneration(current.recoverableDraft);
      }
      return;
    }

    const cache = generatedPdfRef.current;
    if (cache === null || cache.revision !== current.revision) return;
    await startSave(cache, 'retry');
  }, [startGeneration, startImport, startSave]);

  const cancel = useCallback(() => {
    const importOperation = importOperationRef.current;
    if (importOperation !== null) {
      importOperationRef.current = null;
      importOperation.controller.abort();
      generatedPdfRef.current = null;
      dispatch({
        type: 'operation/cancelled',
        phase: 'import',
        requestId: importOperation.requestId,
        revision: importOperation.revision,
      });
      return;
    }

    const generateOperation = generateOperationRef.current;
    if (generateOperation !== null) {
      generateOperationRef.current = null;
      generateOperation.controller.abort();
      generatedPdfRef.current = null;
      dispatch({
        type: 'operation/cancelled',
        phase: 'generate',
        jobId: generateOperation.generationId,
        revision: generateOperation.revision,
      });
      return;
    }

    if (modelRef.current.state.status === 'error') {
      generatedPdfRef.current = null;
      dispatch({ type: 'error/dismissed' });
    }
  }, [dispatch]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const importOperation = importOperationRef.current;
      importOperationRef.current = null;
      importOperation?.controller.abort();
      const generateOperation = generateOperationRef.current;
      generateOperationRef.current = null;
      generateOperation?.controller.abort();
      saveOperationRef.current = null;
      generatedPdfRef.current = null;
    };
  }, []);

  const generationEligibility = useMemo(
    () => reportGenerationEligibility(model),
    [model],
  );

  return {
    model,
    state: model.state,
    selection: model.selection,
    canGenerate: generationEligibility.canGenerate,
    generationBlockReason: generationEligibility.reason,
    selectFile,
    selectCableType,
    setIncludeHiddenSheets,
    changeSite,
    changeStartingDateTime,
    resequenceAllDateTimes,
    updateRecordDateTime,
    applyCableLabels,
    updateRecordLength,
    applyBulkLength,
    deleteRecord,
    importSelected: startImport,
    generateAndSave,
    retry,
    cancel,
  };
}
