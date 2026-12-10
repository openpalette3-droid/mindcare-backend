require("dotenv").config();
const express = require("express"), cors = require("cors"), bcrypt = require("bcrypt"), jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const crypto = require("crypto");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
const app = express();
app.use(cors({ origin: process.env.FRONTEND_URL }));
app.use(express.json({ limit: "4mb" }));

const sign = (u) => jwt.sign({ id: u.id }, process.env.JWT_SECRET, { expiresIn: "7d" });
const auth = (req, res, next) => {
  try { req.user = jwt.verify((req.headers.authorization || "").replace("Bearer ", ""), process.env.JWT_SECRET); next(); }
  catch { res.status(401).json({ error: "Please log in." }); }
};
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ error: "Server error." }); });
const clinicalList = (process.env.CLINICAL_CONTACTS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const clinicOnly = (async (req, res, next) => {
  const r = await db.query("SELECT contact FROM users WHERE id=$1", [req.user.id]);
  if (!r.rows[0] || !clinicalList.includes(r.rows[0].contact)) return res.status(403).json({ error: "Clinical team only." });
  next();
});

// Prices per session in RWF (from the MindCare business plan)
const PRICES = {
  student: ["Student (with student ID)", 3000], mutuelle_1: ["Mutuelle, 1st class", 2000],
  mutuelle_2_3: ["Mutuelle, 2nd and 3rd class", 3000], mutuelle_4: ["Mutuelle, 4th class", 4000],
  other_insurance: ["Other insurance (co-pay varies)", null], workplace: ["Through my workplace", 4000],
  full: ["No insurance, individual session", 10000], group: ["Group session (up to 5 people)", 15000],
};
const PAY = ["momo", "card", "cash"];
const DISC = ["student", "mutuelle_1", "mutuelle_2_3", "mutuelle_4", "other_insurance", "workplace"];
const okProof = (p) => typeof p === "string" && /^data:(image\/(jpeg|png|webp)|application\/pdf);base64,/.test(p) && p.length < 2800000;

// ---------- email ----------
async function sendEmail(to, subject, text, attachments, html) {
  if (!to.length || !process.env.RESEND_API_KEY) { console.warn("Email not sent: email is not set up."); return; }
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.ALERT_FROM || "MindCare <onboarding@resend.dev>", to, subject, text, attachments, html }),
    });
    if (!r.ok) console.error("Email failed:", r.status, await r.text()); else console.log("Email sent:", subject);
  } catch (e) { console.error("Email failed:", e.message); }
}
const escH = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Email look: "MindCare" as the title, with a subtitle such as "New booking"
function htmlEmail(subtitle, rows, note, link, label) {
  const tr = rows.map(([k, v]) => `<tr><td style="padding:8px 0;color:#6B8189;width:130px;vertical-align:top">${escH(k)}</td><td style="padding:8px 0;color:#3A5560"><b>${escH(v)}</b></td></tr>`).join("");
  const btn = link ? `<p style="margin:18px 0 0"><a href="${escH(link)}" style="background:#3F7F7B;color:#ffffff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:bold;display:inline-block">${escH(label || "Open the clinical team page")}</a></p>` : "";
  return `<div style="background:#f4f8f7;padding:24px;font-family:Arial,Helvetica,sans-serif"><div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #E1EBEA;border-radius:16px;overflow:hidden"><div style="padding:26px 28px 8px"><div style="font-family:Georgia,serif;font-size:32px;color:#2F6F6B;font-weight:bold">MindCare</div><div style="font-size:18px;color:#6B8189;margin-top:4px">${escH(subtitle)}</div></div><div style="padding:8px 28px 26px"><table style="width:100%;border-collapse:collapse;font-size:15px">${tr}</table>${btn}<p style="color:#6B8189;font-size:14px;line-height:1.5;margin:18px 0 0">${escH(note)}</p></div></div></div>`;
}
const PAYLBL = { momo: "MoMoPay", card: "Visa or Mastercard", cash: "Cash at a partner centre" };
function alertClinicalTeam() {
  const to = (process.env.ALERT_EMAILS || "").split(",").map((x) => x.trim()).filter(Boolean);
  const link = (process.env.FRONTEND_URL || "") + "/clinic.html";
  return sendEmail(to, "MindCare: Urgent request",
    "MindCare - Urgent request\n\nA new urgent request is waiting. Please log in and open the clinical team page:\n" + link + "\n\nFor privacy, this email does not contain the client's name or answers.",
    undefined,
    htmlEmail("Urgent request", [["What", "A new urgent request needs review today"]], "For privacy, this email does not contain the client's name or answers.", link));
}
const icsDate = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
function makeIcs(b, summary, desc) {
  const s = new Date(b.starts_at), e = new Date(s.getTime() + 3600000);
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//MindCare//EN", "BEGIN:VEVENT", "UID:booking-" + b.id + "@mindcare",
    "DTSTAMP:" + icsDate(new Date()), "DTSTART:" + icsDate(s), "DTEND:" + icsDate(e), "SUMMARY:" + summary, "DESCRIPTION:" + desc,
    "BEGIN:VALARM", "TRIGGER:-P1D", "ACTION:DISPLAY", "DESCRIPTION:Tomorrow: " + summary, "END:VALARM",
    "BEGIN:VALARM", "TRIGGER:-PT1H", "ACTION:DISPLAY", "DESCRIPTION:In 1 hour: " + summary, "END:VALARM",
    "END:VEVENT", "END:VCALENDAR"].join("\r\n");
}
async function sendBookingEmails(b, t, u) {
  const k = new Date(new Date(b.starts_at).getTime() + 7200000).toISOString();
  const when = k.slice(0, 10) + " at " + k.slice(11, 16) + " (Kigali time)";
  const att = (summary, desc) => [{ filename: "mindcare-session.ics", content: Buffer.from(makeIcs(b, summary, desc)).toString("base64") }];
  const sess = b.price_label + (b.price_rwf ? " (" + b.price_rwf.toLocaleString("en-US") + " RWF)" : "");
  const note = "Open the attached calendar file to add the session to your calendar with reminders (1 day and 1 hour before).";
  await sendEmail([t.email], "MindCare: New booking",
    "MindCare - New booking\n\nClient: " + u.display_name + " (" + u.contact + ")\nWhen: " + when + "\nSession: " + sess + "\nPayment: " + (PAYLBL[b.payment] || "none (free first chat)") + "\n\n" + note,
    att("MindCare session with " + u.display_name, "Session: " + sess),
    htmlEmail("New booking", [["Client", u.display_name + " (" + u.contact + ")"], ["When", when], ["Session", sess], ["Payment", PAYLBL[b.payment] || "None (free first chat)"]], note));
  if (String(u.contact).includes("@"))
    await sendEmail([u.contact], "MindCare: Booking confirmed",
      "MindCare - Booking confirmed\n\nTherapist: " + t.name + "\nWhen: " + when + "\nSession: " + sess + "\n\n" + note,
      att("MindCare session with " + t.name, "Session: " + sess),
      htmlEmail("Booking confirmed", [["Therapist", t.name], ["When", when], ["Session", sess]], note));
}

// ---------- matching ----------
function matchIntake(a) {
  const c = a.concerns || [];
  const urgent = !!(a.safety && a.safety !== "no");
  const needsDoctor = urgent || a.impact === "severe" || (a.care && a.care !== "none") || c.includes("substance");
  let professional = "Counselling therapist";
  if (c.includes("trauma")) professional = "Trauma-informed psychologist";
  else if (c.includes("relationships")) professional = "Relationship and family counsellor";
  else if (c.includes("pressure") && !c.includes("mood") && !c.includes("anxiety")) professional = "Counsellor for school and work stress";
  return { professional, needsDoctor: !!needsDoctor, urgent };
}
// Picks the best available therapist or doctor from the clients' preferences
async function assignTherapist(a, needsDoctor) {
  const t = await db.query(`SELECT t.*,(SELECT count(*) FROM intakes i WHERE i.therapist_id=t.id AND i.status<>'closed') AS load FROM therapists t WHERE t.active`);
  if (!t.rows.length) return { id: null, prefsMet: true };
  const c = a.concerns || []; let best = null;
  for (const x of t.rows) {
    let sc = 0;
    const gOk = !a.gender || a.gender === "any" || x.gender === a.gender; if (gOk) sc += 3;
    const lOk = !a.language || a.language === "any" || x.languages.includes(a.language); if (lOk) sc += 3;
    sc += c.filter((v) => x.specialties.includes(v)).length * 2;
    if (needsDoctor && x.role === "doctor") sc += 6;
    if (c.includes("trauma") && x.role === "psychologist") sc += 2;
    sc -= Number(x.load) * 0.2;
    if (!best || sc > best.sc) best = { x, sc, ok: gOk && lOk };
  }
  return { id: best.x.id, prefsMet: best.ok };
}
async function saveIntake(userId, a) {
  const m = matchIntake(a), t = await assignTherapist(a, m.needsDoctor);
  await db.query(
    `INSERT INTO intakes (user_id,answers,professional,needs_doctor,urgent,therapist_id,prefs_met,status,assigned_to)
     VALUES ($1,$2,$3,$4,$5,$6::int,$7,$8,(SELECT name FROM therapists WHERE id=$6::int))`,
    [userId, a, m.professional, m.needsDoctor, m.urgent, t.id, t.prefsMet, t.id ? "assigned" : "pending_review"]);
  if (m.urgent) alertClinicalTeam();
}

// ---------- accounts ----------
app.get("/api/pricing", (_, res) => res.json(PRICES));

app.post("/api/signup", wrap(async (req, res) => {
  const { name, contact, password, category, language, hospital, patientNumber, intake, proof } = req.body;
  if (!name || !contact || (password || "").length < 8 || !["student", "mutuelle", "hospital", "workplace", "other"].includes(category))
    return res.status(400).json({ error: "Enter a name or nickname, your email or phone, and a password of 8+ characters." });
  if (category === "hospital" && (!hospital || !patientNumber))
    return res.status(400).json({ error: "Enter your hospital and patient number." });
  const needsProof = ["student", "mutuelle"].includes(category);
  if (needsProof && !okProof(proof))
    return res.status(400).json({ error: "Please upload a clear photo (JPG or PNG) or a PDF under 1.5 MB of your " + (category === "student" ? "student card." : "Mutuelle or insurance card.") });
  try {
    const hash = await bcrypt.hash(password, 12);
    const r = await db.query(
      `INSERT INTO users (display_name,contact,password_hash,category,language,hospital_name,patient_number,proof_data,proof_status)
       VALUES ($1,lower($2),$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [name, contact.trim(), hash, category, language === "en" ? "en" : "rw",
       category === "hospital" ? hospital : null, category === "hospital" ? patientNumber : null,
       needsProof ? proof : null, needsProof ? "pending" : "none"]);
    if (intake && intake.answers) { try { await saveIntake(r.rows[0].id, intake.answers); } catch (e) { console.error(e); } }
    res.status(201).json({ token: sign(r.rows[0]) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "That email or phone is already registered." });
    throw e;
  }
}));

app.post("/api/login", wrap(async (req, res) => {
  const { contact, password } = req.body;
  const r = await db.query("SELECT * FROM users WHERE contact=lower($1)", [(contact || "").trim()]);
  const u = r.rows[0];
  if (!u || !(await bcrypt.compare(password || "", u.password_hash)))
    return res.status(401).json({ error: "Wrong email/phone or password." });
  res.json({ token: sign(u) });
}));

app.get("/api/me", auth, wrap(async (req, res) => {
  const r = await db.query("SELECT id,display_name,contact,category,language,hospital_name,hospital_verified,proof_status,approved_price FROM users WHERE id=$1", [req.user.id]);
  const u = r.rows[0];
  if (!u) return res.status(404).json({ error: "Account not found." });
  const i = await db.query(
    `SELECT i.professional,i.needs_doctor,i.urgent,i.status,i.answers,i.prefs_met,t.id AS tid,t.name AS tname,t.role AS trole
     FROM intakes i LEFT JOIN therapists t ON t.id=i.therapist_id WHERE i.user_id=$1 ORDER BY i.created_at DESC LIMIT 1`, [u.id]);
  const b = await db.query(
    `SELECT b.id,b.starts_at,b.kind,b.price_label,b.price_rwf,b.payment,t.name AS tname
     FROM bookings b JOIN therapists t ON t.id=b.therapist_id WHERE b.client_id=$1 AND b.status<>'cancelled' ORDER BY b.starts_at`, [u.id]);
  const x = i.rows[0];
  const th = await therapistOf(u.id);
  res.json({ ...u, asTherapist: th ? { id: th.id, name: th.name, role: th.role } : null, isClinical: clinicalList.includes(u.contact), bookings: b.rows,
    intake: x ? { ...x, therapist: x.tid ? { id: x.tid, name: x.tname, role: x.trole } : null } : null });
}));

app.post("/api/intake", auth, wrap(async (req, res) => {
  const a = req.body && req.body.answers;
  if (!a || typeof a !== "object") return res.status(400).json({ error: "No answers received." });
  await saveIntake(req.user.id, a);
  res.status(201).json({ ok: true });
}));

app.post("/api/proof", auth, wrap(async (req, res) => {
  if (!okProof(req.body.proof)) return res.status(400).json({ error: "Please upload a clear photo (JPG or PNG) or a PDF under 1.5 MB." });
  await db.query("UPDATE users SET proof_data=$1, proof_status='pending' WHERE id=$2", [req.body.proof, req.user.id]);
  res.json({ ok: true });
}));

// ---------- booking ----------
async function myTherapist(userId) {
  const r = await db.query("SELECT t.* FROM intakes i JOIN therapists t ON t.id=i.therapist_id WHERE i.user_id=$1 ORDER BY i.created_at DESC LIMIT 1", [userId]);
  return r.rows[0];
}
app.get("/api/booked", auth, wrap(async (req, res) => {
  const t = await myTherapist(req.user.id);
  if (!t) return res.json([]);
  const r = await db.query("SELECT starts_at FROM bookings WHERE therapist_id=$1 AND status<>'cancelled' AND starts_at>now()", [t.id]);
  res.json(r.rows.map((x) => x.starts_at));
}));

app.post("/api/bookings", auth, wrap(async (req, res) => {
  const { kind, priceKey, payment, startsAt } = req.body;
  const t = await myTherapist(req.user.id);
  if (!t) return res.status(400).json({ error: "You don't have a therapist yet." });
  const d = new Date(startsAt), k = new Date(d.getTime() + 7200000), now = Date.now();
  if (isNaN(d) || d < now + 3600000 || d > now + 30 * 86400000 || k.getUTCDay() === 0 || k.getUTCHours() < 8 || k.getUTCHours() > 16 || k.getUTCMinutes() !== 0)
    return res.status(400).json({ error: "Please choose a time between 08:00 and 16:00, Monday to Saturday." });
  let label, price, pay = null;
  if (kind === "first") {
    const f = await db.query("SELECT 1 FROM bookings WHERE client_id=$1 AND kind='first' AND status<>'cancelled'", [req.user.id]);
    if (f.rows.length) return res.status(400).json({ error: "You have already booked your free first chat." });
    label = "First chat (free)"; price = 0;
  } else {
    const p = PRICES[priceKey];
    if (!p || !PAY.includes(payment)) return res.status(400).json({ error: "Choose a session and a way to pay." });
    const ur = (await db.query("SELECT category,proof_status,approved_price FROM users WHERE id=$1", [req.user.id])).rows[0];
    if (DISC.includes(priceKey) && (ur.proof_status !== "approved" || ur.approved_price !== priceKey))
      return res.status(400).json({ error: "That price needs proof approved by our team. Choose the price you are approved for, or the full price." });
    label = p[0]; price = p[1]; pay = payment;
  }
  let b;
  try {
    const r = await db.query(
      "INSERT INTO bookings (client_id,therapist_id,starts_at,kind,price_label,price_rwf,payment) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
      [req.user.id, t.id, d, kind === "first" ? "first" : "session", label, price, pay]);
    b = r.rows[0];
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "That time was just taken. Please choose another." });
    throw e;
  }
  const u = (await db.query("SELECT display_name,contact FROM users WHERE id=$1", [req.user.id])).rows[0];
  sendBookingEmails(b, t, u);
  res.status(201).json({ ok: true, id: b.id });
}));

// ---------- group sessions and calendar ----------
const GROUP_MAX = 5;
async function therapistOf(userId) {
  const r = await db.query("SELECT t.* FROM therapists t JOIN users u ON lower(t.email)=u.contact WHERE u.id=$1 AND t.active", [userId]);
  return r.rows[0];
}
async function sendGroupEmails(g, u, payment) {
  const k = new Date(new Date(g.starts_at).getTime() + 7200000).toISOString();
  const when = k.slice(0, 10) + " at " + k.slice(11, 16) + " (Kigali time)";
  const att = (summary) => [{ filename: "mindcare-group.ics", content: Buffer.from(makeIcs({ id: "g" + g.id, starts_at: g.starts_at }, summary, "Group session: " + g.title)).toString("base64") }];
  const note = "Open the attached calendar file to add the session to your calendar with reminders (1 day and 1 hour before).";
  await sendEmail([g.temail], "MindCare: New group member",
    "MindCare - New group member\n\n" + u.display_name + " (" + u.contact + ") joined " + g.title + ".\nWhen: " + when + "\n\n" + note,
    att("MindCare group: " + g.title),
    htmlEmail("New group member", [["Group", g.title], ["Member", u.display_name + " (" + u.contact + ")"], ["When", when], ["Payment", PAYLBL[payment] || payment]], note));
  if (String(u.contact).includes("@"))
    await sendEmail([u.contact], "MindCare: Group session confirmed",
      "MindCare - Group session confirmed\n\nGroup: " + g.title + "\nHosted by: " + g.tname + "\nWhen: " + when + "\nPrice: 15,000 RWF\n\n" + note,
      att("MindCare group: " + g.title),
      htmlEmail("Group session confirmed", [["Group", g.title], ["Hosted by", g.tname], ["When", when], ["Price", "15,000 RWF"]], note));
}
app.get("/api/groups", auth, wrap(async (req, res) => {
  const me = await therapistOf(req.user.id);
  const r = await db.query(
    `SELECT g.id,g.title,g.starts_at,g.capacity,g.therapist_id,t.name AS tname,
            (SELECT count(*) FROM group_members m WHERE m.group_id=g.id) AS taken,
            EXISTS(SELECT 1 FROM group_members m WHERE m.group_id=g.id AND m.client_id=$1) AS joined
     FROM group_sessions g JOIN therapists t ON t.id=g.therapist_id WHERE g.starts_at>now() ORDER BY g.starts_at LIMIT 50`, [req.user.id]);
  res.json(r.rows.map((g) => ({ id: g.id, title: g.title, starts_at: g.starts_at, capacity: g.capacity, tname: g.tname,
    spots: g.capacity - Number(g.taken), joined: g.joined, mine: !!me && me.id === g.therapist_id })));
}));
app.post("/api/groups", auth, wrap(async (req, res) => {
  const me = await therapistOf(req.user.id);
  if (!me) return res.status(403).json({ error: "Only therapists can create group sessions." });
  const title = String((req.body && req.body.title) || "").trim().slice(0, 120);
  const d = new Date(req.body && req.body.startsAt), k = new Date(d.getTime() + 7200000), now = Date.now();
  if (!title || isNaN(d) || d < now + 3600000 || d > now + 120 * 86400000 || k.getUTCHours() < 8 || k.getUTCHours() > 20 || k.getUTCMinutes() !== 0)
    return res.status(400).json({ error: "Enter a title and a time between 08:00 and 20:00 on the hour, at least an hour from now." });
  await db.query("INSERT INTO group_sessions (therapist_id,title,starts_at,capacity) VALUES ($1,$2,$3,$4)", [me.id, title, d, GROUP_MAX]);
  res.status(201).json({ ok: true });
}));
app.post("/api/groups/:id/join", auth, wrap(async (req, res) => {
  const payment = req.body && req.body.payment;
  if (!PAY.includes(payment)) return res.status(400).json({ error: "Choose a way to pay." });
  const g = (await db.query("SELECT g.*,t.name AS tname,t.email AS temail FROM group_sessions g JOIN therapists t ON t.id=g.therapist_id WHERE g.id=$1 AND g.starts_at>now()", [Number(req.params.id) || 0])).rows[0];
  if (!g) return res.status(404).json({ error: "That group session is no longer available." });
  const r = await db.query(
    `INSERT INTO group_members (group_id,client_id,payment)
     SELECT $1::int,$2::int,$3::text WHERE (SELECT count(*) FROM group_members WHERE group_id=$1::int) < $4::int
     ON CONFLICT DO NOTHING RETURNING id`, [g.id, req.user.id, payment, g.capacity]);
  if (!r.rows.length) return res.status(409).json({ error: "This group is full, or you have already joined." });
  const u = (await db.query("SELECT display_name,contact FROM users WHERE id=$1", [req.user.id])).rows[0];
  sendGroupEmails(g, u, payment);
  res.status(201).json({ ok: true });
}));

app.get("/api/calendar", auth, wrap(async (req, res) => {
  const uid = req.user.id, items = [], me = await therapistOf(uid);
  const push = (rows, fn) => rows.forEach((r) => items.push(fn(r)));
  push((await db.query("SELECT id,kind,title,starts_at,done FROM events WHERE user_id=$1 AND starts_at>now()-interval '120 days' AND starts_at<now()+interval '400 days'", [uid])).rows,
    (e) => ({ id: e.id, type: e.kind, title: e.title, starts_at: e.starts_at, done: e.done, own: true }));
  push((await db.query("SELECT b.id,b.starts_at,b.price_label,t.name AS tname FROM bookings b JOIN therapists t ON t.id=b.therapist_id WHERE b.client_id=$1 AND b.status<>'cancelled' AND b.starts_at>now()-interval '120 days'", [uid])).rows,
    (b) => ({ id: "b" + b.id, type: "appointment", title: "Session with " + b.tname + " · " + b.price_label, starts_at: b.starts_at }));
  push((await db.query("SELECT g.id,g.title,g.starts_at,t.name AS tname FROM group_members m JOIN group_sessions g ON g.id=m.group_id JOIN therapists t ON t.id=g.therapist_id WHERE m.client_id=$1 AND g.starts_at>now()-interval '120 days'", [uid])).rows,
    (g) => ({ id: "g" + g.id, type: "group", title: g.title + " (group, " + g.tname + ")", starts_at: g.starts_at }));
  if (me) {
    push((await db.query("SELECT b.id,b.starts_at,b.price_label,u.display_name FROM bookings b JOIN users u ON u.id=b.client_id WHERE b.therapist_id=$1 AND b.status<>'cancelled' AND b.starts_at>now()-interval '120 days'", [me.id])).rows,
      (b) => ({ id: "tb" + b.id, type: "appointment", title: "Session with " + b.display_name + " · " + b.price_label, starts_at: b.starts_at }));
    push((await db.query("SELECT g.id,g.title,g.starts_at,(SELECT count(*) FROM group_members m WHERE m.group_id=g.id) AS n FROM group_sessions g WHERE g.therapist_id=$1 AND g.starts_at>now()-interval '120 days'", [me.id])).rows,
      (g) => ({ id: "hg" + g.id, type: "group", title: g.title + " (hosting, " + g.n + " joined)", starts_at: g.starts_at }));
  }
  res.json(items);
}));
app.post("/api/events", auth, wrap(async (req, res) => {
  const { kind, title, startsAt } = req.body, d = new Date(startsAt);
  if (!["reading", "campaign", "checkin", "other"].includes(kind) || !String(title || "").trim() || isNaN(d) || Math.abs(d - Date.now()) > 800 * 86400000)
    return res.status(400).json({ error: "Choose a type, a title and a date." });
  await db.query("INSERT INTO events (user_id,kind,title,starts_at) VALUES ($1,$2,$3,$4)", [req.user.id, kind, String(title).trim().slice(0, 120), d]);
  res.status(201).json({ ok: true });
}));
app.post("/api/events/:id", auth, wrap(async (req, res) => {
  await db.query("UPDATE events SET done=$1 WHERE id=$2 AND user_id=$3", [!!(req.body && req.body.done), Number(req.params.id) || 0, req.user.id]);
  res.json({ ok: true });
}));
app.delete("/api/events/:id", auth, wrap(async (req, res) => {
  await db.query("DELETE FROM events WHERE id=$1 AND user_id=$2", [Number(req.params.id) || 0, req.user.id]);
  res.json({ ok: true });
}));

// ---------- live first chat ----------
const FREE_MESSAGES = 10;
// A simple safety net: words that suggest a client may be in danger (English and Kinyarwanda). It is not a substitute for people.
const RISK = /suicid|kill myself|end my life|want to die|don'?t want to live|hurt myself|kwiyahura|kwiyica|ndashaka gupfa/i;
async function chatTherapistId(clientId) {
  const r = await db.query("SELECT therapist_id FROM intakes WHERE user_id=$1 AND therapist_id IS NOT NULL ORDER BY created_at DESC LIMIT 1", [clientId]);
  return r.rows[0] && r.rows[0].therapist_id;
}
const addMsg = (cid, tid, sender, body, seen) =>
  db.query("INSERT INTO messages (client_id,therapist_id,sender,body,seen) VALUES ($1,$2,$3,$4,$5)", [cid, tid, sender, body, !!seen]);
const hasPaid = async (cid) => (await db.query("SELECT 1 FROM bookings WHERE client_id=$1 AND kind='session' AND status<>'cancelled' LIMIT 1", [cid])).rows.length > 0;

app.get("/api/chat", auth, wrap(async (req, res) => {
  const tid = await chatTherapistId(req.user.id);
  if (!tid) return res.status(400).json({ error: "You are not matched with a therapist yet." });
  const t = (await db.query("SELECT name,role FROM therapists WHERE id=$1", [tid])).rows[0];
  await db.query("UPDATE messages SET seen=TRUE WHERE client_id=$1 AND therapist_id=$2 AND sender='therapist' AND NOT seen", [req.user.id, tid]);
  const m = await db.query("SELECT id,sender,body,created_at FROM messages WHERE client_id=$1 AND therapist_id=$2 ORDER BY id LIMIT 500", [req.user.id, tid]);
  const sent = m.rows.filter((x) => x.sender === "client").length;
  res.json({ therapist: t, messages: m.rows, left: (await hasPaid(req.user.id)) ? null : Math.max(0, FREE_MESSAGES - sent) });
}));

app.post("/api/chat", auth, wrap(async (req, res) => {
  const body = String((req.body && req.body.body) || "").trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: "Write a message first." });
  const tid = await chatTherapistId(req.user.id);
  if (!tid) return res.status(400).json({ error: "You are not matched with a therapist yet." });
  const sent = Number((await db.query("SELECT count(*) AS n FROM messages WHERE client_id=$1 AND therapist_id=$2 AND sender='client'", [req.user.id, tid])).rows[0].n);
  if (sent >= FREE_MESSAGES && !(await hasPaid(req.user.id)))
    return res.status(402).json({ error: "Your free first chat is complete. Please book a session to keep talking with your therapist." });
  const t = (await db.query("SELECT name,email FROM therapists WHERE id=$1", [tid])).rows[0];
  const u = (await db.query("SELECT display_name FROM users WHERE id=$1", [req.user.id])).rows[0];
  const unseenBefore = (await db.query("SELECT 1 FROM messages WHERE client_id=$1 AND therapist_id=$2 AND sender='client' AND NOT seen LIMIT 1", [req.user.id, tid])).rows.length;
  await addMsg(req.user.id, tid, "client", body, false);
  if (sent === 0) await addMsg(req.user.id, tid, "system", "Thank you for reaching out. " + t.name + " will reply as soon as possible, usually within a day. This chat is not for emergencies.", true);
  if (RISK.test(body)) {
    const alerted = !!(process.env.ALERT_EMAILS && process.env.RESEND_API_KEY);
    await addMsg(req.user.id, tid, "system", "We are here with you. If you are in danger or thinking of ending your life, please call the MindCare toll-free line now or go to your nearest health centre or hospital, and tell someone you trust." + (alerted ? " We have also alerted our clinical team." : ""), true);
    alertClinicalTeam();
  }
  if (!unseenBefore)
    sendEmail([t.email], "MindCare: New message", "MindCare - New message\n\n" + u.display_name + " sent you a message. Open your inbox: " + (process.env.FRONTEND_URL || "") + "/therapist.html",
      undefined, htmlEmail("New message", [["From", u.display_name]], "Open your inbox to read and reply. For privacy, the message itself is not in this email.", (process.env.FRONTEND_URL || "") + "/therapist.html", "Open your inbox"));
  res.status(201).json({ ok: true });
}));

async function therapistClient(req, res) {
  const me = await therapistOf(req.user.id);
  if (!me) { res.status(403).json({ error: "Therapists only." }); return null; }
  const cid = Number(req.params.id) || 0;
  if ((await chatTherapistId(cid)) !== me.id) { res.status(403).json({ error: "This client is not matched with you." }); return null; }
  return { me, cid };
}
app.get("/api/therapist/clients", auth, wrap(async (req, res) => {
  const me = await therapistOf(req.user.id);
  if (!me) return res.status(403).json({ error: "Therapists only." });
  const r = await db.query(
    `SELECT i.user_id,u.display_name,i.urgent,
       (SELECT body FROM messages m WHERE m.client_id=i.user_id AND m.therapist_id=$1 AND m.sender<>'system' ORDER BY id DESC LIMIT 1) AS last_body,
       (SELECT count(*) FROM messages m WHERE m.client_id=i.user_id AND m.therapist_id=$1 AND m.sender='client' AND NOT m.seen) AS unread
     FROM intakes i JOIN users u ON u.id=i.user_id
     WHERE i.therapist_id=$1 AND i.id IN (SELECT DISTINCT ON (user_id) id FROM intakes ORDER BY user_id, created_at DESC)
     ORDER BY unread DESC, i.created_at DESC`, [me.id]);
  res.json(r.rows);
}));
app.get("/api/therapist/chat/:id", auth, wrap(async (req, res) => {
  const c = await therapistClient(req, res); if (!c) return;
  await db.query("UPDATE messages SET seen=TRUE WHERE client_id=$1 AND therapist_id=$2 AND sender='client' AND NOT seen", [c.cid, c.me.id]);
  const m = await db.query("SELECT id,sender,body,created_at FROM messages WHERE client_id=$1 AND therapist_id=$2 ORDER BY id LIMIT 500", [c.cid, c.me.id]);
  res.json({ messages: m.rows });
}));
app.post("/api/therapist/chat/:id", auth, wrap(async (req, res) => {
  const c = await therapistClient(req, res); if (!c) return;
  const body = String((req.body && req.body.body) || "").trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: "Write a message first." });
  const unseenBefore = (await db.query("SELECT 1 FROM messages WHERE client_id=$1 AND therapist_id=$2 AND sender='therapist' AND NOT seen LIMIT 1", [c.cid, c.me.id])).rows.length;
  await addMsg(c.cid, c.me.id, "therapist", body, false);
  const u = (await db.query("SELECT contact FROM users WHERE id=$1", [c.cid])).rows[0];
  if (!unseenBefore && String(u.contact).includes("@"))
    sendEmail([u.contact], "MindCare: New message", "MindCare - New message\n\n" + c.me.name + " replied to you. Open your chat: " + (process.env.FRONTEND_URL || "") + "/chat.html",
      undefined, htmlEmail("New message", [["From", c.me.name]], "Open your chat to read the reply. For privacy, the message itself is not in this email.", (process.env.FRONTEND_URL || "") + "/chat.html", "Open your chat"));
  res.status(201).json({ ok: true });
}));

// ---------- clinical team only ----------
app.get("/api/clinical/intakes", auth, clinicOnly, wrap(async (req, res) => {
  const r = await db.query(
    `SELECT i.id,i.answers,i.professional,i.needs_doctor,i.urgent,i.status,i.therapist_id,t.name AS tname,
            u.display_name,u.contact,u.category,u.hospital_name,u.patient_number,u.hospital_verified,u.id AS user_id,u.proof_status,u.approved_price
     FROM intakes i JOIN users u ON u.id=i.user_id LEFT JOIN therapists t ON t.id=i.therapist_id
     ORDER BY (i.status<>'closed') DESC, i.urgent DESC, i.created_at DESC LIMIT 200`);
  res.json(r.rows);
}));
app.post("/api/clinical/intakes/:id", auth, clinicOnly, wrap(async (req, res) => {
  const { status, therapistId } = req.body;
  if (!["pending_review", "assigned", "closed"].includes(status)) return res.status(400).json({ error: "Bad status." });
  await db.query("UPDATE intakes SET status=$1, therapist_id=$2::int, assigned_to=(SELECT name FROM therapists WHERE id=$2::int) WHERE id=$3",
    [status, therapistId || null, Number(req.params.id) || 0]);
  res.json({ ok: true });
}));
app.get("/api/clinical/therapists", auth, clinicOnly, wrap(async (req, res) => {
  res.json((await db.query("SELECT t.*, EXISTS(SELECT 1 FROM users u WHERE u.contact=lower(t.email)) AS has_account FROM therapists t ORDER BY t.id")).rows);
}));
app.post("/api/clinical/therapists", auth, clinicOnly, wrap(async (req, res) => {
  const { name, email, role, gender, languages, specialties } = req.body;
  if (!name || !email || !["therapist", "psychologist", "doctor"].includes(role) || !["f", "m"].includes(gender) || !(languages || []).length)
    return res.status(400).json({ error: "Fill in name, email, role, gender and at least one language." });
  try {
    await db.query("INSERT INTO therapists (name,email,role,gender,languages,specialties) VALUES ($1,lower($2),$3,$4,$5,$6)",
      [name, email.trim(), role, gender, languages, specialties || []]);
  } catch (e) { if (e.code === "23505") return res.status(409).json({ error: "That email is already added." }); throw e; }
  res.status(201).json({ ok: true });
}));
app.post("/api/clinical/therapists/:id/active", auth, clinicOnly, wrap(async (req, res) => {
  await db.query("UPDATE therapists SET active=$1 WHERE id=$2", [!!req.body.active, Number(req.params.id) || 0]);
  res.json({ ok: true });
}));

app.get("/api/clinical/proof/:uid", auth, clinicOnly, wrap(async (req, res) => {
  const r = await db.query("SELECT proof_data FROM users WHERE id=$1", [Number(req.params.uid) || 0]);
  res.json({ data: (r.rows[0] && r.rows[0].proof_data) || null });
}));
app.post("/api/clinical/proof/:uid", auth, clinicOnly, wrap(async (req, res) => {
  const { status, priceKey } = req.body;
  if (!["approved", "rejected"].includes(status)) return res.status(400).json({ error: "Bad status." });
  if (status === "approved" && !DISC.includes(priceKey)) return res.status(400).json({ error: "Choose which price to approve." });
  await db.query("UPDATE users SET proof_status=$1, approved_price=$3 WHERE id=$2", [status, Number(req.params.uid) || 0, status === "approved" ? priceKey : null]);
  res.json({ ok: true });
}));

// Staff sign-up: only emails the clinical team has added (therapists) or the owner has listed (clinical team) can create a staff account
app.post("/api/signup/staff", wrap(async (req, res) => {
  const { name, contact, password } = req.body || {};
  const c = String(contact || "").trim().toLowerCase();
  if (!name || !c || String(password || "").length < 8) return res.status(400).json({ error: "Enter your name, your email and a password of 8 or more characters." });
  const isTherapist = (await db.query("SELECT 1 FROM therapists WHERE email=$1", [c])).rows.length > 0;
  if (!isTherapist && !clinicalList.includes(c))
    return res.status(403).json({ error: "This email has not been added by the clinical team yet. Please ask the clinical lead to add you first." });
  try {
    const r = await db.query("INSERT INTO users (display_name,contact,password_hash,category,language) VALUES ($1,$2,$3,'other','en') RETURNING id", [String(name).trim().slice(0, 80), c, await bcrypt.hash(password, 12)]);
    res.status(201).json({ token: sign(r.rows[0]) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "That email already has an account. Use Log in, or Forgot your password." });
    throw e;
  }
}));

// ---------- password reset ----------
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
async function makeResetLink(userId) {
  await db.query("UPDATE password_resets SET used=TRUE WHERE user_id=$1 AND NOT used", [userId]);
  const t = crypto.randomBytes(32).toString("hex");
  await db.query("INSERT INTO password_resets (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [userId, sha(t)]);
  return (process.env.FRONTEND_URL || "") + "/reset.html?token=" + t;
}
app.post("/api/forgot", wrap(async (req, res) => {
  const contact = String((req.body && req.body.contact) || "").trim().toLowerCase();
  const u = (await db.query("SELECT id,contact FROM users WHERE contact=$1", [contact])).rows[0];
  console.log("Password reset requested. Account with an email found:", !!(u && u.contact.includes("@")));
  if (u && u.contact.includes("@")) {
    const recent = (await db.query("SELECT 1 FROM password_resets WHERE user_id=$1 AND created_at>now()-interval '1 minute'", [u.id])).rows.length;
    if (!recent) {
      const link = await makeResetLink(u.id);
      sendEmail([u.contact], "MindCare: Reset your password", "MindCare - Reset your password\n\nUse this link within one hour to choose a new password:\n" + link + "\n\nIf you did not ask for this, you can ignore this email.",
        undefined, htmlEmail("Reset your password", [["Account", u.contact]], "This link works once, for one hour. If you did not ask for it, you can ignore this email.", link, "Choose a new password"));
    }
  }
  // The answer is always the same, so nobody can use this form to find out who has an account.
  res.json({ ok: true, message: "If that account exists and has an email address, we have sent a link. It works for one hour. Please also check your spam folder." });
}));
app.post("/api/reset", wrap(async (req, res) => {
  const { token, password } = req.body || {};
  if (!token || String(password || "").length < 8) return res.status(400).json({ error: "Use a password of 8 or more characters." });
  const r = (await db.query("SELECT id,user_id FROM password_resets WHERE token_hash=$1 AND NOT used AND expires_at>now()", [sha(String(token))])).rows[0];
  if (!r) return res.status(400).json({ error: "This link has expired or was already used. Please ask for a new one." });
  await db.query("UPDATE users SET password_hash=$1 WHERE id=$2", [await bcrypt.hash(password, 12), r.user_id]);
  await db.query("UPDATE password_resets SET used=TRUE WHERE user_id=$1", [r.user_id]);
  res.json({ ok: true });
}));
// The clinical team can make a one-time link for someone without email (to send by phone, WhatsApp or in person)
app.post("/api/clinical/reset-link", auth, clinicOnly, wrap(async (req, res) => {
  const contact = String((req.body && req.body.contact) || "").trim().toLowerCase();
  const u = (await db.query("SELECT id,display_name FROM users WHERE contact=$1", [contact])).rows[0];
  if (!u) return res.status(404).json({ error: "No account with that email or phone number." });
  res.json({ link: await makeResetLink(u.id), name: u.display_name });
}));

// Find an account by part of the name or email (for the clinical team, to help someone who forgot which email they used)
app.get("/api/clinical/users", auth, clinicOnly, wrap(async (req, res) => {
  const q = String(req.query.q || "").trim().replace(/[%_\\]/g, "");
  if (q.length < 2) return res.json([]);
  const r = await db.query("SELECT display_name,contact,category FROM users WHERE display_name ILIKE $1 OR contact ILIKE $1 ORDER BY created_at DESC LIMIT 20", ["%" + q + "%"]);
  res.json(r.rows);
}));

// ---------- clinical overview: bookings and chats ----------
app.get("/api/clinical/bookings", auth, clinicOnly, wrap(async (req, res) => {
  const b = await db.query(
    `SELECT b.id,b.starts_at,b.kind,b.price_label,b.price_rwf,b.payment,b.status,u.display_name AS client,u.contact,t.name AS tname
     FROM bookings b JOIN users u ON u.id=b.client_id JOIN therapists t ON t.id=b.therapist_id
     WHERE b.status<>'cancelled' ORDER BY b.starts_at DESC LIMIT 200`);
  const g = await db.query(
    `SELECT g.id,g.title,g.starts_at,t.name AS tname,(SELECT count(*) FROM group_members m WHERE m.group_id=g.id) AS n
     FROM group_sessions g JOIN therapists t ON t.id=g.therapist_id WHERE g.starts_at>now()-interval '30 days' ORDER BY g.starts_at DESC LIMIT 50`);
  res.json({ bookings: b.rows, groups: g.rows });
}));
app.post("/api/clinical/bookings/:id", auth, clinicOnly, wrap(async (req, res) => {
  const status = req.body && req.body.status;
  if (!["confirmed", "completed", "no_show", "cancelled"].includes(status)) return res.status(400).json({ error: "Bad status." });
  await db.query("UPDATE bookings SET status=$1 WHERE id=$2", [status, Number(req.params.id) || 0]);
  res.json({ ok: true });
}));
// Chats are private, so this shows only who is talking to whom and who is waiting for a reply, never the messages.
app.get("/api/clinical/chats", auth, clinicOnly, wrap(async (req, res) => {
  const r = await db.query(
    `SELECT u.display_name AS client,t.name AS tname,count(*) AS total,
            max(m.created_at) AS last_at,
            max(m.created_at) FILTER (WHERE m.sender='client') AS last_client,
            max(m.created_at) FILTER (WHERE m.sender='therapist') AS last_therapist
     FROM messages m JOIN users u ON u.id=m.client_id JOIN therapists t ON t.id=m.therapist_id
     GROUP BY m.client_id,m.therapist_id,u.display_name,t.name ORDER BY max(m.created_at) DESC LIMIT 200`);
  res.json(r.rows);
}));

app.use((err, req, res, next) => {
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "That file is too large. Please use a smaller photo or PDF." });
  console.error(err);
  res.status(400).json({ error: "Something was wrong with that request." });
});

async function initDb() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, display_name TEXT NOT NULL, contact TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('student','mutuelle','hospital','workplace','other')),
      language TEXT NOT NULL DEFAULT 'rw' CHECK (language IN ('rw','en')),
      hospital_name TEXT, patient_number TEXT, hospital_verified BOOLEAN NOT NULL DEFAULT FALSE,
      free_chat_used BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS therapists (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('therapist','psychologist','doctor')),
      gender TEXT NOT NULL CHECK (gender IN ('f','m')),
      languages TEXT[] NOT NULL DEFAULT '{}', specialties TEXT[] NOT NULL DEFAULT '{}', active BOOLEAN NOT NULL DEFAULT TRUE);
    CREATE TABLE IF NOT EXISTS intakes (
      id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, answers JSONB NOT NULL,
      professional TEXT NOT NULL, needs_doctor BOOLEAN NOT NULL, urgent BOOLEAN NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','assigned','closed')),
      assigned_to TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    ALTER TABLE intakes ADD COLUMN IF NOT EXISTS therapist_id INT REFERENCES therapists(id);
    ALTER TABLE intakes ADD COLUMN IF NOT EXISTS prefs_met BOOLEAN NOT NULL DEFAULT TRUE;
    CREATE TABLE IF NOT EXISTS bookings (
      id SERIAL PRIMARY KEY, client_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      therapist_id INT NOT NULL REFERENCES therapists(id), starts_at TIMESTAMPTZ NOT NULL,
      kind TEXT NOT NULL, price_label TEXT NOT NULL, price_rwf INT, payment TEXT,
      status TEXT NOT NULL DEFAULT 'confirmed', created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_slot ON bookings (therapist_id, starts_at) WHERE status<>'cancelled';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS proof_data TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS proof_status TEXT NOT NULL DEFAULT 'none';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_price TEXT;
    UPDATE users SET approved_price = CASE category WHEN 'student' THEN 'student' WHEN 'mutuelle' THEN 'mutuelle_2_3' END WHERE proof_status='approved' AND approved_price IS NULL;
    CREATE TABLE IF NOT EXISTS messages (id SERIAL PRIMARY KEY, client_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, therapist_id INT NOT NULL REFERENCES therapists(id), sender TEXT NOT NULL CHECK (sender IN ('client','therapist','system')), body TEXT NOT NULL, seen BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS messages_thread ON messages (client_id, therapist_id, id);
    CREATE TABLE IF NOT EXISTS password_resets (id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, used BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS events (id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, title TEXT NOT NULL, starts_at TIMESTAMPTZ NOT NULL, done BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS group_sessions (id SERIAL PRIMARY KEY, therapist_id INT NOT NULL REFERENCES therapists(id), title TEXT NOT NULL, starts_at TIMESTAMPTZ NOT NULL, capacity INT NOT NULL DEFAULT 5, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS group_members (id SERIAL PRIMARY KEY, group_id INT NOT NULL REFERENCES group_sessions(id) ON DELETE CASCADE, client_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, payment TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (group_id, client_id));
  `);
}
initDb()
  .then(() => app.listen(process.env.PORT || 3000, () => console.log("MindCare API running")))
  .catch((e) => { console.error("Could not set up the database:", e.message); process.exit(1); });
