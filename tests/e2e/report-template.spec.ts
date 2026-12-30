import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { expect, test, type Page, type TestInfo } from '@playwright/test';
import * as XLSX from 'xlsx';

import { XLSX_MIME } from './support/workbook';

async function downloadTemplate(page: Page, info: TestInfo) {
  await page.goto('/');
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载 Excel 模板' }).click();
  const file = await pending;
  expect(file.suggestedFilename()).toBe('CAREGE-单页报告模板.xlsx');
  const path = info.outputPath(file.suggestedFilename());
  await file.saveAs(path);
  const bytes = readFileSync(path);
  expect(bytes.equals(readFileSync('public/templates/carege-v2.xlsx'))).toBe(true);
  const book = XLSX.read(bytes);
  expect(book.SheetNames).toEqual(['CAREGE 布线']);
  expect(book.Workbook?.Sheets?.[0]?.Hidden).toBe(0);
  const xml = Buffer.from(XLSX.CFB.find(XLSX.CFB.read(bytes, { type: 'buffer' }),
    '/xl/worksheets/sheet1.xml').content).toString();
  const dropdown = xml.match(/<x:dataValidation type="list" sqref="B2"><x:formula1>"([^"]+)"/);
  expect(dropdown?.[1].split(',')).toEqual(
    await page.getByLabel('线缆类型').locator('option').allTextContents(),
  );
  return bytes;
}

async function upload(page: Page, buffer: Buffer) {
  await page.getByLabel('Excel 布线表').setInputFiles({
    name: 'field.xlsx', mimeType: XLSX_MIME, buffer,
  });
  const reply = page.waitForResponse('**/api/import-excel');
  await page.getByRole('button', { name: '加载并导入' }).click();
  return (await reply).status();
}

test('empty and incomplete templates show a field address without importing notes', async ({ page }, info) => {
  const blank = await downloadTemplate(page, info);
  expect(await upload(page, blank)).toBe(400);
  await expect(page.getByRole('alert').filter({ hasText: 'A2 项目号' })).toBeVisible();
  const book = XLSX.read(blank);
  const sheet = book.Sheets['CAREGE 布线'];
  XLSX.utils.sheet_add_aoa(sheet, [['LAB-01', 'UNKNOWN']], { origin: 'A2' });
  expect(await upload(page, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))).toBe(400);
  await expect(page.getByRole('alert').filter({ hasText: 'B2 线缆类型' })).toBeVisible();
  XLSX.utils.sheet_add_aoa(sheet, [['LC']], { origin: 'B2' });
  XLSX.utils.sheet_add_aoa(sheet, [['001', 2], [], ['007A']], { origin: 'A5' });
  expect(await upload(page, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))).toBe(400);
  await expect(page.getByRole('alert').filter({ hasText: 'CAREGE 布线!B7 长度' })).toBeVisible();
  await expect(page.getByRole('table', { name: '线缆记录预览' })).toHaveCount(0);
});

test('preserves supplied LC measurements when exact import is selected', async ({ page }, info) => {
  const book = XLSX.read(await downloadTemplate(page, info));
  const sheet = book.Sheets['CAREGE 布线'];
  XLSX.utils.sheet_add_aoa(sheet, [['LAB-EXACT', 'LC']], { origin: 'A2' });
  XLSX.utils.sheet_add_aoa(sheet, [['0007A', 74.2], ['0007B', 75.6]], { origin: 'A5' });
  await page.getByRole('checkbox', { name: /保留原表长度/ }).check();
  await page.getByLabel('分钟').fill('07-07-2026 10:11:12 AM');
  expect(await upload(page, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))).toBe(200);
  const lengths = page.locator('.record-length-button');
  await expect(lengths).toHaveText(['74.2 m', '75.6 m']);
  await page.getByRole('radio', { name: '指定首条' }).check();
  await expect(lengths).toHaveText(['74.2 m', '75.6 m']);
  await expect(page.getByRole('region', { name: '记录汇总' })).toContainText('149.8 m');
});

for (const { type, number, extras, labels, limit } of [
  { type: 'Cat 5e', number: '0001A', extras: ['是'], labels: ['#0001A(console)'], limit: 'TIA - Cat 5e Channel' },
  { type: 'Cat 5e (Vertical Cabling)', number: 'R01-007B', extras: ['', 2],
    labels: ['R01-007B-1', 'R01-007B-2'], limit: 'TIA - Cat 5e Channel' },
  { type: 'LC', number: '0027A & 0027B', extras: [], labels: ['#0027A & #0027B'], limit: 'Link Validation' },
  { type: 'MPO', number: '0008-C', extras: ['', '', '400G'], labels: ['#0008-C'], limit: '400GBASE-SR10' },
]) {
  test('downloads, fills and generates a real PDF for ' + type, async ({ page }, info) => {
    if (type === 'LC') await page.setViewportSize({ width: 1024, height: 688 });
    const book = XLSX.read(await downloadTemplate(page, info));
    const details = book.Sheets['CAREGE 布线'];
    expect(details.A4.v).toBe('线号 *');
    expect(details.B4.v).toBe('长度 (m) *');
    XLSX.utils.sheet_add_aoa(details, [['LAB-007', type]], { origin: 'A2' });
    XLSX.utils.sheet_add_aoa(details, [
      [number, 12.5, ...extras],
      [],
      ['0009', 3.2],
    ], { origin: 'A5' });

    await expect(page.getByRole('radio', { name: '随机首条' })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: /保留原表长度/ })).not.toBeChecked();
    await page.getByLabel('分钟').fill('07-07-2026 10:11:12 AM');
    expect(await upload(page, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))).toBe(200);
    await expect(page.getByLabel('项目号 (Site)')).toHaveValue('LAB-007');
    await expect(page.getByLabel('线缆类型')).toHaveValue(type);
    const review = page.getByRole('region', { name: '导入核对' });
    await expect(review).toContainText('共 1 张工作表');
    await expect(review).not.toContainText(/CAREGE 布线|仅统计 Excel|·/);
    await expect(review.locator('dd')).toHaveCount(5);
    await expect(page.locator('main')).not.toContainText(/无模板预加载|导入 Excel、校对记录|用起始时间重排/);
    const count = labels.length + 1;
    const table = page.getByRole('table', { name: '线缆记录预览' });
    await expect(table).toHaveAttribute('aria-rowcount', String(count + 1));
    const summaryBar = page.getByRole('region', { name: '记录汇总' });
    await expect(summaryBar).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const lengthCells = table.locator('.record-length-button');
    await expect(lengthCells).toHaveCount(count);
    const preview = (await lengthCells.allTextContents()).map(text => Number.parseFloat(text));
    for (const [index, metres] of preview.entries()) {
      const base = index < labels.length ? 12.5 : 3.2;
      expect(Math.abs(metres - base)).toBeLessThanOrEqual(base * 0.03 + 0.050001);
    }
    const previewTotal = Number(preview.reduce((sum, length) => sum + length, 0).toFixed(1));
    await expect(summaryBar).toContainText(previewTotal.toFixed(1) + ' m');
    await expect(summaryBar).not.toContainText('结果口径');
    await expect(summaryBar.locator('.report-summary-chip')).toHaveCount(5);
    await expect(table.locator('.record-time-source-tag').first()).toHaveText('随机首条');
    const first = table.locator('.record-time-value').first();
    await expect(first).toHaveText(/^07-07-2026 10:\d{2}:\d{2} AM$/);
    const initialTimes = await table.locator('.record-time-value').allTextContents();
    await page.getByLabel('秒').fill('12');
    await page.getByLabel('秒').blur();
    await expect(table.locator('.record-time-value')).toHaveText(initialTimes);
    const randomTime = (await first.innerText()).slice(11, 19);
    expect(randomTime >= '10:12:12' && randomTime <= '10:42:11').toBe(true);
    await page.getByRole('radio', { name: '指定首条' }).check();
    await expect(table.locator('.record-time-source-tag').first()).toHaveText('指定首条');
    await expect(table).toContainText('10:11:12 AM');
    await page.getByLabel('分钟').fill('07-07-2026 02:15:16 PM');
    await expect(table).toContainText('02:15:16 PM');
    expect((await lengthCells.allTextContents()).map(text => Number.parseFloat(text))).toEqual(preview);
    const reply = page.waitForResponse('**/api/generate-report');
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: '生成测试报告' }).click();
    const response = await reply;
    expect(response.status()).toBe(200);
    const draft = response.request().postDataJSON();
    expect(draft.records).toHaveLength(count);
    expect(draft.records[0]).toMatchObject({
      cableLabel: labels[0], length: preview[0], limit, result: type === 'Cat 5e' ? 'FAIL' : 'PASS',
      dateTime: '07-07-2026 02:15:16 PM', timeSource: 'generated',
    });
    expect(draft.records.map((r: { length: number }) => r.length)).toEqual(preview);
    const output = info.outputPath('test.pdf');
    await (await pending).saveAs(output);
    const text = execFileSync(process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3'), [
      '-c', 'import fitz, sys; print(" ".join(t for p in fitz.open(sys.argv[1]) for t in p.get_text().split()))',
      output,
    ], { encoding: 'utf8' });
    for (const field of ['LAB-007', ...labels, '0009', limit, '07-07-2026', '02:15:16 PM']) {
      expect(text).toContain(field);
    }
    if (type !== 'MPO') {
      for (const length of preview) expect(text.split(' ')).toContain(String(length));
    }
    const summary = text.split('Total for Selected Reports')[1];
    const total = type === 'MPO' ? 0 : previewTotal;
    const fails = type === 'Cat 5e' ? 1 : 0;
    expect(summary).toContain((count - fails) + ' ' + fails + ' ' + total);
  });
}
