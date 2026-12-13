// API tests: run with `npm test`. Uses a throwaway database.
const test = require("node:test");
const assert = require("node:assert");
const os = require("os");
const path = require("path");

process.env.DB_FILE = path.join(os.tmpdir(), `civicx-test-${process.pid}.db`);
const app = require("../server");

let base;
let server;
test.before(() => new Promise((resolve) => {
  server = app.listen(0, () => { base = `http://localhost:${server.address().port}`; resolve(); });
}));
test.after(() => server.close());

async function call(url, { token, json, method } = {}) {
  const res = await fetch(base + url, {
    method: method || (json ? "POST" : "GET"),
    headers: { ...(json ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: json ? JSON.stringify(json) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
async function login(email) {
  return (await call("/api/auth/login", { json: { email, password: "demo1234" } })).body.token;
}

test("health check works", async () => {
  assert.strictEqual((await call("/api/health")).body.ok, true);
});

test("wrong password is rejected and good login returns a token", async () => {
  assert.strictEqual((await call("/api/auth/login", { json: { email: "admin@civicx.demo", password: "nope" } })).status, 401);
  assert.ok(await login("admin@civicx.demo"));
});

test("register validates input and blocks duplicate emails", async () => {
  assert.strictEqual((await call("/api/auth/register", { json: { name: "A", email: "bad", password: "12345678" } })).status, 400);
  const email = `t${Date.now()}@example.com`;
  const ok = await call("/api/auth/register", { json: { name: "Test User", email, password: "longenough1" } });
  assert.strictEqual(ok.status, 201);
  assert.strictEqual((await call("/api/auth/register", { json: { name: "Test User", email, password: "longenough1" } })).status, 409);
});

test("issues need sign in to create, and validate fields", async () => {
  const form = new FormData();
  form.set("title", "x");
  assert.strictEqual((await fetch(base + "/api/issues", { method: "POST", body: form })).status, 401);
  const token = await login("citizen@civicx.demo");
  const res = await fetch(base + "/api/issues", { method: "POST", headers: { Authorization: "Bearer " + token }, body: form });
  assert.strictEqual(res.status, 400);
});

test("a dangerous report becomes high priority and gets a history entry", async () => {
  const token = await login("citizen@civicx.demo");
  const form = new FormData();
  form.set("title", "Exposed wire by the school");
  form.set("description", "Sparking wire hanging low.");
  form.set("category", "Safety");
  form.set("location", "School Road");
  const res = await fetch(base + "/api/issues", { method: "POST", headers: { Authorization: "Bearer " + token }, body: form });
  const issue = await res.json();
  assert.strictEqual(res.status, 201);
  assert.strictEqual(issue.priority, "High");
  const detail = await call("/api/issues/" + issue.id);
  assert.strictEqual(detail.body.updates[0].message, "Report received.");
});

test("only admins can change status, and the note is saved", async () => {
  const citizen = await login("citizen@civicx.demo");
  const admin = await login("admin@civicx.demo");
  const body = { json: { status: "Resolved", message: "Fixed today." }, method: "PATCH" };
  assert.strictEqual((await call("/api/issues/2/status", { ...body, token: citizen })).status, 403);
  const done = await call("/api/issues/2/status", { ...body, token: admin });
  assert.strictEqual(done.body.status, "Resolved");
  assert.strictEqual((await call("/api/issues/2")).body.updates[0].message, "Fixed today.");
  assert.strictEqual((await call("/api/issues/2/status", { json: { status: "Bogus" }, method: "PATCH", token: admin })).status, 400);
});

test("one vote per person; five votes escalate a Medium issue", async () => {
  // Issue 5 (broken bench) is Medium with no votes.
  const tokens = [];
  for (const e of ["citizen", "asha", "ravi", "admin"]) tokens.push(await login(`${e}@civicx.demo`));
  tokens.push((await call("/api/auth/register", { json: { name: "Voter Five", email: `v${Date.now()}@example.com`, password: "longenough1" } })).body.token);
  let last;
  for (const t of tokens) last = await call("/api/issues/5/vote", { token: t, method: "POST" });
  assert.strictEqual(last.body.votes, 5);
  assert.strictEqual((await call("/api/issues/5")).body.priority, "High");
  const undo = await call("/api/issues/5/vote", { token: tokens[0], method: "POST" });
  assert.strictEqual(undo.body.voted, false);
  assert.strictEqual(undo.body.votes, 4);
});

test("search treats % literally and resolved issues sink to the bottom", async () => {
  assert.strictEqual((await call("/api/issues?q=100%25")).body.length, 0);
  const list = (await call("/api/issues")).body;
  const firstDone = list.findIndex((i) => ["Resolved", "Rejected"].includes(i.status));
  assert.ok(list.slice(firstDone).every((i) => ["Resolved", "Rejected"].includes(i.status)));
});

test("unknown API routes return JSON 404", async () => {
  const res = await call("/api/nope");
  assert.strictEqual(res.status, 404);
  assert.ok(res.body.error);
});
