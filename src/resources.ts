import { isObject, type Core } from './core.js';
import { APIError, KantestiError } from './errors.js';
import type { FileInputs } from './files.js';
import type { Language } from './languages.js';
import type {
  AnalyzeOptions,
  BloodTestReport,
  Job,
  JsonObject,
  OutputFormat,
  ParameterInput,
  Quota,
  Report,
  ReportType,
  RequestOptions,
  WaitOptions,
} from './types.js';

const REPORT_PATHS: Record<ReportType, string> = {
  full: '/api/v12/18-09-2026',
  short: '/api/v12/short',
  health: '/api/v12/health-score',
};

const OPTION_NAMES = ['signal', 'timeout', 'zeroRetention'];

/** The given fields without those that are null or undefined. */
function compact(body: object): JsonObject {
  const misplaced = OPTION_NAMES.find((name) => name in body);
  if (misplaced) {
    throw new KantestiError(`${misplaced} is an option: pass it in the second argument.`);
  }
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value != null));
}

class Resource {
  /** @internal */
  protected readonly _core: Core;

  /** @internal */
  constructor(core: Core) {
    this._core = core;
  }

  /** @internal */
  protected _post(path: string, body: object, options?: AnalyzeOptions): Promise<any> {
    return this._core.analyze({ method: 'POST', path, json: body }, options);
  }
}

export interface BloodTestParams {
  /** A PDF or image. Pass an array to send several pages of one report as images. */
  file: FileInputs;
  /** Language of the report, for example `de`. Defaults to `en`. */
  language?: Language | undefined;
  /** `full` (default), `short` or `health` (with a health score). */
  report?: ReportType | undefined;
  /** Password of an encrypted PDF. */
  pdf_password?: string | undefined;
}

interface StructuredParams {
  /** Language of the report, for example `de`. */
  language?: Language | undefined;
  /** `full` (default), `short` or `health` (with a health score). */
  report?: ReportType | undefined;
  /** `fhir` adds the result as a FHIR R4 Bundle in `data.fhir`. Defaults to `json`. */
  output?: OutputFormat | undefined;
}

export interface HL7Params extends StructuredParams {
  /** The HL7 v2 message. */
  message: string;
}

export interface FHIRParams extends StructuredParams {
  /** A FHIR R4 Bundle, DiagnosticReport or Observation. */
  resource: object;
}

export interface CSVParams extends StructuredParams {
  /** The text of the CSV file. */
  message: string;
}

function upload(body: BloodTestParams) {
  const { file, language = 'en', report, pdf_password } = compact(body);
  const type: ReportType = report ?? 'full';
  if (!Object.hasOwn(REPORT_PATHS, type)) {
    throw new KantestiError(`report must be one of ${Object.keys(REPORT_PATHS).join(', ')}.`);
  }
  const fields = compact({ language, pdf_password });
  return { method: 'POST', path: REPORT_PATHS[type], files: file ?? [], fields } as const;
}

export class BloodTests extends Resource {
  /** Analyze a laboratory report and wait for the result. */
  analyze(
    body: BloodTestParams & { report?: 'full' | undefined },
    options?: AnalyzeOptions,
  ): Promise<BloodTestReport>;
  analyze(body: BloodTestParams, options?: AnalyzeOptions): Promise<Report>;
  async analyze(body: BloodTestParams, options?: AnalyzeOptions): Promise<any> {
    return this._core.analyze(upload(body), options);
  }

  /** Analyze an HL7 v2 result message. */
  async analyzeHL7(body: HL7Params, options?: AnalyzeOptions): Promise<Report> {
    return this.#structured('hl7', body, options);
  }

  /** Analyze a FHIR R4 Bundle, DiagnosticReport or Observation. */
  async analyzeFHIR(body: FHIRParams, options?: AnalyzeOptions): Promise<Report> {
    return this.#structured('fhir', body, options);
  }

  /** Analyze the text of a CSV result file. */
  async analyzeCSV(body: CSVParams, options?: AnalyzeOptions): Promise<Report> {
    return this.#structured('csv', body, options);
  }

  #structured(source: string, body: StructuredParams, options?: AnalyzeOptions): Promise<Report> {
    const payload = { report: 'full', output: 'json', ...compact(body) };
    return this._post(`/api/v12/${source}`, payload, options);
  }
}

export interface TrendParams {
  /** 3 to 50 blood tests of one patient. */
  blood_tests: readonly object[];
  language?: Language | undefined;
}

export class Trends extends Resource {
  /** Analyze how the values of 3 to 50 blood tests of one patient develop. */
  async analyze(body: TrendParams, options?: AnalyzeOptions): Promise<Report> {
    return this._post(
      '/api/v1/analytics/trends',
      { language: 'en', ...compact(body) },
      options,
    );
  }
}

export interface ComparisonParams {
  /** 2 to 20 blood tests of one patient. */
  blood_tests: readonly object[];
  language?: Language | undefined;
}

export class Comparisons extends Resource {
  /** Compare 2 to 20 blood tests of one patient. */
  async analyze(body: ComparisonParams, options?: AnalyzeOptions): Promise<Report> {
    return this._post(
      '/api/v1/bloodtest/comparison',
      { language: 'en', ...compact(body) },
      options,
    );
  }
}

export interface NutritionParams {
  patient: object;
  blood_test: object;
  language?: Language | undefined;
  health_goals?: readonly string[] | undefined;
  dietary_restrictions?: readonly string[] | undefined;
}

export class Nutrition extends Resource {
  /** Create a nutrition plan from a blood test. */
  async analyze(body: NutritionParams, options?: AnalyzeOptions): Promise<Report> {
    return this._post(
      '/api/v1/nutrition/diet-plan',
      { language: 'en', ...compact(body) },
      options,
    );
  }
}

export interface FamilyHealthParams {
  patient_data: object;
  family_members?: readonly object[] | undefined;
  health_profile?: object | undefined;
  blood_test_data?: readonly object[] | undefined;
  /** This endpoint does not accept `ceb`. */
  language?: Language | undefined;
}

export class FamilyHealth extends Resource {
  /** Assess family health risks. Needs `family_members` or `health_profile`. */
  async analyze(body: FamilyHealthParams, options?: AnalyzeOptions): Promise<Report> {
    if (body.family_members == null && body.health_profile == null) {
      throw new KantestiError('Pass family_members, health_profile or both.');
    }
    return this._post('/api/v1/family-health', { language: 'en', ...compact(body) }, options);
  }
}

export interface BodyMapParams {
  parameters: readonly (ParameterInput | JsonObject)[];
  interpretation?: readonly object[] | undefined;
  ai_assist?: boolean | undefined;
  include_image?: boolean | undefined;
  image_wait?: number | undefined;
}

export class BodyMaps extends Resource {
  /** Map results outside their range onto regions of the body. */
  async analyze(body: BodyMapParams, options?: RequestOptions): Promise<Report> {
    return this._post('/api/v1/body-map', compact(body), { signal: options?.signal });
  }
}

export interface BloodAgeParams {
  parameters: readonly (ParameterInput | JsonObject)[];
  patient?: object | undefined;
  metadata?: object | undefined;
  interpretation?: readonly object[] | undefined;
  /** This endpoint does not accept `ceb`. */
  language?: Language | undefined;
  ai_assist?: boolean | undefined;
  ai_estimate?: boolean | undefined;
  ai_note?: boolean | undefined;
}

export class BloodAge extends Resource {
  /** Calculate the biological blood age. */
  async analyze(body: BloodAgeParams, options?: RequestOptions): Promise<Report> {
    return this._post('/api/v1/blood-age', compact(body), { signal: options?.signal });
  }
}

export interface DnaInterpretParams {
  /** The file of a DNA test. Pass either `file` or `genotype_text`. */
  file?: FileInputs | undefined;
  /** Genotypes as text, for example `rs1801133 CT`. */
  genotype_text?: string | undefined;
  patient?: object | undefined;
  source_label?: string | undefined;
  language?: Language | undefined;
}

export interface DnaBloodReportParams {
  /** The answer of `dna.interpret`. */
  dna_report: object;
  /** One blood test, or an array of them. */
  blood_test: object | readonly object[];
  patient?: object | undefined;
  language?: Language | undefined;
}

export interface DnaSupplementsParams {
  /** The answer of `dna.interpret`. */
  dna_report: object;
  /** Answers to the questions of `dna.questionnaire`. */
  answers: object;
  blood_test?: object | readonly object[] | undefined;
  patient?: object | undefined;
  use_clinic_catalogue?: boolean | undefined;
  language?: Language | undefined;
}

export class Dna extends Resource {
  /** Interpret a DNA test, from a file or from genotypes as text. */
  async interpret(body: DnaInterpretParams, options?: AnalyzeOptions): Promise<Report> {
    const path = '/api/v1/dna-interpretation';
    const { file, ...rest }: JsonObject = { language: 'en', ...compact(body) };
    if ((file === undefined) === (rest['genotype_text'] === undefined)) {
      throw new KantestiError('Pass either file or genotype_text.');
    }
    if (file === undefined) return this._post(path, rest, options);
    const { language, source_label, patient } = rest;
    const fields = compact({ language, source_label, patient: patient && JSON.stringify(patient) });
    return this._core.analyze({ method: 'POST', path, files: file, fields }, options);
  }

  /** Combine a DNA interpretation with a blood test. */
  async bloodReport(body: DnaBloodReportParams, options?: AnalyzeOptions): Promise<Report> {
    return this._post('/api/v1/dna-blood-report', { language: 'en', ...compact(body) }, options);
  }

  /** Suggest supplements from a DNA interpretation and the questionnaire. */
  async supplements(body: DnaSupplementsParams, options?: AnalyzeOptions): Promise<Report> {
    return this._post('/api/v1/dna-supplements', { language: 'en', ...compact(body) }, options);
  }

  /** The questions, and the answers they allow, for `supplements`. */
  async questionnaire(options?: RequestOptions): Promise<Report> {
    return this._core.request(
      { method: 'GET', path: '/api/v1/dna-supplements/questionnaire', idempotent: true },
      options,
    );
  }
}

export class Jobs extends Resource {
  /** The current state of a job. */
  async retrieve(job: string | Job, options?: RequestOptions): Promise<Job> {
    return this._core.retrieve(job, options);
  }

  /** Wait until a job is finished and return its report. */
  async wait(job: string | Job, options?: WaitOptions): Promise<Report> {
    return this._core.wait(job, options);
  }
}

export class Account extends Resource {
  /** The credits that are left on the account. */
  async quota(options?: RequestOptions): Promise<Quota> {
    const body = await this._core.request(
      { method: 'POST', path: '/api/quota/check', json: {}, idempotent: true },
      options,
    );
    if (!isObject(body.data)) throw new APIError('The API sent an answer without data.');
    return body.data as unknown as Quota;
  }
}
