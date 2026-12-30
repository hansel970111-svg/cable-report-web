// @vitest-environment jsdom

import { useState } from 'react';
import { renderToString } from 'react-dom/server';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DateTimePicker } from '@/components/ui/date-time-picker';
import type { ReportDraft } from '@/domain/report/model';
import type { ImportIntegrity } from '@/features/import-excel/contracts';
import type { ImportExcelResult } from '@/features/import-excel/import-excel';
import { browserReportServices } from '@/features/report-workflow/browser-services';
import type { ReportWorkflowServices } from '@/features/report-workflow/services';
import { ReportEditor } from './report-editor';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function importResult(count = 1): ImportExcelResult {
  return {
    rows: Array.from({ length: count }, (_, index) => ({
      cableNumber: String(index + 1),
      cableTypeText: '红',
      length: 20,
      dateTime: '10-07-2026 09:00:00 AM',
      sourceLabel: null,
      bandwidth: null,
      source: {
        sheetName: 'OOB',
        rowNumber: index + 2,
        expansionIndex: 0,
        rule: 'cat5e-oob' as const,
      },
    })),
    metadata: {
      sheetNames: ['OOB'],
      detectedColumns: {},
      rule: 'cat5e-oob',
    },
  };
}

function makeServices(overrides: Partial<ReportWorkflowServices> = {}) {
  return {
    importExcel: vi.fn<ReportWorkflowServices['importExcel']>(
      async () => importResult(),
    ),
    generateReport: vi.fn<ReportWorkflowServices['generateReport']>(
      async () => ({
        bytes: new ArrayBuffer(8),
        suggestedName: 'report.pdf',
        jobId: 'browser-job-1',
      }),
    ),
    savePdf: vi.fn<ReportWorkflowServices['savePdf']>(
      async () => ({ status: 'saved', fileName: 'report.pdf' }),
    ),
    ...overrides,
  } satisfies ReportWorkflowServices;
}

function excelFile(name = 'cables.xlsx') {
  return new File([Uint8Array.from([1, 2, 3])], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

async function selectAndImport(
  user: ReturnType<typeof userEvent.setup>,
  file = excelFile(),
  site = 'M138-DE46',
) {
  await user.type(screen.getByLabelText('项目号 (Site)'), site);
  await user.upload(screen.getByLabelText('Excel 布线表'), file);
  await user.click(screen.getByRole('button', { name: '加载并导入' }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.devBrowserMode;
});

describe('ReportEditor import flow', () => {
  it('aligns Site input constraints with the PDF-safe schema', async () => {
    const user = userEvent.setup();
    const services = makeServices();
    render(<ReportEditor services={services} />);

    const siteInput = screen.getByLabelText('项目号 (Site)');
    expect(siteInput).toBeRequired();
    expect(siteInput).toHaveAttribute('maxlength', '32');
    const sitePattern = String.raw`[A-Za-z0-9: _.\/\-]+`;
    expect(siteInput).toHaveAttribute('pattern', sitePattern);
    // Verify HTML5 pattern compiles cleanly under Chromium unicodeSets (v) mode.
    const unicodeSetsRegex = new RegExp(`^(?:${sitePattern})$`, 'v');
    expect(unicodeSetsRegex.test('DE46_M140/B2.1-01')).toBe(true);
    expect(unicodeSetsRegex.test('DE46*1')).toBe(false);
    expect(siteInput).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.type(siteInput, '   ');
    expect(siteInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('项目号 (Site) 不能为空');
    await user.upload(screen.getByLabelText('Excel 布线表'), excelFile());
    await user.click(screen.getByRole('button', { name: '加载并导入' }));
    expect(services.importExcel).not.toHaveBeenCalled();

    await user.clear(siteInput);
    await user.type(siteInput, 'DE46*1');
    expect(siteInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('仅支持英文字母');
    await user.click(screen.getByRole('button', { name: '加载并导入' }));
    expect(services.importExcel).not.toHaveBeenCalled();

    await user.clear(siteInput);
    await user.type(siteInput, 'DE46_M140/B2.1_00027');
    expect(siteInput).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows an invalid Site once instead of duplicating the generation warning', async () => {
    const user = userEvent.setup();
    render(<ReportEditor services={makeServices()} />);
    await selectAndImport(user);
    await screen.findByRole('table');

    const siteInput = screen.getByLabelText('项目号 (Site)');
    await user.clear(siteInput);
    await user.type(siteInput, 'DE46*1');

    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('仅支持英文字母');
    expect(screen.queryByText(/暂时无法生成报告/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeDisabled();
  });

  it('enables report generation for a real operational Site identifier', async () => {
    const user = userEvent.setup();
    render(<ReportEditor services={makeServices()} />);

    await selectAndImport(user, excelFile(), 'YYBX-OE38-00027');
    await screen.findByRole('table');

    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeEnabled();
  });

  it('keeps the preview absent until a complete 5,000-row import commits', async () => {
    const user = userEvent.setup();
    const pending = deferred<ImportExcelResult>();
    const services = makeServices({ importExcel: vi.fn(async () => pending.promise) });
    const { container } = render(<ReportEditor services={services} />);

    await selectAndImport(user);

    expect(screen.getByText('正在导入 Excel…')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    pending.resolve(importResult(5_000));
    await waitFor(() => expect(screen.getByRole('table')).toBeInTheDocument());

    expect(screen.getAllByRole('row').length).toBeLessThanOrEqual(200);
    expect(screen.getByText('已导入 5000 条记录。')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each(['file', 'type'] as const)(
    'aborts a stale import when the selected %s changes',
    async mutation => {
      const user = userEvent.setup();
      const pending = deferred<ImportExcelResult>();
      let signal: AbortSignal | undefined;
      const services = makeServices({
        importExcel: vi.fn(async (_file, _type, nextSignal) => {
          signal = nextSignal;
          return pending.promise;
        }),
      });
      render(<ReportEditor services={services} />);
      await selectAndImport(user);
      await waitFor(() => expect(signal).toBeDefined());

      if (mutation === 'file') {
        await user.upload(screen.getByLabelText('Excel 布线表'), excelFile('next.xlsx'));
      } else {
        await user.selectOptions(screen.getByLabelText('线缆类型'), 'LC');
      }

      expect(signal?.aborted).toBe(true);
      expect(screen.queryByText('正在导入 Excel…')).not.toBeInTheDocument();
      pending.resolve(importResult());
      await act(async () => pending.promise);
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
    },
  );

  it('shows a retryable inline import error and retries accessibly', async () => {
    const user = userEvent.setup();
    const importExcel = vi.fn<ReportWorkflowServices['importExcel']>()
      .mockRejectedValueOnce({ message: '文件无法导入。', retryable: true })
      .mockResolvedValueOnce(importResult());
    render(<ReportEditor services={makeServices({ importExcel })} />);

    await selectAndImport(user);

    expect(await screen.findByRole('alert')).toHaveTextContent('文件无法导入。');
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(importExcel).toHaveBeenCalledTimes(2);
  });

  it('deletes the last record into an empty state and disables generation', async () => {
    const user = userEvent.setup();
    render(<ReportEditor services={makeServices()} />);
    await selectAndImport(user);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: '删除线缆 #1' }));

    expect(screen.getByRole('status', { name: '预览状态' }))
      .toHaveTextContent('暂无线缆记录');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeDisabled();
  });

  it('explains an empty saved Cable Label instead of only disabling generation', async () => {
    const user = userEvent.setup();
    const services = makeServices();
    render(<ReportEditor services={services} />);
    await selectAndImport(user);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: '批量编辑' }));
    const input = screen.getByLabelText('第 1 条 Cable Label');
    await user.clear(input);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    await user.click(screen.getByRole('button', { name: '保存编辑' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      '暂时无法生成报告：第 1 条记录：Cable Label 不能为空。',
    );
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeDisabled();
    expect(services.generateReport).not.toHaveBeenCalled();
  });
});

describe('ReportEditor save feedback', () => {
  it('announces a successful save through the polite live region', async () => {
    const user = userEvent.setup();
    render(<ReportEditor services={makeServices()} />);
    await selectAndImport(user);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: '生成测试报告' }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('已保存 report.pdf。');
    });
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
  });

  it('announces cancellation without claiming success', async () => {
    const user = userEvent.setup();
    const services = makeServices({
      savePdf: vi.fn(async () => ({ status: 'cancelled' as const })),
    });
    render(<ReportEditor services={services} />);
    await selectAndImport(user);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: '生成测试报告' }));

    expect(await screen.findByText('已取消保存。')).toBeInTheDocument();
    expect(screen.queryByText(/PDF 已保存|保存成功/)).not.toBeInTheDocument();
  });

  it('shows a save failure and retries only the cached save', async () => {
    const user = userEvent.setup();
    const savePdf = vi.fn<ReportWorkflowServices['savePdf']>()
      .mockResolvedValueOnce({
        status: 'error',
        code: 'SAVE_FAILED',
        message: '保存失败，请重试。',
        retryable: true,
      })
      .mockResolvedValueOnce({ status: 'saved', fileName: 'report.pdf' });
    const services = makeServices({ savePdf });
    render(<ReportEditor services={services} />);
    await selectAndImport(user);
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: '生成测试报告' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('保存失败，请重试。');
    await user.click(screen.getByRole('button', { name: '重试' }));

    expect(await screen.findByText('已保存 report.pdf。')).toBeInTheDocument();
    expect(services.generateReport).toHaveBeenCalledOnce();
    expect(savePdf).toHaveBeenCalledTimes(2);
  });
});

describe('ReportEditor keyboard and environment behavior', () => {
  it('supports Tab, Enter, and Escape without committing draft labels', async () => {
    const user = userEvent.setup();
    render(<ReportEditor services={makeServices()} />);

    await user.tab();
    expect(screen.getByLabelText('项目号 (Site)')).toHaveFocus();
    await user.type(screen.getByLabelText('项目号 (Site)'), 'M138-DE46');
    await user.upload(screen.getByLabelText('Excel 布线表'), excelFile());
    await user.click(screen.getByRole('button', { name: '加载并导入' }));
    await screen.findByRole('table');

    const editButton = screen.getByRole('button', { name: '批量编辑' });
    editButton.focus();
    await user.keyboard('{Enter}');
    const input = screen.getByLabelText('第 1 条 Cable Label');
    await user.clear(input);
    await user.type(input, '#changed');
    await user.keyboard('{Escape}');

    expect(screen.queryByLabelText('第 1 条 Cable Label')).not.toBeInTheDocument();
    expect(screen.getByText('#1')).toBeInTheDocument();
  });

  it('keeps server-rendered markup free of the client-only browser banner', () => {
    document.documentElement.dataset.devBrowserMode = 'true';

    const markup = renderToString(<ReportEditor services={makeServices()} />);

    expect(markup).not.toContain('浏览器开发模式');
    expect(markup).toContain('data-cable-editor-ready="false"');
  });

  it('marks the editor ready only after client effects are active', async () => {
    const { container } = render(<ReportEditor services={makeServices()} />);

    await waitFor(() => {
      expect(container.querySelector('.report-editor-shell'))
        .toHaveAttribute('data-cable-editor-ready', 'true');
    });
  });

  it('tracks browser mode dataset changes after mount without a parent rerender', async () => {
    render(<ReportEditor services={makeServices()} />);

    expect(screen.queryByText('浏览器开发模式')).not.toBeInTheDocument();

    document.documentElement.dataset.devBrowserMode = 'true';
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '运行模式' }))
        .toHaveTextContent('浏览器开发模式');
    });

    document.documentElement.dataset.devBrowserMode = 'false';
    await waitFor(() => {
      expect(screen.queryByText('浏览器开发模式')).not.toBeInTheDocument();
    });
  });

  it('commits two digits only once across Enter, blur and repeated input', () => {
    const onChange = vi.fn();
    render(<DateTimePicker value="10-07-2026 09:15:00 AM" onChange={onChange} />);
    const seconds = screen.getByLabelText('秒');
    fireEvent.change(seconds, { target: { value: '27' } });
    fireEvent.keyDown(seconds, { key: 'Enter' });
    fireEvent.blur(seconds);
    fireEvent.paste(seconds, { clipboardData: { getData: () => '10-07-2026 09:15:27 AM' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('10-07-2026 09:15:27 AM');
  });

  it('accepts minute 00 in the date-time picker', () => {
    function Harness() {
      const [value, setValue] = useState('10-07-2026 09:15:00 AM');
      return (
        <>
          <DateTimePicker value={value} onChange={setValue} />
          <output>{value}</output>
        </>
      );
    }
    render(<Harness />);

    fireEvent.change(screen.getByLabelText('分钟'), { target: { value: '00' } });

    expect(screen.getByText('10-07-2026 09:00:00 AM')).toBeInTheDocument();
  });

  it('supports seconds input, smooth minute/second typing without clamp jumps, and full datetime paste', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [value, setValue] = useState('10-07-2026 09:15:00 AM');
      return (
        <>
          <DateTimePicker value={value} onChange={setValue} />
          <output data-testid="dt-out">{value}</output>
        </>
      );
    }
    render(<Harness />);

    const minuteInput = screen.getByLabelText('分钟');
    const secondInput = screen.getByLabelText('秒');

    // Backspace from "15" leaves "1" (does not immediately snap back to "00")
    await user.click(minuteInput);
    await user.keyboard('{Backspace}');
    expect(minuteInput).toHaveValue('1');
    // Typing second digit "4" -> "14" commits immediately
    await user.keyboard('4');
    expect(screen.getByTestId('dt-out')).toHaveTextContent('10-07-2026 09:14:00 AM');

    // Single digit "5" on seconds + blur pads cleanly to "05"
    await user.clear(secondInput);
    await user.type(secondInput, '5');
    expect(secondInput).toHaveValue('5');
    fireEvent.blur(secondInput);
    expect(screen.getByTestId('dt-out')).toHaveTextContent('10-07-2026 09:14:05 AM');

    // Compact paste of full datetime with seconds
    fireEvent.paste(secondInput, {
      clipboardData: { getData: () => '31-03-2026 01:56:38 PM' },
    });
    expect(screen.getByTestId('dt-out')).toHaveTextContent('31-03-2026 01:56:38 PM');
    expect(minuteInput).toHaveValue('56');
    expect(secondInput).toHaveValue('38');
  });

  it('retains the selected Excel file in the file input and displays filename and size (#12)', async () => {
    const user = userEvent.setup();
    render(<ReportEditor services={makeServices()} />);

    const fileInput = screen.getByLabelText('Excel 布线表') as HTMLInputElement;
    const file = excelFile('DE46-M140-cables.xlsx');
    await user.upload(fileInput, file);

    // Input element must NOT be remounted — files[0] stays intact
    expect(screen.getByLabelText('Excel 布线表')).toBe(fileInput);
    expect(fileInput.files?.[0]?.name).toBe('DE46-M140-cables.xlsx');
    expect(screen.getByText(/已选择：DE46-M140-cables\.xlsx/)).toBeVisible();

    await user.click(screen.getByRole('button', { name: '清除 Excel 文件' }));
    expect(fileInput.value).toBe('');
    expect(screen.queryByText(/已选择：DE46-M140-cables\.xlsx/)).not.toBeInTheDocument();
  });

  it('stages deletes during batch edit, allows undo and cancel/Esc restore, and commits on save (#11)', async () => {
    const user = userEvent.setup();
    const services = makeServices({ importExcel: vi.fn(async () => importResult(2)) });
    render(<ReportEditor services={services} />);
    await selectAndImport(user);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: '批量编辑' }));
    await user.click(screen.getByRole('button', { name: '删除线缆 #1' }));

    // Row 1 is visually staged as pending delete, not yet removed
    expect(screen.getByText('待删除')).toBeVisible();
    expect(screen.getByRole('button', { name: '撤销删除线缆 #1' })).toBeVisible();

    // Pressing Escape restores staged deletion completely
    await user.keyboard('{Escape}');
    expect(screen.queryByText('待删除')).not.toBeInTheDocument();
    expect(screen.getByText('#1')).toBeVisible();
    expect(screen.getByText('#2')).toBeVisible();

    // Stage delete again, undo works, stage again and save commits deletion
    await user.click(screen.getByRole('button', { name: '批量编辑' }));
    await user.click(screen.getByRole('button', { name: '删除线缆 #1' }));
    await user.click(screen.getByRole('button', { name: '撤销删除线缆 #1' }));
    expect(screen.queryByText('待删除')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '删除线缆 #1' }));
    await user.click(screen.getByRole('button', { name: '保存编辑' }));

    expect(screen.queryByText('#1')).not.toBeInTheDocument();
    expect(screen.getByText('#2')).toBeVisible();
  });

  it('automatically reschedules only generated rows and keeps open edits (#8)', async () => {
    const user = userEvent.setup();
    const mixed: ImportExcelResult = {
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
    render(<ReportEditor services={makeServices({ importExcel: vi.fn(async () => mixed) })} />);
    await selectAndImport(user);
    await screen.findByRole('table');

    expect(screen.getByText('08-07-2026 02:15:30 PM')).toBeVisible();
    expect(screen.getByText(/当前有 1 条记录保留导入或手动设置的时间/)).toBeVisible();
    await user.click(screen.getByRole('radio', { name: '指定首条' }));

    const secondInput = screen.getByLabelText('秒');
    fireEvent.paste(secondInput, {
      clipboardData: { getData: () => '10-07-2026 10:30:15 AM' },
    });

    // Imported time stays untouched; generated row re-sequences to new starting time
    expect(screen.getByText('08-07-2026 02:15:30 PM')).toBeVisible();
    expect(screen.getByText('10-07-2026 10:30:15 AM')).toBeVisible();

    expect(screen.queryByText(/用起始时间重排全部记录/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '编辑第 1 条长度' }));
    const inline = screen.getByLabelText('编辑第 1 条长度 (m)');
    await user.clear(inline);
    await user.type(inline, 'bad');
    await user.click(screen.getByRole('radio', { name: '随机首条' }));
    expect(inline).toHaveValue('bad');
    expect(inline).toHaveAttribute('aria-invalid', 'true');
    await user.click(inline);
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: '批量编辑' }));
    const length = screen.getByLabelText('第 2 条长度 (m)');
    await user.clear(length);
    await user.type(length, '18.7');
    await user.click(screen.getByRole('radio', { name: '指定首条' }));
    fireEvent.paste(secondInput, { clipboardData: { getData: () => '13-07-2026 10:30:19 AM' } });
    expect(length).toHaveValue('18.7');
    await user.click(screen.getByRole('button', { name: '保存编辑' }));
    expect(screen.getByText('08-07-2026 02:15:30 PM')).toBeVisible();
    expect(screen.getByText('13-07-2026 10:30:19 AM')).toBeVisible();
    expect(screen.getByRole('button', { name: '编辑第 2 条长度' })).toHaveTextContent('18.7 m');
  });

  it('explicitly annotates MPO PDF output semantics (- and 0 m) in the preview (#10)', async () => {
    const user = userEvent.setup();
    const mpoResult: ImportExcelResult = {
      rows: [{
        cableNumber: 'M01',
        cableTypeText: 'MPO',
        length: 25,
        dateTime: '10-07-2026 09:00:00 AM',
        sourceLabel: null,
        bandwidth: '200G',
        source: { sheetName: 'MPO', rowNumber: 2, expansionIndex: 0, rule: 'mpo' },
      }],
      metadata: { sheetNames: ['MPO'], detectedColumns: {}, rule: 'mpo' },
    };
    render(<ReportEditor services={makeServices({ importExcel: vi.fn(async () => mpoResult) })} />);
    await user.selectOptions(screen.getByLabelText('线缆类型'), 'MPO');
    await selectAndImport(user);
    await screen.findByRole('table');

    expect(screen.getByText(/MPO 模板按规范在 PDF 中将单条长度、余量输出为 -，汇总总长输出为 0 m/)).toBeVisible();
    expect(screen.getByRole('columnheader', { name: '长度 (PDF -)' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: '余量 (PDF -)' })).toBeVisible();
    expect(screen.getAllByText('PDF: -')).toHaveLength(2);
  });
});

describe('browserReportServices', () => {
  it('imports raw rows once and posts the canonical draft to generate-report', async () => {
    const result = importResult();
    const pdf = Uint8Array.from([37, 80, 68, 70]);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(pdf, {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="report.pdf"',
        },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const imported = await browserReportServices.importExcel(
      excelFile(),
      'Cat 5e',
      new AbortController().signal,
    );
    const draft: ReportDraft = {
      revision: 1,
      cableType: 'Cat 5e',
      site: 'M138-DE46',
      records: [{
        id: 'record-1',
        cableLabel: '#1',
        cableNumber: '1',
        limit: 'TIA - Cat 5e Channel',
        result: 'PASS',
        length: 20,
        nextMargin: 10,
        dateTime: '10-07-2026 09:00:00 AM',
      }],
    };
    const generated = await browserReportServices.generateReport(
      draft,
      new AbortController().signal,
    );

    expect(imported).toEqual(result);
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/api/import-excel',
      '/api/generate-report',
    ]);
    expect(fetchMock.mock.calls.flat().join(' ')).not.toContain('/api/load-template');
    const importInit = fetchMock.mock.calls[0][1] as RequestInit;
    expect(importInit.body).toBeInstanceOf(FormData);
    expect((importInit.body as FormData).get('cableType')).toBe('Cat 5e');
    const generateInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(generateInit.body))).toMatchObject({
      revision: 1,
      cableType: 'Cat 5e',
      site: 'M138-DE46',
      records: [{ cableLabel: '#1', dateTime: '10-07-2026 09:00:00 AM' }],
    });
    expect(generated.suggestedName).toBe('report.pdf');
    expect(Array.from(new Uint8Array(generated.bytes))).toEqual(Array.from(pdf));
  });

  it('downloads generated bytes with an object URL and reports the saved name', async () => {
    document.documentElement.dataset.devBrowserMode = 'true';
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    const createObjectURL = vi.fn(() => 'blob:report');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revokeObjectURL,
    });

    const result = await browserReportServices.savePdf({
      suggestedName: 'report.pdf',
      bytes: Uint8Array.from([37, 80, 68, 70]).buffer,
    });

    expect(result).toEqual({ status: 'saved', fileName: 'report.pdf' });
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:report');
  });
});

describe('Import integrity', () => {
  type Sheet = ImportIntegrity['sheets'][number];
  const clean: Sheet = {
    sheetName: 'OOB', recognized: 1, expanded: 1, imported: 1,
    unmatched: 0, skipped: 0, issues: [], omitted: 0,
  };

  function resultWith(...sheets: Sheet[]) {
    const result = importResult();
    result.metadata.integrity = { sheets };
    return result;
  }

  it('hides the single-template heading only for a clean, single-sheet review', async () => {
    const user = userEvent.setup();
    const template = { ...clean, sheetName: 'CAREGE 布线' };
    const results = [
      resultWith(template),
      resultWith({ ...template, skipped: 1, issues: [{ row: 6, reason: '线号缺失' }] }),
      resultWith(template, clean),
    ];
    const services = makeServices({ importExcel: vi.fn(async () => results.shift()!) });
    const { container } = render(<ReportEditor services={services} />);
    await selectAndImport(user);
    const review = await screen.findByRole('region', { name: '导入核对' });
    expect(review).toHaveTextContent('共 1 张工作表识别行1展开数1成功导入1未匹配0跳过0');
    expect(review).not.toHaveTextContent(/CAREGE 布线|仅统计 Excel|·/);
    expect(screen.getByRole('article', { name: 'CAREGE 布线' })).toBeVisible();
    expect(container).not.toHaveTextContent(/无模板预加载|导入 Excel、校对记录|用起始时间重排/);
    expect(await axe(container)).toHaveNoViolations();
    await user.click(screen.getByRole('button', { name: '加载并导入' }));
    expect(await screen.findByText('线号缺失')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'CAREGE 布线' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '加载并导入' }));
    expect(await screen.findByText('共 2 张工作表')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'CAREGE 布线' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'OOB' })).toBeVisible();
  });

  it('shows per-sheet counts and segment warnings through editing and generation', async () => {
    const user = userEvent.setup();
    const result = resultWith({
      ...clean, recognized: 3, expanded: 2, skipped: 1, unmatched: 1,
      issues: [{ row: 8, column: 'E', segment: 2, reason: '缺少分段长度。' }],
    }, {
      ...clean, sheetName: 'Cross', expanded: 0, imported: 0, unmatched: 1,
      issues: [{ row: 4, reason: '未匹配所选线缆类型。' }],
    });
    result.metadata.lengthWarnings = ['OOB!E8 缺少分段长度。'];
    const services = makeServices({ importExcel: vi.fn(async () => result) });
    const { container } = render(<ReportEditor services={services} />);
    await selectAndImport(user);

    const review = await screen.findByRole('region', { name: '导入核对' });
    expect(review).toHaveTextContent('部分数据未导入');
    expect(screen.getByText('已导入 1 条记录。')).toBeVisible();
    expect(review).not.toHaveTextContent('仅统计 Excel');
    const first = screen.getByRole('article', { name: 'OOB' });
    expect(first).toHaveTextContent('识别行3展开数2成功导入1未匹配1跳过1');
    expect(first).toHaveTextContent('第 8 行 · E 列 · 第 2 段');
    expect(first).toHaveTextContent('缺少分段长度。');
    const second = screen.getByRole('article', { name: 'Cross' });
    expect(second).toHaveTextContent('识别行1展开数0成功导入0未匹配1跳过0');
    expect(second).toHaveTextContent('第 4 行未匹配所选线缆类型。');
    expect(await axe(container)).toHaveNoViolations();

    await user.click(screen.getByRole('button', { name: '批量编辑' }));
    const input = screen.getByLabelText('第 1 条 Cable Label');
    await user.clear(input);
    await user.type(input, '#C7');
    await user.click(screen.getByRole('button', { name: '保存编辑' }));
    await user.click(screen.getByRole('button', { name: '生成测试报告' }));
    expect(await screen.findByText('已保存 report.pdf。')).toBeInTheDocument();
    expect(services.generateReport).toHaveBeenCalledWith(
      expect.objectContaining({ records: [expect.objectContaining({ cableLabel: '#C7' })] }),
      expect.anything(),
    );
    expect(vi.mocked(services.generateReport).mock.calls[0][0]).not.toHaveProperty('integrity');
    expect(review).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('线缆类型'), 'LC');
    expect(review).not.toBeInTheDocument();
  });

  it('opts into API failure details, handles sheet-level issues and clears them after retry', async () => {
    const user = userEvent.setup();
    const error = {
      message: '该文件没有可导入的记录。', retryable: true,
      integrity: { sheets: [{
        ...clean, sheetName: 'Blank', imported: 0, skipped: 1, omitted: 12,
        issues: [{ row: null, reason: '找不到线号列。' }],
      }] },
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ data: resultWith(clean) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ReportEditor services={browserReportServices} />);
    await selectAndImport(user);

    expect(await screen.findByRole('alert')).toHaveTextContent(error.message);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get('x-carege-integrity')).toBe('1');
    const failed = screen.getByRole('article', { name: 'Blank' });
    expect(failed).toHaveTextContent('工作表找不到线号列。');
    expect(failed).toHaveTextContent('另有 12 条异常明细已省略。');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('article', { name: 'OOB' })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/部分数据未导入|导入中发现异常/)).not.toBeInTheDocument();
    expect(failed).not.toBeInTheDocument();
    await user.upload(screen.getByLabelText('Excel 布线表'), excelFile('another.xlsx'));
    expect(screen.queryByRole('region', { name: '导入核对' })).not.toBeInTheDocument();
  });

  it('keeps the original file error without inventing a sheet review', async () => {
    const user = userEvent.setup();
    const error = { message: 'Excel 文件不能超过 25 MiB。', retryable: false };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error }, { status: 413 })));
    render(<ReportEditor services={browserReportServices} />);
    await selectAndImport(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(error.message);
    expect(screen.queryByRole('region', { name: '导入核对' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
  });

  it('keeps a failed reimport separate from the recoverable draft and its review', async () => {
    const user = userEvent.setup();
    const importExcel = vi.fn<ReportWorkflowServices['importExcel']>()
      .mockResolvedValueOnce(resultWith(clean))
      .mockRejectedValueOnce({
        message: '重新导入失败。', retryable: false,
        integrity: { sheets: Array.from({ length: 6 }, (_, index) => ({
          ...clean, sheetName: 'Bad' + index, imported: 0, skipped: 1,
        })) },
      });
    render(<ReportEditor services={makeServices({ importExcel })} />);
    await selectAndImport(user);
    await screen.findByRole('article', { name: 'OOB' });
    await user.click(screen.getByRole('button', { name: '加载并导入' }));
    await user.click(await screen.findByRole('button', { name: '工作表下一页' }));
    expect(screen.getByRole('article', { name: 'Bad5' })).toBeVisible();
    expect(screen.queryByRole('article', { name: 'OOB' })).not.toBeInTheDocument();
    expect(screen.getByText('下方预览仍为上次导入的报告。')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.getByRole('article', { name: 'OOB' })).toBeVisible();
    expect(screen.queryByRole('article', { name: 'Bad5' })).not.toBeInTheDocument();
  });

  it('hides the previous review during import and ignores a late failure after clearing the file', async () => {
    const user = userEvent.setup();
    const pending = deferred<ImportExcelResult>();
    const importExcel = vi.fn<ReportWorkflowServices['importExcel']>()
      .mockResolvedValueOnce(resultWith(clean))
      .mockReturnValueOnce(pending.promise);
    render(<ReportEditor services={makeServices({ importExcel })} />);
    await selectAndImport(user);
    await screen.findByRole('article', { name: 'OOB' });
    await user.click(screen.getByRole('button', { name: '加载并导入' }));
    expect(screen.queryByRole('region', { name: '导入核对' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '清除 Excel 文件' }));
    await act(async () => {
      pending.reject({ message: '过期的错误', retryable: false, integrity: { sheets: [clean] } });
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '导入核对' })).not.toBeInTheDocument();
  });

  it('preserves legacy length warnings when structured metadata is absent', async () => {
    const user = userEvent.setup();
    const result = importResult();
    result.metadata.lengthWarnings = ['OOB!E8 缺少分段长度。'];
    render(<ReportEditor services={makeServices({ importExcel: vi.fn(async () => result) })} />);
    await selectAndImport(user);
    expect(await screen.findByText(/另有 1 段因长度问题未导入。OOB!E8/)).toBeVisible();
  });

  it('bounds rendered sheets and issues while keeping both lists navigable', async () => {
    const user = userEvent.setup();
    const sheets = Array.from({ length: 1_000 }, (_, i) => ({
      ...clean, sheetName: 'Sheet' + i,
    }));
    sheets[0].issues = Array.from({ length: 10_000 }, (_, i) => ({
      row: i + 2, reason: '异常记录 ' + i,
    }));
    const services = makeServices({ importExcel: vi.fn(async () => resultWith(...sheets)) });
    render(<ReportEditor services={services} />);
    await selectAndImport(user);
    await screen.findByRole('article', { name: 'Sheet0' });
    expect(screen.getAllByRole('article')).toHaveLength(5);
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    await user.click(screen.getByRole('button', { name: 'Sheet0异常明细下一页' }));
    expect(screen.getByText('异常记录 5')).toBeVisible();
    expect(screen.queryByText('异常记录 0')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '工作表下一页' }));
    expect(screen.getByRole('article', { name: 'Sheet5' })).toBeVisible();
    expect(screen.queryByRole('article', { name: 'Sheet0' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '工作表上一页' }));
    expect(screen.getByRole('article', { name: 'Sheet0' })).toBeVisible();
  });
});

describe('Repairable drafts, bulk length editing, filtering, and anomaly navigation', () => {
  function repairableResult(): ImportExcelResult {
    return {
      rows: [
        {
          cableNumber: 'ALPHA-1',
          cableTypeText: '红',
          length: 12,
          dateTime: '10-07-2026 09:00:00 AM',
          sourceLabel: null,
          bandwidth: null,
          source: { sheetName: 'OOB', rowNumber: 2, expansionIndex: 0, rule: 'cat5e-oob' },
        },
        {
          cableNumber: 'BETA-2',
          cableTypeText: '黄网',
          length: null,
          lengthIssue: {
            code: 'LENGTH_MISSING',
            location: 'OOB!C3',
            message: 'OOB!C3 缺少长度，请填写有效长度。',
          },
          dateTime: '10-07-2026 09:01:00 AM',
          sourceLabel: null,
          bandwidth: null,
          source: { sheetName: 'OOB', rowNumber: 3, expansionIndex: 0, rule: 'cat5e-oob' },
        },
        {
          cableNumber: 'GAMMA-3',
          cableTypeText: '红',
          length: null,
          lengthIssue: {
            code: 'LENGTH_AMBIGUOUS',
            location: 'OOB!C4',
            message: 'OOB!C4 长度数值、区间或单位有歧义，请核对后填写唯一的长度和单位。',
            rawValue: '1,500',
          },
          dateTime: '10-07-2026 09:02:00 AM',
          sourceLabel: null,
          bandwidth: null,
          source: { sheetName: 'OOB', rowNumber: 4, expansionIndex: 0, rule: 'cat5e-oob' },
        },
      ],
      metadata: {
        sheetNames: ['OOB'],
        repairableLengthCount: 2,
        detectedColumns: { cableType: '线缆类型', cableNo: '线号', length: '线长' },
        rule: 'cat5e-oob',
      },
    };
  }

  it('loads repairable drafts with summary counts, blocks generation until fixed, and supports exact bulk fill + filter/search/jump', async () => {
    const user = userEvent.setup();
    const services = makeServices({
      importExcel: vi.fn(async () => repairableResult()),
    });
    const { container } = render(<ReportEditor services={services} />);

    await selectAndImport(user);
    await screen.findByRole('table');

    // Summary bar shows accurate counts and strictly blocks generation
    const summary = screen.getByRole('region', { name: '记录汇总' });
    expect(summary).toHaveTextContent('总条数 3');
    expect(summary).toHaveTextContent('PASS 2');
    expect(summary).toHaveTextContent('FAIL 1');
    expect(summary).toHaveTextContent('异常条数 2');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeDisabled();

    // Visible error highlights in non-editing state
    expect(screen.getByText('OOB!C3 缺少长度，请填写有效长度。')).toBeVisible();
    expect(container.querySelectorAll('[data-record-error="true"]')).toHaveLength(2);

    // Quick filters & search
    await user.click(screen.getByRole('button', { name: '仅异常 (2)' }));
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '3');
    expect(screen.queryByText('#ALPHA-1')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '仅 FAIL (1)' }));
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '2');
    expect(screen.getByText('#BETA-2(console)')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '全部 (3)' }));
    await user.type(screen.getByLabelText('搜索 Cable Label'), 'GAMMA');
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '2');
    expect(screen.getByText('#GAMMA-3')).toBeVisible();

    // Jump to next anomaly resets search if needed and highlights row
    await user.click(screen.getByRole('button', { name: '定位下一条异常' }));
    expect(container.querySelector('[data-highlighted-record="true"]'))
      .toHaveAttribute('data-record-id', 'OOB:3:0');

    // Bulk length tool auto-opened on missing scope; fill exact 7 m for missing/anomalous rows
    const bulkPanel = screen.getByRole('region', { name: '批量改长度工具' });
    expect(bulkPanel).toBeVisible();
    await user.type(screen.getByLabelText('批量目标长度 (m)'), '7');
    await user.click(screen.getByRole('button', { name: '应用长度 (2 条)' }));

    expect(screen.getByText('已将 2 条记录长度设为 7.0 m（精确值）。')).toBeVisible();
    expect(summary).toHaveTextContent('异常条数 0');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('supports single-row inline length repair, checked-row bulk edit, and ±3% jitter mode', async () => {
    const user = userEvent.setup();
    const services = makeServices({
      importExcel: vi.fn(async () => repairableResult()),
    });
    render(<ReportEditor services={services} />);

    await selectAndImport(user);
    await screen.findByRole('table');

    // Repair row 2 via single-row inline length editor
    await user.click(screen.getByRole('button', { name: '编辑第 2 条长度' }));
    await user.type(screen.getByLabelText('编辑第 2 条长度 (m)'), '8.5{Enter}');
    expect(screen.getByRole('region', { name: '记录汇总' })).toHaveTextContent('异常条数 1');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeDisabled();

    // Check row 3 and bulk-apply with ±3% jitter mode on selected scope
    await user.click(screen.getByLabelText('勾选第 3 条记录'));
    await user.selectOptions(screen.getByLabelText('批量改长度范围'), 'selected');
    await user.selectOptions(screen.getByLabelText('长度数值模式'), 'jitter');
    expect(screen.getByText(/在输入值基础上叠加 ±3% 随机浮动/)).toBeVisible();
    await user.type(screen.getByLabelText('批量目标长度 (m)'), '10');
    await user.click(screen.getByRole('button', { name: '应用长度 (1 条)' }));

    expect(screen.getByText('已将 1 条记录长度设为约 10.0 m（±3% 模拟浮动）。')).toBeVisible();
    expect(screen.getByRole('region', { name: '记录汇总' })).toHaveTextContent('异常条数 0');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeEnabled();
  });

  it('blocks leaving batch editing and alerts clearly when a modified length draft is invalid', async () => {
    const user = userEvent.setup();
    const services = makeServices({
      importExcel: vi.fn(async () => importResult(2)),
    });
    const { container } = render(<ReportEditor services={services} />);

    await selectAndImport(user);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: '批量编辑' }));
    const firstLengthInput = screen.getByLabelText('第 1 条长度 (m)');
    await user.clear(firstLengthInput);
    await user.type(firstLengthInput, 'abc');
    await user.click(screen.getByRole('button', { name: '保存编辑' }));

    // Must stay in batch editing mode, keep draft intact, show visible alert, and highlight row
    expect(screen.getByLabelText('第 1 条长度 (m)')).toHaveValue('abc');
    expect(screen.getByText(/仍有 1 条长度输入无效/)).toBeVisible();
    expect(container.querySelector('[data-highlighted-record="true"]'))
      .toHaveAttribute('data-record-id', 'OOB:2:0');
    expect(screen.getByRole('button', { name: '保存编辑' })).toBeVisible();

    // Fixing the length allows saving cleanly and exits editing mode
    await user.clear(firstLengthInput);
    await user.type(firstLengthInput, '15.5');
    await user.click(screen.getByRole('button', { name: '保存编辑' }));
    expect(screen.queryByRole('button', { name: '保存编辑' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑第 1 条长度' })).toHaveTextContent('15.5 m');
  });

  it('M3: blocks PDF export during active/invalid inline length edits and resets stale inline state on batch edit', async () => {
    const user = userEvent.setup();
    const generateReport = vi.fn();
    const services = makeServices({
      importExcel: vi.fn(async () => importResult(2)),
      generateReport,
    });
    render(<ReportEditor services={services} />);

    await selectAndImport(user);
    await screen.findByRole('table');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeEnabled();

    // Open inline length edit and type invalid text -> Generate button must disable immediately
    await user.click(screen.getByRole('button', { name: '编辑第 1 条长度' }));
    const inlineInput = screen.getByLabelText('编辑第 1 条长度 (m)');
    await user.clear(inlineInput);
    await user.type(inlineInput, 'abc{Enter}');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeDisabled();
    expect(generateReport).not.toHaveBeenCalled();

    // Switching to batch edit clears the stale inline edit state and does not snap back after saving
    await user.click(screen.getByRole('button', { name: '批量编辑' }));
    const batchLength = screen.getByLabelText('第 1 条长度 (m)');
    await user.clear(batchLength);
    await user.type(batchLength, '24.5');
    await user.click(screen.getByRole('button', { name: '保存编辑' }));

    expect(screen.queryByLabelText('编辑第 1 条长度 (m)')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑第 1 条长度' })).toHaveTextContent('24.5 m');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeEnabled();
  });

  it('M6: allows locating and repairing invalid/ambiguous imported timestamps inline before generating', async () => {
    const user = userEvent.setup();
    const services = makeServices({
      importExcel: vi.fn(async () => ({
        rows: [
          {
            cableNumber: '1',
            cableTypeText: '红网',
            length: 12,
            dateTime: '05/06/2026 09:00:00',
            rawDateTime: '05/06/2026 09:00:00',
            timeIssue: {
              code: 'TIME_AMBIGUOUS' as const,
              message: 'OOB!D2 日期月/日顺序存在歧义，请确认后修改为 DD-MM-YYYY HH:MM:SS AM/PM。',
              location: 'OOB!D2',
              rawValue: '05/06/2026 09:00:00',
            },
            sourceLabel: null,
            bandwidth: null,
            source: { sheetName: 'OOB', rowNumber: 2, expansionIndex: 0, rule: 'cat5e-oob' as const },
          },
        ],
        metadata: {
          sheetNames: ['OOB'],
          detectedColumns: { cableType: '线缆类型', cableNo: '线号', length: '长度', dateTime: '测试时间' },
          repairableTimeCount: 1,
          rule: 'cat5e-oob' as const,
        },
      })),
    });
    render(<ReportEditor services={services} />);

    await selectAndImport(user);
    await screen.findByRole('table');

    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeDisabled();
    expect(screen.getByRole('region', { name: '记录汇总' })).toHaveTextContent('异常条数 1');

    // Fix timestamp inline with ISO unambiguous input -> normalizes to canonical format & enables export
    await user.click(screen.getByRole('button', { name: '编辑第 1 条测试时间' }));
    const timeInput = screen.getByLabelText('编辑第 1 条测试时间');
    await user.clear(timeInput);
    await user.type(timeInput, '2026-06-05 09:15:30{Enter}');

    expect(screen.getByText('05-06-2026 09:15:30 AM')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '记录汇总' })).toHaveTextContent('异常条数 0');
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeEnabled();
  });

  it('D1: preserves exact 18:30 startingDateTime on first row and requires explicit confirmation for off-hours start', async () => {
    const user = userEvent.setup();
    const generateReport = vi.fn<ReportWorkflowServices['generateReport']>(async () => ({
      bytes: new Uint8Array([37, 80, 68, 70]).buffer,
      suggestedName: 'DE46.pdf',
      jobId: 'job-d1',
    }));
    const services = makeServices({
      importExcel: vi.fn(async () => ({
        rows: [
          {
            cableNumber: '1',
            cableTypeText: '红网',
            length: 12,
            dateTime: null,
            sourceLabel: null,
            bandwidth: null,
            source: { sheetName: 'OOB', rowNumber: 2, expansionIndex: 0, rule: 'cat5e-oob' as const },
          },
          {
            cableNumber: '2',
            cableTypeText: '红网',
            length: 14,
            dateTime: null,
            sourceLabel: null,
            bandwidth: null,
            source: { sheetName: 'OOB', rowNumber: 3, expansionIndex: 0, rule: 'cat5e-oob' as const },
          },
        ],
        metadata: {
          sheetNames: ['OOB'],
          detectedColumns: { cableType: '线缆类型', cableNo: '线号', length: '长度', dateTime: null },
          rule: 'cat5e-oob' as const,
        },
      })),
      generateReport,
    });
    render(<ReportEditor services={services} />);

    // Paste exact 18:30:17 off-hours timestamp into DateTimePicker before import
    await user.click(screen.getByRole('radio', { name: '指定首条' }));
    const minuteInput = screen.getByLabelText('分钟');
    await user.click(minuteInput);
    await user.paste('10-07-2026 18:30:17');

    await selectAndImport(user);
    await screen.findByRole('table');

    // First row MUST keep exact 06:30:17 PM without silent shifting
    expect(screen.getByText('10-07-2026 06:30:17 PM')).toBeInTheDocument();
    // Off-hours boundary warning requires explicit operator confirmation before generating
    expect(screen.getByRole('region', { name: '时间边界确认' })).toBeVisible();
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: /已核对以上时间设置/ }));
    expect(screen.getByRole('button', { name: '生成测试报告' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: '生成测试报告' }));
    expect(generateReport).toHaveBeenCalledTimes(1);
    const sentDraft = generateReport.mock.calls[0][0];
    expect(sentDraft.records[0].dateTime).toBe('10-07-2026 06:30:17 PM');
  });

  it('M5: passes includeHiddenSheets opt-in only when explicitly checked', async () => {
    const user = userEvent.setup();
    const importMock = vi.fn(async () => importResult(1));
    const services = makeServices({ importExcel: importMock });
    render(<ReportEditor services={services} />);

    const checkbox = screen.getByRole('checkbox', { name: /包含隐藏\/深度隐藏工作表/ });
    expect(checkbox).not.toBeChecked();
    await user.click(checkbox);
    expect(checkbox).toBeChecked();

    await selectAndImport(user);
    await screen.findByRole('table');

    expect(importMock).toHaveBeenCalledWith(
      expect.any(File),
      'Cat 5e',
      expect.any(AbortSignal),
      { includeHiddenSheets: true },
    );
  });

  it('commits minute and second Enter without re-submitting the import form', async () => {
    const user = userEvent.setup();
    const importMock = vi.fn(async () => importResult(2));
    const services = makeServices({ importExcel: importMock });
    render(<ReportEditor services={services} />);

    await selectAndImport(user);
    await screen.findByRole('table');
    expect(importMock).toHaveBeenCalledTimes(1);

    const minuteInput = screen.getByLabelText('分钟');
    await user.clear(minuteInput);
    await user.type(minuteInput, '15{Enter}');

    const secondInput = screen.getByLabelText('秒');
    await user.clear(secondInput);
    await user.type(secondInput, '30{Enter}');

    expect(importMock).toHaveBeenCalledTimes(1);
    expect(minuteInput).toHaveValue('15');
    expect(secondInput).toHaveValue('30');
  });
});
