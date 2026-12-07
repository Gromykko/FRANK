import type { ReleaseMetadata } from '../src/features/forecast/releaseContract';

export const MAX_READINESS_BODY_BYTES: number;
export function requireCandidateVersion(value: unknown): string;
export function assertReadyRelease(response: Response, bodyRelease: unknown, expectedRelease: Readonly<ReleaseMetadata>, versionId: string): void;
export function readReadinessJson(response: Response, maxBytes: number): Promise<unknown>;

export interface ProductionReadinessOptions {
  baseUrl?: string;
  expectedVersionId?: string;
  expectedRelease?: Readonly<ReleaseMetadata>;
  locationIds?: readonly string[];
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  sleepImpl?: (ms: number) => Promise<void>;
  logger?: { info: (...values: unknown[]) => void };
}

export function verifyProductionWorker(options?: ProductionReadinessOptions): Promise<void>;
