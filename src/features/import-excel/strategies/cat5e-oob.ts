import { isYellowCat5eType } from '@/domain/report/cable-rules';

import {
  isBeforeWorkloadSheet,
  isVerticalCablingSheetName,
  isWorkloadSheet,
  isYYBXWorkbook,
  matchesRedCableType,
  normalizeCell,
} from '../column-detection';
import { createCheck, isReferenceSheet, recordIssue } from '../integrity';
import { collectMatchingRows, defineStrategy } from './strategy';

const FIBER_OR_NON_COPPER_PATTERN =
  /\b(?:lc|mpo|sm|mm|om[1-5]|os[12]|fiber|fibre|dac|aoc)\b|光纤|光缆|单模|多模/i;
const EXPLICIT_RED_CAT5E_FALLBACK_PATTERN =
  /红网|cat\s*5e.*(?:\(\s*red\s*\)|\bred\b|红)|(?:\bred\b|红).*cat\s*5e|rj45.*(?:\(\s*red\s*\)|\bred\b|红)|^(?:红|red|红线)$/i;
const EXPLICIT_YELLOW_CAT5E_FALLBACK_PATTERN =
  /黄网|cat\s*5e.*(?:\(\s*yellow\s*\)|\byellow\b|黄)|(?:\byellow\b|黄).*cat\s*5e|rj45.*(?:\(\s*yellow\s*\)|\byellow\b|黄)/i;

function isPrimaryOobSheetName(sheetName: string): boolean {
  const lower = sheetName.toLowerCase();
  return /oob|带外|管理网/.test(lower.replace(/[\s_-]/g, ''))
    && !lower.includes('crosse')
    && !lower.includes('cross');
}

function matchesCat5eOobCableType(value: unknown, sheetName: string): boolean {
  if (matchesRedCableType(value)) return true;
  return !isVerticalCablingSheetName(sheetName)
    && isYellowCat5eType(value);
}

function matchesExplicitCat5eFallbackType(value: unknown): boolean {
  const text = normalizeCell(value);
  if (!text || FIBER_OR_NON_COPPER_PATTERN.test(text)) return false;
  return isYellowCat5eType(text)
    || EXPLICIT_RED_CAT5E_FALLBACK_PATTERN.test(text)
    || EXPLICIT_YELLOW_CAT5E_FALLBACK_PATTERN.test(text);
}

export const cat5eOobStrategy = defineStrategy(
  'Cat 5e',
  (context, limits) => {
    const yybxWorkbook = isYYBXWorkbook(context);

    const primary = collectMatchingRows(context, limits, {
      rule: 'cat5e-oob',
      sheetFilter: sheetName => (
        yybxWorkbook
          ? isBeforeWorkloadSheet(context, sheetName)
          : isPrimaryOobSheetName(sheetName)
      ),
      typeMatcher: matchesCat5eOobCableType,
      generatedCableNo: sequence => String(sequence),
    });

    if (yybxWorkbook || primary.rows.length > 0) {
      return primary;
    }

    // Controlled phase-2 fallback for non-YYBX workbooks when OOB/带外/管理网 sheets
    // yield no rows: scan non-vertical, non-reference, non-workload sheets only for
    // explicit red/yellow Cat 5e copper rows, and annotate the source sheet clearly.
    const fallbackSheets = new Set(
      context.workbook.SheetNames.filter(sheetName => (
        !isPrimaryOobSheetName(sheetName)
        && !isVerticalCablingSheetName(sheetName)
        && !isReferenceSheet(sheetName)
        && !isWorkloadSheet(sheetName)
      )),
    );
    if (fallbackSheets.size === 0) return primary;

    const primaryIntegritySnapshot = context.integrity
      ? structuredClone(context.integrity)
      : undefined;
    const fallbackIntegrity = context.integrity
      ? { sheets: context.workbook.SheetNames.map(createCheck) }
      : undefined;
    const fallbackContext = fallbackIntegrity
      ? { ...context, integrity: fallbackIntegrity }
      : context;

    const fallback = collectMatchingRows(fallbackContext, limits, {
      rule: 'cat5e-oob',
      sheetFilter: sheetName => fallbackSheets.has(sheetName),
      typeMatcher: matchesExplicitCat5eFallbackType,
      generatedCableNo: sequence => String(sequence),
    });

    if (fallback.rows.length === 0) {
      if (context.integrity && primaryIntegritySnapshot) {
        context.integrity.sheets = primaryIntegritySnapshot.sheets;
      }
      return primary;
    }

    if (context.integrity && fallbackIntegrity) {
      const matchedFallbackSheets = new Set(
        fallback.rows.map(row => row.source.sheetName),
      );
      context.integrity.sheets = context.workbook.SheetNames.map((sheetName, index) => {
        if (!fallbackSheets.has(sheetName)) {
          return primaryIntegritySnapshot?.sheets[index] ?? fallbackIntegrity.sheets[index];
        }
        const sheetCheck = fallbackIntegrity.sheets[index];
        if (matchedFallbackSheets.has(sheetName)) {
          recordIssue(
            sheetCheck,
            `未在 OOB/带外/管理网工作表命中，已按受控回退从「${sheetName}」提取明确红网/黄网记录`,
          );
        }
        return sheetCheck;
      });
    }

    return fallback;
  },
);
