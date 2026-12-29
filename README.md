# Kantesti TypeScript and JavaScript API library

[![npm version](https://img.shields.io/npm/v/kantesti.svg?label=npm)](https://www.npmjs.com/package/kantesti)
[![Node.js version](https://img.shields.io/node/v/kantesti.svg)](https://www.npmjs.com/package/kantesti)
[![CI](https://github.com/emirhanai/kantesti-node/actions/workflows/ci.yml/badge.svg)](https://github.com/emirhanai/kantesti-node/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/emirhanai/kantesti-node/blob/main/LICENSE)

The official TypeScript and JavaScript library for the [Kantesti API](https://www.kantesti.net/api/).
It turns laboratory reports into structured results and a written interpretation, in 101 languages. It
has type definitions for all requests and no dependencies.

The REST API is documented at [kantesti.net/docs](https://www.kantesti.net/docs/en/).

## Installation

```sh
npm install kantesti
```

## Usage

Create an API key in the [dashboard](https://www.kantesti.net/api/dashboard/) and set it as the
environment variable `KANTESTI_API_KEY`.

```ts
import { Kantesti, fileFromPath } from 'kantesti';

const client = new Kantesti(); // reads KANTESTI_API_KEY

const report = await client.bloodTests.analyze({
  file: await fileFromPath('blood_test.pdf'),
  language: 'en',
});

for (const parameter of report.data.parameters) {
  console.log(parameter.short_name, parameter.result, parameter.unit, parameter.evaluation);
}
```

CommonJS works too: `const { Kantesti } = require('kantesti');`

The first argument holds the fields of the API, with the names from the documentation. Settings of the
library (`timeout`, `zeroRetention`, `signal`) go in a second argument.

An analysis costs one credit. Keep the key out of your source code and out of programs that run on the
devices of your users.

### Sandbox

The sandbox returns sample data and does not use credits. Only the client changes:

```ts
const client = new Kantesti({ sandbox: true });
```

## Blood tests

### Files

`file` is a PDF or an image (PNG, JPG or WEBP). Pass any of these, or an array of them to send several
images of one report:

```ts
import { createReadStream } from 'node:fs';

await fileFromPath('blood_test.pdf'); // a path
createReadStream('blood_test.pdf'); // a stream or other async iterable of bytes
buffer; // a Buffer, Uint8Array or ArrayBuffer
form.get('file') as File; // a File or Blob, for example from an upload
await fetch('https://example.com/blood_test.pdf'); // a Response
({ name: 'blood_test.pdf', content: buffer }); // any of these with a name
```

```ts
await client.bloodTests.analyze({
  file: [await fileFromPath('page_1.jpg'), await fileFromPath('page_2.jpg')],
});
await client.bloodTests.analyze({ file, pdf_password: '...' });
```

`fileFromPath` reads any file your program can read. Never pass it a path that came from a user.

### Report types

```ts
await client.bloodTests.analyze({ file, report: 'short' }); // short interpretation
await client.bloodTests.analyze({ file, report: 'health' }); // with a health score
```

### HL7 v2, FHIR R4 and CSV

```ts
await client.bloodTests.analyzeHL7({ message });
await client.bloodTests.analyzeFHIR({ resource: bundle });
await client.bloodTests.analyzeCSV({ message: text });

// With the result as a FHIR R4 Bundle in report.data.fhir
const report = await client.bloodTests.analyzeHL7({ message, output: 'fhir' });
```

### Languages

Reports come in 101 languages. `LANGUAGES` lists every code with its name.

```ts
import { LANGUAGES } from 'kantesti';

await client.bloodTests.analyze({ file, language: 'tr' });
console.log(LANGUAGES.tr); // Turkish
```

Blood age and family health do not accept `ceb`.

## Other endpoints

| Method | Endpoint |
| --- | --- |
| `client.trends.analyze({ blood_tests })` | [Trend analysis](https://www.kantesti.net/docs/en/endpoints/trend-analysis/) of 3 to 50 tests |
| `client.comparisons.analyze({ blood_tests })` | [Comparison](https://www.kantesti.net/docs/en/endpoints/comparison/) of 2 to 20 tests |
| `client.nutrition.analyze({ patient, blood_test })` | [Nutrition](https://www.kantesti.net/docs/en/endpoints/nutrition/) |
| `client.familyHealth.analyze({ patient_data, family_members })` | [Family health](https://www.kantesti.net/docs/en/endpoints/family-health/) |
| `client.bodyMaps.analyze({ parameters })` | [Body map](https://www.kantesti.net/docs/en/endpoints/body-map/) |
| `client.bloodAge.analyze({ parameters })` | [Biological blood age](https://www.kantesti.net/docs/en/endpoints/blood-age/) |
| `client.dna.interpret({ file })` | [DNA interpretation](https://www.kantesti.net/docs/en/endpoints/dna-health/) |
| `client.dna.bloodReport({ dna_report, blood_test })` | [DNA and blood report](https://www.kantesti.net/docs/en/endpoints/dna-health/) |
| `client.dna.supplements({ dna_report, answers })` | [DNA supplement advisor](https://www.kantesti.net/docs/en/endpoints/dna-health/) |
| `client.dna.questionnaire()` | Questions for the supplement advisor |
| `client.account.quota()` | Credits left |

The parameters from a blood test report can be passed to the other endpoints as they are:

```ts
const report = await client.bloodTests.analyze({ file });
const bodyMap = await client.bodyMaps.analyze({ parameters: report.data.parameters });
```

## Long analyses

`analyze` resolves when the result is ready. Long reports can take several minutes. When an answer
takes too long for one connection, the library reads the result of the running analysis instead of
starting a new one, and keeps asking through short outages.

Pass a `signal` to stop waiting. An analysis that has started still runs to its end and uses its credit.

```ts
const controller = new AbortController();
await client.bloodTests.analyze({ file }, { signal: controller.signal });
```

## Zero data retention

With `zeroRetention: true` a result is deleted from Kantesti's servers as soon as it was delivered to
you. It cannot be fetched a second time.

```ts
const client = new Kantesti({ zeroRetention: true }); // for all analyses
await client.bloodTests.analyze({ file }, { zeroRetention: true }); // for one analysis
```

See [Data handling and retention](https://www.kantesti.net/docs/en/authentication/#data-handling).

## Handling errors

Every error that the API or the connection causes is a subclass of `KantestiError`. Answers with an error status throw a
subclass of `APIStatusError` with `status`, `code`, `details` and `body`.

```ts
import {
  APIConnectionError,
  APIStatusError,
  InsufficientCreditsError,
  RateLimitError,
} from 'kantesti';

try {
  const report = await client.bloodTests.analyze({ file });
} catch (error) {
  if (error instanceof InsufficientCreditsError) {
    console.log('No credits left.');
  } else if (error instanceof RateLimitError) {
    console.log('Too many requests. Try again in', error.retryAfter, 'ms.');
  } else if (error instanceof APIStatusError) {
    console.log(error.status, error.code);
  } else if (error instanceof APIConnectionError) {
    console.log('The API could not be reached.');
  } else {
    throw error;
  }
}
```

| Cause | Error |
| --- | --- |
| 400, 413, 415, 422 | `BadRequestError` |
| 401 | `AuthenticationError` |
| 403 | `PermissionDeniedError` |
| No credits left | `InsufficientCreditsError` |
| 404 | `NotFoundError` |
| 429 | `RateLimitError` |
| 5xx | `InternalServerError` |
| The analysis failed without a stored answer | `JobFailedError` |
| No answer within `timeout` | `APITimeoutError` |
| No connection | `APIConnectionError` |
| Cancelled through `signal` | `APIUserAbortError` |

A failed analysis usually throws the error that matches its status, for example `BadRequestError` for a
file that cannot be read. Errors that come up while the library waits for a running analysis have a
`jobId`.

### Retries

An analysis costs a credit, so the library does not send one twice. It repeats the request only when
it never reached the API, or when the API turned it away with a `Retry-After` header. Requests that
only read are also repeated after connection errors and 5xx answers. The default is 2 retries:

```ts
const client = new Kantesti({ maxRetries: 5 });
```

### Timeouts

The library waits up to 15 minutes for an analysis. Change this for the client or for one call, in
milliseconds. When the time is over it throws `APITimeoutError`, or its subclass `JobTimeoutError`; the
analysis itself may still finish. A `JobTimeoutError` always has a `jobId`, so that you can go on waiting with
`client.jobs.wait(error.jobId)`.

```ts
const client = new Kantesti({ timeout: 300_000 });
await client.bloodTests.analyze({ file }, { timeout: 120_000 });
```

## Proxies and custom fetch

In Node.js the library sends requests with `node:https`, because the built-in `fetch` gives up when an
answer takes longer than 5 minutes to begin. It does not read `HTTPS_PROXY`. Pass your own `fetch` to
use a proxy, and raise its time limits:

```js
import { fetch, ProxyAgent } from 'undici';

const dispatcher = new ProxyAgent({
  uri: 'http://proxy.example.com:8080',
  headersTimeout: 900_000,
  bodyTimeout: 900_000,
});
const client = new Kantesti({ fetch: (url, init) => fetch(url, { ...init, dispatcher }) });
```

Tests that replace the global `fetch` have to pass their replacement in the same way.

## Requirements

Node.js 18 or later. TypeScript 5.0 or later.

It refuses to run in a browser, where every visitor could read the API key. Call the API from your
server instead. `dangerouslyAllowBrowser: true` turns this check off, for example for tests in jsdom.
Bundles for browsers are not supported.

## Versioning

This package follows [SemVer](https://semver.org/). Changes are listed in the
[changelog](https://github.com/emirhanai/kantesti-node/blob/main/CHANGELOG.md).

## Support

Questions about the API: [api@kantesti.net](mailto:api@kantesti.net). Bugs in this library:
[GitHub issues](https://github.com/emirhanai/kantesti-node/issues). Never post an API key or patient
data there. For security problems see
[SECURITY.md](https://github.com/emirhanai/kantesti-node/blob/main/SECURITY.md).

## Maintainers

Developed by [Kantesti](https://www.kantesti.net/). Technically reviewed and approved by
Julian Emirhan Bulut.

Reports support healthcare professionals and do not replace medical advice.
