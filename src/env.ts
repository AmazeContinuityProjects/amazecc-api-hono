/**
 * Worker environment plumbing.
 *
 * Shared libs (db, mask, auth) are called from route handlers but cannot see
 * Hono's `c.env`. Workers populate bindings per-fetch; we stash them on a
 * module-level singleton at the entry point instead of threading them through
 * every call site. Module state is per-isolate and never shared across
 * tenants of the same deployment.
 */

export interface WorkerEnv {
  /** Dedicated service-data D1 database. AUTH_DB remains isolated for Better Auth. */
  APP_DB?: D1Database;
  /** Cloudflare Queue for asynchronous background ingestion and syncing. */
  SYNC_QUEUE?: Queue<any>;
  /**
   * Native Cloudflare R2 bucket for QBank papers (papers/<id>.pdf). Preferred
   * storage backend; falls back to B2_* S3-compatible credentials when unset.
   */
  PAPERS_BUCKET?: R2Bucket;
  /**
   * Shared amazecc-auth D1 database. Amaze ID users/sessions are looked up
   * here; there is no per-service identity store.
   */
  AUTH_DB?: D1Database;
  ADMIN_SECRET?: string;
  /** Optional legacy key, read only while re-keying old promotion rows. */
  ID_SALT?: string;
  ADMIN_VTOP_IDS?: string;
  TRUSTED_IP_HEADER?: string;
  VTOP_BASE_URL?: string;
  /** AmazeCC-API origin serving cohort marks stats for /api/services/curves. */
  AMAZECC_API_BASE_URL?: string;
  VAPID_PRIVATE_KEY?: string;
  NEXT_PUBLIC_VAPID_PUBLIC_KEY?: string;
  CRON_SECRET?: string;
  /** B2 / S3-compatible storage for qbank admin + papers (aws4fetch signed). */
  B2_REGION?: string;
  B2_ENDPOINT?: string;
  B2_ACCESS_KEY_ID?: string;
  B2_SECRET_ACCESS_KEY?: string;
  B2_BUCKET_NAME?: string;
}

let current: WorkerEnv = {};

export function setWorkerEnv(env: WorkerEnv): void {
  current = env;
}

export function getWorkerEnv(): WorkerEnv {
  return current;
}
