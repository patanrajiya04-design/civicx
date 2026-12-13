require("dotenv").config();
const crypto = require("crypto");
const path = require("path");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const db = require("./db");

const app = express();
app.set("trust proxy", 1);

// In production a missing secret gets a random one (sessions end on restart) instead of a guessable default.
const SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === "production" || process.env.VERCEL
  ? crypto.randomBytes(32).toString("hex")
  : "dev-only-change-me");

const STATUSES = ["Reported", "Assigned", "In Progress", "Resolved", "Rejected"];
const CATEGORIES = ["Roads", "Sanitation", "Lighting", "Water", "Safety", "Other"];
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
const ESCALATE_AT = 5; // this many "me too" votes make a Medium issue High priority

app.use(express.json({ limit: "100kb" }));
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" });
  next();
});
app.use(express.static(path.join(__dirname, "public")));

// ---------- helpers ----------

// Allow only `max` requests per IP in `windowMs` (used on sign in and register).
function rateLimit(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const recent = (hits.get(req.ip) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return res.status(429).json({ error: "Too many attempts. Please try again in a few minutes." });
    recent.push(now);
    hits.set(req.ip, recent);
    next();
  };
}
const authLimit = rateLimit(15, 15 * 60 * 1000);

function readUser(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  try {
    const { id } = jwt.verify(token, SECRET);
    // Look the user up every time so a changed role or deleted account takes effect immediately.
    return db.prepare("SELECT id,name,email,role FROM users WHERE id=?").get(id) || null;
  } catch {
    return null;
  }
}
function auth(req, res, next) {
  req.user = readUser(req);
  if (!req.user) return res.status(401).json({ error: "Please sign in to continue." });
  next();
}
function optionalAuth(req, res, next) {
  req.user = readUser(req);
  next();
}
function adminOnly(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin access required." });
  next();
}
function signToken(user) {
  return jwt.sign({ id: user.id }, SECRET, { expiresIn: "7d" });
}

const ISSUE_SELECT = `SELECT i.id,i.title,i.description,i.category,i.priority,i.status,i.location,i.lat,i.lng,
  i.reporter_id,i.created_at,i.updated_at,u.name AS reporter,
  (i.image_data IS NOT NULL) AS has_image,
  (SELECT COUNT(*) FROM votes v WHERE v.issue_id=i.id) AS votes,
  EXISTS(SELECT 1 FROM votes v WHERE v.issue_id=i.id AND v.user_id=@me) AS voted
  FROM issues i JOIN users u ON u.id=i.reporter_id`;

function shape(row) {
  const { has_image, voted, ...issue } = row;
  return { ...issue, voted: !!voted, image: has_image ? `/api/issues/${row.id}/image` : null };
}
function getIssue(id, me) {
  const row = db.prepare(ISSUE_SELECT + " WHERE i.id=@id").get({ id, me: me || 0 });
  return row ? shape(row) : null;
}
function addUpdate(issueId, message, status) {
  db.prepare("INSERT INTO updates(issue_id,message,status) VALUES(?,?,?)").run(issueId, message, status);
}
function guessPriority(text) {
  return /danger|accident|exposed|wire|flood|fire|injur|collapse|sparking/i.test(text) ? "High" : "Medium";
}
function validCoord(value, limit) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : NaN;
}

// ---------- accounts ----------

app.post("/api/auth/register", authLimit, async (req, res) => {
  const { name = "", email = "", password = "" } = req.body || {};
  const cleanName = String(name).trim();
  const cleanEmail = String(email).trim().toLowerCase();
  if (cleanName.length < 2 || cleanName.length > 60) return res.status(400).json({ error: "Please enter your name (2 to 60 characters)." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return res.status(400).json({ error: "Please enter a valid email address." });
  if (String(password).length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  try {
    const hash = await bcrypt.hash(String(password), 10);
    const result = db.prepare("INSERT INTO users(name,email,password) VALUES(?,?,?)").run(cleanName, cleanEmail, hash);
    const user = { id: result.lastInsertRowid, name: cleanName, email: cleanEmail, role: "citizen" };
    res.status(201).json({ token: signToken(user), user });
  } catch (err) {
    if (String(err.code).startsWith("SQLITE_CONSTRAINT")) return res.status(409).json({ error: "That email is already registered." });
    throw err;
  }
});

app.post("/api/auth/login", authLimit, async (req, res) => {
  const { email = "", password = "" } = req.body || {};
  const user = db.prepare("SELECT * FROM users WHERE email=?").get(String(email).trim().toLowerCase());
  if (!user || !(await bcrypt.compare(String(password), user.password))) {
    return res.status(401).json({ error: "Invalid email or password." });
  }
  const safe = { id: user.id, name: user.name, email: user.email, role: user.role };
  res.json({ token: signToken(safe), user: safe });
});

app.get("/api/me", auth, (req, res) => res.json(req.user));

// ---------- issues ----------

app.get("/api/issues", optionalAuth, (req, res) => {
  const { status, category, q, sort, mine } = req.query;
  const args = { me: req.user ? req.user.id : 0 };
  let sql = ISSUE_SELECT + " WHERE 1=1";
  if (status) { sql += " AND i.status=@status"; args.status = status; }
  if (category) { sql += " AND i.category=@category"; args.category = category; }
  if (mine === "1" && req.user) { sql += " AND i.reporter_id=@me"; }
  if (q) {
    // Escape % and _ so a search for "100%" is matched literally.
    sql += " AND (i.title LIKE @q ESCAPE '\\' OR i.description LIKE @q ESCAPE '\\' OR i.location LIKE @q ESCAPE '\\')";
    args.q = `%${String(q).replace(/[\\%_]/g, "\\$&")}%`;
  }
  const order = {
    newest: "i.created_at DESC, i.id DESC",
    votes: "votes DESC, i.created_at DESC",
    // Open issues first, then most urgent, then newest.
    priority: `(i.status IN ('Resolved','Rejected')) ASC,
      CASE i.priority WHEN 'High' THEN 0 WHEN 'Medium' THEN 1 ELSE 2 END, i.created_at DESC`,
  }[sort] || null;
  sql += " ORDER BY " + (order || "(i.status IN ('Resolved','Rejected')) ASC, CASE i.priority WHEN 'High' THEN 0 WHEN 'Medium' THEN 1 ELSE 2 END, i.created_at DESC");
  res.json(db.prepare(sql).all(args).map(shape));
});

// Keep photos small enough for Vercel's 4.5 MB request limit and store them inside the database.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) =>
    PHOTO_TYPES.includes(file.mimetype) ? cb(null, true) : cb(new Error("Photos must be JPEG, PNG or WebP.")),
});
function takePhoto(req, res, next) {
  upload.single("image")(req, res, (err) => {
    if (!err) return next();
    const message = err.code === "LIMIT_FILE_SIZE" ? "That photo is too large (4 MB maximum)." : err.message;
    res.status(400).json({ error: message });
  });
}

app.post("/api/issues", auth, takePhoto, (req, res) => {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const location = String(body.location || "").trim();
  const category = String(body.category || "");
  if (!title || !description || !location) return res.status(400).json({ error: "Please fill in the title, description and location." });
  if (title.length > 100) return res.status(400).json({ error: "Keep the title under 100 characters." });
  if (description.length > 1000) return res.status(400).json({ error: "Keep the description under 1000 characters." });
  if (!CATEGORIES.includes(category)) return res.status(400).json({ error: "Please choose a category." });
  const lat = validCoord(body.lat, 90);
  const lng = validCoord(body.lng, 180);
  if (Number.isNaN(lat) || Number.isNaN(lng) || (lat === null) !== (lng === null)) {
    return res.status(400).json({ error: "Latitude and longitude must both be valid numbers, or both left empty." });
  }
  const file = req.file;
  const result = db.prepare(`INSERT INTO issues(title,description,category,priority,location,lat,lng,image_type,image_data,reporter_id)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(title, description, category, guessPriority(title + " " + description), location, lat, lng,
    file ? file.mimetype : null, file ? file.buffer : null, req.user.id);
  addUpdate(result.lastInsertRowid, "Report received.", "Reported");
  res.status(201).json(getIssue(result.lastInsertRowid, req.user.id));
});

app.get("/api/issues/:id", optionalAuth, (req, res) => {
  const issue = getIssue(Number(req.params.id), req.user && req.user.id);
  if (!issue) return res.status(404).json({ error: "Issue not found." });
  issue.updates = db.prepare("SELECT message,status,created_at FROM updates WHERE issue_id=? ORDER BY created_at DESC, id DESC").all(issue.id);
  res.json(issue);
});

app.get("/api/issues/:id/image", (req, res) => {
  const row = db.prepare("SELECT image_type,image_data FROM issues WHERE id=?").get(Number(req.params.id));
  if (!row || !row.image_data) return res.status(404).json({ error: "No photo for this issue." });
  res.set({ "Content-Type": row.image_type, "Cache-Control": "public, max-age=86400" });
  res.send(row.image_data);
});

// "I'm affected too": one vote per person, press again to remove it.
app.post("/api/issues/:id/vote", auth, (req, res) => {
  const id = Number(req.params.id);
  const issue = db.prepare("SELECT id,priority,status FROM issues WHERE id=?").get(id);
  if (!issue) return res.status(404).json({ error: "Issue not found." });
  const mine = db.prepare("SELECT 1 FROM votes WHERE issue_id=? AND user_id=?").get(id, req.user.id);
  if (mine) db.prepare("DELETE FROM votes WHERE issue_id=? AND user_id=?").run(id, req.user.id);
  else db.prepare("INSERT INTO votes(issue_id,user_id) VALUES(?,?)").run(id, req.user.id);
  const votes = db.prepare("SELECT COUNT(*) n FROM votes WHERE issue_id=?").get(id).n;
  if (!mine && votes >= ESCALATE_AT && issue.priority === "Medium" && !["Resolved", "Rejected"].includes(issue.status)) {
    db.prepare("UPDATE issues SET priority='High' WHERE id=?").run(id);
    addUpdate(id, `Marked high priority: ${votes} neighbours are affected.`, issue.status);
  }
  res.json({ votes, voted: !mine });
});

app.patch("/api/issues/:id/status", auth, adminOnly, (req, res) => {
  const { status, message } = req.body || {};
  if (!STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status." });
  const note = String(message || "").trim().slice(0, 300) || `Status changed to ${status}.`;
  const info = db.prepare("UPDATE issues SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(status, Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: "Issue not found." });
  addUpdate(Number(req.params.id), note, status);
  res.json(getIssue(Number(req.params.id), req.user.id));
});

app.get("/api/stats", (_req, res) => {
  const total = db.prepare("SELECT COUNT(*) n FROM issues").get().n;
  const grouped = db.prepare("SELECT status,COUNT(*) count FROM issues GROUP BY status").all();
  const categories = db.prepare("SELECT category,COUNT(*) count FROM issues GROUP BY category ORDER BY count DESC").all();
  const resolved = (grouped.find((g) => g.status === "Resolved") || { count: 0 }).count;
  res.json({ total, grouped, categories, resolutionRate: total ? Math.round((resolved / total) * 100) : 0 });
});

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "CivicX API" }));

// ---------- fallbacks ----------

app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

// Always answer with JSON instead of an HTML error page.
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.status === 400 ? "Bad request." : "Something went wrong on our side." });
});

if (require.main === module) {
  const port = process.env.PORT || 4000;
  app.listen(port, () => console.log(`CivicX running at http://localhost:${port}`));
}

module.exports = app;
