// Menouer Travel — ZKTeco ADMS receiver (Deno Deploy)
// The office fingerprint device pushes every punch here (HTTPS, ADMS mode);
// punches are stored raw in Supabase table fingerprint_punches and the
// platform-side aggregator turns them into attendance rows.
const SB = "https://nrvdivbzpfnvdvjpwode.supabase.co/rest/v1";
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5ydmRpdmJ6cGZudmR2anB3b2RlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU4MTIzOTAsImV4cCI6MjExMTM4ODM5MH0.pZVntOG8CN1s9f7B6I6tuzCtcJur_IHwk3RRCuRAvu0";

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const path = url.pathname;
  const sn = url.searchParams.get("SN") || "";
  if (path.endsWith("/iclock/cdata") && req.method === "GET") {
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
    return new Response(body, { headers: { "Content-Type": "text/plain" } });
  }
  if (path.endsWith("/iclock/cdata") && req.method === "POST") {
    const text = await req.text();
    const table = url.searchParams.get("table") || "";
    if (table === "ATTLOG") {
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
      }
    }
    return new Response("OK", { headers: { "Content-Type": "text/plain" } });
  }
  if (path.includes("/iclock/")) {
    return new Response("OK", { headers: { "Content-Type": "text/plain" } });
  }
  return new Response("Menouer fingerprint receiver — OK", { status: 200 });
});
