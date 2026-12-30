export type CableType = 'Cat 5e' | 'Cat 5e (Vertical Cabling)' | 'LC' | 'MPO';
export type ImportRule = 'cat5e-oob' | 'vertical-cabling' | 'lc' | 'mpo';

export type CableLengthIssueCode =
  | 'LENGTH_MISSING'
  | 'LENGTH_INVALID'
  | 'LENGTH_AMBIGUOUS';

export type CableLengthIssue = {
  code: CableLengthIssueCode;
  message: string;
  location?: string;
  rawValue?: string;
};

export type CableTimeIssueCode =
  | 'TIME_INVALID'
  | 'TIME_AMBIGUOUS';

export type CableTimeIssue = {
  code: CableTimeIssueCode;
  message: string;
  location?: string;
  rawValue?: string;
};

export type CableResultSource = 'simulated' | 'imported';

export type CableImportRow = {
  cableNumber: string;
  cableTypeText: string;
  length: number | null;
  lengthMode?: 'exact';
  lengthIssue?: CableLengthIssue;
  dateTime: string | null;
  rawDateTime?: string | null;
  timeIssue?: CableTimeIssue;
  importedResult?: 'PASS' | 'FAIL';
  importedMargin?: number;
  resultSource?: CableResultSource;
  sourceLabel: string | null;
  bandwidth: string | null;
  source: {
    sheetName: string;
    rowNumber: number;
    expansionIndex: number;
    rule: ImportRule;
  };
};

export type CableRecordTimeSource =
  | 'imported'
  | 'imported-invalid'
  | 'generated';

export type FirstTimeMode = 'random' | 'specified';
export type CableRecordTimeAnchor = 'random-start' | 'specified-start' | 'scheduled';

export type CableRecord = {
  id: string;
  cableLabel: string;
  cableNumber: string;
  limit: string;
  result: 'PASS' | 'FAIL';
  resultSource?: CableResultSource;
  length: number;
  lengthIssue?: CableLengthIssue;
  nextMargin: number;
  dateTime: string;
  rawDateTime?: string;
  timeIssue?: CableTimeIssue;
  timeSource?: CableRecordTimeSource;
  timeAnchor?: CableRecordTimeAnchor;
};

export type ReportDraft = {
  revision: number;
  cableType: CableType;
  site: string;
  records: CableRecord[];
};

export type ApiError = {
  error: { code: string; message: string; field?: string; retryable: boolean };
};
