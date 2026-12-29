import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import * as sdk from '../dist/esm/index.js';

const { Kantesti } = sdk;
const KEY = 'kt_test_secret_0123456789';
const PDF = Buffer.from('%PDF-1.7 test');
const FULL = '/api/v12/18-09-2026';
const REPORT = { status: 'success', data: { parameters: [], interpretation: [] } };
const PENDING = { job_id: 'job-1', status: 'pending', poll_interval_ms: 1 };
const RUNNING = { job_id: 'job-1', status: 'running' };
const finished = (response = REPORT, http_status = 200, status = 'completed') => ({
  job_id: 'job-1',
  status,
  result: { response, http_status },
});

/** Answers per route or for all ('*'), in order; the last one repeats. */
let answers;
let requests;
let base;

class Reply {
  constructor(status, body, headers = {}, how = {}) {
    Object.assign(this, { status, body, headers }, how);
  }
}
const reply = (...args) => new Reply(...args);
const RESET = reply(0, '', {}, { reset: true });
const HANG = reply(0, '', {}, { hang: true });
const CUT = reply(200, '', {}, { cut: true });

const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString('latin1');
  const { method, url: path, headers } = request;
  requests.push({ method, path, headers, body });
  const list = answers[`${method} ${path}`] ?? answers['*'];
  const next = list.length > 1 ? list.shift() : list[0];
  const answer = next instanceof Reply ? next : reply(200, next);
  if (answer.reset) return request.socket.destroy();
  if (answer.hang) return;
  if (answer.after) await new Promise((resolve) => setTimeout(resolve, answer.after));
  response.writeHead(answer.status, answer.headers);
  if (answer.cut) {
    response.write('{"status":');
    setTimeout(() => request.socket.destroy(), 20);
    return;
  }
  response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
});

const listen = (target, port = 0) =>
  new Promise((resolve) => target.listen(port, '127.0.0.1', () => resolve(target.address().port)));
const freePort = async () => {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
};
const client = (options = {}) => new Kantesti({ apiKey: KEY, baseURL: base, ...options });
const paths = () => requests.map(({ method, path }) => `${method} ${path}`);
const starts = () => paths().filter((path) => path.startsWith('POST')).length;

/** The transport of Node.js and a custom fetch must behave the same. */
const TRANSPORTS = [
  ['node:http', {}],
  ['fetch', { fetch: (url, init) => globalThis.fetch(url, init) }],
];

before(async () => {
  base = `http://127.0.0.1:${await listen(server)}`;
});
after(() => {
  server.closeAllConnections?.();
  server.close();
});
beforeEach(() => {
  requests = [];
  answers = { '*': [REPORT] };
});
afterEach(() => {
  delete process.env.KANTESTI_API_KEY;
});

test('an analysis is sent once', async () => {
  const report = await client().bloodTests.analyze({ file: PDF, language: 'de', report: 'full' });
  assert.deepEqual(report, REPORT);
  assert.deepEqual(paths(), [`POST ${FULL}/analyze`]);
  const { headers, body } = requests[0];
  assert.equal(headers.authorization, `Bearer ${KEY}`);
  assert.equal(headers['x-async'], '1');
  assert.equal(headers['x-zero-retention'], undefined);
  assert.equal(Number(headers['content-length']), body.length);
  assert.match(headers['user-agent'], /^kantesti-node\/1\.0\.0 \(node \d/);
  assert.match(body, /name="language"\r\n\r\nde\r\n/);
  assert.match(body, /name="file"; filename="document.pdf"\r\nContent-Type: application\/pdf/);
  assert.doesNotMatch(body, /pdf_password/);
});

for (const [label, answer] of [
  ['202', reply(202, PENDING)],
  ['504 with a job', reply(504, { error: { message: 'Still running' }, job_id: 'job-1' })],
]) {
  test(`the result of a running analysis is read: ${label}`, async () => {
    answers = {
      [`POST ${FULL}/analyze`]: [answer],
      'GET /api/jobs/job-1': [finished()],
    };
    assert.deepEqual(await client().bloodTests.analyze({ file: PDF }), REPORT);
    assert.deepEqual(paths(), [`POST ${FULL}/analyze`, 'GET /api/jobs/job-1']);
  });
}

test('polling goes on until the job is finished', async () => {
  answers = {
    '*': [reply(202, PENDING)],
    'GET /api/jobs/job-1': [RUNNING, RUNNING, finished()],
  };
  assert.deepEqual(await client().trends.analyze({ blood_tests: [{}, {}] }), REPORT);
  assert.deepEqual([requests.length, starts()], [4, 1]);
});

test('504 without a usable job ID is an error', async () => {
  for (const body of ['<h1>Timeout</h1>', { error: 'x' }, { job_id: '../x' }, { job_id: 5 }]) {
    requests = [];
    answers = { '*': [reply(504, body)] };
    await assert.rejects(client().bloodTests.analyze({ file: PDF }), sdk.InternalServerError);
    assert.equal(requests.length, 1);
  }
});

test('an answer may take longer than the limit of the built-in fetch', async (t) => {
  await (await fetch(base)).text();
  const symbol = Symbol.for('undici.globalDispatcher.1');
  const original = globalThis[symbol];
  if (!original) return t.skip('no global dispatcher');
  const shortened = new original.constructor({ headersTimeout: 500 });
  globalThis[symbol] = shortened;
  requests = [];
  answers = { '*': [reply(200, REPORT, {}, { after: 3_000 })] };
  try {
    const [own, builtIn] = await Promise.allSettled([
      client().bloodTests.analyze({ file: PDF }),
      client({ fetch: globalThis.fetch }).bloodTests.analyze({ file: PDF }),
    ]);
    assert.deepEqual(own.value, REPORT);
    assert(builtIn.reason instanceof sdk.APITimeoutError);
    assert.equal(builtIn.reason.cause.cause.code, 'UND_ERR_HEADERS_TIMEOUT');
    assert.equal(requests.length, 2);
  } finally {
    globalThis[symbol] = original;
    await shortened.close();
  }
});

for (const [label, options] of TRANSPORTS) {
  test(`timeout without a known job (${label})`, async () => {
    answers = { '*': [HANG] };
    const start = performance.now();
    const analysis = client(options).bloodTests.analyze({ file: PDF }, { timeout: 200 });
    await assert.rejects(analysis, { constructor: sdk.APITimeoutError });
    assert(performance.now() - start < 1_000);
    assert.equal(requests.length, 1);
  });
}

test('timeout with a known job covers the whole analysis', async () => {
  answers = {
    [`POST ${FULL}/analyze`]: [reply(202, PENDING, {}, { after: 300 })],
    'GET /api/jobs/job-1': [RUNNING],
  };
  const start = performance.now();
  await assert.rejects(client({ timeout: 500 }).bloodTests.analyze({ file: PDF }), (error) => {
    assert(error instanceof sdk.JobTimeoutError);
    assert(error instanceof sdk.APITimeoutError);
    assert.equal(error.jobId, 'job-1');
    assert.match(error.message, /500 ms/);
    return true;
  });
  assert(performance.now() - start < 900);
  assert.equal(starts(), 1);
});

test('timeout values', async () => {
  for (const timeout of [0, -1, NaN, Infinity, '5']) {
    assert.throws(() => client({ timeout }), /timeout must/);
    await assert.rejects(client().jobs.wait('job-1', { timeout }), /timeout must/);
    await assert.rejects(client().bloodTests.analyze({ file: PDF }, { timeout }), /timeout must/);
  }
  assert.equal(requests.length, 0);
  await client().bloodTests.analyze({ file: PDF }, { timeout: 2 ** 40 });
});

test('report types and sandbox', async () => {
  for (const [report, path] of [
    ['full', FULL],
    ['short', '/api/v12/short'],
    ['health', '/api/v12/health-score'],
  ]) {
    requests = [];
    const body = { file: PDF, report, pdf_password: 'pw' };
    await client().bloodTests.analyze(body);
    await client({ sandbox: true, zeroRetention: true }).bloodTests.analyze(body);
    assert.deepEqual(paths(), [`POST ${path}/analyze`, `POST ${path}/sandbox`]);
    assert.match(requests[0].body, /name="pdf_password"\r\n\r\npw\r\n/);
    assert.match(requests[0].body, /name="language"\r\n\r\nen\r\n/);
    assert.equal(requests[1].headers['x-async'], undefined);
    assert.equal(requests[1].headers['x-zero-retention'], undefined);
  }
  for (const report of ['long', 'toString']) {
    await assert.rejects(client().bloodTests.analyze({ file: PDF, report }), /report must be/);
  }
});

const TESTS = [{ lab_date: '2026-01-01' }, { lab_date: '2026-06-01' }];
const JSON_CASES = [
  [
    (c) => c.bloodTests.analyzeHL7({ message: 'MSH|', output: 'fhir' }),
    '/api/v12/hl7',
    { message: 'MSH|', report: 'full', output: 'fhir' },
  ],
  [
    (c) => c.bloodTests.analyzeFHIR({ resource: { resourceType: 'Bundle' }, language: 'fr' }),
    '/api/v12/fhir',
    { resource: { resourceType: 'Bundle' }, language: 'fr', report: 'full', output: 'json' },
  ],
  [
    (c) => c.bloodTests.analyzeCSV({ message: 'a,ü', report: 'short' }),
    '/api/v12/csv',
    { message: 'a,ü', report: 'short', output: 'json' },
  ],
  [
    (c) => c.trends.analyze({ blood_tests: TESTS }),
    '/api/v1/analytics/trends',
    { blood_tests: TESTS, language: 'en' },
  ],
  [
    (c) => c.comparisons.analyze({ blood_tests: TESTS, language: undefined }),
    '/api/v1/bloodtest/comparison',
    { blood_tests: TESTS, language: 'en' },
  ],
  [
    (c) => c.nutrition.analyze({ patient: { age: 40 }, blood_test: {}, health_goals: ['x'] }),
    '/api/v1/nutrition/diet-plan',
    { patient: { age: 40 }, blood_test: {}, health_goals: ['x'], language: 'en' },
  ],
  [
    (c) => c.familyHealth.analyze({ patient_data: { age: 4 }, family_members: [] }),
    '/api/v1/family-health',
    { patient_data: { age: 4 }, family_members: [], language: 'en' },
  ],
  [
    (c) => c.bodyMaps.analyze({ parameters: [{ short_name: 'ALT', result: 90 }], image_wait: 0 }),
    '/api/v1/body-map',
    { parameters: [{ short_name: 'ALT', result: 90 }], image_wait: 0 },
  ],
  [
    (c) => c.bloodAge.analyze({ parameters: [], patient: { age: 40 }, ai_note: false }),
    '/api/v1/blood-age',
    { parameters: [], patient: { age: 40 }, ai_note: false },
  ],
  [
    (c) => c.dna.interpret({ genotype_text: 'rs1 AA', language: 'tr' }),
    '/api/v1/dna-interpretation',
    { genotype_text: 'rs1 AA', language: 'tr' },
  ],
  [
    (c) => c.dna.bloodReport({ dna_report: { a: 1 }, blood_test: [{}] }),
    '/api/v1/dna-blood-report',
    { dna_report: { a: 1 }, blood_test: [{}], language: 'en' },
  ],
  [
    (c) => c.dna.supplements({ dna_report: {}, answers: { diet_type: 'vegan' } }),
    '/api/v1/dna-supplements',
    { dna_report: {}, answers: { diet_type: 'vegan' }, language: 'en' },
  ],
];

for (const [call, path, body] of JSON_CASES) {
  test(`POST ${path}`, async () => {
    assert.deepEqual(await call(client()), REPORT);
    await call(client({ sandbox: true }));
    const suffix = path.endsWith('family-health') ? '/sandbox/analyze' : '/sandbox';
    assert.deepEqual(paths(), [`POST ${path}/analyze`, `POST ${path}${suffix}`]);
    assert.deepEqual(JSON.parse(Buffer.from(requests[0].body, 'latin1').toString()), body);
    assert.equal(requests[0].headers['content-type'], 'application/json');
    assert.equal(requests[0].headers['x-async'], '1');
  });
}

test('DNA file and questionnaire', async () => {
  const { dna } = client();
  const file = { name: 'genome.txt', content: Buffer.from('rs1\tAA') };
  await dna.interpret({ file, patient: { age: 41 } });
  assert.match(requests[0].body, /name="patient"\r\n\r\n\{"age":41\}\r\n/);
  assert.match(requests[0].body, /filename="genome.txt"\r\nContent-Type: text\/plain/);
  await assert.rejects(dna.interpret({}), /either file or genotype_text/);
  await assert.rejects(dna.interpret({ file, genotype_text: 'x' }), /either file/);
  await dna.questionnaire();
  assert.deepEqual(paths().slice(1), ['GET /api/v1/dna-supplements/questionnaire']);
});

test('family health needs input', async () => {
  await assert.rejects(client().familyHealth.analyze({ patient_data: {} }), /family_members/);
  assert.equal(requests.length, 0);
});

test('zero retention', async () => {
  const sent = async (options, call) => {
    await client(options).trends.analyze({ blood_tests: TESTS }, call);
    return requests.at(-1).headers['x-zero-retention'];
  };
  assert.equal(await sent({}, { zeroRetention: true }), '1');
  assert.equal(await sent({ zeroRetention: true }), '1');
  assert.equal(await sent({ zeroRetention: true }, { zeroRetention: false }), undefined);
  for (const resource of ['bodyMaps', 'bloodAge']) {
    await client({ zeroRetention: true })[resource].analyze({ parameters: [] });
    assert.equal(requests.at(-1).headers['x-zero-retention'], '1');
  }
  for (const call of [
    () => client().trends.analyze({ blood_tests: TESTS, zeroRetention: true }),
    () => client().bloodTests.analyze({ file: PDF, zeroRetention: true }),
  ]) {
    await assert.rejects(call(), /second argument/);
  }
  assert.equal(requests.length, 5);
});

test('jobs', async () => {
  answers = { 'GET /api/jobs/job-1': [finished()] };
  const { jobs } = client();
  assert.deepEqual(await jobs.wait('job-1'), REPORT);
  assert.deepEqual(await jobs.wait(PENDING), REPORT);
  assert.deepEqual(await jobs.retrieve('job-1'), finished());
  assert.equal(requests.length, 3);
});

test('waiting survives outages', async () => {
  answers = {
    '*': [reply(202, PENDING)],
    'GET /api/jobs/job-1': [RESET, reply(500, {}), reply(502, ''), reply(429, {}), finished()],
  };
  const { bloodTests } = client({ maxRetries: 0 });
  assert.deepEqual(await bloodTests.analyze({ file: PDF }), REPORT);
  assert.deepEqual([requests.length, starts()], [6, 1]);
});

test('an outage lasts until the deadline', async () => {
  const quota = { error: { code: 'QUOTA_1102', message: 'x' } };
  for (const answer of [RESET, HANG, reply(503, {}), reply(429, quota), RUNNING]) {
    answers = { '*': [reply(202, PENDING)], 'GET /api/jobs/job-1': [answer] };
    const start = performance.now();
    await assert.rejects(client({ timeout: 1_300 }).trends.analyze({ blood_tests: TESTS }), {
      constructor: sdk.JobTimeoutError,
      jobId: 'job-1',
    });
    const elapsed = performance.now() - start;
    assert(elapsed > 1_200 && elapsed < 1_700, String(elapsed));
  }
});

test('other errors while waiting carry the job ID', async () => {
  answers = { '*': [reply(202, PENDING)], 'GET /api/jobs/job-1': [reply(404, {})] };
  const { bloodTests, jobs } = client();
  const lost = { constructor: sdk.NotFoundError, jobId: 'job-1' };
  await assert.rejects(bloodTests.analyze({ file: PDF }), lost);
  await assert.rejects(jobs.wait('job-1'), lost);
  assert.equal(requests.length, 3);
  answers['GET /api/jobs/job-1'] = [RUNNING];
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(bloodTests.analyze({ file: PDF }, { signal: controller.signal }), {
    constructor: sdk.APIUserAbortError,
    jobId: 'job-1',
  });
});

test('the stored error of a failed job is thrown at once', async () => {
  for (const [status, kind] of [
    [503, sdk.InternalServerError],
    [429, sdk.RateLimitError],
  ]) {
    requests = [];
    answers = {
      '*': [reply(202, PENDING)],
      'GET /api/jobs/job-1': [finished({ error: { message: 'x' } }, status, 'failed')],
    };
    await assert.rejects(client().bloodTests.analyze({ file: PDF }), {
      constructor: kind,
      jobId: 'job-1',
    });
    assert.equal(requests.length, 2);
  }
});

test('a pending answer needs a job ID', async () => {
  for (const job_id of [undefined, null, '', 5, '../x', {}]) {
    requests = [];
    answers = { '*': [reply(202, { status: 'pending', job_id })] };
    await assert.rejects(client().bloodTests.analyze({ file: PDF }), /no valid job ID/);
    assert.equal(requests.length, 1);
  }
});

test('any poll interval gives a sane one', async () => {
  for (const interval of ['1e999', '-1e999', '-5', '0', '"x"', '{}', '[]', 'null', '1e300']) {
    requests = [];
    answers = {
      '*': [reply(202, `{"job_id":"job-1","status":"pending","poll_interval_ms":${interval}}`)],
      'GET /api/jobs/job-1': [RUNNING],
    };
    const analysis = client({ timeout: 300 }).trends.analyze({ blood_tests: TESTS });
    await assert.rejects(analysis, sdk.JobTimeoutError);
    assert.equal(requests.length, 2);
  }
});

test('error text is printable', async () => {
  const message = 'a\x1b[31m\r\nb\x00\x9b';
  const error = { code: 'X\n1', message };
  answers = {
    '*': [reply(400, { error }), reply(400, { error: { code: { a: 1 }, message } })],
    'GET /api/jobs/job-1': [{ job_id: 'job-1', status: 'failed', error: message }],
  };
  const { bloodTests, jobs } = client();
  await assert.rejects(bloodTests.analyze({ file: PDF }), {
    message: '400 X 1: a [31m  b  ',
    code: 'X 1',
  });
  await assert.rejects(bloodTests.analyze({ file: PDF }), {
    message: '400: a [31m  b  ',
    code: undefined,
  });
  await assert.rejects(jobs.wait('job-1'), { message: 'a [31m  b  ' });
});

test('a file name cannot add headers', async () => {
  for (const extra of ['"', '\r\n', '\n', '\r']) {
    const name = `a${extra}X-Evil: 1${extra}${extra}b.pdf`;
    requests = [];
    const file = new File([PDF], name, { type: 'text/html' });
    await client().bloodTests.analyze({ file: [{ name, content: PDF }, file] });
    const { body } = requests[0];
    const parts = body.split('%PDF')[0].split('\r\n');
    assert.equal(parts.filter((line) => /^X-Evil/.test(line)).length, 0);
    assert.doesNotMatch(body, /(^|[\r\n])X-Evil/);
    assert.equal(body.match(/; filename="[^"\r\n]*"\r\nContent-Type: application\/pdf\r\n/g).length, 2);
  }
  const fields = { language: 'en"\r\nX: 1', pdf_password: 'p' };
  await client().bloodTests.analyze({ file: PDF, ...fields });
  assert.equal(requests[1].body.match(/Content-Disposition/g).length, 3);
});

test('failed jobs', async () => {
  const job = { job_id: 'job-1', status: 'failed', result: null, error: 'No' };
  const bad = { error: { code: 'FILE_2001', message: 'Bad file' } };
  answers = {
    '*': [reply(202, PENDING)],
    'GET /api/jobs/job-1': [job, finished(bad, 400, 'failed')],
  };
  await assert.rejects(client().bloodTests.analyze({ file: PDF }), (error) => {
    assert(error instanceof sdk.JobFailedError);
    assert.equal(error.message, 'No');
    assert.equal(error.jobId, 'job-1');
    assert.equal(error.status, 500);
    assert.deepEqual(error.body, job);
    return true;
  });
  await assert.rejects(client().bloodTests.analyze({ file: PDF }), {
    constructor: sdk.BadRequestError,
    code: 'FILE_2001',
  });
});

test('a job ID cannot change the path', async () => {
  for (const id of ['', '../quota/check', 'a/b', 'a?b', 'a\n', 'x'.repeat(201), undefined]) {
    await assert.rejects(client().jobs.retrieve({ job_id: id }), /Not a job ID/);
    await assert.rejects(client().jobs.wait({ job_id: id }), /Not a job ID/);
  }
  assert.equal(requests.length, 0);
});

for (const [status, code, name] of [
  [400, 'VAL_1', 'BadRequestError'],
  [413, 'VAL_1', 'BadRequestError'],
  [401, 'AUTH_1005', 'AuthenticationError'],
  [403, 'AUTH_1006', 'PermissionDeniedError'],
  [403, 'QUOTA_1101', 'InsufficientCreditsError'],
  [429, 'QUOTA_1102', 'InsufficientCreditsError'],
  [404, undefined, 'NotFoundError'],
  [429, 'RATE_1201', 'RateLimitError'],
  [500, 'PROC_3007', 'InternalServerError'],
]) {
  test(`${status} ${code} is ${name}`, async () => {
    answers = { '*': [reply(status, { error: { code, message: 'Nope', details: 'Why' } })] };
    await assert.rejects(client().bloodTests.analyze({ file: PDF }), (error) => {
      assert.equal(error.constructor, sdk[name]);
      assert.equal(error.name, name);
      assert(error instanceof sdk.APIStatusError && error instanceof sdk.KantestiError);
      assert.deepEqual([error.status, error.code, error.details], [status, code, 'Why']);
      assert.match(error.message, /Nope/);
      assert(!(inspect(error, { depth: null, showHidden: true }) + error.stack).includes(KEY));
      return true;
    });
    assert.equal(requests.length, 1);
  });
}

test('a good answer must be a JSON object', async () => {
  for (const body of ['null', '5', '"text"', '[]', 'true', '\x1f\x8b\x00broken', '']) {
    answers = {
      '*': [reply(200, body)],
      'POST /api/v1/analytics/trends/analyze': [reply(202, PENDING)],
    };
    const { account, bloodTests, jobs, trends } = client();
    const kind = { constructor: sdk.APIError };
    await assert.rejects(bloodTests.analyze({ file: PDF }), kind);
    await assert.rejects(account.quota(), kind);
    await assert.rejects(jobs.retrieve('job-1'), kind);
    await assert.rejects(trends.analyze({ blood_tests: TESTS }), { ...kind, jobId: 'job-1' });
  }
  answers = { '*': [{ status: 'completed', job_id: 'job-1', result: null }] };
  await assert.rejects(client().jobs.wait('job-1'), { constructor: sdk.APIError, jobId: 'job-1' });
  await assert.rejects(client().account.quota(), sdk.APIError);
});

test('a corrupt compressed answer', async () => {
  answers = { '*': [reply(200, 'not gzip', { 'Content-Encoding': 'gzip' })] };
  for (const [, options] of TRANSPORTS) {
    requests = [];
    await assert.rejects(client(options).bloodTests.analyze({ file: PDF }), sdk.APIError);
    assert.equal(requests.length, 1);
  }
});

test('error answers of any shape', async () => {
  for (const body of ['null', '[]', '5', { error: 5 }, { error: { message: { a: 1 } } }]) {
    answers = { '*': [reply(400, body)] };
    await assert.rejects(client().bloodTests.analyze({ file: PDF }), sdk.BadRequestError);
  }
});

test('answers that are not JSON', async () => {
  answers = { '*': [reply(502, '<h1>Bad gateway</h1>'), reply(200, '<h1>Hello</h1>')] };
  const { bloodTests } = client();
  await assert.rejects(bloodTests.analyze({ file: PDF }), sdk.InternalServerError);
  await assert.rejects(bloodTests.analyze({ file: PDF }), /not a JSON object/);
  assert.equal(requests.length, 2);
});

for (const [label, options] of TRANSPORTS) {
  test(`redirects are not followed (${label})`, async () => {
    let reached = 0;
    const other = createServer((_, response) => {
      reached++;
      response.end('{}');
    });
    const Location = `http://127.0.0.1:${await listen(other)}/`;
    try {
      for (const status of [301, 302, 307, 308]) {
        answers = { '*': [reply(status, '', { Location })] };
        await assert.rejects(client(options).bloodTests.analyze({ file: PDF }), { status });
        await assert.rejects(client(options).account.quota(), { status });
      }
    } finally {
      other.close();
    }
    assert.equal(reached, 0);
    assert.equal(requests.length, 8);
  });

  for (const [name, answer] of [
    ['500', reply(500, {})],
    ['503 with Retry-After', reply(503, {}, { 'Retry-After': '0' })],
    ['429 without Retry-After', reply(429, {})],
    ['a reset connection', RESET],
    ['an answer that is cut off', CUT],
  ]) {
    test(`an analysis is never sent twice: ${name} (${label})`, async () => {
      answers = { '*': [answer] };
      const { bloodTests, trends } = client(options);
      await assert.rejects(bloodTests.analyze({ file: PDF }), sdk.APIError);
      await assert.rejects(trends.analyze({ blood_tests: TESTS }), sdk.APIError);
      assert.equal(requests.length, 2);
    });
  }

  test(`a refused connection (${label})`, async () => {
    const baseURL = `http://127.0.0.1:${await freePort()}`;
    const { bloodTests } = client({ ...options, baseURL, maxRetries: 1 });
    await assert.rejects(bloodTests.analyze({ file: PDF }), (error) => {
      assert.equal(error.constructor, sdk.APIConnectionError);
      assert.equal(error.cause.cause.code, 'ECONNREFUSED');
      assert(!inspect(error, { depth: null, showHidden: true }).includes(KEY));
      return true;
    });
  });
}

const failingFetch = (code, failures = Infinity) => {
  const fetch = async (url, init) => {
    if (fetch.calls++ >= failures) return globalThis.fetch(url, init);
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code }) });
  };
  fetch.calls = 0;
  return fetch;
};

test('an analysis is never sent twice: network error codes', async () => {
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', '']) {
    const fetch = failingFetch(code);
    const kind = code.includes('TIME') ? sdk.APITimeoutError : sdk.APIConnectionError;
    const { bloodTests } = client({ fetch });
    await assert.rejects(bloodTests.analyze({ file: PDF }), { constructor: kind });
    assert.equal(fetch.calls, 1);
  }
});

test('an analysis is repeated when no connection was made', async () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']) {
    requests = [];
    const fetch = failingFetch(code, 1);
    assert.deepEqual(await client({ fetch }).bloodTests.analyze({ file: PDF }), REPORT);
    assert.equal(fetch.calls, 2);
    assert.equal(requests.length, 1);
    assert.match(requests[0].body, /%PDF-1.7 test/);
  }
  const never = failingFetch('ECONNREFUSED');
  await assert.rejects(client({ fetch: never, maxRetries: 0 }).bloodTests.analyze({ file: PDF }));
  assert.equal(never.calls, 1);
});

test('an analysis is sent as soon as the API is reachable', async () => {
  const port = await freePort();
  let received = 0;
  const late = createServer((_, response) => {
    received++;
    response.end(JSON.stringify(REPORT));
  });
  setTimeout(() => late.listen(port, '127.0.0.1'), 200);
  try {
    const { bloodTests } = client({ baseURL: `http://127.0.0.1:${port}` });
    assert.deepEqual(await bloodTests.analyze({ file: PDF }), REPORT);
    assert.equal(received, 1);
  } finally {
    late.closeAllConnections?.();
    late.close();
  }
});

test('429 with Retry-After', async () => {
  answers = { '*': [reply(429, {}, { 'Retry-After': '1' }), REPORT] };
  const start = performance.now();
  assert.deepEqual(await client().bloodTests.analyze({ file: PDF }), REPORT);
  assert(performance.now() - start >= 990);
  assert.equal(requests.length, 2);
  assert.match(requests[1].body, /%PDF-1.7 test/);

  for (const [seconds, options, count] of [
    ['0', {}, 3],
    ['3600', {}, 1],
    ['5', { timeout: 1_000 }, 1],
  ]) {
    requests = [];
    answers = { '*': [reply(429, {}, { 'Retry-After': seconds })] };
    const retryAfter = seconds * 1000;
    await assert.rejects(client(options).bloodTests.analyze({ file: PDF }), { retryAfter });
    assert.equal(requests.length, count);
  }
});

test('polling and the quota check survive short failures', async () => {
  const data = { username: 'clinic', remaining_quota: 5, timestamp: '2026-12-30T00:00:00Z' };
  answers = {
    [`POST ${FULL}/analyze`]: [reply(202, PENDING)],
    'GET /api/jobs/job-1': [RESET, reply(503, {}), finished()],
    'POST /api/quota/check': [reply(502, ''), reply(429, {}), { data }],
  };
  assert.deepEqual(await client().bloodTests.analyze({ file: PDF }), REPORT);
  assert.equal(requests.length, 4);
  assert.deepEqual(await client().account.quota(), data);
  assert.equal(requests.length, 7);
  assert.equal(requests[6].body, '{}');

  requests = [];
  answers = { '*': [reply(500, {})] };
  await assert.rejects(client({ maxRetries: 1 }).jobs.retrieve('job-1'), sdk.InternalServerError);
  assert.equal(requests.length, 2);
});

for (const [label, options] of TRANSPORTS) {
  test(`signal (${label})`, async () => {
    const abortAfter = (ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return { signal: controller.signal };
    };
    const { bloodTests, jobs } = client(options);
    const aborted = { signal: AbortSignal.abort() };
    await assert.rejects(bloodTests.analyze({ file: PDF }, aborted), sdk.APIUserAbortError);
    assert.equal(requests.length, 0);

    answers = { '*': [HANG] };
    await assert.rejects(bloodTests.analyze({ file: PDF }, abortAfter(50)), sdk.APIUserAbortError);
    assert.equal(requests.length, 1);

    answers = { '*': [RUNNING] };
    const start = performance.now();
    await assert.rejects(jobs.wait('job-1', abortAfter(100)), sdk.APIUserAbortError);
    assert(performance.now() - start < 1_000);
  });
}

test('file inputs', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'kantesti-'));
  const path = join(folder, 'seite 1.png');
  await writeFile(path, '\x89PNG1', 'latin1');
  const { bloodTests } = client();
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 1]);
  async function* chunks() {
    yield PDF.subarray(0, 5);
    yield PDF.subarray(5);
  }
  try {
    await bloodTests.analyze({
      file: [
        await sdk.fileFromPath(path),
        await sdk.fileFromPath(pathToFileURL(path)),
        createReadStream(path),
        jpg,
        jpg.buffer,
        new Blob(['RIFF1234WEBP']),
        new Blob(['x'], { type: 'image/avif' }),
        new File(['x'], 'scan.PDF'),
        { name: 'C:\\labs\\b.jpg', content: Buffer.from('x') },
        chunks(),
        new Response('x', { headers: { 'Content-Type': 'image/png' } }),
        { name: 'scan', content: PDF },
        { name: 'scan', content: Buffer.from('PK\x03\x04') },
        Buffer.from('rs1\tAA'),
        new Blob(['a;b'], { type: 'text/csv;charset=utf-8' }),
      ],
    });
    const { body } = requests[0];
    const files = [...body.matchAll(/name="file"; filename="(.*?)"\r\nContent-Type: (.*?)\r\n/g)];
    assert.deepEqual(
      files.map(([, name, type]) => `${name} ${type}`),
      [
        'seite 1.png image/png',
        'seite 1.png image/png',
        'seite 1.png image/png',
        'image.jpg image/jpeg',
        'image.jpg image/jpeg',
        'image.webp image/webp',
        'upload.txt text/plain',
        'scan.PDF application/pdf',
        'b.jpg image/jpeg',
        'document.pdf application/pdf',
        'upload.png image/png',
        'document.pdf application/pdf',
        'upload.zip application/zip',
        'upload.txt text/plain',
        'upload.csv text/csv',
      ],
    );
    assert.match(body, /%PDF-1.7 test/);
    assert(body.includes('\r\n\xff\xd8\xff\x01\r\n'));

    for (const [file, message] of [
      [Buffer.alloc(0), /empty/],
      [[], /At least one/],
      [undefined, /At least one/],
      [createReadStream(path, 'latin1'), /encoding/],
      [new Response('gone', { status: 404 }), /HTTP 404/],
    ]) {
      await assert.rejects(bloodTests.analyze({ file }), message);
    }
    for (const file of [path, [path], { name: 'a.pdf', content: path }]) {
      const error = { constructor: TypeError, message: /fileFromPath/ };
      await assert.rejects(bloodTests.analyze({ file }), error);
    }
    await assert.rejects(sdk.fileFromPath(join(folder, 'no.pdf')), { code: 'ENOENT' });
    assert.equal(requests.length, 1);
  } finally {
    await rm(folder, { recursive: true });
  }
});

test('settings', () => {
  assert.throws(() => new Kantesti(), /No API key/);
  assert.throws(() => new Kantesti({ apiKey: '' }), /No API key/);
  for (const apiKey of ['sk-123', 'kt_live_a\r\nX-Evil: 1', 'kt_live_ü']) {
    assert.throws(
      () => new Kantesti({ apiKey }),
      (error) => /not valid/.test(error.message) && !error.message.includes(apiKey),
    );
  }
  for (const baseURL of ['http://api.kantesti.net', 'ftp://localhost', 'http://localhost.evil.com']) {
    assert.throws(() => client({ baseURL }), /https/);
  }
  for (const login of ['user:pw@', 'user@', ':pw@']) {
    const baseURL = `https://${login}api.kantesti.net`;
    assert.throws(() => client({ baseURL }), /must not contain a login/);
  }
  assert.throws(() => client({ baseURL: 'nonsense' }), /valid URL/);
  assert.throws(() => client({ maxRetries: -1 }), /maxRetries/);
  assert.throws(() => client({ timeout: NaN }), /timeout/);
  assert.equal(client({ baseURL: 'http://localhost:8080/x/' }).baseURL, 'http://localhost:8080/x');
  assert.equal(client({ baseURL: 'http://[::1]:8080' }).baseURL, 'http://[::1]:8080');
  process.env.KANTESTI_API_KEY = ` ${KEY}\n`;
  const { baseURL, timeout, maxRetries, sandbox } = new Kantesti();
  assert.deepEqual(
    [baseURL, timeout, maxRetries, sandbox],
    ['https://api.kantesti.net', 900_000, 2, false],
  );
});

test('the key is never shown', () => {
  const kantesti = client();
  const shown = [
    inspect(kantesti, { depth: null, showHidden: true }),
    inspect(kantesti.jobs, { depth: null, showHidden: true }),
    JSON.stringify(kantesti),
    String(kantesti),
  ].join();
  assert(!shown.includes(KEY));
  assert.match(shown, /127\.0\.0\.1/);
});

test('request options passed to a custom fetch hide the key', async () => {
  let init;
  const fetch = async (url, options) => {
    init = options;
    throw Object.assign(new Error('failed'), { url, options });
  };
  await assert.rejects(client({ fetch }).bloodTests.analyze({ file: PDF }), (error) => {
    for (const value of [error, init, { ...init }]) {
      assert(!inspect(value, { depth: null, showHidden: true }).includes(KEY));
      assert(!JSON.stringify(value).includes(KEY));
    }
    return true;
  });
  assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${KEY}`);
});

test('refuses to run in a browser', async () => {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.window = { document: {} };
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  try {
    assert.throws(() => client(), /dangerouslyAllowBrowser/);
    await client({ dangerouslyAllowBrowser: true }).dna.questionnaire();
    assert.doesNotMatch(requests[0].headers['user-agent'] ?? '', /kantesti/);
  } finally {
    delete globalThis.window;
    delete globalThis.navigator;
    if (own) Object.defineProperty(globalThis, 'navigator', own);
  }
});

test('languages', () => {
  assert.equal(Object.keys(sdk.LANGUAGES).length, 101);
  assert.equal(sdk.LANGUAGES.ceb, 'Cebuano');
});

test('a missing file among several streams rejects the call', async () => {
  const file = [createReadStream(new URL(import.meta.url)), createReadStream('missing.png')];
  await assert.rejects(client().bloodTests.analyze({ file }), { code: 'ENOENT' });
  assert.equal(requests.length, 0);
});

test('a connection that switches protocols ends the call', async () => {
  const sockets = new Set();
  const other = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n');
    });
  });
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  try {
    const baseURL = `http://127.0.0.1:${other.address().port}`;
    await assert.rejects(client({ baseURL, timeout: 5_000 }).trends.analyze({ blood_tests: TESTS }), {
      constructor: sdk.APIConnectionError,
    });
    assert.equal(sockets.size, 1);
  } finally {
    for (const socket of sockets) socket.destroy();
    other.close();
  }
});
