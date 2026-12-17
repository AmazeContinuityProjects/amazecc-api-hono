/**
 * POST /api/services/curves — class-cohort statistics (the "curve") + classmates.
 *
 * Auth (either one):
 *   1. VTOP Auth: body { cookies, authorizedID, csrf } → call VTOP profile → reg_no
 *   2. AmazeID: header Authorization: DPoP <token> → verifyAmazeSession → vtopRegNo → reg_no
 *
 * Body: { classIds[]?, classId?, scope?, assessmentKey?, semesterId? }
 *   - scope: "overall" | "assessment" (default "overall")
 *   - assessmentKey: required when scope === "assessment"
 *   - classIds: batch mode for the app's cohort-statistics view; stats are
 *     proxied from AmazeCC-API (the single source) and both overall and
 *     per-assessment stats return.
 *
 * Returns (single class):
 *   { success, classId, stats, classmates }
 *
 * Returns (batch):
 *   { success, stats: { [classId]: { count, mean, sd, assessments } } }
 *
 * Classmates = every other student enrolled in the same class_id
 * (from ffcs_class_registrations), joined with student_profiles for names.
 */
import { Hono } from "hono";
import { getClientIp, checkRateLimit, rateLimitResponse } from "../../lib/rateLimit";
import { publicErrorMessage } from "../../lib/publicError";
import { getWorkerEnv } from "../../env";
import {
  verifyAmazeSession,
  adminUnauthorized,
} from "../../lib/amazeId";
import {
  vtopPostForm,
  readText,
  cookieHeader,
  formParams,
} from "../../lib/vtop";
import { parseStudentProfile } from "../../lib/parsers/student-profile";
import { ensureSchema } from "../../lib/marksStats";
import { ensureFfcsSemesterInD1, readD1Registrations } from "../../lib/socialD1";
import { getStudentProfileByRegNo } from "../../lib/student-profiles";

export const curvesRouter = new Hono();

const ROSTER_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const classRosterCache = new Map<string, { roster: Array<{ reg_no: string; display_name: string | null }>; expiresAt: number }>();

function fail(status: number, error: string, extra?: Record<string, unknown>) {
  return Response.json({ success: false, error, ...extra }, { status });
}

/** AmazeCC-API origin for cohort stats (single source; see wrangler vars). */
function getAmazeccApiBaseUrl(): string {
  const raw = getWorkerEnv().AMAZECC_API_BASE_URL || "https://api.amazecc.com";
  return raw.replace(/\/+$/, "");
}

type UpstreamAssessmentStats = {
  count: number;
  mean: number;
  sd: number;
  component?: string;
  title?: string;
};
type UpstreamClassStats = {
  count: number;
  mean: number;
  sd: number;
  assessments: Record<string, UpstreamAssessmentStats>;
};

// AmazeCC-API allows 60 requests/min/IP and every caller behind this worker
// shares one egress IP, so successful reads are cached briefly per isolate
// (and concurrent identical reads deduped) to keep upstream pressure low.
const UPSTREAM_STATS_CACHE_TTL_MS = 120_000;
const upstreamStatsCache = new Map<
  string,
  { stats: Record<string, UpstreamClassStats>; expiresAt: number }
>();
const upstreamStatsInflight = new Map<string, Promise<Record<string, UpstreamClassStats>>>();

async function fetchUpstreamStats(
  classIds: string[],
): Promise<Record<string, UpstreamClassStats>> {
  const cacheKey = [...classIds].sort().join(",");
  const cached = upstreamStatsCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) return cached.stats;
  const inflight = upstreamStatsInflight.get(cacheKey);
  if (inflight) return inflight;

  const pending = (async () => {
    const res = await fetch(`${getAmazeccApiBaseUrl()}/api/marks/stats`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ classIds }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = (await res
      .json()
      .catch(() => null)) as {
      success?: boolean;
      stats?: Record<string, UpstreamClassStats>;
    } | null;
    if (
      !res.ok ||
      !payload?.success ||
      typeof payload.stats !== "object" ||
      payload.stats === null
    ) {
      throw new Error(`upstream marks stats failed: HTTP ${res.status}`);
    }
    const stats = payload.stats;
    for (const id of classIds) {
      stats[id] ??= { count: 0, mean: 0, sd: 0, assessments: {} };
    }
    if (upstreamStatsCache.size > 500) upstreamStatsCache.clear();
    upstreamStatsCache.set(cacheKey, {
      stats,
      expiresAt: Date.now() + UPSTREAM_STATS_CACHE_TTL_MS,
    });
    return stats;
  })();
  upstreamStatsInflight.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    upstreamStatsInflight.delete(cacheKey);
  }
}

type RequestBody = {
  cookies?: string | string[];
  authorizedID?: string;
  csrf?: string;
  semesterId?: string;
  classIds?: string[];
  classId?: string;
  scope?: "overall" | "assessment";
  assessmentKey?: string;
};

/** Resolve the caller's reg_no from either VTOP session or Amaze ID session. */
async function resolveRegNo(
  authHeader: string,
  body: RequestBody,
): Promise<string | null> {
  // 1. AmazeID auth via DPoP
  if (authHeader.toLowerCase().startsWith("dpop ")) {
    // verifyAmazeSession needs the raw Request; we pass it via closure below.
    return null; // handled in route handler to access c.req.raw
  }

  // 2. VTOP Auth via body credentials
  const cookieHeaderValue = cookieHeader({ cookies: body.cookies });
  if (!cookieHeaderValue || !body.authorizedID || !body.csrf) return null;

  try {
    const profileRes = await vtopPostForm(
      "/vtop/studentsRecord/StudentProfileAllView",
      formParams({
        verifyMenu: "true",
        authorizedID: String(body.authorizedID),
        _csrf: String(body.csrf),
        nocache: Date.now().toString(),
      }),
      { cookies: cookieHeaderValue, timeoutMs: 20_000 },
    );
    const profile = parseStudentProfile(await readText(profileRes));
    const regNo = profile.registerNo || profile.applicationNumber;
    return regNo ? regNo.trim().toUpperCase() : null;
  } catch {
    return null;
  }
}

curvesRouter.post("/curves", async (c) => {
  const ip = getClientIp(c.req.raw);
  const rl = checkRateLimit(`curves:${ip}`, 60, 60_000);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterMs);

  const authHeader = c.req.raw.headers.get("authorization") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as RequestBody;

  try {
    if (body.classIds !== undefined) {
      if (!Array.isArray(body.classIds) || body.classIds.length > 100) {
        return fail(400, "invalid_classIds", {
          detail: "classIds must be an array containing at most 100 class ids",
        });
      }

      const requested = Array.from(
        new Set(
          body.classIds.filter(
            (id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64,
          ),
        ),
      );
      if (requested.length === 0) {
        return fail(400, "no_valid_classIds", { detail: "No usable class ids were provided" });
      }

      // Cohort aggregates are public and single-sourced from AmazeCC-API; the
      // caller's identity buys nothing here, so resolving it (a VTOP profile
      // call) is skipped entirely on this path.
      const stats = await fetchUpstreamStats(requested);
      return c.json({ success: true, stats }, { status: 200 });
    }

    await ensureSchema();

    // Identity is optional: aggregate cohort stats are public. A resolved reg_no
    // is only used to exclude the caller from the classmates list when supplied.
    let regNo: string | null = null;
    if (authHeader.toLowerCase().startsWith("dpop ")) {
      const identity = await verifyAmazeSession(c.req.raw);
      if (identity?.vtopRegNo) regNo = identity.vtopRegNo.trim().toUpperCase();
    } else {
      regNo = await resolveRegNo(authHeader, body);
    }

    const { classId, scope = "overall", assessmentKey, semesterId } = body;
    if (!classId || typeof classId !== "string") {
      return fail(400, "missing_classId", { detail: "classId is required" });
    }

    // Cohort aggregates are public; no enrollment gate.
    const semester = semesterId?.trim() || "";
    const db = getWorkerEnv().APP_DB;
    if (!db) throw new Error("APP_DB is not configured");
    if (semester) await ensureFfcsSemesterInD1(semester);

    // ── Curve stats (proxied from AmazeCC-API; classmates remain D1-backed) ──
    const cohort = (await fetchUpstreamStats([classId]))[classId]!;
    let stats: { count: number; mean: number; sd: number; component?: string; title?: string };
    if (scope === "assessment") {
      if (!assessmentKey) {
        return fail(400, "missing_assessmentKey", {
          detail: "assessmentKey is required when scope is 'assessment'",
        });
      }
      stats = cohort.assessments[assessmentKey] ?? { count: 0, mean: 0, sd: 0 };
    } else {
      stats = { count: cohort.count, mean: cohort.mean, sd: cohort.sd };
    }

    // ── Classmates: every other student in the same class (joined with profiles in 1 query) ──
    const rosterKey = `${semester}::${classId}`;
    const now = Date.now();
    let allClassmates: Array<{ reg_no: string; display_name: string | null }>;

    const cachedRoster = classRosterCache.get(rosterKey);
    if (cachedRoster && now < cachedRoster.expiresAt) {
      allClassmates = cachedRoster.roster;
    } else {
      const classmatesQuery = semester
        ? `SELECT r.register_no, COALESCE(p.display_name, r.display_name, '') as display_name
           FROM ffcs_class_registrations r
           LEFT JOIN student_profiles p ON p.reg_no = r.register_no
           WHERE r.semester_id = ? AND r.class_id = ?`
        : `SELECT r.register_no, COALESCE(p.display_name, r.display_name, '') as display_name
           FROM ffcs_class_registrations r
           LEFT JOIN student_profiles p ON p.reg_no = r.register_no
           WHERE r.class_id = ?`;
      const classmatesParams = semester ? [semester, classId] : [classId];
      const { results: classmateRows } = await db.prepare(classmatesQuery).bind(...classmatesParams)
        .all<{ register_no: string; display_name: string | null }>();
      allClassmates = classmateRows.map((r) => ({
        reg_no: r.register_no,
        display_name: r.display_name || null,
      }));
      if (classRosterCache.size >= 5000) classRosterCache.clear();
      classRosterCache.set(rosterKey, { roster: allClassmates, expiresAt: now + ROSTER_CACHE_TTL_MS });
    }

    const classmates = allClassmates.filter((c) => c.reg_no !== regNo);
    classmates.sort((a, b) => (a.display_name || "").localeCompare(b.display_name || "") || a.reg_no.localeCompare(b.reg_no));

    return c.json(
      {
        success: true,
        classId,
        semesterId: semester || null,
        stats,
        classmates,
      },
      { status: 200 },
    );
  } catch (err: unknown) {
    console.error("[curves] error:", err instanceof Error ? err.message : String(err));
    return fail(500, "curves_read_failed", {
      detail: publicErrorMessage(err, "Internal database error"),
    });
  }
});
