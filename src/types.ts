export type ReportType = 'full' | 'short' | 'health';
export type OutputFormat = 'json' | 'fhir';

export type JsonObject = Record<string, any>;

/** The answer of an endpoint, decoded from JSON. The documentation lists its fields. */
export type Report = Record<string, any>;

export interface Parameter {
  category?: string | null;
  long_name?: string;
  short_name?: string;
  result?: number | string | null;
  unit?: string | null;
  type?: 'range' | 'binary';
  range_optimal_min?: number | null;
  range_optimal_max?: number | null;
  range_normal_min?: number | null;
  range_normal_max?: number | null;
  range_min?: number | null;
  range_max?: number | null;
  evaluation?: string;
  short_description?: string;
  long_description?: string;
}

export interface ReportMetadata {
  patient_name?: string;
  patient_age?: string;
  patient_dob?: string;
  patient_sex?: string;
  lab_name?: string;
  lab_city?: string;
  lab_country?: string;
  lab_date?: string;
  results_date?: string;
}

export interface BloodTestData {
  metadata: ReportMetadata;
  parameters: Parameter[];
  interpretation: JsonObject[];
}

export interface BloodTestReport {
  status: string;
  api_version: string;
  timestamp: string;
  data: BloodTestData;
  sandbox?: boolean;
}

export interface ParameterInput {
  short_name?: string;
  long_name?: string;
  result?: number | string | null;
  unit?: string | null;
  range_normal_min?: number | null;
  range_normal_max?: number | null;
  evaluation?: string;
  category?: string | null;
}

export interface Quota {
  username: string;
  remaining_quota: number;
  timestamp: string;
}

export interface Job {
  job_id: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  progress?: number;
  stage?: string | null;
  poll_interval_ms?: number;
  result?: any;
  error?: any;
}

export interface RequestOptions {
  /** Cancels the request, or the wait for a job. An analysis that started keeps running. */
  signal?: AbortSignal | undefined;
}

export interface WaitOptions extends RequestOptions {
  /** Milliseconds to wait for the analysis to finish. Overrides the setting of the client. */
  timeout?: number | undefined;
}

export interface AnalyzeOptions extends WaitOptions {
  /** Overrides the setting of the client. */
  zeroRetention?: boolean | undefined;
}
