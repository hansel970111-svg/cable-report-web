// @vitest-environment jsdom

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { describe, expect, it, vi } from 'vitest';

import type { CableRecord } from '@/domain/report/model';
import { createRecordDraftStore } from './record-draft-store';
import { VirtualRecordTable } from './virtual-record-table';

function makeRecord(index: number): CableRecord {
  const sequence = index + 1;
  return {
    id: `record-${sequence}`,
    cableLabel: `#${sequence}`,
    cableNumber: String(sequence),
    limit: 'TIA - Cat 5e Channel',
    result: 'PASS',
    length: 20,
    nextMargin: 10,
    dateTime: '10-07-2026 09:00:00 AM',
  };
}

describe('VirtualRecordTable', () => {
  it('mounts at most 200 semantic rows for 5,000 accessible records', async () => {
    const records = Array.from({ length: 5_000 }, (_, index) => makeRecord(index));
    const { container } = render(
      <VirtualRecordTable
        records={records}
        draftStore={createRecordDraftStore(records)}
        editing
        viewportHeight={600}
        rowHeight={52}
        overscan={20}
        onDelete={vi.fn()}
      />,
    );

    const table = screen.getByRole('table', { name: '线缆记录预览' });
    expect(table).toHaveAttribute('aria-rowcount', '5001');
    expect(screen.getAllByRole('table')).toHaveLength(1);
    expect(screen.getAllByRole('row').length).toBeLessThanOrEqual(200);
    const firstLabel = screen.getByLabelText('第 1 条 Cable Label');
    expect(firstLabel).toHaveValue('#1');
    expect(firstLabel).toBeRequired();
    // Native maxlength silently drops a pasted suffix before validation.
    expect(firstLabel).not.toHaveAttribute('maxlength');
    expect(firstLabel).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByRole('button', { name: '删除线缆 #1' })).toBeEnabled();
    expect(container.querySelector('[data-record-id="record-1"]'))
      .toHaveAttribute('aria-rowindex', '2');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('preserves a full pasted label and reports overflow without truncating the draft', async () => {
    const user = userEvent.setup();
    const label = '#00001234-R03_0001/07(console)';
    const records = [{ ...makeRecord(0), cableLabel: label }];
    const draftStore = createRecordDraftStore(records);
    const props = { records, draftStore, onDelete: vi.fn() };
    const { rerender } = render(<VirtualRecordTable {...props} editing={false} />);
    expect(screen.getByText(label)).toHaveAttribute('title', label);
    rerender(<VirtualRecordTable {...props} editing />);
    const input = screen.getByLabelText('第 1 条 Cable Label');
    expect(input).toHaveValue(label);
    expect(input).toHaveAttribute('aria-invalid', 'false');

    for (const [value, message] of [
      ['#' + '0'.repeat(65), '不能超过 65 个字符'],
      ['#' + 'W'.repeat(41), '过宽'],
    ]) {
      await user.clear(input);
      await user.paste(value);
      expect(input).toHaveValue(value);
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent(message);
      expect(draftStore.snapshot().get('record-1')).toBe(value);
    }

    const exact = '#' + '0'.repeat(55) + '(console)';
    await user.clear(input);
    await user.paste(exact);
    expect(input).toHaveValue(exact);
    expect(draftStore.snapshot().get('record-1')).toBe(exact);
    expect(input).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('updates only the edited draft and deletes by stable record ID', async () => {
    const user = userEvent.setup();
    const records = [makeRecord(0), makeRecord(1)];
    const draftStore = createRecordDraftStore(records);
    const onDelete = vi.fn();
    render(
      <VirtualRecordTable
        records={records}
        draftStore={draftStore}
        editing
        viewportHeight={200}
        rowHeight={52}
        overscan={2}
        onDelete={onDelete}
      />,
    );

    const input = screen.getByLabelText('第 1 条 Cable Label');
    await user.clear(input);

    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Cable Label 不能为空');

    await user.type(input, '##');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('至少要包含一个英文字母或数字');

    await user.clear(input);
    await user.type(input, '#100');

    expect(draftStore.get('record-1')).toBe('#100');
    expect(draftStore.get('record-2')).toBe('#2');
    expect(input).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '删除线缆 #100' }));
    expect(onDelete).toHaveBeenCalledWith('record-1');
  });

  it('displays visible error highlights in read mode and supports single-row inline length editing', async () => {
    const user = userEvent.setup();
    const onUpdateRecordLength = vi.fn();
    const records: CableRecord[] = [{
      ...makeRecord(0),
      length: 0,
      lengthIssue: {
        code: 'LENGTH_MISSING',
        location: 'OOB!C2',
        message: 'OOB!C2 缺少长度，请填写有效长度。',
      },
    }];
    const { container } = render(
      <VirtualRecordTable
        records={records}
        cableType="Cat 5e"
        draftStore={createRecordDraftStore(records)}
        editing={false}
        onUpdateRecordLength={onUpdateRecordLength}
        onDelete={vi.fn()}
      />,
    );

    const row = container.querySelector('[data-record-id="record-1"]');
    expect(row).toHaveAttribute('data-record-error', 'true');
    expect(screen.getByText('OOB!C2 缺少长度，请填写有效长度。')).toBeVisible();
    expect(screen.getByRole('button', { name: '编辑第 1 条长度' })).toHaveTextContent('缺长度');

    await user.click(screen.getByRole('button', { name: '编辑第 1 条长度' }));
    const lengthInput = screen.getByLabelText('编辑第 1 条长度 (m)');
    await user.type(lengthInput, '7.5{Enter}');

    expect(onUpdateRecordLength).toHaveBeenCalledWith('record-1', 7.5);
  });

  it('shows a visible alert for invalid inline length, exits cleanly on unmodified blur, and cancels on Esc', async () => {
    const user = userEvent.setup();
    const onUpdateRecordLength = vi.fn();
    const records: CableRecord[] = [{
      ...makeRecord(0),
      length: 0,
      lengthIssue: {
        code: 'LENGTH_MISSING',
        location: 'OOB!C2',
        message: 'OOB!C2 缺少长度，请填写有效长度。',
      },
    }];
    const { container } = render(
      <VirtualRecordTable
        records={records}
        cableType="Cat 5e"
        draftStore={createRecordDraftStore(records)}
        editing={false}
        onUpdateRecordLength={onUpdateRecordLength}
        onDelete={vi.fn()}
      />,
    );

    // Unmodified blur on a missing-length row exits cleanly without getting stuck
    await user.click(screen.getByRole('button', { name: '编辑第 1 条长度' }));
    const initialInput = screen.getByLabelText('编辑第 1 条长度 (m)');
    initialInput.blur();
    await user.tab();
    expect(screen.queryByLabelText('编辑第 1 条长度 (m)')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑第 1 条长度' })).toBeVisible();

    // Invalid input renders a visible role="alert" error and Escape restores cleanly
    await user.click(screen.getByRole('button', { name: '编辑第 1 条长度' }));
    const lengthInput = screen.getByLabelText('编辑第 1 条长度 (m)');
    await user.type(lengthInput, 'abc{Enter}');
    expect(lengthInput).toHaveAttribute('aria-invalid', 'true');
    const alert = screen.getByRole('alert');
    expect(alert).toBeVisible();
    expect(alert).toHaveTextContent('长度格式无效');
    expect(onUpdateRecordLength).not.toHaveBeenCalled();
    expect(await axe(container)).toHaveNoViolations();

    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('编辑第 1 条长度 (m)')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑第 1 条长度' })).toHaveTextContent('缺长度');
    expect(onUpdateRecordLength).not.toHaveBeenCalled();
  });
});
