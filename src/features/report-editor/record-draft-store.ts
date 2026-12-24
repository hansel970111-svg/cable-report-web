import type { CableRecord } from '@/domain/report/model';

export interface RecordDraftStore {
  get(id: string): string | undefined;
  set(id: string, value: string): void;
  subscribe(id: string, listener: () => void): () => void;
  snapshot(): ReadonlyMap<string, string>;
  getLength(id: string): string | undefined;
  setLength(id: string, value: string): void;
  subscribeLength(id: string, listener: () => void): () => void;
  lengthSnapshot(): ReadonlyMap<string, string>;
  reset(records: readonly CableRecord[]): void;
  clear(): void;
}

function initialLengthDraft(record: CableRecord): string {
  return record.lengthIssue ? '' : record.length.toFixed(1);
}

export function createRecordDraftStore(
  initialRecords: readonly CableRecord[] = [],
): RecordDraftStore {
  let drafts = new Map(
    initialRecords.map(record => [record.id, record.cableLabel] as const),
  );
  let lengthDrafts = new Map(
    initialRecords.map(record => [record.id, initialLengthDraft(record)] as const),
  );
  const listeners = new Map<string, Set<() => void>>();
  const lengthListeners = new Map<string, Set<() => void>>();

  const notify = (id: string) => {
    listeners.get(id)?.forEach(listener => listener());
  };

  const notifyLength = (id: string) => {
    lengthListeners.get(id)?.forEach(listener => listener());
  };

  return {
    get(id) {
      return drafts.get(id);
    },
    set(id, value) {
      if (drafts.get(id) === value && drafts.has(id)) return;
      drafts.set(id, value);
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
      return new Map(drafts);
    },
    getLength(id) {
      return lengthDrafts.get(id);
    },
    setLength(id, value) {
      if (lengthDrafts.get(id) === value && lengthDrafts.has(id)) return;
      lengthDrafts.set(id, value);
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
      return new Map(lengthDrafts);
    },
    reset(records) {
      const nextDrafts = new Map(
        records.map(record => [record.id, record.cableLabel] as const),
      );
      const previousDrafts = drafts;
      const affectedIds = new Set([...previousDrafts.keys(), ...nextDrafts.keys()]);
      drafts = nextDrafts;
      affectedIds.forEach(id => {
        const existedBefore = previousDrafts.has(id);
        const existsNow = nextDrafts.has(id);
        if (existedBefore !== existsNow
            || previousDrafts.get(id) !== nextDrafts.get(id)) notify(id);
      });

      const nextLengths = new Map(
        records.map(record => [record.id, initialLengthDraft(record)] as const),
      );
      const previousLengths = lengthDrafts;
      const affectedLengthIds = new Set([...previousLengths.keys(), ...nextLengths.keys()]);
      lengthDrafts = nextLengths;
      affectedLengthIds.forEach(id => {
        const existedBefore = previousLengths.has(id);
        const existsNow = nextLengths.has(id);
        if (existedBefore !== existsNow
            || previousLengths.get(id) !== nextLengths.get(id)) notifyLength(id);
      });
    },
    clear() {
      const affectedIds = [...drafts.keys()];
      drafts = new Map();
      affectedIds.forEach(notify);

      const affectedLengthIds = [...lengthDrafts.keys()];
      lengthDrafts = new Map();
      affectedLengthIds.forEach(notifyLength);
    },
  };
}
