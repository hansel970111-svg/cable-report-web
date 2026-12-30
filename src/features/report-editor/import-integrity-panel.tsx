'use client';

import { TriangleAlert } from 'lucide-react';
import { memo, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { SINGLE_TEMPLATE_SHEET, type ImportIntegrity } from '@/features/import-excel/contracts';

type Sheet = ImportIntegrity['sheets'][number];
type Issue = Sheet['issues'][number];

function PagedList<T>({ items, label, children }: {
  items: T[];
  label: string;
  children: (page: T[]) => ReactNode;
}) {
  const size = 5;
  const [pageStart, setPageStart] = useState(0);
  const offset = pageStart < items.length ? pageStart : 0;
  const end = Math.min(offset + size, items.length);
  return (
    <>
      {children(items.slice(offset, end))}
      {items.length > size && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span aria-live="polite">{offset + 1}–{end} / {items.length}</span>
          <Button
            type="button" size="sm" variant="outline" aria-label={label + '上一页'}
            disabled={offset === 0} onClick={() => setPageStart(offset - size)}
          >
            上一页
          </Button>
          <Button
            type="button" size="sm" variant="outline" aria-label={label + '下一页'}
            disabled={end === items.length} onClick={() => setPageStart(end)}
          >
            下一页
          </Button>
        </div>
      )}
    </>
  );
}

function location(issue: Issue): string {
  return [
    issue.row !== null && `第 ${issue.row} 行`,
    issue.column && `${issue.column} 列`,
    issue.segment !== undefined && `第 ${issue.segment} 段`,
  ].filter(Boolean).join(' · ') || '工作表';
}

function SheetCounts({ sheet }: { sheet: Sheet }) {
  const counts = [
    ['识别行', sheet.recognized],
    ['展开数', sheet.expanded],
    ['成功导入', sheet.imported],
    ['未匹配', sheet.unmatched],
    ['跳过', sheet.skipped],
    ...(sheet.needsRepair ? [['待修复', sheet.needsRepair] as const] : []),
    ...(sheet.linked ? [['已关联（不重计）', sheet.linked] as const] : []),
    ...(sheet.inactive ? [['空分段槽', sheet.inactive] as const] : []),
  ] as const;
  return (
    <dl className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
      {counts.map(([label, count]) => (
        <div key={label} className="flex gap-1">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="font-semibold">{count}</dd>
        </div>
      ))}
    </dl>
  );
}

function SheetReview({ sheet }: { sheet: Sheet }) {
  const visibilityLabel = sheet.visibility === 'veryHidden'
    ? '深度隐藏'
    : sheet.visibility === 'hidden'
      ? '隐藏表'
      : null;
  return (
    <article aria-label={sheet.sheetName} className="space-y-2 py-2 last:pb-0">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">{sheet.sheetName}</h3>
          {visibilityLabel && (
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-900">
              {visibilityLabel}
            </span>
          )}
        </div>
        <SheetCounts sheet={sheet} />
      </div>
      {sheet.issues.length > 0 && (
        <PagedList label={sheet.sheetName + '异常明细'} items={sheet.issues}>
          {issues => (
            <ul className="space-y-1 rounded-md bg-muted px-3 py-2">
              {issues.map((issue, index) => (
                <li key={index} className="flex flex-wrap gap-x-3">
                  <span className="font-medium tabular-nums">{location(issue)}</span>
                  <span>{issue.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </PagedList>
      )}
      {sheet.omitted > 0 && (
        <p className="text-muted-foreground">另有 {sheet.omitted} 条异常明细已省略。</p>
      )}
    </article>
  );
}

export const ImportIntegrityPanel = memo(function ImportIntegrityPanel({
  integrity,
  failed,
}: {
  integrity: ImportIntegrity;
  failed: boolean;
}) {
  const { sheets } = integrity;
  if (!Array.isArray(sheets) || !sheets.length) return null;
  const partial = sheets.some(sheet => sheet.skipped > 0 || sheet.expanded > sheet.imported);
  const repairable = sheets.some(sheet => (sheet.needsRepair ?? 0) > 0);
  const unmatched = sheets.some(sheet => sheet.unmatched > 0);
  const needsReview = partial || repairable || unmatched || sheets.some(sheet => sheet.issues.length || sheet.omitted);
  const compact = !failed && !needsReview && sheets.length === 1
    && sheets[0].sheetName === SINGLE_TEMPLATE_SHEET
    && (sheets[0].visibility ?? 'visible') === 'visible';
  return (
    <section
      aria-label="导入核对"
      className="mt-3 rounded-xl border bg-card px-4 py-2.5 text-sm [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1.5">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h2 className="text-base font-semibold">导入核对</h2>
          <span className="text-muted-foreground">共 {sheets.length} 张工作表</span>
        </div>
        {compact && (
          <article aria-label={sheets[0].sheetName}>
            <SheetCounts sheet={sheets[0]} />
          </article>
        )}
      </div>
      {failed ? (
        <p className="mt-2 font-medium text-destructive">
          本次导入失败，报告未更新。成功数仅表示已解析的记录数。
        </p>
      ) : needsReview && (
        <p role="status" className="mt-2 flex gap-2 rounded-md bg-amber-50 p-2 text-amber-950">
          <TriangleAlert className="size-5 shrink-0" aria-hidden="true" />
          {repairable
            ? '部分记录存在长度缺失、歧义或无效，已作为待修复草稿载入预览；请使用单行编辑或批量改长度修复（或删除）后再生成报告。'
            : partial
              ? '部分数据未导入。生成报告前，请核对跳过的记录，确认是否缺少线缆或分段。'
              : unmatched
                ? '部分记录未匹配，请核对所选线缆类型。'
                : '部分工作表有导入说明，请核对下列明细。'}
        </p>
      )}
      {!compact && (
        <PagedList label="工作表" items={sheets}>
          {page => (
            <div
              key={page[0].sheetName}
              className="max-h-80 divide-y overflow-y-auto"
              tabIndex={page.length > 1 ? 0 : undefined}
            >
              {page.map(sheet => <SheetReview key={sheet.sheetName} sheet={sheet} />)}
            </div>
          )}
        </PagedList>
      )}
    </section>
  );
});
