import { expect, test } from '@playwright/test';

import {
  makeCat5eWorkbookBuffer,
  makeMixedCat5eWorkbookBuffer,
  makeRepairableCat5eWorkbookBuffer,
  XLSX_MIME,
} from './support/workbook';

type GeneratedPayload = {
  revision: number;
  cableType: string;
  site: string;
  records: Array<{
    cableLabel: string;
    cableNumber: string;
    dateTime: string;
    result: 'PASS' | 'FAIL';
  }>;
};

test('imports, edits, deletes, and generates a report in browser mode', async ({ page }) => {
  const generatedRequests: GeneratedPayload[] = [];
  let releaseGeneration!: () => void;
  const generationPaused = new Promise<void>(resolve => {
    releaseGeneration = resolve;
  });

  await page.route('**/api/generate-report', async route => {
    generatedRequests.push(route.request().postDataJSON() as GeneratedPayload);
    await generationPaused;
    await route.fulfill({
      status: 200,
      contentType: 'application/pdf',
      headers: {
        'content-disposition': 'attachment; filename="report.pdf"',
        'x-report-job-id': 'e2e-browser-workflow',
      },
      body: '%PDF-1.4\n%%EOF\n',
    });
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: '线缆测试报告编辑器' })).toBeVisible();
  await expect(page.getByRole('status', { name: '运行模式' })).toHaveText('浏览器开发模式');

  await page.getByLabel('项目号 (Site)').fill('YYBX-OE38-00027');
  await page.getByLabel('线缆类型').selectOption('Cat 5e');
  await page.getByLabel('Excel 布线表').setInputFiles({
    name: 'cat5e-three-rows.xlsx',
    mimeType: XLSX_MIME,
    buffer: makeCat5eWorkbookBuffer(3),
  });

  const importResponsePromise = page.waitForResponse(response => (
    new URL(response.url()).pathname === '/api/import-excel'
    && response.request().method() === 'POST'
  ));
  await page.getByRole('button', { name: '加载并导入' }).click();
  const importResponse = await importResponsePromise;
  expect(importResponse.status()).toBe(200);

  const preview = page.getByRole('table', { name: '线缆记录预览' });
  await expect(preview).toHaveAttribute('aria-rowcount', '4');
  await expect(page.getByText('3 条线缆记录')).toBeVisible();
  const firstTime = preview.locator('.record-time-value').first();
  const original = await firstTime.innerText();
  expect(original).toMatch(/^\d{2}-\d{2}-\d{4} 09:(?:0[1-9]|[12]\d|30):[0-5]\d AM$/);

  await page.getByRole('button', { name: '批量编辑' }).click();
  await page.getByLabel('第 1 条 Cable Label').fill('#EDITED-001');
  await page.getByRole('button', { name: '保存编辑' }).click();
  await expect(preview.getByText('#EDITED-001')).toBeVisible();
  await expect(firstTime).toHaveText(original);

  await page.getByRole('radio', { name: '指定首条' }).check();
  await page.getByLabel('分钟').fill('00');
  await expect(page.getByLabel('分钟')).toHaveValue('00');

  await preview.getByRole('button', { name: /^删除线缆 / }).nth(1).click();
  await expect(page.getByText('2 条线缆记录')).toBeVisible();
  await expect(preview).toHaveAttribute('aria-rowcount', '3');

  const generateButton = page.getByRole('button', { name: '生成测试报告' });
  await expect(generateButton).toBeEnabled();
  const downloadPromise = page.waitForEvent('download', { timeout: 10_000 });
  await generateButton.click();
  try {
    await expect(page.getByRole('status', { name: '工作流状态' })).toHaveText('正在生成报告…');
  } finally {
    releaseGeneration();
  }

  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('report.pdf');
  await expect(page.getByText('已保存 report.pdf。')).toBeVisible();

  expect(generatedRequests).toHaveLength(1);
  const [generatedPayload] = generatedRequests;
  expect(generatedPayload.site).toBe('YYBX-OE38-00027');
  expect(generatedPayload.cableType).toBe('Cat 5e');
  expect(generatedPayload.records).toHaveLength(2);
  expect(generatedPayload.records[0]?.cableLabel).toBe('#EDITED-001');
  expect(generatedPayload.records[0]?.dateTime).toMatch(
    /^\d{2}-\d{2}-\d{4} \d{2}:00:\d{2} (?:AM|PM)$/,
  );
});

test('maps yellow Cat5e rows to console FAIL records end to end', async ({ page }) => {
  let generatedPayload: GeneratedPayload | null = null;
  await page.route('**/api/generate-report', async route => {
    generatedPayload = route.request().postDataJSON() as GeneratedPayload;
    await route.fulfill({
      status: 200,
      contentType: 'application/pdf',
      headers: {
        'content-disposition': 'attachment; filename="yellow-cat5e.pdf"',
        'x-report-job-id': 'e2e-yellow-cat5e',
      },
      body: '%PDF-1.4\n%%EOF\n',
    });
  });

  await page.goto('/');
  await page.getByLabel('项目号 (Site)').fill('YYBX-OE38-00027');
  await page.getByLabel('线缆类型').selectOption('Cat 5e');
  await page.getByLabel('Excel 布线表').setInputFiles({
    name: 'cat5e-red-yellow.xlsx',
    mimeType: XLSX_MIME,
    buffer: makeMixedCat5eWorkbookBuffer(),
  });

  const importResponsePromise = page.waitForResponse(response => (
    new URL(response.url()).pathname === '/api/import-excel'
    && response.request().method() === 'POST'
  ));
  await page.getByRole('button', { name: '加载并导入' }).click();
  expect((await importResponsePromise).status()).toBe(200);

  const preview = page.getByRole('table', { name: '线缆记录预览' });
  await expect(preview.getByText('#1', { exact: true })).toBeVisible();
  await expect(preview.getByText('#123(console)', { exact: true })).toBeVisible();
  await expect(preview.getByText('PASS', { exact: true })).toBeVisible();
  await expect(preview.getByText('FAIL', { exact: true })).toBeVisible();

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '生成测试报告' }).click();
  await downloadPromise;

  expect(generatedPayload).not.toBeNull();
  expect(generatedPayload!.records.map(record => ({
    cableLabel: record.cableLabel,
    cableNumber: record.cableNumber,
    result: record.result,
  }))).toEqual([
    { cableLabel: '#1', cableNumber: '1', result: 'PASS' },
    { cableLabel: '#123(console)', cableNumber: '123', result: 'FAIL' },
  ]);
});

test('repairs missing-length drafts via bulk fill, filter/jump, and keeps 320px overflow-free', async ({ page }) => {
  const generatedPayloads: Array<{
    site: string;
    records: Array<{ cableLabel: string; length: number }>;
  }> = [];
  await page.route('**/api/generate-report', async route => {
    generatedPayloads.push(route.request().postDataJSON() as {
      site: string;
      records: Array<{ cableLabel: string; length: number }>;
    });
    await route.fulfill({
      status: 200,
      contentType: 'application/pdf',
      headers: {
        'content-disposition': 'attachment; filename="repaired.pdf"',
        'x-report-job-id': 'e2e-repaired',
      },
      body: '%PDF-1.4\n%%EOF\n',
    });
  });

  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/');
  await page.getByLabel('项目号 (Site)').fill('DE46_M140/B2.1');
  await page.getByLabel('线缆类型').selectOption('Cat 5e');
  await page.getByLabel('Excel 布线表').setInputFiles({
    name: 'repairable.xlsx',
    mimeType: XLSX_MIME,
    buffer: makeRepairableCat5eWorkbookBuffer(),
  });

  const importResponsePromise = page.waitForResponse(response => (
    new URL(response.url()).pathname === '/api/import-excel'
    && response.request().method() === 'POST'
  ));
  await page.getByRole('button', { name: '加载并导入' }).click();
  expect((await importResponsePromise).status()).toBe(200);

  const summary = page.getByRole('region', { name: '记录汇总' });
  await expect(summary).toContainText('总条数 3');
  await expect(summary).toContainText('异常条数 2');
  await expect(page.getByRole('button', { name: '生成测试报告' })).toBeDisabled();

  // 320px narrow screen stays free of horizontal overflow even with summary, toolbar, and bulk bar open
  expect(await page.evaluate(() => (
    document.documentElement.scrollWidth > innerWidth
  ))).toBe(false);

  // Filter, search, and jump to next anomaly
  await page.getByRole('button', { name: '仅异常 (2)' }).click();
  await expect(page.getByRole('table', { name: '线缆记录预览' })).toHaveAttribute('aria-rowcount', '3');
  await page.getByRole('button', { name: '定位下一条异常' }).click();
  await expect(page.locator('[data-highlighted-record="true"]')).toHaveCount(1);

  // Bulk fill missing rows with exact 7 m
  await page.getByLabel('批量目标长度 (m)').fill('7');
  await page.getByRole('button', { name: '应用长度 (2 条)' }).click();

  await expect(summary).toContainText('异常条数 0');
  const generateButton = page.getByRole('button', { name: '生成测试报告' });
  await expect(generateButton).toBeEnabled();

  const downloadPromise = page.waitForEvent('download');
  await generateButton.click();
  await downloadPromise;

  expect(generatedPayloads).toHaveLength(1);
  const [generatedPayload] = generatedPayloads;
  expect(generatedPayload.site).toBe('DE46_M140/B2.1');
  expect(generatedPayload.records.map(r => [r.cableLabel, r.length])).toEqual([
    ['#A-01', expect.any(Number)],
    ['#B-02(console)', 7],
    ['#C-03', 7],
  ]);
});
