/**
 * POST /api/remote/attendance - attendance view + timetable merge + per-course
 * detail drill-down. I/O-bound; the parsing is cheerio but the pages are small.
 *
 * FFCS enrollment: whenever a user fetches attendance, we record their
 * enrollment for each course in the social FFCS tables (ffcs_classes,
 * ffcs_class_registrations) keyed by reg_no. If the student has no
 * student_profiles row yet, we create a partial Amaze ID account
 * (claim_status = 'incomplete') from their reg number. They can later claim
 * their Amaze ID at auth.amazecc.com/auth, which links D1 users.sub to this
 * reg_no via linkAmazeSub.
 */
import { Hono } from "hono";
import {
  vtopPostForm,
  readText,
  cookieHeader,
  formParams,
} from "../../lib/vtop";
import {
  parseAttendanceHtml,
  parseAttendanceDetailHtml,
  extractDetailKey,
  extractLegacyDetailKey,
} from "../../lib/parseAttendance";
import fetchTimetable from "../../lib/fetchTimeTable";
import { attendanceItem, courseItem } from "../../types/data/attendance";
import { getMarks } from "../../lib/marks.htmlparser2";
import { ownerKeyFor } from "../../lib/marksStats";
import {
  computeClassesFingerprint,
  shouldSkipClassesSync,
  recordClassesSynced,
} from "../../lib/ingestionCache";
import { enqueueSyncJob } from "../../lib/syncQueue";

export const attendanceRoute = new Hono();

async function batchAll<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number
): Promise<R[]> {
  const results: R[] = [];
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i]!);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function mergeAttendanceWithTimetable(attendance: attendanceItem[], timetable: courseItem[]): attendanceItem[] {
  const merged: attendanceItem[] = [];

  timetable.forEach((tt) => {
    const ttCourseCode = tt.courseCode.trim();
    const attEntry = attendance.find(
      (att) => (att?.courseCode?.split(" ")[0] ?? "").trim() === ttCourseCode
    );

    const cleanedVenue = tt.slotVenue
      ? (() => {
          const cleaned = tt.slotVenue.replace(/\s+/g, " ").trim();
          const matches = cleaned.match(/[A-Z]+\d*\s*-\s*\d+\s*[A-Z]?/g);
          return matches ? matches[matches.length - 1] : null;
        })()
      : null;

    if (attEntry) {
      merged.push({
        ...attEntry,
        classId: tt.classId,
        credits: tt.LTPJC?.split(" ")[4] || null,
        slotVenue: cleanedVenue,
        category: tt.category || null,
      });
    } else {
      merged.push({
        slNo: null,
        courseCode: tt.courseCode,
        courseTitle: tt.course,
        courseType: null,
        slotName: "NILL",
        faculty: tt.facultyDetails || null,
        registrationDate: null,
        attendanceDate: null,
        attendedClasses: null,
        totalClasses: null,
        attendancePercentage: null,
        viewLink: null,
        classId: tt.classId,
        credits: tt.LTPJC?.split(" ")[4] || null,
        slotVenue: cleanedVenue,
        category: tt.category || null,
      });
    }
  });
  return merged;
}

async function fetchMarksForResponse(
  cookies: string,
  authorizedID: string,
  csrf: string,
  semesterId: string,
  courseInfo: courseItem[],
): Promise<Awaited<ReturnType<typeof getMarks>>> {
  const courseCreditMap: Record<string, number> = {};
  for (const course of courseInfo) {
    const credits = parseFloat(course.LTPJC?.split(" ")[4] || "0");
    if (!Number.isFinite(credits)) continue;
    const code = course.courseCode.trim();
    // parseTimetableHtml already appends (T) / (L) to courseCode — do not append again,
    // otherwise marks lookups miss and every course reports 0 credits.
    courseCreditMap[code] = credits;
  }

  const marksResult = await getMarks(cookies, authorizedID, csrf, semesterId, courseCreditMap);
  if (typeof marksResult === "string") return marksResult;

  // Cohort marks statistics are single-sourced from AmazeCC-API, whose own
  // attendance route ingests server-side; Hono no longer ingests marks into
  // D1. The marks payload above is still returned to the caller unchanged.
  return marksResult;
}

attendanceRoute.post("/attendance", async (c) => {
  try {
    const { cookies, authorizedID, csrf, semesterId } = (await c.req
      .json()
      .catch(() => ({}))) as Record<string, unknown>;

    const cookieHeaderValue = cookieHeader({ cookies: cookies as string | string[] | undefined });

    if (!csrf || !authorizedID) {
      return c.json({ success: false, error: "Cannot find _csrf or authorizedID" }, 400);
    }

    const ttRes = await vtopPostForm(
      "/vtop/processViewStudentAttendance",
      formParams({
        authorizedID: String(authorizedID),
        semesterSubId: String(semesterId ?? ""),
        _csrf: String(csrf),
        x: Date.now().toString(),
      }),
      { cookies: cookieHeaderValue, timeoutMs: 20_000 }
    );
    const ttHtml = await readText(ttRes);

    const courseInfo: courseItem[] = await fetchTimetable(
      cookieHeaderValue,
      String(authorizedID),
      String(csrf),
      String(semesterId ?? "")
    );

    let marksRes: Awaited<ReturnType<typeof getMarks>>;
    try {
      marksRes = await fetchMarksForResponse(
        cookieHeaderValue,
        String(authorizedID),
        String(csrf),
        String(semesterId ?? ""),
        courseInfo,
      );
    } catch (err) {
      console.error(
        "[attendance] marks fetch failed:",
        err instanceof Error ? err.message : String(err),
      );
      marksRes = err instanceof Error ? err.message : String(err);
    }

    // Enroll the authenticated VTOP register number directly into APP_DB FFCS data.
    try {
      const regNo = String(authorizedID).trim().toUpperCase();
      const semester = String(semesterId ?? "").trim().toUpperCase();
      if (!semester) throw new Error("semesterId is required for FFCS enrollment");

      const coursesWithClassId = courseInfo.filter((course) => course.classId);
      const classesFingerprint = computeClassesFingerprint(coursesWithClassId);

      // If courses for this student and semester haven't changed today, skip redundant D1 reads/writes
      if (!(await shouldSkipClassesSync(regNo, semester, classesFingerprint))) {
        const ownerKey = await ownerKeyFor(regNo);
        await enqueueSyncJob({
          type: "SYNC_CLASSES",
          regNo,
          semesterId: semester,
          fingerprint: classesFingerprint,
          ownerKey,
          courses: coursesWithClassId.map((course) => ({
            classId: course.classId,
            courseCode: course.courseCode.trim(),
            courseTitle: course.course,
            courseType: course.category || "",
            slot: course.slotVenue || "",
            faculty: course.facultyDetails || "",
            credits: course.LTPJC?.split(" ")[4] || "",
            room: course.slotVenue || "",
          })),
          timestamp: Date.now(),
        });
        await recordClassesSynced(regNo, semester, classesFingerprint);
      }
    } catch (err) {
      console.error("[attendance] FFCS enrollment failed:", err);
      // Keep the attendance response available if the optional enrollment write fails.
    }

    const attendance: attendanceItem[] = parseAttendanceHtml(ttHtml);

    const mergedAttendance: attendanceItem[] = mergeAttendanceWithTimetable(attendance, courseInfo);

    async function fetchDetail(course: attendanceItem): Promise<attendanceItem> {
      if (!course.viewLink || typeof course.viewLink !== "string") return course;

      const key = extractDetailKey(course.viewLink);
      const legacyKey = key ? null : extractLegacyDetailKey(course.viewLink);
      if (!key && !legacyKey) return course;

      try {
        const attendanceRes = await vtopPostForm(
          "/vtop/processViewAttendanceDetail",
          formParams({
            _csrf: String(csrf),
            authorizedID: String(authorizedID),
            x: Date.now().toString(),
            ...(key
              ? {
                  semesterSubId: key.semesterSubId,
                  registerNumber: key.registerNumber || String(authorizedID),
                  courseId: key.courseId,
                  courseType: key.courseType,
                }
              : { classId: legacyKey!.classId, slotName: legacyKey!.slotName }),
          }),
          { cookies: cookieHeaderValue, timeoutMs: 20_000 }
        );

        const detail = parseAttendanceDetailHtml(await readText(attendanceRes));
        course.viewLink = detail.entries as unknown as typeof course.viewLink;
        if (detail.registrationDate) course.registrationDate = detail.registrationDate;
        if (detail.attendanceDate) course.attendanceDate = detail.attendanceDate;
      } catch (err: unknown) {
        console.error(
          `Failed fetching detail for ${course.courseCode}`,
          err instanceof Error ? err.message : String(err)
        );
      }

      return course;
    }

    const detailedAttendance: attendanceItem[] = await batchAll(mergedAttendance, fetchDetail, 3);

    return c.json(
      { attRes: { semester: semesterId, attendance: detailedAttendance }, marksRes },
      { status: 200 }
    );
  } catch (err: unknown) {
    console.error(err);
    return c.json({ success: false, error: "Internal server error" }, { status: 500 });
  }
});
