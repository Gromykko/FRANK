// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type { ReleaseMetadata } from '../../src/features/forecast/releaseContract';
import {
  FORECAST_KV_BINDING,
  FRANK_GENERATION_KEY_ROOT,
  MAX_BULK_DELETE_KEYS,
  attestProductionWorkerRelease,
  deleteRemoteForecastKvKeys,
  gcWorkerKv,
  generationKeyPrefix,
  listRemoteForecastKvKeys,
  parseGenerationScopedKey,
  parseWorkerKvGcCliPolicy,
  planWorkerKvGc,
  runWorkerKvGcCli,
} from '../../scripts/gc-worker-kv.mjs';

const CURRENT = Object.freeze({
  apiSchemaVersion: 1,
  modelRevision: 8,
  dataGenerationId: 'api1-model8',
  payloadVersion: 7,
  assembledCacheSchema: 2,
  marineCacheSchema: 1,
});
const PREVIOUS = Object.freeze({
  ...CURRENT,
  modelRevision: 7,
  dataGenerationId: 'api1-model7',
  assembledCacheSchema: 1,
});
const OLD = Object.freeze({
  ...PREVIOUS,
  modelRevision: 6,
  dataGenerationId: 'api1-model6:legacy',
});
const RELEASE_AXES: Array<keyof ReleaseMetadata> = [
  'apiSchemaVersion',
  'modelRevision',
  'dataGenerationId',
  'payloadVersion',
  'assembledCacheSchema',
  'marineCacheSchema',
];

function key(
  release: Readonly<ReleaseMetadata> = CURRENT,
  suffix = 'forecast:assembled:location:horsens:config:v1',
) {
  return `${generationKeyPrefix(release)}:${suffix}`;
}

function listed(...names: string[]) {
  return names.map((name) => ({ name }));
}

function attestationResponse(
  bodyRelease: Readonly<ReleaseMetadata> = CURRENT,
  headerRelease: Readonly<ReleaseMetadata> = bodyRelease,
  status = 200,
) {
  return Response.json({
    ok: status === 200,
    release: { target: bodyRelease },
  }, {
    status,
    headers: {
      'X-FRANK-API-Schema': String(headerRelease.apiSchemaVersion),
      'X-FRANK-Model-Revision': String(headerRelease.modelRevision),
      'X-FRANK-Data-Generation': headerRelease.dataGenerationId,
      'X-FRANK-Payload-Version': String(headerRelease.payloadVersion),
      'X-FRANK-Assembled-Cache-Schema': String(headerRelease.assembledCacheSchema),
      'X-FRANK-Marine-Cache-Schema': String(headerRelease.marineCacheSchema),
    },
  });
}

describe('Worker KV generation garbage collection', () => {
  it('makes command-line deletion explicit and rejects unknown or conflicting options', () => {
    expect(parseWorkerKvGcCliPolicy([])).toEqual({ help: false, apply: false });
    expect(parseWorkerKvGcCliPolicy(['--dry-run'])).toEqual({ help: false, apply: false });
    expect(parseWorkerKvGcCliPolicy(['--apply'])).toEqual({ help: false, apply: true });
    expect(() => parseWorkerKvGcCliPolicy(['--typo'])).toThrow('Unknown KV GC option');
    expect(() => parseWorkerKvGcCliPolicy(['--apply', '--dry-run'])).toThrow('mutually exclusive');
    expect(() => parseWorkerKvGcCliPolicy(['--apply', '--apply'])).toThrow('must not be repeated');
  });

  it('attests all release axes from matching production health body and headers', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(attestationResponse(CURRENT, CURRENT, 503));

    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev/',
      expectedRelease: CURRENT,
      fetchImpl,
      timeoutMs: 100,
    })).resolves.toEqual(CURRENT);

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'https://frank-forecast.example-account.workers.dev/health',
    );
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
  });

  it('rejects untrusted health origins and any release disagreement', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(attestationResponse(CURRENT, PREVIOUS));
    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl,
    })).rejects.toThrow('body and release headers disagree');

    fetchImpl.mockResolvedValue(attestationResponse(PREVIOUS, PREVIOUS));
    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl,
    })).rejects.toThrow('not serving the local forecast release');

    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://deadbeef-frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl,
    })).rejects.toThrow('root production frank-forecast workers.dev URL');
  });

  it.each(RELEASE_AXES)('rejects a body/header disagreement on %s', async (axis) => {
    const changed = {
      ...CURRENT,
      [axis]: axis === 'dataGenerationId'
        ? `${CURRENT.dataGenerationId}-other`
        : Number(CURRENT[axis]) + 1,
    };
    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl: vi.fn().mockResolvedValue(attestationResponse(CURRENT, changed)),
    })).rejects.toThrow('body and release headers disagree');
  });

  it.each([
    'http://frank-forecast.example-account.workers.dev',
    'https://user:password@frank-forecast.example-account.workers.dev',
    'https://frank-forecast.example-account.workers.dev/status',
    'https://frank-forecast.example-account.workers.dev?candidate=1',
    'https://deadbeef-frank-forecast.example-account.workers.dev',
  ])('rejects non-production health origin %s', async (baseUrl) => {
    await expect(attestProductionWorkerRelease({
      baseUrl,
      expectedRelease: CURRENT,
      fetchImpl: vi.fn(),
    })).rejects.toThrow('root production frank-forecast workers.dev URL');
  });

  it('fails closed on missing headers, oversized bodies, malformed JSON, and fetch failure', async () => {
    await expect(attestProductionWorkerRelease({
      expectedRelease: CURRENT,
      fetchImpl: vi.fn(),
    })).rejects.toThrow('requires FRANK_WORKER_BASE_URL');

    const missingHeader = attestationResponse();
    missingHeader.headers.delete('X-FRANK-Marine-Cache-Schema');
    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl: vi.fn().mockResolvedValue(missingHeader),
    })).rejects.toThrow('missing X-FRANK-Marine-Cache-Schema');

    const declaredOversized = attestationResponse();
    declaredOversized.headers.set('Content-Length', String(64 * 1024 + 1));
    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl: vi.fn().mockResolvedValue(declaredOversized),
    })).rejects.toThrow('invalid or too large');

    const releaseHeaders = new Headers(attestationResponse().headers);
    releaseHeaders.delete('Content-Length');
    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl: vi.fn().mockResolvedValue(new Response('x'.repeat(64 * 1024 + 1), {
        status: 200,
        headers: releaseHeaders,
      })),
    })).rejects.toThrow('body is too large');

    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl: vi.fn().mockResolvedValue(new Response('{', {
        status: 200,
        headers: releaseHeaders,
      })),
    })).rejects.toThrow('not valid JSON');

    await expect(attestProductionWorkerRelease({
      baseUrl: 'https://frank-forecast.example-account.workers.dev',
      expectedRelease: CURRENT,
      fetchImpl: vi.fn().mockRejectedValue(new Error('network detail')),
    })).rejects.toThrow('Could not attest');
  });

  it('keeps the CLI dry by default and wires live attestation only for explicit apply', async () => {
    const gcImpl = vi.fn().mockResolvedValue({ applied: false });
    const loadContractImpl = vi.fn().mockResolvedValue({
      release: CURRENT,
      auditedPreviousReleases: [PREVIOUS],
    });
    const fetchImpl = vi.fn();

    await runWorkerKvGcCli([], {
      env: {}, fetchImpl, loadContractImpl, gcImpl,
    });
    expect(gcImpl).toHaveBeenLastCalledWith(expect.objectContaining({
      apply: false,
      contract: expect.objectContaining({ release: CURRENT }),
    }));
    expect(gcImpl.mock.calls[0][0]).not.toHaveProperty('attestActiveReleaseImpl');

    await runWorkerKvGcCli(['--apply'], {
      env: { FRANK_WORKER_BASE_URL: 'https://frank-forecast.example-account.workers.dev' },
      fetchImpl,
      loadContractImpl,
      gcImpl,
    });
    expect(gcImpl).toHaveBeenLastCalledWith(expect.objectContaining({
      apply: true,
      attestActiveReleaseImpl: expect.any(Function),
    }));
    fetchImpl.mockResolvedValue(attestationResponse());
    const applyOptions = gcImpl.mock.calls[1][0];
    await expect(applyOptions.attestActiveReleaseImpl()).resolves.toEqual(CURRENT);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://frank-forecast.example-account.workers.dev/health',
      expect.objectContaining({ redirect: 'error' }),
    );
  });

  it('makes the best-effort deploy cleanup explicitly apply after production verification', async () => {
    const workflow = await readFile('.github/workflows/deploy.yml', 'utf8');
    const cleanupStart = workflow.indexOf('- name: Clean stale KV generations (best effort)');
    const verificationStart = workflow.indexOf(
      '- name: Verify production took the promoted version',
    );
    const pagesStart = workflow.indexOf('  deploy_pages:');
    const cleanupStep = workflow.slice(cleanupStart, pagesStart);

    expect(verificationStart).toBeGreaterThanOrEqual(0);
    expect(cleanupStart).toBeGreaterThan(verificationStart);
    expect(pagesStart).toBeGreaterThan(cleanupStart);
    expect(cleanupStep).toContain('run: npm run worker:gc-kv -- --apply');
    expect(cleanupStep).toContain('FRANK_WORKER_BASE_URL: ${{ vars.FRANK_WORKER_BASE_URL }}');
    expect(cleanupStep).toContain('continue-on-error: true');
  });

  it('parses only canonical FRANK generation-scoped keys', () => {
    expect(parseGenerationScopedKey(key(OLD))).toMatchObject({
      prefix: generationKeyPrefix(OLD),
      release: OLD,
    });
    expect(parseGenerationScopedKey('frank:forecast:horsens')).toBeNull();
    expect(parseGenerationScopedKey(
      key(OLD).replace('api1-model6%3Alegacy', 'api1-model6%3alegacy'),
    )).toBeNull();
    expect(parseGenerationScopedKey(`${generationKeyPrefix(OLD)}`)).toBeNull();
  });

  it('retains current plus exact N-1 and deletes only provably older generations', () => {
    const legacy = 'forecast:horsens';
    const malformed = `${FRANK_GENERATION_KEY_ROOT}not-a-release:key`;
    const plan = planWorkerKvGc({
      listedKeys: listed(key(CURRENT), key(PREVIOUS), key(OLD), legacy, malformed),
      currentRelease: CURRENT,
      auditedPreviousReleases: [PREVIOUS],
    });

    expect(plan.retainedPrefixes).toEqual([
      generationKeyPrefix(CURRENT),
      generationKeyPrefix(PREVIOUS),
    ]);
    expect(plan.deleteKeys).toEqual([key(OLD)]);
    expect(plan.ignoredKeys).toEqual([malformed, legacy].sort());
    expect(plan.stalePrefixes).toEqual([generationKeyPrefix(OLD)]);
  });

  it('retains one explicitly retired cross-API rollback and deletes older retired data', () => {
    const currentV2 = {
      ...CURRENT,
      apiSchemaVersion: 2,
      dataGenerationId: 'api2-model8',
    };
    const plan = planWorkerKvGc({
      listedKeys: listed(key(currentV2), key(PREVIOUS), key(OLD)),
      currentRelease: currentV2,
      auditedPreviousReleases: [PREVIOUS],
      retiredApiSchemaVersions: [1],
    });

    expect(plan.retainedPrefixes).toEqual([
      generationKeyPrefix(currentV2),
      generationKeyPrefix(PREVIOUS),
    ]);
    expect(plan.deleteKeys).toEqual([key(OLD)]);
  });

  it('refuses ambiguous same/newer or cross-API generations before deletion', () => {
    const sameModelOtherGeneration = {
      ...CURRENT,
      dataGenerationId: 'api1-model8-other',
    };
    const future = {
      ...CURRENT,
      modelRevision: 9,
      dataGenerationId: 'api1-model9',
    };
    const sameRevisionAsRetainedPrevious = {
      ...PREVIOUS,
      dataGenerationId: 'api1-model7-other',
    };
    const otherApi = {
      ...PREVIOUS,
      apiSchemaVersion: 2,
      dataGenerationId: 'api2-model7',
    };

    for (const release of [
      sameModelOtherGeneration,
      sameRevisionAsRetainedPrevious,
      future,
      otherApi,
    ]) {
      expect(() => planWorkerKvGc({
        listedKeys: listed(key(release)),
        currentRelease: CURRENT,
        auditedPreviousReleases: [PREVIOUS],
      })).toThrow('cannot be proven older');
    }
  });

  it('fails closed instead of guessing among multiple or unretired cross-API releases', () => {
    expect(() => planWorkerKvGc({
      listedKeys: [],
      currentRelease: CURRENT,
      auditedPreviousReleases: [PREVIOUS, OLD],
    })).toThrow('at most one audited previous generation');

    expect(() => planWorkerKvGc({
      listedKeys: [],
      currentRelease: CURRENT,
      auditedPreviousReleases: [{
        ...PREVIOUS,
        apiSchemaVersion: 2,
        dataGenerationId: 'api2-model7',
      }],
    })).toThrow('requires that API to be explicitly retired');

    expect(() => planWorkerKvGc({
      listedKeys: [],
      currentRelease: CURRENT,
      retiredApiSchemaVersions: [CURRENT.apiSchemaVersion],
    })).toThrow('Retired API schema retention policy is invalid');

    expect(() => planWorkerKvGc({
      listedKeys: [],
      currentRelease: CURRENT,
      auditedPreviousReleases: [{
        ...CURRENT,
        dataGenerationId: 'api1-model8-previous',
      }],
    })).toThrow('must have an older model revision');
  });

  it('is a dry run by default', async () => {
    const deleteKeysImpl = vi.fn();
    const result = await gcWorkerKv({
      contract: { release: CURRENT, auditedPreviousReleases: [PREVIOUS] },
      listKeysImpl: vi.fn().mockResolvedValue(listed(key(CURRENT), key(OLD))),
      deleteKeysImpl,
      logger: { info: vi.fn() },
    });

    expect(result.applied).toBe(false);
    expect(result.deleteKeys).toEqual([key(OLD)]);
    expect(deleteKeysImpl).not.toHaveBeenCalled();
  });

  it('passes explicit API retirement through the loaded cleanup contract', async () => {
    const currentV2 = {
      ...CURRENT,
      apiSchemaVersion: 2,
      dataGenerationId: 'api2-model8',
    };
    const result = await gcWorkerKv({
      contract: {
        release: currentV2,
        auditedPreviousReleases: [PREVIOUS],
        retiredApiSchemaVersions: [1],
      },
      listKeysImpl: vi.fn().mockResolvedValue(listed(key(currentV2), key(PREVIOUS), key(OLD))),
      deleteKeysImpl: vi.fn(),
      logger: { info: vi.fn() },
    });

    expect(result.retainedPrefixes).toEqual([
      generationKeyPrefix(currentV2),
      generationKeyPrefix(PREVIOUS),
    ]);
    expect(result.deleteKeys).toEqual([key(OLD)]);
  });

  it('reconfirms, deletes, and verifies the exact stale-key plan when apply is explicit', async () => {
    const listKeysImpl = vi.fn()
      .mockResolvedValueOnce(listed(key(CURRENT), key(PREVIOUS), key(OLD)))
      .mockResolvedValueOnce(listed(key(CURRENT), key(PREVIOUS), key(OLD)))
      .mockResolvedValueOnce(listed(key(CURRENT), key(PREVIOUS)));
    const deleteKeysImpl = vi.fn().mockResolvedValue(undefined);

    await expect(gcWorkerKv({
      apply: true,
      attestedActiveRelease: PREVIOUS,
      contract: { release: CURRENT, auditedPreviousReleases: [PREVIOUS] },
      listKeysImpl,
      deleteKeysImpl,
      logger: { info: vi.fn() },
    })).resolves.toMatchObject({ applied: true, deleteKeys: [key(OLD)] });
    expect(deleteKeysImpl).toHaveBeenCalledWith([key(OLD)]);
    expect(listKeysImpl).toHaveBeenCalledTimes(3);
  });

  it('re-attests after confirmation and aborts before deletion if production changed', async () => {
    const listKeysImpl = vi.fn()
      .mockResolvedValueOnce(listed(key(CURRENT), key(OLD)))
      .mockResolvedValueOnce(listed(key(CURRENT), key(OLD)));
    const deleteKeysImpl = vi.fn();
    const attestActiveReleaseImpl = vi.fn()
      .mockResolvedValueOnce(CURRENT)
      .mockResolvedValueOnce(OLD);

    await expect(gcWorkerKv({
      apply: true,
      attestActiveReleaseImpl,
      contract: { release: CURRENT, auditedPreviousReleases: [PREVIOUS] },
      listKeysImpl,
      deleteKeysImpl,
      logger: { info: vi.fn() },
    })).rejects.toThrow('outside the current/N-1 retention policy');

    expect(attestActiveReleaseImpl).toHaveBeenCalledTimes(2);
    expect(listKeysImpl).toHaveBeenCalledTimes(2);
    expect(deleteKeysImpl).not.toHaveBeenCalled();
  });

  it('aborts before mutation when the namespace changes during confirmation', async () => {
    const secondOldKey = key(OLD, 'ingredient:marine:water:location:vejle:config:v1');
    const listKeysImpl = vi.fn()
      .mockResolvedValueOnce(listed(key(CURRENT), key(OLD)))
      .mockResolvedValueOnce(listed(key(CURRENT), key(OLD), secondOldKey));
    const deleteKeysImpl = vi.fn();

    await expect(gcWorkerKv({
      apply: true,
      attestedActiveRelease: CURRENT,
      contract: { release: CURRENT, auditedPreviousReleases: [] },
      listKeysImpl,
      deleteKeysImpl,
      logger: { info: vi.fn() },
    })).rejects.toThrow('changed while the cleanup plan was being confirmed');
    expect(deleteKeysImpl).not.toHaveBeenCalled();
  });

  it('lists only the remote production binding under the generation root', async () => {
    const execFileImpl = vi.fn().mockResolvedValue({
      stdout: JSON.stringify(listed(key(CURRENT))),
      stderr: '',
    });

    await expect(listRemoteForecastKvKeys({ execFileImpl })).resolves.toEqual(
      listed(key(CURRENT)),
    );
    const args = execFileImpl.mock.calls[0][1] as string[];
    expect(args).toEqual(expect.arrayContaining([
      'kv', 'key', 'list', '--binding', FORECAST_KV_BINDING,
      '--remote', '--prefix', FRANK_GENERATION_KEY_ROOT,
    ]));
    expect(args).not.toContain('--local');
  });

  it('uses forced remote bulk deletion in Cloudflare-sized batches', async () => {
    const keys = Array.from(
      { length: MAX_BULK_DELETE_KEYS + 1 },
      (_, index) => key(OLD, `forecast:assembled:location:test-${index}:config:v1`),
    );
    const batches: string[][] = [];
    const execFileImpl = vi.fn(async (_file: string, args: string[]) => {
      const batchFile = args[4];
      batches.push(JSON.parse(await readFile(batchFile, 'utf8')));
      return { stdout: 'Success!', stderr: '' };
    });

    await deleteRemoteForecastKvKeys(keys, { execFileImpl });
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(MAX_BULK_DELETE_KEYS);
    expect(batches[1]).toHaveLength(1);
    for (const call of execFileImpl.mock.calls) {
      const args = call[1] as string[];
      expect(args).toEqual(expect.arrayContaining([
        'kv', 'bulk', 'delete', '--binding', FORECAST_KV_BINDING,
        '--remote', '--force',
      ]));
    }
  });

  it('defends the destructive adapter against legacy or duplicate keys', async () => {
    const execFileImpl = vi.fn();
    await expect(deleteRemoteForecastKvKeys(['forecast:horsens'], { execFileImpl }))
      .rejects.toThrow('only recognized FRANK generation-scoped keys');
    await expect(deleteRemoteForecastKvKeys([key(OLD), key(OLD)], { execFileImpl }))
      .rejects.toThrow('contain duplicates');
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('fails verification when stale keys remain after a successful bulk response', async () => {
    const snapshot = listed(key(CURRENT), key(OLD));
    const listKeysImpl = vi.fn().mockResolvedValue(snapshot);
    const deleteKeysImpl = vi.fn().mockResolvedValue(undefined);
    const sleepImpl = vi.fn().mockResolvedValue(undefined);

    await expect(gcWorkerKv({
      apply: true,
      attestedActiveRelease: CURRENT,
      contract: { release: CURRENT, auditedPreviousReleases: [] },
      listKeysImpl,
      deleteKeysImpl,
      verificationAttempts: 2,
      verificationDelayMs: 5,
      sleepImpl,
      logger: { info: vi.fn() },
    })).rejects.toThrow('verification still found 1 stale key(s) after 2 attempt(s)');
    expect(deleteKeysImpl).toHaveBeenCalledOnce();
    expect(sleepImpl).toHaveBeenCalledOnce();
    expect(sleepImpl).toHaveBeenCalledWith(5);
  });

  it('waits through an eventually-consistent stale relist without deleting twice', async () => {
    const staleSnapshot = listed(key(CURRENT), key(OLD));
    const listKeysImpl = vi.fn()
      .mockResolvedValueOnce(staleSnapshot)
      .mockResolvedValueOnce(staleSnapshot)
      .mockResolvedValueOnce(staleSnapshot)
      .mockResolvedValueOnce(listed(key(CURRENT)));
    const deleteKeysImpl = vi.fn().mockResolvedValue(undefined);
    const sleepImpl = vi.fn().mockResolvedValue(undefined);

    await expect(gcWorkerKv({
      apply: true,
      attestedActiveRelease: CURRENT,
      contract: { release: CURRENT, auditedPreviousReleases: [] },
      listKeysImpl,
      deleteKeysImpl,
      verificationAttempts: 3,
      verificationDelayMs: 7,
      sleepImpl,
      logger: { info: vi.fn() },
    })).resolves.toMatchObject({ applied: true, deleteKeys: [key(OLD)] });

    expect(deleteKeysImpl).toHaveBeenCalledOnce();
    expect(sleepImpl).toHaveBeenCalledOnce();
    expect(sleepImpl).toHaveBeenCalledWith(7);
    expect(listKeysImpl).toHaveBeenCalledTimes(4);
  });

  it('rejects a missing or out-of-policy release attestation before listing or deletion', async () => {
    const listKeysImpl = vi.fn();
    const deleteKeysImpl = vi.fn();

    await expect(gcWorkerKv({
      apply: true,
      contract: { release: CURRENT, auditedPreviousReleases: [PREVIOUS] },
      listKeysImpl,
      deleteKeysImpl,
      logger: { info: vi.fn() },
    })).rejects.toThrow('requires an attested captured Worker release');

    await expect(gcWorkerKv({
      apply: true,
      attestedActiveRelease: OLD,
      contract: { release: CURRENT, auditedPreviousReleases: [PREVIOUS] },
      listKeysImpl,
      deleteKeysImpl,
      logger: { info: vi.fn() },
    })).rejects.toThrow('outside the current/N-1 retention policy');

    expect(listKeysImpl).not.toHaveBeenCalled();
    expect(deleteKeysImpl).not.toHaveBeenCalled();
  });
});
