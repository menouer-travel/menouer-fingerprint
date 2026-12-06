// Menouer Travel — ZKTeco ADMS receiver (Vercel serverless)
// vercel.json rewrites /iclock/* to this function.
const SB = "https://nrvdivbzpfnvdvjpwode.supabase.co/rest/v1";
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5ydmRpdmJ6cGZudmR2anB3b2RlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU4MTIzOTAsImV4cCI6MjExMTM4ODM5MH0.pZVntOG8CN1s9f7B6I6tuzCtcJur_IHwk3RRCuRAvu0";

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(""));
  });
}

module.exports = async (req, res) => {
  const u = new URL(req.url, "https://x.local");
  const sn = u.searchParams.get("SN") || "";
  const isCdata = (u.pathname || "").includes("cdata") || u.searchParams.get("table");
  if (req.method === "GET" && isCdata) {
    const body = [
      "GET OPTION FROM: " + sn,
      "ATTLOGStamp=None",
      "OPERLOGStamp=None",
      "ATTPHOTOStamp=None",
      "ErrorDelay=30",
      "Delay=10",
      "TransTimes=00:00;23:59",
      "TransInterval=1",
      "TransFlag=TransData AttLog",
      "TimeZone=1",
      "Realtime=1",
      "Encrypt=None",
    ].join("\n");
    res.setHeader("Content-Type", "text/plain");
    res.status(200).send(body);
    return;
  }
  if (req.method === "POST") {
    const text = await readBody(req);
    const table = u.searchParams.get("table") || "";
    if (table === "ATTLOG" || isCdata) {
      const rows = [];
      for (const line of text.split(/\r?\n/)) {
        const parts = line.split("\t");
        if (parts.length >= 2) {
          const uid = (parts[0] || "").trim();
          const ts = (parts[1] || "").trim();
          if (uid && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ts)) {
            rows.push({ device_user_id: uid, punch_at: ts.replace(" ", "T") + "+01:00" });
          }
        }
      }
      if (rows.length) {
        try {
          await fetch(SB + "/fingerprint_punches?on_conflict=device_user_id,punch_at", {
            method: "POST",
            headers: {
              apikey: ANON,
              Authorization: "Bearer " + ANON,
              "Content-Type": "application/json",
              Prefer: "resolution=ignore-duplicates,return=minimal",
            },
            body: JSON.stringify(rows),
          });
        } catch (e) {}
      }
    }
    res.setHeader("Content-Type", "text/plain");
    res.status(200).send("OK");
    return;
  }
  res.setHeader("Content-Type", "text/plain");
  res.status(200).send("OK");
};
