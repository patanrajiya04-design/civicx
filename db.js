// Opens the SQLite database, creates the tables and adds demo data on first run.
const path = require("path");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");

// Vercel only lets us write to /tmp, so the database lives there (and resets on a cold start).
const file = process.env.DB_FILE || (process.env.VERCEL ? "/tmp/civicx.db" : path.join(__dirname, "civicx.db"));
const db = new Database(file);
if (!process.env.VERCEL) db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'citizen',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'Medium',
  status TEXT NOT NULL DEFAULT 'Reported',
  location TEXT NOT NULL,
  lat REAL,
  lng REAL,
  image_type TEXT,
  image_data BLOB,
  reporter_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL REFERENCES issues(id),
  message TEXT NOT NULL,
  status TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS votes (
  issue_id INTEGER NOT NULL REFERENCES issues(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  PRIMARY KEY (issue_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status);
CREATE INDEX IF NOT EXISTS idx_issues_category ON issues(category);
`);

function seed() {
  const hash = bcrypt.hashSync("demo1234", 10);
  const addUser = db.prepare("INSERT INTO users(name,email,password,role) VALUES(?,?,?,?)");
  addUser.run("CivicX Admin", "admin@civicx.demo", hash, "admin");
  addUser.run("Demo Citizen", "citizen@civicx.demo", hash, "citizen");
  addUser.run("Asha Rao", "asha@civicx.demo", hash, "citizen");
  addUser.run("Ravi Kumar", "ravi@civicx.demo", hash, "citizen");

  const addIssue = db.prepare(`INSERT INTO issues
    (title,description,category,priority,status,location,lat,lng,reporter_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,datetime('now',?),datetime('now',?))`);
  const addUpdate = db.prepare("INSERT INTO updates(issue_id,message,status,created_at) VALUES(?,?,?,datetime('now',?))");
  const addVote = db.prepare("INSERT OR IGNORE INTO votes(issue_id,user_id) VALUES(?,?)");

  const demo = [
    ["Large pothole near main gate", "A deep pothole is making two-wheelers swerve into traffic. Please inspect.", "Roads", "High", "In Progress", "College Main Gate", 16.5062, 80.648, 2, "-6 days", [[2, "Crew assigned. Material arrives tomorrow.", "In Progress", "-1 days"]], [2, 3, 4]],
    ["Streetlight not working", "The streetlight near the bus stop has been off for three nights.", "Lighting", "Medium", "Reported", "Central Bus Stop", 16.508, 80.641, 3, "-3 days", [], [2, 3]],
    ["Overflowing public bin", "Waste is spilling onto the footpath and attracting stray dogs.", "Sanitation", "Medium", "Resolved", "Market Road", 16.512, 80.63, 2, "-9 days", [[2, "Bin emptied and the area cleaned.", "Resolved", "-7 days"]], [3]],
    ["Water pipe leaking on the road", "Clean water has been leaking for two days and the road is flooding.", "Water", "High", "Assigned", "Temple Street", 16.5, 80.655, 4, "-2 days", [[1, "Plumbing team notified.", "Assigned", "-1 days"]], [2, 3, 4]],
    ["Broken bench in the park", "Two slats are missing and a child could get hurt.", "Safety", "Medium", "Reported", "Lakeside Park", 16.516, 80.645, 3, "-1 days", [], []],
    ["Open drain without a cover", "Exposed drain next to the school gate. This is dangerous for kids.", "Safety", "High", "Reported", "Govt. School Road", 16.504, 80.638, 4, "-4 hours", [], [2]],
  ];
  for (const [title, desc, cat, pri, status, loc, lat, lng, who, ago, extra, voters] of demo) {
    const id = addIssue.run(title, desc, cat, pri, status, loc, lat, lng, who, ago, ago).lastInsertRowid;
    addUpdate.run(id, "Report received.", "Reported", ago);
    extra.forEach(([, msg, st, when]) => addUpdate.run(id, msg, st, when));
    voters.forEach((v) => addVote.run(id, v));
  }
}

if (!db.prepare("SELECT COUNT(*) n FROM users").get().n) seed();

module.exports = db;
