// Menouer Travel — ZKTeco ADMS receiver (Vercel serverless)
// vercel.json rewrites /iclock/* to this function.
//
// Paths:
//  - GET  /iclock/cdata       → device handshake (options block)
//  - POST /iclock/cdata?table=ATTLOG → punch ingestion (unchanged)
//  - GET  /iclock/getrequest  → ADMS command queue delivery (added 2026-12-08)
//  - POST /iclock/devicecmd  → device command acknowledgements (added 2026-12-08)
//  - POST /iclock/cdata?table=USERINFO → device user-list upload capture
//        (added 2026-12-08: answers to DATA QUERY USERINFO commands; stored in
//        activity_log channel="userinfo", axis="USERINFO-<SN>", party=<PIN>,
//        result=<parsed name>, activity=<raw line> || <parsed JSON>)
//  - POST /iclock/cdata?table=OPERLOG → raw operation-log capture
//        (activity_log channel="operlog", axis="OPERLOG-<SN>")
//
// Command queue store (no dedicated table exists in Supabase): activity_log rows.
//   Command row : axis="DEVCMD-<pin>", channel="devicecmd", result="pending",
//                 party = target ("ALL" or a device SN),
//                 activity = raw device payload WITHOUT the "C:<id>:" prefix,
//                 e.g. DATA UPDATE USERINFO PIN=12\tName=TOUMI INSAF\tPri=0...
//                 The protocol command id IS the activity_log row id.
//   Sent marker : axis="DEVCMD-SENT-<cmdRowId>", party=<SN>, result="sent"
//                 (written by this endpoint on each delivery; redelivery to the
//                 same device is throttled to once per REDELIVER_MS until acked)
//   Ack row     : axis="DEVCMD-ACK-<cmdRowId>", party=<SN>, result="Return=<code>",
//                 activity = raw ack fragment (truncated)
//   Void row    : axis="DEVCMD-VOID-<cmdRowId>", result="void"
//                 (any writer may void a queued command by POSTing this row;
//                 voided commands are never delivered)
// Delivery rule for device SN: target is ALL or this SN, not voided, not acked
// by this SN, and not sent to this SN within REDELIVER_MS. Max 10 per poll.
const SB = "https://nrvdivbzpfnvdvjpwode.supabase.co/rest/v1";
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5ydmRpdmJ6cGZudmR2anB3b2RlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU4MTIzOTAsImV4cCI6MjExMTM4ODM5MH0.pZVntOG8CN1s9f7B6I6tuzCtcJur_IHwk3RRCuRAvu0";

const REDELIVER_MS = 15 * 60 * 1000; // re-offer an unacked command to a device at most every 15 min
const CMD_MAX_AGE_MS = 30 * 24 * 3600 * 1000; // never deliver commands older than 30 days
const MAX_CMDS_PER_POLL = 10;

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(""));
  });
}

function algiersDateStr(d) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Algiers" }).format(d);
  } catch (e) {
    return d.toISOString().slice(0, 10);
  }
}

async function sbGet(path) {
  const r = await fetch(SB + path, {
    headers: { apikey: ANON, Authorization: "Bearer " + ANON },
  });
  if (!r.ok) return [];
  const j = await r.json().catch(() => []);
  return Array.isArray(j) ? j : [];
}

async function sbPost(table, row) {
  try {
    await fetch(SB + "/" + table, {
      method: "POST",
      headers: {
        apikey: ANON,
        Authorization: "Bearer " + ANON,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(row),
    });
  } catch (e) {}
}

function logRow(axis, party, result, activity) {
  return {
    log_date: algiersDateStr(new Date()),
    axis: axis,
    activity: activity || "",
    party: party || "",
    channel: "devicecmd",
    result: result || "",
    next_step: null,
    created_by: null,
  };
}

// Same row shape as logRow but for the capture channels (userinfo / operlog).
function captureRow(channel, axis, party, result, activity) {
  const r = logRow(axis, party, result, activity);
  r.channel = channel;
  return r;
}

// Parse one USERINFO upload line. Firmwares send either key=value pairs
// (tab-separated, sometimes space-separated) or the classic positional
// tab format: PIN \t Name \t Pri \t Passwd \t Card \t Grp \t TZ.
// Returns null when no numeric PIN can be found.
function parseUserInfoLine(line) {
  const raw = String(line || "").trim();
  if (!raw) return null;
  let body = raw.replace(/^(USERINFO|USER)\s+/i, "");
  let pin = "", name = "", pri = "", card = "", grp = "", tz = "";
  if (body.includes("=")) {
    // key=value form: values run until the next "Key=" token.
    const re = /([A-Za-z]+)=([^\t]*?)(?=\t*[A-Za-z]+=|\t+$|$)/g;
    let m, found = false;
    while ((m = re.exec(body)) !== null) {
      found = true;
      const k = m[1].toLowerCase();
      const v = m[2].trim();
      if (k === "pin") pin = v;
      else if (k === "name") name = v;
      else if (k === "pri") pri = v;
      else if (k === "card") card = v;
      else if (k === "grp") grp = v;
      else if (k === "tz") tz = v;
    }
    if (!found) return null;
  } else {
    const parts = body.split("\t").map((s) => s.trim());
    if (parts.length < 1) return null;
    pin = parts[0] || "";
    name = parts[1] || "";
    pri = parts[2] || "";
    card = parts[4] || "";
    grp = parts[5] || "";
    tz = parts[6] || "";
  }
  pin = String(pin || "").trim();
  if (!/^\d+$/.test(pin)) return null;
  return { raw: raw, pin: pin, name: name || "", pri: pri, card: card, grp: grp, tz: tz };
}

// Store a device's uploaded user list. Deduped per (PIN, name) per device so
// repeat uploads of the same roster do not flood the log.
async function handleUserInfo(sn, text) {
  const axis = "USERINFO-" + sn;
  const existing = new Set();
  try {
    const rows = await sbGet(
      "/activity_log?select=party,result&channel=eq.userinfo&axis=eq." +
        encodeURIComponent(axis) + "&limit=1000"
    );
    for (const r of rows) existing.add(String(r.party || "") + "|" + String(r.result || ""));
  } catch (e) {}
  for (const line of String(text || "").split(/\r?\n/)) {
    const p = parseUserInfoLine(line);
    if (!p) continue;
    const key = p.pin + "|" + p.name;
    if (existing.has(key)) continue;
    existing.add(key);
    const parsed = { pin: p.pin, name: p.name, pri: p.pri, card: p.card, grp: p.grp, tz: p.tz };
    await sbPost(
      "activity_log",
      captureRow("userinfo", axis, p.pin, p.name, p.raw + " || " + JSON.stringify(parsed))
    );
  }
}

// Raw OPERLOG capture (best-effort; first field kept as party for triage).
async function handleOperLog(sn, text) {
  const axis = "OPERLOG-" + sn;
  let n = 0;
  for (const line of String(text || "").split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    if (++n > 200) break;
    const first = raw.split("\t")[0].trim();
    await sbPost("activity_log", captureRow("operlog", axis, first, "", raw.slice(0, 900)));
  }
}

// Fetch the whole DEVCMD queue state (commands + acks + sents + voids).
// Volumes are tiny (one row per command event), so a single bounded read is fine.
async function loadQueue() {
  const rows = await sbGet(
    "/activity_log?select=id,created_at,axis,activity,party,result" +
      "&channel=eq.devicecmd&axis=like.DEVCMD-*&order=id.asc&limit=1000"
  );
  const cmds = [];
  const acked = {}; // cmdId -> Set(SN)
  const lastSent = {}; // cmdId|SN -> epoch ms
  const voided = {}; // cmdId -> true
  for (const r of rows) {
    const ax = String(r.axis || "");
    let m;
    if ((m = ax.match(/^DEVCMD-ACK-(\d+)$/))) {
      const id = m[1];
      (acked[id] = acked[id] || new Set()).add(String(r.party || ""));
    } else if ((m = ax.match(/^DEVCMD-SENT-(\d+)$/))) {
      const k = m[1] + "|" + String(r.party || "");
      const t = Date.parse(r.created_at || "") || 0;
      if (!lastSent[k] || lastSent[k] < t) lastSent[k] = t;
    } else if ((m = ax.match(/^DEVCMD-VOID-(\d+)$/))) {
      voided[m[1]] = true;
    } else if (/^DEVCMD-\d+$/.test(ax)) {
      if (String(r.result || "") === "pending") cmds.push(r);
    }
  }
  return { cmds, acked, lastSent, voided };
}

async function handleGetRequest(sn, res) {
  let lines = [];
  try {
    const { cmds, acked, lastSent, voided } = await loadQueue();
    const now = Date.now();
    const due = [];
    for (const c of cmds) {
      if (voided[String(c.id)]) continue;
      const created = Date.parse(c.created_at || "") || 0;
      if (created && now - created > CMD_MAX_AGE_MS) continue;
      const target = String(c.party || "ALL");
      if (target !== "ALL" && target !== sn) continue;
      if (acked[String(c.id)] && acked[String(c.id)].has(sn)) continue;
      const ls = lastSent[String(c.id) + "|" + sn] || 0;
      if (ls && now - ls < REDELIVER_MS) continue;
      due.push(c);
      if (due.length >= MAX_CMDS_PER_POLL) break;
    }
    for (const c of due) {
      lines.push("C:" + c.id + ":" + String(c.activity || ""));
      await sbPost("activity_log", logRow("DEVCMD-SENT-" + c.id, sn, "sent", ""));
    }
  } catch (e) {
    lines = [];
  }
  res.setHeader("Content-Type", "text/plain");
  res.status(200).send(lines.length ? lines.join("\n") : "OK");
}

async function handleDeviceCmd(sn, text) {
  // Device ack body: one or more "ID=<cmdId>&Return=<code>&CMD=..." fragments.
  const re = /ID=(\d+)&Return=(-?\d+)/g;
  let m;
  const seen = new Set();
  while ((m = re.exec(text)) !== null) {
    const cmdId = m[1];
    if (seen.has(cmdId)) continue;
    seen.add(cmdId);
    const frag = text.slice(Math.max(0, m.index - 10), m.index + 120).slice(0, 500);
    await sbPost(
      "activity_log",
      logRow("DEVCMD-ACK-" + cmdId, sn, "Return=" + m[2], frag)
    );
  }
}

module.exports = async (req, res) => {
  const u = new URL(req.url, "https://x.local");
  const sn = u.searchParams.get("SN") || "";
  const path = u.pathname || "";
  const isCdata = path.includes("cdata") || u.searchParams.get("table");
  const isGetRequest = path.includes("getrequest");
  const isDeviceCmd = path.includes("devicecmd");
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
      "TransFlag=TransData AttLog UserInfo",
      "TimeZone=1",
      "Realtime=1",
      "Encrypt=None",
    ].join("\n");
    res.setHeader("Content-Type", "text/plain");
    res.status(200).send(body);
    return;
  }
  if (req.method === "GET" && isGetRequest) {
    await handleGetRequest(sn, res);
    return;
  }
  if (req.method === "POST") {
    const text = await readBody(req);
    if (isDeviceCmd) {
      await handleDeviceCmd(sn, text);
      res.setHeader("Content-Type", "text/plain");
      res.status(200).send("OK");
      return;
    }
    const table = u.searchParams.get("table") || "";
    if (table === "USERINFO") {
      await handleUserInfo(sn, text);
    } else if (table === "OPERLOG") {
      await handleOperLog(sn, text);
    } else if (table === "ATTLOG" || isCdata) {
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
