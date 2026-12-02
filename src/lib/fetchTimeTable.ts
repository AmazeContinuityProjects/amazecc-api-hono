/**
 * Timetable fetch — one POST to /vtop/processViewTimeTable, parse the course
 * info table. Same parsing as the original; axios swapped for fetch.
 *
 * VTOP's timetable response now renders the Course cell as stacked <p> blocks
 * ("CODE - Title" on one line, "( Component Type )" on the next) and has grown
 * the table with attendance columns (Registered / Updated Date & Time,
 * Attendance Date / Type, Status & Ref. No.). Block-level <p> whitespace must be
 * collapsed, and the component type inside the parentheses decides the (L)/(T)
 * suffix on the course code.
 */
import * as cheerio from "cheerio";
import { vtopPostForm, readText, cookieHeader, formParams } from "./vtop";
import { courseItem } from "../types/data/attendance";

/** Collapse stacked block whitespace ("<p>A</p><p>B</p>" -> "A B") and trim. */
function clean(value: cheerio.Cheerio<any>): string {
  return value.text().replace(/\s+/g, " ").trim();
}

/** Pull the parenthesised component type, e.g. " Theory Only " from "( Theory Only )". */
function componentType(courseCell: string): string {
  const match = courseCell.match(/\(([^)]*)\)/);
  return match ? match[1]!.trim() : "";
}

/** Parse the /vtop/processViewTimeTable response course-info table. */
export function parseTimetableHtml(html: string): courseItem[] {
  const $$$ = cheerio.load(html);

  const courseInfo: courseItem[] = [];
  $$$("table.table").each((_, table) => {
    $$$(table)
      .find("tbody tr")
      .each((_, row) => {
        const cells = $$$(row).find("td");
        const courseCell = clean($$$(cells[2]));
        // Data rows carry >= 9 cells; headers use <th> and summary rows (e.g.
        // "Total Number Of Credits") collapse to a single <td>.
        if (cells.length < 9 || !courseCell) return;

        const slotVenueCell = clean($$$(cells[7]));
        const typeLabel = componentType(courseCell);
        const isLab = /^L/i.test(slotVenueCell) || /lab/i.test(typeLabel);

        courseInfo.push({
          slNo: clean($$$(cells[0])),
          course: courseCell,
          courseCode: (courseCell.split(" ")[0] || "") + (isLab ? "(L)" : "(T)"),
          LTPJC: clean($$$(cells[3])),
          category: clean($$$(cells[4])),
          classId: clean($$$(cells[6])),
          slotVenue: slotVenueCell,
          facultyDetails: clean($$$(cells[8])),
        });
      });
  });

  return courseInfo;
}

export default async function fetchTimetable(
  cookies: string | string[],
  authorizedID: string,
  csrf: string,
  semesterId: string
): Promise<courseItem[]> {
  const res = await vtopPostForm(
    "/vtop/processViewTimeTable",
    formParams({
      authorizedID: String(authorizedID),
      semesterSubId: String(semesterId ?? ""),
      _csrf: String(csrf),
      x: Date.now().toString(),
    }),
    { cookies: cookieHeader({ cookies }), timeoutMs: 20_000 }
  );

  const html = await readText(res);

  return parseTimetableHtml(html);
}
