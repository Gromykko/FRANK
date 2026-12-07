import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadReleaseContract } from './load-release-contract.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(SCRIPT_DIR, '..');
const WRANGLER_BIN = path.join(REPOSITORY_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const WRANGLER_CONFIG = path.join(REPOSITORY_ROOT, 'wrangler.jsonc');
const execFileAsync = promisify(execFile);

export const FORECAST_KV_BINDING = 'FRANK_FORECAST_CACHE';
export const FRANK_GENERATION_KEY_ROOT = 'frank:forecast-release:';
export const MAX_BULK_DELETE_KEYS = 10_000;
const DEFAULT_VERIFICATION_ATTEMPTS = 5;
const DEFAULT_VERIFICATION_DELAY_MS = 2_000;
const PRODUCTION_HEALTH_TIMEOUT_MS = 5_000;
const MAX_HEALTH_BODY_BYTES = 64 * 1024;

const RELEASE_HEADERS = Object.freeze({
  apiSchemaVersion: 'X-FRANK-API-Schema',
  modelRevision: 'X-FRANK-Model-Revision',
  dataGenerationId: 'X-FRANK-Data-Generation',
  payloadVersion: 'X-FRANK-Payload-Version',
  assembledCacheSchema: 'X-FRANK-Assembled-Cache-Schema',
  marineCacheSchema: 'X-FRANK-Marine-Cache-Schema',
});

const GENERATION_KEY = /^frank:forecast-release:api:v([1-9][0-9]*):model:v([1-9][0-9]*):generation:([^:]+):payload:v([1-9][0-9]*):assembled-cache:v([1-9][0-9]*):marine-cache:v([1-9][0-9]*):(.+)$/;
const GENERATION_ID = /^[A-Za-z0-9._:-]+$/;

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validRelease(value) {
  return value !== null
    && typeof value === 'object'
    && positiveInteger(value.apiSchemaVersion)
    && positiveInteger(value.modelRevision)
    && positiveInteger(value.payloadVersion)
    && positiveInteger(value.assembledCacheSchema)
    && positiveInteger(value.marineCacheSchema)
    && typeof value.dataGenerationId === 'string'
    && GENERATION_ID.test(value.dataGenerationId);
}

function sameRelease(left, right) {
  return generationKeyPrefix(left) === generationKeyPrefix(right);
}

function productionWorkerOrigin(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('KV GC apply requires FRANK_WORKER_BASE_URL.');
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('FRANK_WORKER_BASE_URL is not a valid URL.');
  }
  if (url.protocol !== 'https:'
    || url.username
    || url.password
    || url.port
    || url.pathname !== '/'
    || url.search
    || url.hash
    || !/^frank-forecast\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/i.test(url.hostname)) {
    throw new Error('FRANK_WORKER_BASE_URL must be the root production frank-forecast workers.dev URL.');
  }
  return url.origin;
}

function releaseFromHeaders(headers) {
  const values = {};
  for (const [field, header] of Object.entries(RELEASE_HEADERS)) {
    const raw = headers.get(header);
    if (raw === null || raw.trim() === '') {
      throw new Error(`Production health response is missing ${header}.`);
    }
    values[field] = field === 'dataGenerationId'
      ? raw.trim()
      : /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  }
  if (!validRelease(values)) {
    throw new Error('Production health release headers are invalid.');
  }
  return values;
}

async function boundedJson(response) {
  const contentLength = response.headers.get('Content-Length');
  if (contentLength !== null
    && (!/^\d+$/.test(contentLength.trim()) || Number(contentLength) > MAX_HEALTH_BODY_BYTES)) {
    throw new Error('Production health response body is invalid or too large.');
  }
  if (!response.body) throw new Error('Production health response has no body.');

  const reader = response.body.getReader();
  const chunks = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_HEALTH_BODY_BYTES) {
        await reader.cancel();
        throw new Error('Production health response body is too large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Production health response body is not valid JSON.');
  }
}

export async function attestProductionWorkerRelease({
  baseUrl,
  expectedRelease,
  fetchImpl = globalThis.fetch,
  timeoutMs = PRODUCTION_HEALTH_TIMEOUT_MS,
} = {}) {
  if (!validRelease(expectedRelease)) {
    throw new Error('Expected local release metadata is invalid.');
  }
  if (typeof fetchImpl !== 'function'
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs <= 0) {
    throw new Error('Production release attestation runtime is invalid.');
  }
  const origin = productionWorkerOrigin(baseUrl);
  let response;
  try {
    response = await fetchImpl(`${origin}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error('Could not attest the production Worker release.');
  }
  // Health may truthfully be 503 during a provider/storage incident. Release
  // identity is still present and is the only fact this destructive gate needs.
  if (response.status !== 200 && response.status !== 503) {
    throw new Error(`Production health attestation returned unexpected HTTP ${response.status}.`);
  }
  const body = await boundedJson(response);
  const bodyRelease = body?.release?.target;
  if (!validRelease(bodyRelease)) {
    throw new Error('Production health response has invalid release metadata.');
  }
  const headerRelease = releaseFromHeaders(response.headers);
  if (!sameRelease(bodyRelease, headerRelease)) {
    throw new Error('Production health body and release headers disagree.');
  }
  if (!sameRelease(bodyRelease, expectedRelease)) {
    throw new Error('Production is not serving the local forecast release; refusing KV cleanup.');
  }
  return bodyRelease;
}

function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

export function generationKeyPrefix(release) {
  if (!validRelease(release)) throw new Error('Forecast release metadata is invalid for KV GC.');
  return [
    'frank:forecast-release',
    `api:v${release.apiSchemaVersion}`,
    `model:v${release.modelRevision}`,
    `generation:${encodeURIComponent(release.dataGenerationId)}`,
    `payload:v${release.payloadVersion}`,
    `assembled-cache:v${release.assembledCacheSchema}`,
    `marine-cache:v${release.marineCacheSchema}`,
  ].join(':');
}

export function parseGenerationScopedKey(key) {
  if (typeof key !== 'string') return null;
  const match = key.match(GENERATION_KEY);
  if (!match) return null;

  const [
    ,
    apiSchemaVersion,
    modelRevision,
    encodedGenerationId,
    payloadVersion,
    assembledCacheSchema,
    marineCacheSchema,
  ] = match;
  let dataGenerationId;
  try {
    dataGenerationId = decodeURIComponent(encodedGenerationId);
  } catch {
    return null;
  }
  if (!GENERATION_ID.test(dataGenerationId)
    || encodeURIComponent(dataGenerationId) !== encodedGenerationId) return null;

  const release = {
    apiSchemaVersion: Number(apiSchemaVersion),
    modelRevision: Number(modelRevision),
    dataGenerationId,
    payloadVersion: Number(payloadVersion),
    assembledCacheSchema: Number(assembledCacheSchema),
    marineCacheSchema: Number(marineCacheSchema),
  };
  if (!validRelease(release)) return null;
  const prefix = generationKeyPrefix(release);
  return key.startsWith(`${prefix}:`) ? { key, prefix, release } : null;
}

function listedKeyNames(value) {
  if (!Array.isArray(value)) throw new Error('Wrangler returned an invalid KV key list.');
  const names = value.map((entry) => {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') {
      throw new Error('Wrangler returned a malformed KV key entry.');
    }
    return entry.name;
  });
  if (new Set(names).size !== names.length) {
    throw new Error('Wrangler returned duplicate KV keys; refusing cleanup.');
  }
  return names;
}

function retainedReleases(
  currentRelease,
  auditedPreviousReleases,
  retiredApiSchemaVersions,
) {
  if (!validRelease(currentRelease)
    || !Array.isArray(auditedPreviousReleases)
    || !Array.isArray(retiredApiSchemaVersions)) {
    throw new Error('Forecast release retention policy is invalid.');
  }
  if (!auditedPreviousReleases.every(validRelease)) {
    throw new Error('An audited previous forecast release is malformed.');
  }
  if (retiredApiSchemaVersions.some((version) => !positiveInteger(version))
    || new Set(retiredApiSchemaVersions).size !== retiredApiSchemaVersions.length
    || retiredApiSchemaVersions.includes(currentRelease.apiSchemaVersion)) {
    throw new Error('Retired API schema retention policy is invalid.');
  }
  if (auditedPreviousReleases.length > 1) {
    throw new Error('KV GC accepts at most one audited previous generation; ordering is ambiguous.');
  }
  const previous = auditedPreviousReleases[0];
  if (previous
    && previous.apiSchemaVersion !== currentRelease.apiSchemaVersion
    && !retiredApiSchemaVersions.includes(previous.apiSchemaVersion)) {
    throw new Error('Cross-API KV generation retention requires that API to be explicitly retired.');
  }
  if (previous && sameRelease(previous, currentRelease)) {
    throw new Error('The audited previous generation duplicates CURRENT_RELEASE.');
  }
  if (previous && previous.modelRevision >= currentRelease.modelRevision) {
    throw new Error('The audited previous generation must have an older model revision.');
  }
  return [currentRelease, ...auditedPreviousReleases];
}

function requireAttestedActiveRelease(
  attestedActiveRelease,
  currentRelease,
  auditedPreviousReleases,
  retiredApiSchemaVersions,
) {
  if (!validRelease(attestedActiveRelease)) {
    throw new Error('KV GC apply requires an attested captured Worker release.');
  }
  const retained = retainedReleases(
    currentRelease,
    auditedPreviousReleases,
    retiredApiSchemaVersions,
  );
  if (!retained.some((release) => sameRelease(release, attestedActiveRelease))) {
    throw new Error('Attested captured Worker release is outside the current/N-1 retention policy.');
  }
}

export function planWorkerKvGc({
  listedKeys,
  currentRelease,
  auditedPreviousReleases = [],
  retiredApiSchemaVersions = [],
}) {
  const keyNames = listedKeyNames(listedKeys);
  const keepReleases = retainedReleases(
    currentRelease,
    auditedPreviousReleases,
    retiredApiSchemaVersions,
  );
  const retainedPrefixes = keepReleases.map(generationKeyPrefix);
  const retainedPrefixSet = new Set(retainedPrefixes);
  const oldestRetainedModelRevision = Math.min(
    ...keepReleases.map((release) => release.modelRevision),
  );
  const deleteKeys = [];
  const retainedKeys = [];
  const ignoredKeys = [];
  const ambiguousPrefixes = new Set();
  const stalePrefixes = new Set();

  for (const key of keyNames) {
    const parsed = parseGenerationScopedKey(key);
    if (!parsed) {
      ignoredKeys.push(key);
      continue;
    }
    if (retainedPrefixSet.has(parsed.prefix)) {
      retainedKeys.push(key);
      continue;
    }

    // Model revision is the monotonic semantic release axis. A schema other
    // than the current one is comparable only after the release contract has
    // explicitly retired it; an unknown schema may belong to a future or
    // concurrent release and must never be guessed old.
    const comparableApi = parsed.release.apiSchemaVersion === currentRelease.apiSchemaVersion
      || retiredApiSchemaVersions.includes(parsed.release.apiSchemaVersion);
    if (!comparableApi || parsed.release.modelRevision >= oldestRetainedModelRevision) {
      ambiguousPrefixes.add(parsed.prefix);
      continue;
    }
    stalePrefixes.add(parsed.prefix);
    deleteKeys.push(key);
  }

  if (ambiguousPrefixes.size > 0) {
    throw new Error(
      `KV GC found generation prefixes that are not retained and cannot be proven older: ${[
        ...ambiguousPrefixes,
      ].sort().join(', ')}.`,
    );
  }

  return {
    retainedPrefixes,
    stalePrefixes: [...stalePrefixes].sort(),
    deleteKeys: deleteKeys.sort(),
    retainedKeys: retainedKeys.sort(),
    ignoredKeys: ignoredKeys.sort(),
  };
}

async function invokeWrangler(args, execFileImpl = execFileAsync) {
  return execFileImpl(process.execPath, [WRANGLER_BIN, ...args], {
    cwd: REPOSITORY_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
}

export async function listRemoteForecastKvKeys({ execFileImpl = execFileAsync } = {}) {
  const { stdout } = await invokeWrangler([
    'kv', 'key', 'list',
    '--binding', FORECAST_KV_BINDING,
    '--remote',
    '--prefix', FRANK_GENERATION_KEY_ROOT,
    '--config', WRANGLER_CONFIG,
  ], execFileImpl);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error('Wrangler KV key listing was not valid JSON.');
  }
}

export async function deleteRemoteForecastKvKeys(
  keys,
  { execFileImpl = execFileAsync } = {},
) {
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) {
    throw new Error('KV bulk-delete keys are invalid.');
  }
  if (new Set(keys).size !== keys.length) {
    throw new Error('KV bulk-delete keys contain duplicates.');
  }
  if (keys.some((key) => parseGenerationScopedKey(key) === null)) {
    throw new Error('KV bulk delete accepts only recognized FRANK generation-scoped keys.');
  }
  if (keys.length === 0) return;

  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'frank-kv-gc-'));
  try {
    for (let offset = 0; offset < keys.length; offset += MAX_BULK_DELETE_KEYS) {
      const batch = keys.slice(offset, offset + MAX_BULK_DELETE_KEYS);
      const batchFile = path.join(temporaryDirectory, `delete-${offset}.json`);
      await writeFile(batchFile, `${JSON.stringify(batch)}\n`, { encoding: 'utf8', flag: 'wx' });
      await invokeWrangler([
        'kv', 'bulk', 'delete', batchFile,
        '--binding', FORECAST_KV_BINDING,
        '--remote',
        '--force',
        '--config', WRANGLER_CONFIG,
      ], execFileImpl);
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function sameStringArray(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export async function gcWorkerKv({
  apply = false,
  attestedActiveRelease,
  attestActiveReleaseImpl,
  contract,
  listKeysImpl = listRemoteForecastKvKeys,
  deleteKeysImpl = deleteRemoteForecastKvKeys,
  verificationAttempts = DEFAULT_VERIFICATION_ATTEMPTS,
  verificationDelayMs = DEFAULT_VERIFICATION_DELAY_MS,
  sleepImpl = sleep,
  logger = console,
} = {}) {
  if (typeof apply !== 'boolean') throw new Error('KV GC apply policy must be boolean.');
  if (!positiveInteger(verificationAttempts) || !positiveInteger(verificationDelayMs)) {
    throw new Error('KV GC verification retry policy is invalid.');
  }
  if (typeof sleepImpl !== 'function') throw new Error('KV GC verification sleeper is invalid.');
  if (attestActiveReleaseImpl !== undefined && typeof attestActiveReleaseImpl !== 'function') {
    throw new Error('KV GC release attestation adapter is invalid.');
  }
  if (attestedActiveRelease !== undefined && attestActiveReleaseImpl !== undefined) {
    throw new Error('KV GC accepts either a captured release or an attestation adapter, not both.');
  }
  const resolvedContract = contract ?? await loadReleaseContract();
  const policy = {
    currentRelease: resolvedContract.release,
    auditedPreviousReleases: resolvedContract.auditedPreviousReleases,
    retiredApiSchemaVersions: resolvedContract.retiredApiSchemaVersions ?? [],
  };
  const attestActiveRelease = async () => {
    const activeRelease = attestActiveReleaseImpl
      ? await attestActiveReleaseImpl(policy.currentRelease)
      : attestedActiveRelease;
    requireAttestedActiveRelease(
      activeRelease,
      policy.currentRelease,
      policy.auditedPreviousReleases,
      policy.retiredApiSchemaVersions,
    );
  };
  if (apply) {
    await attestActiveRelease();
  }
  const firstPlan = planWorkerKvGc({
    listedKeys: await listKeysImpl(),
    ...policy,
  });
  logger.info(
    `[kv-gc] retain ${firstPlan.retainedPrefixes.length} generation(s); `
    + `delete ${firstPlan.deleteKeys.length} key(s) from ${firstPlan.stalePrefixes.length} old generation(s); `
    + `ignore ${firstPlan.ignoredKeys.length} unrecognized key(s)`,
  );

  if (!apply || firstPlan.deleteKeys.length === 0) {
    logger.info(apply ? '[kv-gc] nothing to delete' : '[kv-gc] dry run; no keys deleted');
    return { ...firstPlan, applied: false };
  }

  // Re-list immediately before mutation. The production workflow serializes
  // its own releases; outside it, this detects a deletion plan that changed
  // between reads. It is not an atomic lock against an external/manual deploy.
  const confirmedPlan = planWorkerKvGc({
    listedKeys: await listKeysImpl(),
    ...policy,
  });
  if (!sameStringArray(firstPlan.deleteKeys, confirmedPlan.deleteKeys)
    || !sameStringArray(firstPlan.retainedPrefixes, confirmedPlan.retainedPrefixes)) {
    throw new Error('KV keys changed while the cleanup plan was being confirmed; nothing was deleted.');
  }

  // Re-attest immediately before mutation. This is still a sampled public
  // request rather than an atomic Cloudflare deployment/KV transaction, but it
  // closes the unbounded gap between an initial check and a slow key listing.
  await attestActiveRelease();
  await deleteKeysImpl(confirmedPlan.deleteKeys);
  let verificationPlan;
  for (let attempt = 1; attempt <= verificationAttempts; attempt += 1) {
    verificationPlan = planWorkerKvGc({
      listedKeys: await listKeysImpl(),
      ...policy,
    });
    if (verificationPlan.deleteKeys.length === 0) break;
    if (attempt < verificationAttempts) {
      await sleepImpl(verificationDelayMs * (2 ** (attempt - 1)));
    }
  }
  if (verificationPlan.deleteKeys.length > 0) {
    throw new Error(
      `KV GC verification still found ${verificationPlan.deleteKeys.length} stale key(s) `
      + `after ${verificationAttempts} attempt(s).`,
    );
  }
  logger.info(`[kv-gc] deleted and verified ${confirmedPlan.deleteKeys.length} key(s)`);
  return { ...confirmedPlan, applied: true };
}

export function parseWorkerKvGcCliPolicy(argv) {
  if (!Array.isArray(argv) || argv.some((argument) => typeof argument !== 'string')) {
    throw new Error('KV GC command-line arguments are invalid.');
  }
  const allowed = new Set(['--help', '--dry-run', '--apply']);
  const unknown = argv.filter((argument) => !allowed.has(argument));
  if (unknown.length > 0) {
    throw new Error(`Unknown KV GC option: ${unknown.join(', ')}.`);
  }
  if (new Set(argv).size !== argv.length) {
    throw new Error('KV GC options must not be repeated.');
  }
  if (argv.includes('--help')) {
    if (argv.length !== 1) throw new Error('--help cannot be combined with another KV GC option.');
    return { help: true, apply: false };
  }
  if (argv.includes('--apply') && argv.includes('--dry-run')) {
    throw new Error('--apply and --dry-run are mutually exclusive.');
  }
  return {
    help: false,
    // A destructive CLI must require explicit consent. No arguments and an
    // explicit --dry-run both plan only; only --apply can delete remote keys.
    apply: argv.includes('--apply'),
  };
}

export async function runWorkerKvGcCli(
  argv = process.argv.slice(2),
  {
    env = process.env,
    fetchImpl = globalThis.fetch,
    loadContractImpl = loadReleaseContract,
    gcImpl = gcWorkerKv,
  } = {},
) {
  const policy = parseWorkerKvGcCliPolicy(argv);
  if (policy.help) {
    process.stdout.write(
      'Usage: node scripts/gc-worker-kv.mjs [--dry-run|--apply]\n',
    );
    return;
  }
  const contract = await loadContractImpl();
  await gcImpl({
    apply: policy.apply,
    contract,
    ...(policy.apply
      ? {
          attestActiveReleaseImpl: () => attestProductionWorkerRelease({
            baseUrl: env.FRANK_WORKER_BASE_URL,
            expectedRelease: contract.release,
            fetchImpl,
          }),
        }
      : {}),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runWorkerKvGcCli().catch((error) => {
    console.error(`[kv-gc] ${error instanceof Error ? error.message : 'Unexpected cleanup failure.'}`);
    process.exitCode = 1;
  });
}
