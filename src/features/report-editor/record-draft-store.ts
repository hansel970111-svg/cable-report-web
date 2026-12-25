import type { CableRecord } from '@/domain/report/model';

export interface RecordDraftStore {
  get(id: string): string | undefined;
  set(id: string, value: string): void;
  subscribe(id: string, listener: () => void): () => void;
  snapshot(): ReadonlyMap<string, string>;
  dirtyLabelSnapshot(): ReadonlyMap<string, string>;
  getLength(id: string): string | undefined;
  setLength(id: string, value: string): void;
  subscribeLength(id: string, listener: () => void): () => void;
  lengthSnapshot(): ReadonlyMap<string, string>;
  dirtyLengthSnapshot(): ReadonlyMap<string, string>;
  reset(records: readonly CableRecord[]): void;
  clear(): void;
}

function initialLengthDraft(record: CableRecord): string {
  return record.lengthIssue ? '' : record.length.toFixed(1);
}

export function createRecordDraftStore(
  initialRecords: readonly CableRecord[] = [],
): RecordDraftStore {
  // Store baseline records lazily and track only edited deltas in dirty maps
  // so importing or leaving edit mode on 5,000+ rows avoids O(N) Map/Set churn.
  let baseRecords: readonly CableRecord[] = initialRecords;
  let baseById: Map<string, CableRecord> | null = null;
  let dirtyLabels = new Map<string, string>();
  let dirtyLengths = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();
  const lengthListeners = new Map<string, Set<() => void>>();

  const ensureBaseIndex = (): Map<string, CableRecord> | null => {
    if (baseRecords.length === 0) return null;
    if (baseById === null) {
      const index = new Map<string, CableRecord>();
      for (let i = 0; i < baseRecords.length; i++) {
        const record = baseRecords[i];
        index.set(record.id, record);
      }
      baseById = index;
    }
    return baseById;
  };

  const readLabel = (id: string): string | undefined => {
    if (dirtyLabels.has(id)) return dirtyLabels.get(id);
    return ensureBaseIndex()?.get(id)?.cableLabel;
  };

  const readLength = (id: string): string | undefined => {
    if (dirtyLengths.has(id)) return dirtyLengths.get(id);
    const base = ensureBaseIndex()?.get(id);
    return base ? initialLengthDraft(base) : undefined;
  };

  const notify = (id: string) => {
    listeners.get(id)?.forEach(listener => listener());
  };

  const notifyLength = (id: string) => {
    lengthListeners.get(id)?.forEach(listener => listener());
  };

  const captureSubscribed = (
    listenerMap: ReadonlyMap<string, Set<() => void>>,
    reader: (id: string) => string | undefined,
  ): Map<string, string | undefined> => {
    const captured = new Map<string, string | undefined>();
    listenerMap.forEach((_set, id) => {
      captured.set(id, reader(id));
    });
    return captured;
  };

  const notifyChangedSubscriptions = (
    before: ReadonlyMap<string, string | undefined>,
    reader: (id: string) => string | undefined,
    notifier: (id: string) => void,
  ) => {
    before.forEach((previousValue, id) => {
      if (reader(id) !== previousValue) notifier(id);
    });
  };

  return {
    get(id) {
      return readLabel(id);
    },
    set(id, value) {
      if (readLabel(id) === value && (dirtyLabels.has(id) || ensureBaseIndex()?.has(id))) {
        return;
      }
      dirtyLabels.set(id, value);
      notify(id);
    },
    subscribe(id, listener) {
      const recordListeners = listeners.get(id) ?? new Set();
      recordListeners.add(listener);
      listeners.set(id, recordListeners);
      return () => {
        recordListeners.delete(listener);
        if (recordListeners.size === 0) listeners.delete(id);
      };
    },
    snapshot() {
      if (baseRecords.length === 0) return new Map(dirtyLabels);
      const result = new Map<string, string>();
      for (let i = 0; i < baseRecords.length; i++) {
        const record = baseRecords[i];
        result.set(record.id, dirtyLabels.get(record.id) ?? record.cableLabel);
      }
      dirtyLabels.forEach((value, id) => {
        if (!result.has(id)) result.set(id, value);
      });
      return result;
    },
    dirtyLabelSnapshot() {
      return new Map(dirtyLabels);
    },
    getLength(id) {
      return readLength(id);
    },
    setLength(id, value) {
      if (readLength(id) === value && (dirtyLengths.has(id) || ensureBaseIndex()?.has(id))) {
        return;
      }
      dirtyLengths.set(id, value);
      notifyLength(id);
    },
    subscribeLength(id, listener) {
      const recordListeners = lengthListeners.get(id) ?? new Set();
      recordListeners.add(listener);
      lengthListeners.set(id, recordListeners);
      return () => {
        recordListeners.delete(listener);
        if (recordListeners.size === 0) lengthListeners.delete(id);
      };
    },
    lengthSnapshot() {
      if (baseRecords.length === 0) return new Map(dirtyLengths);
      const result = new Map<string, string>();
      for (let i = 0; i < baseRecords.length; i++) {
        const record = baseRecords[i];
        result.set(record.id, dirtyLengths.get(record.id) ?? initialLengthDraft(record));
      }
      dirtyLengths.forEach((value, id) => {
        if (!result.has(id)) result.set(id, value);
      });
      return result;
    },
    dirtyLengthSnapshot() {
      return new Map(dirtyLengths);
    },
    reset(records) {
      const previousLabels = listeners.size > 0
        ? captureSubscribed(listeners, readLabel)
        : null;
      const previousLengths = lengthListeners.size > 0
        ? captureSubscribed(lengthListeners, readLength)
        : null;

      baseRecords = records;
      baseById = null;
      dirtyLabels = new Map();
      dirtyLengths = new Map();

      if (previousLabels !== null) {
        notifyChangedSubscriptions(previousLabels, readLabel, notify);
      }
      if (previousLengths !== null) {
        notifyChangedSubscriptions(previousLengths, readLength, notifyLength);
      }
    },
    clear() {
      if (baseRecords.length === 0 && dirtyLabels.size === 0 && dirtyLengths.size === 0) {
        return;
      }
      const previousLabels = listeners.size > 0
        ? captureSubscribed(listeners, readLabel)
        : null;
      const previousLengths = lengthListeners.size > 0
        ? captureSubscribed(lengthListeners, readLength)
        : null;

      baseRecords = [];
      baseById = null;
      dirtyLabels = new Map();
      dirtyLengths = new Map();

      if (previousLabels !== null) {
        notifyChangedSubscriptions(previousLabels, readLabel, notify);
      }
      if (previousLengths !== null) {
        notifyChangedSubscriptions(previousLengths, readLength, notifyLength);
      }
    },
  };
}
