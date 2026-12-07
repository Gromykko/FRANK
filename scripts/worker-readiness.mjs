import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Node-side deployment guard, not a limit on the public forecast contract.
// Allow room for warning text in both forecast and health responses; refuse
// unexpectedly large bodies rather than buffering an unbounded response.
export const MAX_READINESS_BODY_BYTES = 2 * 1024 * 1024;

const RELEASE_HEADERS = Object.freeze({
  apiSchemaVersion: 'X-FRANK-API-Schema',
  modelRevision: 'X-FRANK-Model-Revision',
  dataGenerationId: 'X-FRANK-Data-Generation',
  assembledCacheSchema: 'X-FRANK-Assembled-Cache-Schema',
  marineCacheSchema: 'X-FRANK-Marine-Cache-Schema',
  payloadVersion: 'X-FRANK-Payload-Version',
});

export function requireCandidateVersion(value) {
  if (typeof value !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error('CANDIDATE_VERSION_ID is missing or invalid.');
  }
  return value;
}

export function assertReadyRelease(response, bodyRelease, expectedRelease, versionId) {
  if (response.status !== 200 || response.headers.get('X-FRANK-Worker-Version') !== versionId) {
    throw new Error('Response is not HTTP 200 from the expected Worker version.');
  }
  for (const [field, header] of Object.entries(RELEASE_HEADERS)) {
    const expected = expectedRelease?.[field];
    if (expected === undefined || bodyRelease?.[field] !== expected
      || response.headers.get(header) !== String(expected)) {
      throw new Error('Response release metadata does not match the expected release.');
    }
  }
}

export async function readReadinessJson(response, maxBytes) {
  const length = response.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Readiness response is too large or has invalid length.');
  }
  if (!response.body) throw new Error('Readiness response has no body.');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('Readiness response is too large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // Never echo provider bodies or parser snippets into deployment logs.
    throw new Error('Readiness response is not valid JSON.');
  }
}

function exactLocations(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length
    && new Set(actual).size === actual.length && expected.every((id) => actual.includes(id));
}

export async function verifyProductionWorker({
  baseUrl,
  expectedVersionId,
  expectedRelease,
  locationIds,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console,
} = {}) {
  const versionId = requireCandidateVersion(expectedVersionId);
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname !== '/') throw new Error('Production URL must be an https origin.');
  if (!Array.isArray(locationIds) || locationIds.length === 0) throw new Error('Location manifest is missing.');

  // Preserve the ten propagation checks and six-second spacing. Bound each
  // request, including its body, so a nonresponsive edge cannot hang the job.
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      const response = await fetchImpl(`${url.origin}/health`, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      const body = await readReadinessJson(response, MAX_READINESS_BODY_BYTES);
      assertReadyRelease(response, body?.release?.target, expectedRelease, versionId);
      if (body?.service !== 'frank-forecast' || body.ok !== true || body.storageAvailable !== true
        || body.release.allLocationsReady !== true || !exactLocations(body.release.ready, locationIds)
        || !Array.isArray(body.locations) || !exactLocations(body.locations.map((entry) => entry?.id), locationIds)
        || body.locations.some((entry) => entry.hasCache !== true || entry.exactGenerationReady !== true)) {
        throw new Error('Production has not confirmed every current-generation location ready.');
      }
      logger.info(`[worker-ready] Production is serving ${versionId}; all locations are ready.`);
      return;
    } catch {
      logger.info(`[worker-ready] Attempt ${attempt}: production readiness not confirmed.`);
    }
    if (attempt < 10) await sleepImpl(6_000);
  }
  throw new Error('[worker-ready] Production did not confirm the promoted version and all locations ready.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  // The checked-in contract is trusted; never infer the expected release from
  // the response being verified. TypeScript is already an installed dev dependency.
  const { loadReleaseContract } = await import('./load-release-contract.mjs');
  const { release, locationIds } = await loadReleaseContract();
  verifyProductionWorker({
    baseUrl: process.env.FRANK_WORKER_BASE_URL,
    expectedVersionId: process.env.CANDIDATE_VERSION_ID,
    expectedRelease: release,
    locationIds,
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : '[worker-ready] Verification failed.');
    process.exitCode = 1;
  });
}
