import { Hono } from "hono";
import { vtopPostForm, readText, cookieHeader, formParams } from "../../lib/vtop";
import { formatVtopDateIST, parseBiometricList, type BiometricDay } from "../../lib/parsers/biometric";

export const biometricRoute = new Hono();

biometricRoute.post("/biometric", async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as {
      cookies?: string | string[];
      authorizedID?: string;
      csrf?: string;
      days?: number;
      fromDate?: string;
    };

    const cookieValue = cookieHeader({ cookies: body.cookies });
    const { authorizedID, csrf, days, fromDate } = body;

    if (!csrf || !authorizedID || !cookieValue) {
      return c.json({ success: false, error: "Missing cookies, csrf, or authorizedID" }, { status: 400 });
    }

    const dates: string[] = [];
    if (typeof fromDate === "string" && fromDate.trim()) {
      dates.push(fromDate.trim());
    } else {
      const count = Math.min(30, Math.max(1, Number(days) || 7));
      const now = new Date();
      for (let i = 0; i < count; i++) {
        const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
        dates.push(formatVtopDateIST(d));
      }
    }

    const results = await Promise.all(
      dates.map(async (dateStr): Promise<BiometricDay | null> => {
        const resp = await vtopPostForm(
          "/vtop/getStudViewBioList",
          formParams({
            authorizedID: String(authorizedID),
            fromDate: dateStr,
            _csrf: String(csrf),
            x: Date.now().toString(),
          }),
          { cookies: cookieValue, timeoutMs: 20_000 }
        );

        const biometric = parseBiometricList(await readText(resp));
        return biometric.length > 0 ? { date: dateStr, biometric } : null;
      })
    );

    const BioMetricData = results.filter((d): d is BiometricDay => d !== null);
    return c.json({ success: true, BioMetricData });
  } catch (err: unknown) {
    console.error("biometric error:", err instanceof Error ? err.message : String(err));
    return c.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
});
