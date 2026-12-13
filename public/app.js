// CivicX front end: plain JavaScript, no build step.
const STATUS_CLASS = { Reported: "reported", Assigned: "assigned", "In Progress": "progress", Resolved: "resolved", Rejected: "rejected" };
const STATUS_COLOR = { Reported: "#e8590c", Assigned: "#c98a00", "In Progress": "#2f4b8a", Resolved: "#2b7a4b", Rejected: "#77808f" };
const CATEGORIES = ["Roads", "Sanitation", "Lighting", "Water", "Safety", "Other"];
const DEFAULT_CENTER = [16.508, 80.645]; // used when no report has coordinates

const $ = (sel) => document.querySelector(sel);
const state = { token: localStorage.getItem("civicx_token"), user: null, status: "", issues: [] };
let map, markerLayer, pickMap, pickMarker, searchTimer;

// ---------- small helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove("show"), 3000);
}

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = "Bearer " + state.token;
  const res = await fetch("/api" + url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}
function postJson(url, body, method = "POST") {
  return api(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

// SQLite stores UTC times as "YYYY-MM-DD HH:MM:SS".
function toDate(sqlTime) {
  return new Date(String(sqlTime).replace(" ", "T") + "Z");
}
function ago(sqlTime) {
  const mins = Math.max(0, Math.round((Date.now() - toDate(sqlTime)) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return mins + " min ago";
  if (mins < 1440) return Math.round(mins / 60) + " h ago";
  const days = Math.round(mins / 1440);
  return days + (days === 1 ? " day ago" : " days ago");
}

// ---------- modal ----------
let lastFocus = null;
function openModal(html, wide = false) {
  lastFocus = document.activeElement;
  $("#modalContent").innerHTML = html;
  $("#modalBox").classList.toggle("wide", wide);
  $("#modal").hidden = false;
  document.body.style.overflow = "hidden";
  const first = $("#modalContent input, #modalContent select, #modalContent textarea, #modalContent button");
  (first || $("#modalBox")).focus();
}
function closeModal() {
  $("#modal").hidden = true;
  document.body.style.overflow = "";
  if (pickMap) { pickMap.remove(); pickMap = null; pickMarker = null; }
  if (lastFocus) lastFocus.focus();
}
$("#closeModal").onclick = closeModal;
$("#modal").addEventListener("mousedown", (e) => { if (e.target.id === "modal") closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#modal").hidden) closeModal(); });

// ---------- sign in / register ----------
function authModal(mode = "login") {
  const register = mode === "register";
  openModal(`
    <p class="kicker">Welcome to CivicX</p>
    <h2 id="modalTitle">${register ? "Create your account" : "Good to see you again"}</h2>
    <form id="authForm" novalidate>
      ${register ? '<div class="field"><label for="f-name">Your name</label><input id="f-name" name="name" type="text" autocomplete="name" required></div>' : ""}
      <div class="field"><label for="f-email">Email</label><input id="f-email" name="email" type="email" autocomplete="email" required></div>
      <div class="field"><label for="f-pass">Password</label><input id="f-pass" name="password" type="password" autocomplete="${register ? "new-password" : "current-password"}" minlength="8" required>
        ${register ? '<p class="hint">At least 8 characters.</p>' : ""}</div>
      <button class="btn primary big" style="width:100%">${register ? "Create account" : "Sign in"}</button>
    </form>
    <p class="switch"><button type="button" id="authSwitch">${register ? "Already have an account? Sign in" : "New here? Create an account"}</button></p>
    ${register ? "" : '<p class="demo"><b>Try the demo.</b> Admin: admin@civicx.demo<br>Citizen: citizen@civicx.demo<br>Password for both: demo1234</p>'}`);
  $("#authSwitch").onclick = () => authModal(register ? "login" : "register");
  $("#authForm").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    try {
      const data = await postJson("/auth/" + (register ? "register" : "login"), Object.fromEntries(new FormData(e.target)));
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem("civicx_token", data.token);
      closeModal();
      renderNav();
      toast("Signed in. Welcome, " + data.user.name.split(" ")[0] + "!");
      loadIssues();
    } catch (err) {
      toast(err.message);
      button.disabled = false;
    }
  };
}

function renderNav() {
  const button = $("#loginBtn");
  $("#mineWrap").hidden = !state.user;
  if (state.user) {
    button.textContent = "Sign out (" + state.user.name.split(" ")[0] + ")";
    button.onclick = () => {
      state.token = null;
      state.user = null;
      localStorage.removeItem("civicx_token");
      $("#mineOnly").checked = false;
      renderNav();
      loadIssues();
      toast("Signed out.");
    };
  } else {
    button.textContent = "Sign in";
    button.onclick = () => authModal();
  }
}

async function restoreSession() {
  if (!state.token) return renderNav();
  try {
    state.user = await api("/me");
  } catch {
    state.token = null;
    localStorage.removeItem("civicx_token");
  }
  renderNav();
}

// ---------- report form ----------
// Shrink big phone photos so they upload fast and stay under the server limit.
function shrinkPhoto(file, maxSide = 1280) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => resolve(blob || file), "image/jpeg", 0.82);
      URL.revokeObjectURL(img.src);
    };
    img.onerror = () => resolve(file);
    img.src = URL.createObjectURL(file);
  });
}

function setPickedPoint(lat, lng) {
  const form = $("#issueForm");
  form.lat.value = lat.toFixed(6);
  form.lng.value = lng.toFixed(6);
  if (pickMarker) pickMarker.setLatLng([lat, lng]);
  else pickMarker = L.marker([lat, lng]).addTo(pickMap);
  $("#coordText").textContent = `Pinned at ${lat.toFixed(4)}, ${lng.toFixed(4)}`;
}

function reportModal() {
  if (!state.user) {
    toast("Sign in first to file a report.");
    return authModal();
  }
  openModal(`
    <p class="kicker">Make your voice count</p>
    <h2 id="modalTitle">Report a local issue</h2>
    <form id="issueForm" novalidate>
      <div class="field"><label for="r-title">What is the problem?</label><input id="r-title" name="title" type="text" maxlength="100" required placeholder="e.g. Pothole outside the library"></div>
      <div class="field"><label for="r-desc">Tell us more</label><textarea id="r-desc" name="description" maxlength="1000" required placeholder="What happened? Who does it affect?"></textarea></div>
      <div class="row">
        <div class="field"><label for="r-cat">Category</label><select id="r-cat" name="category">${CATEGORIES.map((c) => `<option>${c}</option>`).join("")}</select></div>
        <div class="field"><label for="r-loc">Place or landmark</label><input id="r-loc" name="location" type="text" required placeholder="e.g. College main gate"></div>
      </div>
      <div class="field"><label for="r-photo">Photo (optional)</label><input id="r-photo" name="image" type="file" accept="image/jpeg,image/png,image/webp"></div>
      <div class="field">
        <span class="lab">Pin it on the map (optional)</span>
        <div id="pickMap" class="pick" aria-label="Map, click to drop a pin"></div>
        <button type="button" class="btn locate" id="useLocation">Use my location</button>
        <span class="hint" id="coordText">Click the map to drop a pin.</span>
        <input type="hidden" name="lat"><input type="hidden" name="lng">
      </div>
      <button class="btn primary big" style="width:100%">Submit report</button>
    </form>`);

  pickMap = L.map("pickMap").setView(DEFAULT_CENTER, 14);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(pickMap);
  pickMap.on("click", (e) => setPickedPoint(e.latlng.lat, e.latlng.lng));
  setTimeout(() => pickMap && pickMap.invalidateSize(), 50);

  $("#useLocation").onclick = () => {
    if (!navigator.geolocation) return toast("Your browser cannot share a location.");
    navigator.geolocation.getCurrentPosition(
      (pos) => { setPickedPoint(pos.coords.latitude, pos.coords.longitude); pickMap.setView([pos.coords.latitude, pos.coords.longitude], 16); },
      () => toast("Could not get your location. Click the map instead."),
      { timeout: 8000 });
  };

  $("#issueForm").onsubmit = async (e) => {
    e.preventDefault();
    const form = e.target;
    const button = form.querySelector("button.primary");
    const data = new FormData(form);
    const photo = data.get("image");
    data.delete("image");
    if (photo && photo.size) data.append("image", await shrinkPhoto(photo), "photo.jpg");
    if (!data.get("lat")) { data.delete("lat"); data.delete("lng"); }
    button.disabled = true;
    try {
      await api("/issues", { method: "POST", body: data });
      closeModal();
      toast("Report filed. Thanks for speaking up!");
      loadIssues();
    } catch (err) {
      toast(err.message);
      button.disabled = false;
    }
  };
}
["reportTop", "reportHero", "reportList"].forEach((id) => { $("#" + id).onclick = reportModal; });

// ---------- issue detail ----------
async function openIssue(id) {
  try {
    const issue = await api("/issues/" + id);
    const isAdmin = state.user && state.user.role === "admin";
    openModal(`
      ${issue.image ? `<img class="detail-photo" src="${esc(issue.image)}" alt="Photo of the problem: ${esc(issue.title)}">` : ""}
      <div class="tags"><span class="pill ${STATUS_CLASS[issue.status]}">${esc(issue.status)}</span>${issue.priority === "High" ? '<span class="pill high">High priority</span>' : ""}</div>
      <h2 id="modalTitle" style="margin:12px 0 8px">${esc(issue.title)}</h2>
      <p>${esc(issue.description)}</p>
      <div class="detail-meta"><span>📍 ${esc(issue.location)}</span><span>${esc(issue.category)}</span><span>#${issue.id}</span><span>Filed by ${esc(issue.reporter)}, ${ago(issue.created_at)}</span></div>
      <button class="vote" id="detailVote" type="button" aria-pressed="${issue.voted}">${voteLabel(issue)}</button>
      <h3 style="margin-top:22px;font-size:20px">Progress</h3>
      <ol class="timeline">${issue.updates.map((u) => `<li><b>${esc(u.status || "")}</b> ${esc(u.message)}<small>${ago(u.created_at)}</small></li>`).join("")}</ol>
      ${isAdmin ? `
      <form class="admin-box" id="statusForm">
        <h3>Update this report (admin)</h3>
        <div class="field"><label for="s-status">Status</label><select id="s-status" name="status">${Object.keys(STATUS_CLASS).map((s) => `<option ${s === issue.status ? "selected" : ""}>${s}</option>`).join("")}</select></div>
        <div class="field"><label for="s-note">Note for the public timeline</label><input id="s-note" name="message" type="text" maxlength="300" placeholder="e.g. Crew visits on Friday"></div>
        <button class="btn dark">Save update</button>
      </form>` : ""}`, true);

    $("#detailVote").onclick = async () => {
      if (await toggleVote(issue.id)) openIssue(issue.id);
    };
    const form = $("#statusForm");
    if (form) {
      form.onsubmit = async (e) => {
        e.preventDefault();
        try {
          await postJson(`/issues/${issue.id}/status`, Object.fromEntries(new FormData(form)), "PATCH");
          toast("Update posted.");
          loadIssues();
          openIssue(issue.id);
        } catch (err) { toast(err.message); }
      };
    }
  } catch (err) { toast(err.message); }
}

function voteLabel(i) {
  return i.voted ? `✓ You are affected · ${i.votes}` : `▲ Me too · ${i.votes}`;
}
async function toggleVote(id) {
  if (!state.user) { toast("Sign in to back a report."); authModal(); return false; }
  try {
    await api(`/issues/${id}/vote`, { method: "POST" });
    loadIssues();
    return true;
  } catch (err) { toast(err.message); return false; }
}

// ---------- board, map, stats ----------
function card(i) {
  return `<article class="card">
    ${i.image ? `<img class="thumb" loading="lazy" src="${esc(i.image)}" alt="Photo of the problem: ${esc(i.title)}">` : ""}
    <div class="card-body">
      <div class="tags"><span class="pill ${STATUS_CLASS[i.status]}">${esc(i.status)}</span>${i.priority === "High" ? '<span class="pill high">High priority</span>' : ""}</div>
      <h3><button type="button" data-open="${i.id}">${esc(i.title)}</button></h3>
      <p>${esc(i.description)}</p>
      <div class="meta"><span>📍 ${esc(i.location)}</span><span>${esc(i.category)}</span></div>
      <div class="card-foot">
        <button class="vote" type="button" data-vote="${i.id}" aria-pressed="${i.voted}">${voteLabel(i)}</button>
        <span class="age">${ago(i.created_at)}</span>
      </div>
    </div>
  </article>`;
}

function renderMap(issues) {
  if (!map) {
    map = L.map("map", { scrollWheelZoom: false }).setView(DEFAULT_CENTER, 14);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(map);
    markerLayer = L.layerGroup().addTo(map);
    map.on("popupopen", (e) => {
      const btn = e.popup.getElement().querySelector("[data-open]");
      if (btn) btn.onclick = () => openIssue(btn.dataset.open);
    });
  }
  markerLayer.clearLayers();
  const placed = issues.filter((i) => i.lat != null && i.lng != null);
  placed.forEach((i) => {
    L.circleMarker([i.lat, i.lng], { radius: 10, color: "#16213a", weight: 2, fillColor: STATUS_COLOR[i.status], fillOpacity: 1 })
      .bindPopup(`<b>${esc(i.title)}</b><br>${esc(i.status)} · ${esc(i.location)}<br><button type="button" data-open="${i.id}">View report</button>`)
      .addTo(markerLayer);
  });
  if (placed.length && !renderMap.fitted) {
    map.fitBounds(placed.map((i) => [i.lat, i.lng]), { padding: [36, 36], maxZoom: 16 });
    renderMap.fitted = true;
  }
  $("#mapCount").textContent = placed.length + (placed.length === 1 ? " pin" : " pins");
}

async function loadIssues() {
  const params = new URLSearchParams();
  if ($("#search").value.trim()) params.set("q", $("#search").value.trim());
  if (state.status) params.set("status", state.status);
  if ($("#categoryFilter").value) params.set("category", $("#categoryFilter").value);
  params.set("sort", $("#sortBy").value);
  if ($("#mineOnly").checked) params.set("mine", "1");
  try {
    state.issues = await api("/issues?" + params);
    $("#issueGrid").innerHTML = state.issues.length ? state.issues.map(card).join("") : '<p class="empty">No reports match. Try other filters, or file the first one.</p>';
    renderMap(state.issues);
  } catch {
    $("#issueGrid").innerHTML = '<p class="empty">Could not load reports. Check your connection and try again.</p>';
  }
  loadStats();
}

async function loadStats() {
  try {
    const s = await api("/stats");
    const count = (name) => (s.grouped.find((g) => g.status === name) || { count: 0 }).count;
    $("#totalStat").textContent = s.total;
    $("#progressStat").textContent = count("Assigned") + count("In Progress");
    $("#resolvedStat").textContent = count("Resolved");
    $("#rateStat").textContent = s.resolutionRate + "%";
    const top = Math.max(1, ...s.categories.map((c) => c.count));
    $("#catBars").innerHTML = s.categories.map((c) =>
      `<div class="cat"><span>${esc(c.category)}</span><i style="width:${(c.count / top) * 100}%"></i><em>${c.count}</em></div>`).join("");
  } catch { /* the board already shows an error if the server is down */ }
}

// ---------- events ----------
$("#issueGrid").addEventListener("click", (e) => {
  const open = e.target.closest("[data-open]");
  const vote = e.target.closest("[data-vote]");
  if (open) openIssue(open.dataset.open);
  if (vote) toggleVote(vote.dataset.vote);
});
$("#search").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadIssues, 250); });
$("#categoryFilter").onchange = loadIssues;
$("#sortBy").onchange = loadIssues;
$("#mineOnly").onchange = loadIssues;
$("#statusChips").addEventListener("click", (e) => {
  const chip = e.target.closest(".chip");
  if (!chip) return;
  state.status = chip.dataset.status;
  document.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c === chip));
  loadIssues();
});

// Pick up changes from other people every 20 seconds while the tab is open and no dialog is showing.
setInterval(() => { if (!document.hidden && $("#modal").hidden) loadIssues(); }, 20000);

(async () => {
  await restoreSession();
  loadIssues();
})();
