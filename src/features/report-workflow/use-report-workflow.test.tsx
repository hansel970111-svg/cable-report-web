// @vitest-environment jsdom

import { StrictMode, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ReportDraft } from '@/domain/report/model';
import type { ImportExcelResult } from '@/features/import-excel/import-excel';
import type { ReportWorkflowServices } from './services';
import { useReportWorkflow } from './use-report-workflow';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

const importResult: ImportExcelResult = {
  rows: [{
    cableNumber: '42',
    cableTypeText: '红',
    length: 20,
    dateTime: '10-07-2026 09:00:00 AM',
    sourceLabel: null,
    bandwidth: null,
    source: {
      sheetName: 'OOB',
      rowNumber: 2,
      expansionIndex: 0,
      rule: 'cat5e-oob',
    },
  }],
  metadata: {
    sheetNames: ['OOB'],
    detectedColumns: {},
    rule: 'cat5e-oob',
  },
};

function makeFile(name = 'cables.xlsx') {
  return new File([Uint8Array.from([1, 2, 3, 4])], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

function makeServices(overrides: Partial<ReportWorkflowServices> = {}) {
  const services: ReportWorkflowServices = {
    importExcel: vi.fn(async () => importResult),
    generateReport: vi.fn(async () => ({
      bytes: new ArrayBuffer(8),
      suggestedName: 'report.pdf',
      jobId: 'server-job-1',
    })),
    savePdf: vi.fn<ReportWorkflowServices['savePdf']>(
      async () => ({ status: 'saved', fileName: 'report.pdf' }),
    ),
    ...overrides,
  };
  return services;
}

function operationIds() {
  let index = 0;
  return (kind: 'import' | 'generate' | 'save') => `${kind}-${++index}`;
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <StrictMode>{children}</StrictMode>
);

function renderWorkflow(services: ReportWorkflowServices) {
  return renderHook(() => useReportWorkflow({
    services,
    initialSelection: {
      file: makeFile(),
      cableType: 'Cat 5e',
      site: 'M138-DE46',
      startingDateTime: '10-07-2026 09:00:00 AM',
    },
    random: { next: () => 0.5 },
    idFactory: () => 'record-1',
    createOperationId: operationIds(),
  }), { wrapper });
}

describe('import ownership', () => {
  it('normalizes undefined initial-selection fields to safe defaults', () => {
    const services = makeServices();
    const { result } = renderHook(() => useReportWorkflow({
      services,
      initialSelection: {
        file: undefined,
        cableType: undefined,
        site: undefined,
        startingDateTime: undefined,
      },
    }), { wrapper });

    expect(result.current.selection.file).toBeNull();
    expect(result.current.selection.cableType).toBe('Cat 5e');
    expect(result.current.selection.site).toBe('');
    expect(result.current.selection.startingDateTime)
      .toMatch(/^\d{2}-\d{2}-\d{4} 09:00:00 AM$/);
  });

  it('only draws at import or reschedule and saves the same preview in random and precise modes', async () => {
    const data: ImportExcelResult = {
      ...importResult,
      rows: [{ ...importResult.rows[0], dateTime: null }],
      metadata: {
        ...importResult.metadata,
        templateProject: { site: 'LAB-001', cableType: 'Cat 5e' },
      },
    };
    const services = makeServices({ importExcel: vi.fn(async () => data) });
    const next = vi.fn(() => 0.5);
    const { result, rerender } = renderHook(() => useReportWorkflow({
      services, initialSelection: { file: makeFile() }, random: { next },
    }), { wrapper });
    const base = '07-07-2026 09:00:00 AM';
    const first = () => result.current.model.recoverableDraft?.records[0];
    expect(result.current.selection.firstTimeMode).toBe('random');
    act(() => result.current.changeStartingDateTime(base));
    expect(next).not.toHaveBeenCalled();
    await act(async () => result.current.importSelected());
    expect(first()).toMatchObject({ dateTime: '07-07-2026 09:16:30 AM', timeAnchor: 'random-start' });
    const draws = next.mock.calls.length;
    rerender();
    act(() => result.current.changeStartingDateTime(base));
    await act(async () => result.current.generateAndSave());
    expect(vi.mocked(services.generateReport).mock.calls[0][0].records[0]).toEqual(first());
    expect(next).toHaveBeenCalledTimes(draws);
    act(() => result.current.changeStartingDateTime(base, 'specified'));
    expect(first()).toMatchObject({ dateTime: base, timeAnchor: 'specified-start' });
    act(() => result.current.changeStartingDateTime('07-07-2026 09:10:27 AM'));
    expect(first()?.dateTime).toBe('07-07-2026 09:10:27 AM');
    await act(async () => result.current.generateAndSave());
    expect(vi.mocked(services.generateReport).mock.calls[1][0].records[0]).toEqual(first());
    expect(next).toHaveBeenCalledTimes(draws);
    act(() => result.current.changeStartingDateTime('07-07-2026 09:10:27 AM', 'random'));
    expect(first()?.dateTime).toBe('07-07-2026 09:26:57 AM');
    const revision = result.current.model.revision;
    act(() => result.current.changeStartingDateTime('07-07-2026 09:10:27 AM', 'random'));
    act(() => result.current.changeStartingDateTime('31-02-2026 09:10:27 AM', 'specified'));
    expect(result.current.model.revision).toBe(revision);
    expect(first()?.timeAnchor).toBe('random-start');
    expect(next).toHaveBeenCalledTimes(draws + 2);
  });

  it('keeps sampled and hand-set lengths across time changes, rerenders and export', async () => {
    const data: ImportExcelResult = {
      ...importResult,
      rows: [74, 75].map((length, index) => ({
        ...importResult.rows[0], cableNumber: String(index + 1), length, dateTime: null,
      })),
      metadata: {
        ...importResult.metadata,
        templateProject: { site: 'LAB-001', cableType: 'LC' },
      },
    };
    const services = makeServices({ importExcel: vi.fn(async () => data) });
    const draws = [0.5, 0, 0.1, 0.2, 0.99999, 0.1, 0.2];
    const next = vi.fn(() => draws.shift() ?? 0.75);
    const { result, rerender } = renderHook(() => useReportWorkflow({
      services, initialSelection: { file: makeFile(), startingDateTime: '07-07-2026 09:00:00 AM' },
      idFactory: (_, index) => String(index), random: { next },
    }), { wrapper });
    const lengths = () => result.current.model.recoverableDraft?.records.map(r => r.length);
    await act(async () => result.current.importSelected());
    expect(lengths()).toEqual([71.8, 77.2]);
    act(() => result.current.changeStartingDateTime('07-07-2026 09:00:00 AM', 'random'));
    expect(lengths()).toEqual([71.8, 77.2]);
    act(() => result.current.updateRecordLength('0', 69.9));
    act(() => result.current.applyBulkLength(new Set(['1']), 74, 'jitter'));
    expect(lengths()).toEqual([69.9, 75.1]);
    act(() => result.current.changeStartingDateTime('07-07-2026 10:11:12 AM', 'specified'));
    expect(result.current.model.recoverableDraft?.records[0].dateTime).toBe('07-07-2026 10:11:12 AM');
    const before = next.mock.calls.length;
    rerender();
    await act(async () => result.current.generateAndSave());
    expect(next).toHaveBeenCalledTimes(before);
    expect(lengths()).toEqual([69.9, 75.1]);
    const sent = vi.mocked(services.generateReport).mock.calls[0][0];
    expect(sent.records.map(r => r.length)).toEqual(lengths());
    expect(data.rows.map(row => row.length)).toEqual([74, 75]);
  });

  it('respects explicit template starts and keeps source times on mode changes', async () => {
    const startingDateTime = '07-07-2026 10:02:13 AM';
    const data: ImportExcelResult = {
      rows: [{ ...importResult.rows[0], dateTime: null }, importResult.rows[0]],
      metadata: {
        ...importResult.metadata,
        templateProject: { site: 'LAB-001', cableType: 'Cat 5e', startingDateTime },
      },
    };
    const services = makeServices({ importExcel: vi.fn(async () => data) });
    const { result } = renderHook(() => useReportWorkflow({
      services, initialSelection: { file: makeFile() }, random: { next: () => 0 },
      idFactory: (_, index) => String(index),
    }), { wrapper });
    await act(async () => result.current.importSelected());
    expect(result.current.selection.firstTimeMode).toBe('specified');
    const records = () => result.current.model.recoverableDraft?.records;
    expect(records()?.[0]).toMatchObject({ dateTime: startingDateTime, timeAnchor: 'specified-start' });
    act(() => result.current.changeStartingDateTime(startingDateTime, 'random'));
    expect(records()?.[0]).toMatchObject({ dateTime: '07-07-2026 10:03:13 AM', timeAnchor: 'random-start' });
    expect(records()?.[1]).toMatchObject({ dateTime: importResult.rows[0].dateTime, timeSource: 'imported' });
  });

  it('aborts before selection transition and ignores a signal-blind stale import', async () => {
    const pending = deferred<ImportExcelResult>();
    let signal: AbortSignal | undefined;
    const importExcel = vi.fn<ReportWorkflowServices['importExcel']>(
      async (_file, _cableType, nextSignal) => {
        signal = nextSignal;
        return pending.promise;
      },
    );
    const services = makeServices({ importExcel });
    const { result } = renderWorkflow(services);
    let importPromise!: Promise<void>;

    act(() => {
      importPromise = result.current.importSelected();
    });
    await waitFor(() => expect(result.current.state.status).toBe('importing'));

    act(() => result.current.selectCableType('MPO'));
    expect(signal?.aborted).toBe(true);
    expect(result.current.selection.cableType).toBe('MPO');
    expect(result.current.model.revision).toBe(1);

    pending.resolve(importResult);
    await act(async () => importPromise);

    expect(result.current.state).toEqual({ status: 'idle' });
    expect(result.current.model.recoverableDraft).toBeNull();
  });

  it('maps a successful import exactly once and commits the complete draft', async () => {
    const services = makeServices();
    const { result } = renderWorkflow(services);

    await act(async () => result.current.importSelected());

    expect(services.importExcel).toHaveBeenCalledOnce();
    expect(result.current.state.status).toBe('ready');
    expect(result.current.model.recoverableDraft?.records).toEqual([
      expect.objectContaining({
        id: 'record-1',
        cableLabel: '#42',
        cableNumber: '42',
        result: 'PASS',
      }),
    ]);
    expect(result.current.canGenerate).toBe(true);
  });

  it('cancels a signal-blind import explicitly and ignores its late result', async () => {
    const pending = deferred<ImportExcelResult>();
    let signal: AbortSignal | undefined;
    const services = makeServices({
      importExcel: vi.fn(async (_file, _cableType, nextSignal) => {
        signal = nextSignal;
        return pending.promise;
      }),
    });
    const { result } = renderWorkflow(services);
    let importPromise!: Promise<void>;

    act(() => {
      importPromise = result.current.importSelected();
    });
    await waitFor(() => expect(result.current.state.status).toBe('importing'));
    act(() => result.current.cancel());

    expect(signal?.aborted).toBe(true);
    expect(result.current.state).toEqual({ status: 'idle' });
    expect(result.current.model.announcement).toBe('已取消导入。');

    pending.resolve(importResult);
    await act(async () => importPromise);
    expect(result.current.state).toEqual({ status: 'idle' });
    expect(result.current.model.recoverableDraft).toBeNull();
  });

  it('snapshots a mutable label map at the event boundary', async () => {
    const services = makeServices();
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    const values = new Map([['record-1', '  #C100  ']]);

    act(() => {
      result.current.applyCableLabels(values);
      values.set('record-1', '#C200');
    });

    expect(result.current.model.recoverableDraft?.records[0].cableLabel)
      .toBe('#C100');
    expect(result.current.model.recoverableDraft?.records[0].cableNumber)
      .toBe('C100');
  });

  it('preserves the raw three-digit Cable Number when saving a console label', async () => {
    const services = makeServices({
      importExcel: vi.fn(async () => ({
        ...importResult,
        rows: [{
          ...importResult.rows[0],
          cableNumber: '#123(console)',
          cableTypeText: 'Cat5e(Yellow)',
        }],
      })),
    });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());

    expect(result.current.model.recoverableDraft?.records[0]).toMatchObject({
      cableLabel: '#123(console)', cableNumber: '123', result: 'FAIL',
    });

    act(() => {
      result.current.applyCableLabels(new Map([['record-1', '#123(console)']]));
    });
    expect(result.current.model.revision).toBe(0);

    act(() => {
      result.current.applyCableLabels(new Map([['record-1', '#122(console)']]));
    });
    expect(result.current.model.recoverableDraft?.records[0]).toMatchObject({
      cableLabel: '#122(console)', cableNumber: '122', result: 'FAIL',
    });
  });
});

describe('generate and save ownership', () => {
  it('uses the exact reducer-owned snapshot for generation', async () => {
    const pending = deferred<{
      bytes: ArrayBuffer; suggestedName: string; jobId: string;
    }>();
    let receivedDraft: ReportDraft | undefined;
    const services = makeServices({
      generateReport: vi.fn(async draftValue => {
        receivedDraft = draftValue;
        return pending.promise;
      }),
    });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    let generationPromise!: Promise<void>;
    act(() => {
      generationPromise = result.current.generateAndSave();
    });
    await waitFor(() => expect(result.current.state.status).toBe('generating'));
    if (result.current.state.status !== 'generating') throw new Error('Expected generating.');

    expect(receivedDraft).toBe(result.current.state.snapshot);

    act(() => result.current.cancel());
    pending.resolve({
      bytes: new ArrayBuffer(8), suggestedName: 'ignored.pdf', jobId: 'ignored',
    });
    await act(async () => generationPromise);
  });

  it('does not save when a signal-blind generation resolves after selection changed', async () => {
    const pending = deferred<{
      bytes: ArrayBuffer;
      suggestedName: string;
      jobId: string;
    }>();
    let signal: AbortSignal | undefined;
    const generateReport = vi.fn<ReportWorkflowServices['generateReport']>(
      async (_draft, nextSignal) => {
        signal = nextSignal;
        return pending.promise;
      },
    );
    const savePdf = vi.fn<ReportWorkflowServices['savePdf']>();
    const services = makeServices({ generateReport, savePdf });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    let generationPromise!: Promise<void>;

    act(() => {
      generationPromise = result.current.generateAndSave();
    });
    await waitFor(() => expect(result.current.state.status).toBe('generating'));
    act(() => result.current.selectFile(makeFile('replacement.xlsx')));
    expect(signal?.aborted).toBe(true);

    pending.resolve({
      bytes: new ArrayBuffer(8),
      suggestedName: 'stale.pdf',
      jobId: 'server-stale',
    });
    await act(async () => generationPromise);

    expect(savePdf).not.toHaveBeenCalled();
    expect(result.current.state).toEqual({ status: 'idle' });
  });

  it('retries save with the same bytes without regenerating', async () => {
    const bytes = new ArrayBuffer(16);
    const generateReport = vi.fn<ReportWorkflowServices['generateReport']>(async draft => {
      expect(Object.isFrozen(draft)).toBe(true);
      expect(Object.isFrozen(draft.records)).toBe(true);
      expect(Object.isFrozen(draft.records[0])).toBe(true);
      return { bytes, suggestedName: 'report.pdf', jobId: 'server-job-1' };
    });
    const savePdf = vi.fn<ReportWorkflowServices['savePdf']>()
      .mockResolvedValueOnce({
        status: 'error',
        code: 'SAVE_FAILED',
        message: '保存失败，请重试。',
        retryable: true,
      })
      .mockResolvedValueOnce({ status: 'saved', fileName: 'report.pdf' });
    const services = makeServices({ generateReport, savePdf });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());

    await act(async () => result.current.generateAndSave());
    expect(result.current.state).toMatchObject({
      status: 'error',
      phase: 'save',
      retryable: true,
    });

    await act(async () => result.current.retry());

    expect(generateReport).toHaveBeenCalledOnce();
    expect(savePdf).toHaveBeenCalledTimes(2);
    expect(vi.mocked(savePdf).mock.calls[0][0].bytes).toBe(bytes);
    expect(vi.mocked(savePdf).mock.calls[1][0].bytes).toBe(bytes);
    expect(result.current.state.status).toBe('ready');
    expect(result.current.model.announcement).toBe('已保存 report.pdf。');
  });

  it('coalesces two same-tick save retries into one native save attempt', async () => {
    const pendingRetry = deferred<Awaited<ReturnType<ReportWorkflowServices['savePdf']>>>();
    const savePdf = vi.fn<ReportWorkflowServices['savePdf']>()
      .mockResolvedValueOnce({
        status: 'error', code: 'SAVE_FAILED', message: '请重试。', retryable: true,
      })
      .mockImplementationOnce(async () => pendingRetry.promise);
    const services = makeServices({ savePdf });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    await act(async () => result.current.generateAndSave());
    expect(result.current.state).toMatchObject({ status: 'error', phase: 'save' });

    let firstRetry!: Promise<void>;
    let secondRetry!: Promise<void>;
    act(() => {
      firstRetry = result.current.retry();
      secondRetry = result.current.retry();
    });
    await waitFor(() => expect(savePdf).toHaveBeenCalledTimes(2));
    expect(result.current.state.status).toBe('saving');

    pendingRetry.resolve({ status: 'saved', fileName: 'report.pdf' });
    await act(async () => Promise.all([firstRetry, secondRetry]));
    expect(savePdf).toHaveBeenCalledTimes(2);
    expect(result.current.state.status).toBe('ready');
  });

  it('ignores a native save completion after the selected file changes', async () => {
    const pendingSave = deferred<Awaited<ReturnType<ReportWorkflowServices['savePdf']>>>();
    const services = makeServices({
      savePdf: vi.fn(async () => pendingSave.promise),
    });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    let generationPromise!: Promise<void>;
    act(() => {
      generationPromise = result.current.generateAndSave();
    });
    await waitFor(() => expect(result.current.state.status).toBe('saving'));

    act(() => result.current.selectFile(makeFile('replacement.xlsx')));
    expect(result.current.state).toEqual({ status: 'idle' });
    expect(result.current.model.announcement).toBeNull();

    pendingSave.resolve({ status: 'saved', fileName: 'stale.pdf' });
    await act(async () => generationPromise);
    expect(result.current.state).toEqual({ status: 'idle' });
    expect(result.current.model.announcement).toBeNull();
  });

  it('retries generation from its frozen recoverable draft', async () => {
    const generateReport = vi.fn<ReportWorkflowServices['generateReport']>()
      .mockRejectedValueOnce({ message: '生成失败，请重试。', retryable: true })
      .mockResolvedValueOnce({
        bytes: new ArrayBuffer(8), suggestedName: 'report.pdf', jobId: 'server-job-2',
      });
    const services = makeServices({ generateReport });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    await act(async () => result.current.generateAndSave());
    expect(result.current.state).toMatchObject({ status: 'error', phase: 'generate' });

    await act(async () => result.current.retry());
    expect(generateReport).toHaveBeenCalledTimes(2);
    expect(services.savePdf).toHaveBeenCalledOnce();
    expect(result.current.state.status).toBe('ready');
  });

  it('turns an empty generated filename into a recoverable generation error', async () => {
    const services = makeServices({
      generateReport: vi.fn(async () => ({
        bytes: new ArrayBuffer(8), suggestedName: '', jobId: 'server-job-1',
      })),
    });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());

    await act(async () => result.current.generateAndSave());

    expect(services.savePdf).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({
      status: 'error', phase: 'generate', retryable: true,
    });
  });

  it('removes host paths from the generated suggested filename', async () => {
    const savePdf = vi.fn<ReportWorkflowServices['savePdf']>(
      async () => ({ status: 'saved', fileName: 'report.pdf' }),
    );
    const services = makeServices({
      generateReport: vi.fn(async () => ({
        bytes: new ArrayBuffer(8),
        suggestedName: '/Users/private/reports/report.pdf',
        jobId: 'server-job-1',
      })),
      savePdf,
    });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());

    await act(async () => result.current.generateAndSave());

    expect(savePdf).toHaveBeenCalledWith(expect.objectContaining({
      suggestedName: 'report.pdf',
    }));
    expect(result.current.state.status).toBe('ready');
  });

  it('turns an empty native saved filename into a retryable save error', async () => {
    const bytes = new ArrayBuffer(8);
    const savePdf = vi.fn<ReportWorkflowServices['savePdf']>()
      .mockResolvedValueOnce({ status: 'saved', fileName: '' })
      .mockResolvedValueOnce({ status: 'saved', fileName: 'report.pdf' });
    const services = makeServices({
      generateReport: vi.fn(async () => ({
        bytes, suggestedName: 'report.pdf', jobId: 'server-job-1',
      })),
      savePdf,
    });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    await act(async () => result.current.generateAndSave());
    expect(result.current.state).toMatchObject({
      status: 'error', phase: 'save', retryable: true,
    });

    await act(async () => result.current.retry());

    expect(savePdf).toHaveBeenCalledTimes(2);
    expect(vi.mocked(savePdf).mock.calls[0][0].bytes).toBe(bytes);
    expect(vi.mocked(savePdf).mock.calls[1][0].bytes).toBe(bytes);
    expect(result.current.state.status).toBe('ready');
  });

  it('restores the previous draft after a non-retryable reimport failure', async () => {
    const importExcel = vi.fn<ReportWorkflowServices['importExcel']>()
      .mockResolvedValueOnce(importResult)
      .mockRejectedValueOnce({ message: '文件无法导入。', retryable: false });
    const services = makeServices({ importExcel });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    const previousDraft = result.current.model.recoverableDraft;
    await act(async () => result.current.importSelected());
    expect(result.current.state).toMatchObject({
      status: 'error', phase: 'import', retryable: false,
    });

    act(() => result.current.cancel());

    expect(result.current.state.status).toBe('ready');
    expect(result.current.model.recoverableDraft).toBe(previousDraft);
    expect(result.current.model.announcement).toBe('已恢复上次报告。');
  });

  it('uses ref identity when a cancelled and replacement generation share an ID', async () => {
    const first = deferred<{
      bytes: ArrayBuffer; suggestedName: string; jobId: string;
    }>();
    const second = deferred<{
      bytes: ArrayBuffer; suggestedName: string; jobId: string;
    }>();
    const generateReport = vi.fn<ReportWorkflowServices['generateReport']>()
      .mockImplementationOnce(async () => first.promise)
      .mockImplementationOnce(async () => second.promise);
    const services = makeServices({ generateReport });
    const { result } = renderHook(() => useReportWorkflow({
      services,
      initialSelection: {
        file: makeFile(), cableType: 'Cat 5e', site: 'M138-DE46',
        startingDateTime: '10-07-2026 09:00:00 AM',
      },
      random: { next: () => 0.5 },
      idFactory: () => 'record-1',
      createOperationId: kind => `${kind}-fixed`,
    }), { wrapper });
    await act(async () => result.current.importSelected());
    let oldPromise!: Promise<void>;
    act(() => {
      oldPromise = result.current.generateAndSave();
    });
    await waitFor(() => expect(result.current.state.status).toBe('generating'));
    act(() => result.current.cancel());

    let replacementPromise!: Promise<void>;
    act(() => {
      replacementPromise = result.current.generateAndSave();
    });
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(2));

    first.resolve({
      bytes: new ArrayBuffer(4), suggestedName: 'old.pdf', jobId: 'server-old',
    });
    await act(async () => oldPromise);
    expect(services.savePdf).not.toHaveBeenCalled();
    expect(result.current.state.status).toBe('generating');

    second.resolve({
      bytes: new ArrayBuffer(8), suggestedName: 'new.pdf', jobId: 'server-new',
    });
    await act(async () => replacementPromise);
    expect(services.savePdf).toHaveBeenCalledOnce();
    expect(result.current.state.status).toBe('ready');
  });

  it('treats native save cancellation as ready without a success announcement', async () => {
    const services = makeServices({
      savePdf: vi.fn<ReportWorkflowServices['savePdf']>(
        async () => ({ status: 'cancelled' }),
      ),
    });
    const { result } = renderWorkflow(services);
    await act(async () => result.current.importSelected());

    await act(async () => result.current.generateAndSave());

    expect(result.current.state.status).toBe('ready');
    expect(result.current.model.announcement).toBe('已取消保存。');
    expect(result.current.model.announcement).not.toMatch(/成功|已保存/);

    await act(async () => result.current.retry());
    expect(services.generateReport).toHaveBeenCalledOnce();
    expect(services.savePdf).toHaveBeenCalledOnce();
  });

  it('aborts an in-flight generation on unmount and ignores its late result', async () => {
    const pending = deferred<{
      bytes: ArrayBuffer;
      suggestedName: string;
      jobId: string;
    }>();
    let signal: AbortSignal | undefined;
    const savePdf = vi.fn<ReportWorkflowServices['savePdf']>();
    const services = makeServices({
      generateReport: vi.fn(async (_draft, nextSignal) => {
        signal = nextSignal;
        return pending.promise;
      }),
      savePdf,
    });
    const { result, unmount } = renderWorkflow(services);
    await act(async () => result.current.importSelected());
    let generationPromise!: Promise<void>;
    act(() => {
      generationPromise = result.current.generateAndSave();
    });
    await waitFor(() => expect(result.current.state.status).toBe('generating'));

    unmount();
    expect(signal?.aborted).toBe(true);
    pending.resolve({
      bytes: new ArrayBuffer(8),
      suggestedName: 'late.pdf',
      jobId: 'server-late',
    });
    await generationPromise;

    expect(savePdf).not.toHaveBeenCalled();
  });

  it('only reschedules generated times and keeps manual and source times on export', async () => {
    const mixedImport: ImportExcelResult = {
      rows: [
        {
          cableNumber: '1',
          cableTypeText: '红',
          length: 20,
          dateTime: '08-07-2026 02:15:30 PM',
          sourceLabel: null,
          bandwidth: null,
          source: { sheetName: 'OOB', rowNumber: 2, expansionIndex: 0, rule: 'cat5e-oob' },
        },
        {
          cableNumber: '2',
          cableTypeText: '红',
          length: 20,
          dateTime: null,
          sourceLabel: null,
          bandwidth: null,
          source: { sheetName: 'OOB', rowNumber: 3, expansionIndex: 0, rule: 'cat5e-oob' },
        },
      ],
      metadata: { sheetNames: ['OOB'], detectedColumns: {}, rule: 'cat5e-oob' },
    };
    const services = makeServices({ importExcel: vi.fn(async () => mixedImport) });
    const { result } = renderHook(() => useReportWorkflow({
      services,
      initialSelection: {
        file: makeFile(),
        cableType: 'Cat 5e',
        site: 'M138-DE46',
        startingDateTime: '10-07-2026 09:00:00 AM',
      },
      random: { next: () => 0 },
      idFactory: (_row, idx) => `record-${idx + 1}`,
      createOperationId: operationIds(),
    }), { wrapper });

    await act(async () => result.current.importSelected());
    expect(result.current.model.recoverableDraft?.records.map(r => [r.dateTime, r.timeSource]))
      .toEqual([
        ['08-07-2026 02:15:30 PM', 'imported'],
        ['10-07-2026 09:00:50 AM', 'generated'],
      ]);

    act(() => result.current.changeStartingDateTime('10-07-2026 10:30:15 AM'));
    expect(result.current.model.recoverableDraft?.records.map(r => [r.dateTime, r.timeSource]))
      .toEqual([
        ['08-07-2026 02:15:30 PM', 'imported'],
        ['10-07-2026 10:30:15 AM', 'generated'],
      ]);

    act(() => result.current.updateRecordDateTime('record-2', '10-07-2026 11:15:12 AM'));
    act(() => result.current.changeStartingDateTime('13-07-2026 09:00:00 AM', 'random'));
    act(() => result.current.changeStartingDateTime('14-07-2026 09:00:20 AM', 'specified'));
    expect(result.current.model.recoverableDraft?.records.map(r => [r.dateTime, r.timeSource]))
      .toEqual([
        ['08-07-2026 02:15:30 PM', 'imported'],
        ['10-07-2026 11:15:12 AM', 'imported'],
      ]);
    await act(async () => result.current.generateAndSave());
    expect(vi.mocked(services.generateReport).mock.calls[0][0].records)
      .toEqual(result.current.model.recoverableDraft?.records);
  });

  it('commits label edits and pending deletes atomically in one revision', async () => {
    const twoRows: ImportExcelResult = {
      rows: [
        importResult.rows[0],
        {
          ...importResult.rows[0],
          cableNumber: '43',
          source: { sheetName: 'OOB', rowNumber: 3, expansionIndex: 0, rule: 'cat5e-oob' },
        },
      ],
      metadata: importResult.metadata,
    };
    const services = makeServices({ importExcel: vi.fn(async () => twoRows) });
    const { result } = renderHook(() => useReportWorkflow({
      services,
      initialSelection: {
        file: makeFile(),
        cableType: 'Cat 5e',
        site: 'M138-DE46',
        startingDateTime: '10-07-2026 09:00:00 AM',
      },
      random: { next: () => 0.5 },
      idFactory: (_row, idx) => `record-${idx + 1}`,
      createOperationId: operationIds(),
    }), { wrapper });

    await act(async () => result.current.importSelected());
    const revisionBefore = result.current.model.revision;
    act(() => {
      result.current.applyCableLabels(
        new Map([['record-1', '#99'], ['record-2', '#100']]),
        new Set(['record-2']),
      );
    });

    expect(result.current.model.revision).toBe(revisionBefore + 1);
    expect(result.current.model.recoverableDraft?.records).toHaveLength(1);
    expect(result.current.model.recoverableDraft?.records[0].cableLabel).toBe('#99');
  });
});
