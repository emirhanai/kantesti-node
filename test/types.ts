// Compiled, never run: checks the public types.
import { createReadStream } from 'node:fs';

import DefaultKantesti, {
  fileFromPath,
  Kantesti,
  LANGUAGES,
  type BloodTestReport,
  type Job,
  type Language,
  type LanguageCode,
  type Report,
} from '../src/index.js';

const client: DefaultKantesti = new Kantesti({ apiKey: 'kt_test', fetch: globalThis.fetch });
const code: LanguageCode = 'ceb';
const later: Language = 'xx';
// @ts-expect-error not one of the known codes
const unknown: LanguageCode = 'xx';
const german: 'German' = LANGUAGES.de;

export async function check(): Promise<void> {
  const file = await fileFromPath('report.pdf');
  const full: BloodTestReport = await client.bloodTests.analyze({ file, language: code });
  const name: string | undefined = full.data.parameters[0]?.long_name;
  await client.bodyMaps.analyze({ parameters: full.data.parameters });
  const short: Report = await client.bloodTests.analyze(
    { file: [createReadStream('a.png'), Buffer.from(''), new Blob([])], report: 'short' },
    { timeout: 1_000, zeroRetention: true, signal: new AbortController().signal },
  );
  const job: Job = await client.jobs.retrieve('job-1');
  await client.jobs.wait(job, { timeout: 1 });
  // @ts-expect-error a path is not a file
  await client.bloodTests.analyze({ file: 'report.pdf' });
  // @ts-expect-error options go in the second argument
  await client.trends.analyze({ blood_tests: [], zeroRetention: true });
  // @ts-expect-error ignored by the API, so not offered
  await client.trends.analyze({ blood_tests: [], analysis_type: 'summary' });
  // @ts-expect-error nothing to retain
  await client.bloodAge.analyze({ parameters: [] }, { zeroRetention: true });
}
