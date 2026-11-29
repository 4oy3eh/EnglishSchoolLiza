/* Teacher dashboard client (Phase 10, hardened in Phase 13).
 *
 * Talks to the same-origin /admin API. The teacher signs in once with the shared
 * password (POST /admin/login), and every call carries the returned bearer token.
 * It surfaces the review-queue approval (the draft->published human gate), bank
 * management, live roster, and results ranked suspicious-first (by the verdict
 * STORED at finalize) with a raw-replay detail view right next to the advisory
 * "Анализ честности" section (golden rule #6). The verdict never changes a grade.
 *
 * Robustness rules (see app/admin/CLAUDE.md):
 * - ONE error path: every action runs through `guard()`, failures become a
 *   dismissible Russian toast (server `detail` is already Russian); nothing is left
 *   as an unhandled rejection.
 * - A 401 anywhere signs out exactly once and stops live polling.
 * - Live polling never overlaps (in-flight flag), polls only what the current page
 *   shows (roster / results / the open attempt), stops on sign-out / test switch /
 *   any other page, and refreshes the open attempt without losing scroll or <details>.
 * - ONE page at a time (hash router, see "pages" below): #/ (tests), and per test
 *   #/test/<id>/students | results | view | edit, #/test/<id>/attempt/<attemptId>.
 *   Every navigation is a real link, so Back / Forward, reload and "open in a new
 *   tab" work; a deep link loads the test by id first.
 * The UI is Russian throughout; identifiers / API stay English.
 */
"use strict";

const TOKEN_KEY = "teacher_token";
const LIVE_INTERVAL_MS = 5000;
let token = sessionStorage.getItem(TOKEN_KEY);
let currentTest = null; // the Test object of the open test-scoped page
let currentAttemptId = null; // the attempt shown on the attempt page
let currentRoute = { page: "tests" }; // parsed location.hash (see parseRoute)
let lastDetail = null; // the AttemptResult on the attempt page (the lightbox reads it)
let viewGen = 0; // bumped on sign-out / page switch: late responses for an old view are dropped
let lastResults = []; // the results rows in the SERVER's order (suspicious-first)
let lastRoster = [];
// The open test's Cambridge papers (GET /admin/tests/{id}/papers): [{paper, label,
// minutes, ...}]. A test with ONE paper offers no choice.
let currentPapers = null;
let defaultPapers = null; // null = «Все части» for new students; else [paper, ...]
let papersEditing = null; // roster_entry_id whose inline parts editor is open
let papersDraft = null; // its unsaved choice (survives the live re-render)
let sortState = { key: null, dir: 1 }; // null key = the server's default order

const $ = (sel) => document.querySelector(sel);

// The printable report window reads the token from its opener when the browser
// did not copy sessionStorage into it.
window.__teacherToken = () => token;

// -- labels (Russian UI) ----------------------------------------------------- //
const TEST_STATUS = { draft: "черновик", published: "опубликован" };
const LEVELS = {
  PRE_A1_STARTERS: "Pre A1 Starters",
  A1_MOVERS: "YLE Movers (A1)",
  A2_FLYERS: "A2 Flyers",
  A2_KEY: "A2 Key",
  B1_PRELIMINARY: "B1 Preliminary",
  B2_FIRST: "B2 First (и for Schools)",
  C1_ADVANCED: "C1 Advanced",
  C2_PROFICIENCY: "C2 Proficiency",
  IQ: "IQ-тест",
};
// Levels reported on five skills (Reading, Use of English, Writing, Listening,
// Speaking) — mirrors contracts.content.FIVE_SKILL_LEVELS.
const FIVE_SKILL_LEVELS = new Set(["B2_FIRST", "C1_ADVANCED", "C2_PROFICIENCY"]);
// Key word transformation word limits incl. the key word — mirrors
// contracts.content.KWT_WORD_LIMITS / KWT_DEFAULT_LIMITS. editor.js uses both.
const KWT_LIMITS = { B2_FIRST: [2, 5], C1_ADVANCED: [3, 6], C2_PROFICIENCY: [3, 8] };
const kwtLimits = (it, level) => {
  const [lo, hi] = KWT_LIMITS[level] || [2, 5];
  return [it.min_words ?? lo, it.max_words ?? hi];
};
// Paper skills (a section's `skill`, the runner's blocks).
const SKILLS = { reading: "Reading (чтение)", listening: "Listening (аудирование)", writing: "Writing (письмо)" };
// Reported skills: + Use of English (B2–C2 Reading and Use of English Parts 2–4).
const REPORTED_SKILLS = { ...SKILLS, use_of_english: "Use of English (грамматика и лексика)" };
const ROSTER_STATUS_LABELS = {
  not_started: "не начинал",
  in_progress: "пишет",
  submitted: "сдал",
  expired: "время вышло",
};
const levelLabel = (l) => LEVELS[l] || l;
const skillLabel = (s) => REPORTED_SKILLS[s] || s || "—";
const rosterStatusLabel = (s) => ROSTER_STATUS_LABELS[s] || s;
const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString("ru-RU") : "—");
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString("ru-RU") : "—");

// -- integrity verdict (advisory) labels ------------------------------------- //
// Every code the integrity + analysis code can emit: the rule engine's codes
// (app/integrity/rules.py RULE_TITLES — a rule card shows the server's own Russian
// title; this table labels the same codes when they appear as chips), the writing
// flags (app/integrity/writing.py), the segment kinds (app/analysis/segments.py) and
// the second opinion's signals. Gemini may add its own snake_case extras: those are
// shown as-is (with the code as tooltip).
const FLAG_LABELS = {
  systematic_tab_switching: "систематически уходил со вкладки перед ответами",
  fast_answer_after_return: "ответил сразу после возвращения на вкладку",
  long_time_away: "долго был вне вкладки теста",
  frequent_fullscreen_exits: "часто выходил из полноэкранного режима",
  possible_screenshot: "возможный снимок экрана",
  level_mismatch: "текст заметно сложнее уровня ученика",
  long_hidden: "долго был вне вкладки теста",
  fast_post_return: "отвечал сразу после возвращения на вкладку",
  writing_flagged: "подозрительные признаки при письме",
  device_changed: "продолжил тест на другом устройстве",
  text_appeared_without_typing: "текст появился без набора с клавиатуры",
  scripted_input: "ввод сгенерирован скриптом",
  large_paste_attempt: "попытка вставить большой фрагмент текста",
  typing_speed_implausible: "неправдоподобно быстрая печать",
  away_while_writing: "уходил со страницы во время письма",
  fullscreen_exit_while_writing: "выходил из полноэкранного режима во время письма",
  no_input_telemetry: "текст сохранён без зафиксированного набора",
  instruction_injection_attempt: "попытка дать указания проверяющему в тексте",
  telemetry_gap: "пробел в записи телеметрии — данные неполные",
};
// Own keys only: a model-supplied code such as "constructor" must not resolve to
// an Object.prototype member. The result is still passed through esc() by callers.
const flagLabel = (f) => (Object.hasOwn(FLAG_LABELS, f) ? FLAG_LABELS[f] : f);
// Thresholds for the suspicion chip / bars and the "✍ AI?" marker (advisory).
const SUSPICION_MID = 0.3;
const SUSPICION_HIGH = 0.6;
const AI_ASSIST_MARK = 0.6;
const levelClass = (x) => (x >= SUSPICION_HIGH ? "bad" : x >= SUSPICION_MID ? "warn" : "ok");
// Numbers from the server are formatted here and still pass through esc().
const fix2 = (x) => Number(x).toFixed(2);
const levelWord = (x) => (x >= SUSPICION_HIGH ? "высокая" : x >= SUSPICION_MID ? "средняя" : "низкая");
// Rule severities (contracts RuleSeverity). Own keys only: the severity is server data.
const SEVERITY_LABELS = { strong: "сильный сигнал", medium: "средний сигнал", weak: "слабый сигнал" };
const severityKey = (s) => (Object.hasOwn(SEVERITY_LABELS, s) ? s : "weak");
const fmtSecs = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} мин ${s % 60} с` : `${s} с`;
};

// -- errors + toasts ----------------------------------------------------------- //
class ApiError extends Error {
  constructor(message, status, { silent = false, detail = null } = {}) {
    super(message);
    this.status = status;
    this.silent = silent; // already handled (401 -> signed out): no toast
    this.detail = detail;
  }
}

function toast(message, kind = "info", { timeout } = {}) {
  const box = $("#toasts");
  // Don't stack the same message (a failing live poll would repeat every 5 s).
  for (const el of box.children) {
    if (el.dataset.msg === message) return el;
  }
  while (box.children.length >= 4) box.firstChild.remove();
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.dataset.msg = message;
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  el.innerHTML = `<span class="msg"></span><button type="button" aria-label="Закрыть" title="Закрыть">×</button>`;
  el.querySelector(".msg").textContent = message;
  el.querySelector("button").onclick = () => el.remove();
  box.appendChild(el);
  const ms = timeout ?? (kind === "error" ? 0 : 4000); // errors stay until dismissed
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}

function showError(err, context) {
  if (err && err.silent) return;
  const msg = (err && err.message) || String(err);
  toast(context ? `${context}: ${msg}` : msg, "error");
}

// Wrap an async UI action: any failure becomes a toast, never an unhandled rejection.
function guard(context, fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      showError(e, context);
      return undefined;
    }
  };
}

// Safety net for anything that slipped past `guard`.
window.addEventListener("unhandledrejection", (ev) => {
  ev.preventDefault();
  showError(ev.reason, "Ошибка");
});

async function readDetail(resp) {
  try {
    const text = await resp.text();
    try {
      const data = JSON.parse(text);
      const d = data && data.detail;
      if (typeof d === "string") return d;
      if (Array.isArray(d)) return d.map((x) => x.msg || JSON.stringify(x)).join("; ");
      return d ? JSON.stringify(d) : text;
    } catch (_) {
      return text;
    }
  } catch (_) {
    return "";
  }
}

function humanMessage(status, detail) {
  if (status === 422) return `Неверные данные запроса${detail ? ` (${detail})` : ""}.`;
  if (status >= 500 && status !== 503) {
    return `Ошибка сервера (${status}). Попробуйте ещё раз; если повторяется — сообщите администратору.`;
  }
  if (detail) return detail; // the server's teacher-facing (Russian) message
  if (status === 404) return "Не найдено (возможно, уже удалено).";
  if (status === 409) return "Действие сейчас невозможно.";
  return `Запрос не выполнен (код ${status}).`;
}

// `form` (a FormData) sends a multipart upload — the browser sets its own boundary.
async function api(path, { method = "GET", body, raw = false, form } = {}) {
  const gen = viewGen;
  let resp;
  try {
    resp = await fetch(`/admin${path}`, {
      method,
      headers: {
        "ngrok-skip-browser-warning": "true", // skip ngrok free interstitial on XHR
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: form || (body ? JSON.stringify(body) : undefined),
    });
  } catch (_) {
    throw new ApiError("Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.", 0);
  }
  if (resp.status === 401 && path !== "/login") {
    // Only the view that sent the request may sign out (a stale poll can't log the
    // teacher out of a fresh session), and only once.
    if (gen === viewGen) signOut("Сессия истекла — войдите заново.");
    throw new ApiError("Сессия истекла — войдите заново.", 401, { silent: true });
  }
  if (!resp.ok) {
    const detail = await readDetail(resp);
    throw new ApiError(humanMessage(resp.status, detail), resp.status, { detail });
  }
  if (raw) return resp;
  return resp.status === 204 ? null : resp.json();
}

// -- auth -------------------------------------------------------------------- //
async function signIn() {
  const password = $("#password").value;
  const errEl = $("#loginErr");
  errEl.textContent = "";
  if (!password) {
    errEl.textContent = "Введите пароль.";
    return;
  }
  const btn = $("#loginBtn");
  btn.disabled = true;
  try {
    const { token: t } = await api("/login", { method: "POST", body: { password } });
    token = t;
    sessionStorage.setItem(TOKEN_KEY, token);
    $("#password").value = "";
    showApp();
  } catch (e) {
    if (e.status === 401) errEl.textContent = "Неверный пароль.";
    else if (e.status === 0) errEl.textContent = "Нет связи с сервером — проверьте интернет и попробуйте ещё раз.";
    else errEl.textContent = e.message; // 429 (too many attempts) / 503 (server misconfigured) / other
  } finally {
    btn.disabled = false;
  }
}

function signOut(message) {
  if (!token && $("#app").classList.contains("hidden")) return; // already signed out: once
  viewGen++;
  stopLive();
  token = null;
  sessionStorage.removeItem(TOKEN_KEY);
  closeLightbox();
  resetTestState();
  currentTest = null;
  if (typeof closeEditor === "function") closeEditor();
  // The hash stays: after signing in again the teacher lands on the same page.
  $("#app").classList.add("hidden");
  $("#login").classList.remove("hidden");
  $("#loginErr").textContent = message || "";
}

function showApp() {
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
  guard("Не удалось загрузить данные", async () => {
    // The server clock first: the bank's window labels are computed against it.
    await loadServerTime().catch(() => null);
    await renderRoute();
  })();
}

// -- pages (hash router) ------------------------------------------------------ //
// One page is visible at a time. Routes:
//   #/                                 tests: review queue + bank + import
//   #/test/<id>/students               roster, papers, exam window, PIN alert
//   #/test/<id>/results                results table, CSV, «Дооценить все»
//   #/test/<id>/attempt/<attemptId>    one student's work
//   #/test/<id>/view                   the test with its key
//   #/test/<id>/edit                   the content editor (editor.js)
const TEST_PAGES = ["students", "results", "view", "edit"];
const PAGE_SECTIONS = {
  tests: "#testsPage",
  students: "#rosterSection",
  results: "#resultsSection",
  attempt: "#detailSection",
  view: "#testViewSection",
  edit: "#editorSection",
};
const PAGE_TITLES = {
  students: "Ученики",
  results: "Результаты",
  attempt: "Работа ученика",
  view: "Просмотр теста",
  edit: "Редактор",
};
const LIVE_PAGES = new Set(["students", "results", "attempt"]);
const enc = (s) => encodeURIComponent(String(s ?? ""));
const testHref = (testId, page = "students") => `#/test/${enc(testId)}/${page}`;
const attemptHref = (testId, attemptId) => `#/test/${enc(testId)}/attempt/${enc(attemptId)}`;

function parseRoute(hash = location.hash) {
  let parts;
  try {
    parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  } catch (_) {
    return { page: "unknown" }; // a malformed %-escape
  }
  if (!parts.length || (parts.length === 1 && parts[0] === "tests")) return { page: "tests" };
  if (parts[0] === "test" && parts[1]) {
    const testId = parts[1];
    if (parts.length === 2) return { page: "students", testId };
    if (parts.length === 3 && TEST_PAGES.includes(parts[2])) return { page: parts[2], testId };
    if (parts.length === 4 && parts[2] === "attempt") return { page: "attempt", testId, attemptId: parts[3] };
  }
  return { page: "unknown" };
}

function go(hash) {
  if (location.hash === hash) renderRoute().catch((e) => showError(e, "Не удалось открыть страницу"));
  else location.hash = hash;
}

// A test switch: stop live polling for the old one, reset its per-test UI state.
function resetTestState() {
  stopLive();
  currentAttemptId = null;
  lastDetail = null;
  activeRuleIndex = null;
  sortState = { key: null, dir: 1 };
  const search = $("#resultsSearch");
  if (search) search.value = "";
  currentPapers = null;
  defaultPapers = null;
  papersEditing = null;
  papersDraft = null;
  lastRoster = [];
  lastResults = [];
  // Never show the previous test's rows while the new ones load.
  $("#rosterTable tbody").innerHTML = "";
  $("#resultsTable tbody").innerHTML = "";
  $("#pinAlert").classList.add("hidden");
  $("#detailBody").innerHTML = "";
}

function showPage(page) {
  for (const [name, sel] of Object.entries(PAGE_SECTIONS)) {
    $(sel).classList.toggle("hidden", name !== page);
  }
  $("#navTests").classList.toggle("active", page === "tests");
}

// The test whose page is open: from the cached bank list when it is there, else the
// list is fetched (a deep link / reload). The route's id stays authoritative.
let bankTests = null;
async function ensureTest(testId) {
  if (currentTest && currentTest.id === testId) return currentTest;
  let t = (bankTests || []).find((x) => x.id === testId);
  if (!t) {
    bankTests = await api("/tests");
    t = bankTests.find((x) => x.id === testId);
  }
  return t || null;
}

// The crumbs after «Тесты › <test>»: the page, or «Результаты › <student>».
function navExtra(page) {
  if (page === "attempt") {
    const who = lastDetail ? lastDetail.display_name || lastDetail.attempt_id : "Работа ученика";
    return [{ text: "Результаты", href: testHref(currentTest.id, "results") }, { text: who }];
  }
  return [{ text: PAGE_TITLES[page] || "" }];
}

// Breadcrumbs + title + tabs for a test-scoped page.
function renderTestNav(page) {
  const nav = $("#testNav");
  if (!currentTest || page === "tests") {
    nav.classList.add("hidden");
    return;
  }
  nav.classList.remove("hidden");
  const t = currentTest;
  const crumbs = [
    { text: "Тесты", href: "#/" },
    { text: t.title || t.id, href: testHref(t.id, "students") },
    ...navExtra(page),
  ];
  $("#crumbs").innerHTML = crumbs
    .map((c, i) => {
      const last = i === crumbs.length - 1;
      const sep = i ? '<span class="sep" aria-hidden="true">›</span>' : "";
      return last || !c.href
        ? `${sep}<span class="current"${last ? ' aria-current="page"' : ""}>${esc(c.text)}</span>`
        : `${sep}<a href="${esc(c.href)}">${esc(c.text)}</a>`;
    })
    .join("");
  $("#testNavTitle").textContent = `${t.title || t.id} (${levelLabel(t.level)})`;
  const pill = $("#testNavStatus");
  pill.className = `pill ${t.status === "published" ? "published" : "draft"}`;
  pill.textContent = TEST_STATUS[t.status] || t.status;
  const active = page === "attempt" ? "results" : page;
  document.querySelectorAll("#testTabs a[data-tab]").forEach((a) => {
    a.setAttribute("href", testHref(t.id, a.dataset.tab));
    const on = a.dataset.tab === active;
    a.classList.toggle("active", on);
    if (on) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
}

function setDocTitle(page) {
  const base = "Кабинет учителя";
  const what = page === "attempt" && lastDetail ? lastDetail.display_name || PAGE_TITLES.attempt : PAGE_TITLES[page] || "";
  document.title =
    page === "tests" || !currentTest
      ? `Тесты — ${base}`
      : `${what} — ${currentTest.title || currentTest.id} — ${base}`;
}

let routeSeq = 0;
async function renderRoute() {
  if (!token) return;
  const r = parseRoute();
  if (r.page === "unknown") {
    location.replace("#/");
    return;
  }
  const seq = ++routeSeq;
  const prev = currentRoute;
  currentRoute = r;
  viewGen++; // late responses for the previous page are dropped
  closeLightbox();
  closeRowMenu();
  if (prev.page === "edit" && r.page !== "edit" && typeof closeEditor === "function") closeEditor();
  if (r.page !== "attempt" || r.attemptId !== currentAttemptId) {
    currentAttemptId = null;
    lastDetail = null;
    activeRuleIndex = null; // another attempt: no rule is highlighted yet
  }
  if (r.page === "tests") {
    if (currentTest) resetTestState();
    currentTest = null;
    showPage("tests");
    renderTestNav("tests");
    syncLive();
    setDocTitle("tests");
    window.scrollTo(0, 0);
    await Promise.all([loadReview(), loadTests()]);
    return;
  }
  const test = await ensureTest(r.testId);
  if (seq !== routeSeq) return; // the teacher navigated on meanwhile
  if (!test) {
    toast("Тест не найден — возможно, он удалён.", "error", { timeout: 6000 });
    location.replace("#/");
    return;
  }
  if (!currentTest || currentTest.id !== test.id) resetTestState();
  currentTest = test;
  showPage(r.page);
  window.scrollTo(0, 0);
  renderTestNav(r.page);
  setDocTitle(r.page);
  syncLive();
  if (r.page === "students") {
    updateRosterHeader();
    if (currentPapers == null) await loadPapers();
    await loadRoster();
  } else if (r.page === "results") {
    await loadResults();
  } else if (r.page === "attempt") {
    $("#backToResults").setAttribute("href", testHref(test.id, "results"));
    if (!lastDetail) {
      $("#detailTitle").textContent = "Работа ученика";
      $("#detailBody").innerHTML = '<p class="muted">Загрузка…</p>';
    }
    await loadDetail(r.attemptId);
  } else if (r.page === "view") {
    await viewTest(test.id);
  } else if (r.page === "edit") {
    await openEditor(test.id);
  }
}

window.addEventListener("hashchange", () => {
  renderRoute().catch((e) => showError(e, "Не удалось открыть страницу"));
});

// Re-read the open test (title / status / window) from the bank list. A test that
// was deleted meanwhile sends the teacher back to the list.
async function reloadCurrentTest() {
  if (!currentTest) return true;
  const id = currentTest.id;
  bankTests = await api("/tests");
  const fresh = bankTests.find((t) => t.id === id);
  if (!currentTest || currentTest.id !== id) return false;
  if (!fresh) {
    toast("Тест не найден — возможно, он удалён.", "error", { timeout: 6000 });
    go("#/");
    return false;
  }
  currentTest = fresh;
  renderTestNav(currentRoute.page);
  return true;
}

// «Обновить» (and every action that changes data): reload what THIS page shows.
// The editor page keeps its own state — re-rendering it would drop unsaved edits.
async function refresh() {
  await loadServerTime().catch(() => null);
  const page = currentRoute.page;
  if (page === "tests") {
    await Promise.all([loadReview(), loadTests()]);
    return;
  }
  if (!(await reloadCurrentTest())) return;
  if (page === "students") {
    updateRosterHeader();
    await loadRoster();
  } else if (page === "results") {
    await loadResults();
  } else if (page === "attempt") {
    await refreshDetail();
  } else if (page === "view") {
    await viewTest(currentTest.id);
  }
}

// -- bank + review ----------------------------------------------------------- //

async function loadReview() {
  const drafts = await api("/review");
  const body = $("#reviewTable tbody");
  body.innerHTML = "";
  $("#reviewEmpty").classList.toggle("hidden", drafts.length > 0);
  for (const d of drafts) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${esc(d.title)}</td><td>${esc(levelLabel(d.level))}</td>
      <td>${esc(d.section_count)}</td><td>${esc(d.item_count)}</td>
      <td><div class="actions">
        <a class="btn" data-act="view" href="${esc(testHref(d.test_id, "view"))}">Просмотр</a>
        <a class="btn" data-act="edit" href="${esc(testHref(d.test_id, "edit"))}">Редактировать</a>
        <button class="primary" data-act="approve">Одобрить и опубликовать</button>
      </div></td>`;
    tr.querySelector('[data-act="approve"]').onclick = guard("Не удалось опубликовать", () => approve(d));
    body.appendChild(tr);
  }
}

async function approve(d) {
  if (!confirm(`Опубликовать «${d.title}»? После этого ученики смогут открыть тест по ссылке.`)) return;
  await api(`/review/${encodeURIComponent(d.test_id)}/approve`, { method: "POST" });
  toast(`Тест «${d.title}» опубликован.`, "ok");
  await refresh();
}

// The bank: a toolbar (search, level, year, sort — remembered per viewer), then one
// compact row per test: the title (a link to «Ученики») with what the test contains
// (papers / subtests, minutes, the exam window when one is set), level, year, status
// and ONE «Действия ▾» menu.
async function loadTests() {
  const tests = await api("/tests");
  bankTests = tests;
  renderBank();
  // Keep the open test's object (title/status) current.
  if (currentTest) {
    const fresh = tests.find((t) => t.id === currentTest.id);
    if (fresh) {
      currentTest = fresh;
      updateRosterHeader();
    }
  }
}

// Paper of a section — mirrors contracts/papers.py `paper_for` (IQ = one paper).
const PAPER_LABELS = {
  reading_writing: "Reading & Writing",
  reading: "Reading",
  reading_use_of_english: "Reading & Use of English",
  writing: "Writing",
  listening: "Listening",
  iq: "IQ test",
};
const YLE_A2_LEVELS = new Set(["PRE_A1_STARTERS", "A1_MOVERS", "A2_FLYERS", "A2_KEY"]);
function paperFor(level, skill) {
  if (level === "IQ") return "iq";
  if (skill === "listening") return "listening";
  if (YLE_A2_LEVELS.has(level)) return "reading_writing";
  if (skill === "writing") return "writing";
  if (FIVE_SKILL_LEVELS.has(level)) return "reading_use_of_english";
  return "reading";
}
function testPapers(t) {
  const out = [];
  for (const s of t.sections || []) {
    const p = paperFor(t.level, s.skill);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}
const ruPlural = (n, one, few, many) => {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
};

// Cambridge order, IQ last; an unknown level sits just before IQ.
const LEVEL_ORDER = ["PRE_A1_STARTERS", "A1_MOVERS", "A2_FLYERS", "A2_KEY", "B1_PRELIMINARY",
  "B2_FIRST", "C1_ADVANCED", "C2_PROFICIENCY", "IQ"];
const levelRank = (l) => {
  const i = LEVEL_ORDER.indexOf(l);
  return i < 0 ? LEVEL_ORDER.length - 1.5 : i;
};
// The year is not a field: the first 19xx / 20xx in the title, else in the id.
function testYear(t) {
  for (const s of [t.title, t.id]) {
    const m = String(s || "").match(/(?:^|[^0-9])((?:19|20)[0-9]{2})(?![0-9])/);
    if (m) return Number(m[1]);
  }
  return null;
}

const BANK_PREFS_KEY = "teacher_bank_view";
const BANK_SORTS = ["level", "year", "title"];
let bankPrefs = { q: "", level: "", year: "", sort: "level" };
try {
  const saved = JSON.parse(localStorage.getItem(BANK_PREFS_KEY) || "null");
  if (saved && typeof saved === "object") {
    bankPrefs = {
      q: typeof saved.q === "string" ? saved.q : "",
      level: typeof saved.level === "string" ? saved.level : "",
      year: typeof saved.year === "string" ? saved.year : "",
      sort: BANK_SORTS.includes(saved.sort) ? saved.sort : "level",
    };
  }
} catch (_) {
  /* private window / blocked storage: defaults */
}
function saveBankPrefs() {
  try {
    localStorage.setItem(BANK_PREFS_KEY, JSON.stringify(bankPrefs));
  } catch (_) {
    /* not remembered — fine */
  }
}

// Fill a <select> (values are server data: through esc()).
function fillSelect(sel, options, value) {
  sel.innerHTML = options
    .map(([v, label]) => `<option value="${esc(v)}"${v === value ? " selected" : ""}>${esc(label)}</option>`)
    .join("");
  sel.value = value;
}

function renderBankTools(tests) {
  const levels = [...new Set(tests.map((t) => t.level))].sort((a, b) => levelRank(a) - levelRank(b));
  if (bankPrefs.level && !levels.includes(bankPrefs.level)) bankPrefs.level = "";
  fillSelect($("#bankLevel"), [["", "Все уровни"], ...levels.map((l) => [l, levelLabel(l)])], bankPrefs.level);
  const years = [...new Set(tests.map(testYear).filter((y) => y != null))].sort((a, b) => b - a);
  const noYear = tests.some((t) => testYear(t) == null);
  const yearOpts = [["", "Все годы"], ...years.map((y) => [String(y), String(y)])];
  if (noYear) yearOpts.push(["none", "без года"]);
  if (bankPrefs.year && !yearOpts.some(([v]) => v === bankPrefs.year)) bankPrefs.year = "";
  fillSelect($("#bankYear"), yearOpts, bankPrefs.year);
  $("#bankSort").value = bankPrefs.sort;
  const search = $("#bankSearch");
  if (document.activeElement !== search) search.value = bankPrefs.q;
}

function visibleBank(tests) {
  const q = bankPrefs.q.trim().toLocaleLowerCase("ru");
  const rows = tests.filter((t) => {
    if (q && !String(t.title || "").toLocaleLowerCase("ru").includes(q)) return false;
    if (bankPrefs.level && t.level !== bankPrefs.level) return false;
    if (bankPrefs.year) {
      const y = testYear(t);
      if (bankPrefs.year === "none" ? y != null : String(y) !== bankPrefs.year) return false;
    }
    return true;
  });
  const byTitle = (a, b) => String(a.title || "").localeCompare(String(b.title || ""), "ru", { numeric: true });
  const byYear = (a, b) => (testYear(b) ?? -1) - (testYear(a) ?? -1); // newest first, no year last
  const byLevel = (a, b) => levelRank(a.level) - levelRank(b.level);
  const cmp = {
    level: (a, b) => byLevel(a, b) || byYear(a, b) || byTitle(a, b),
    year: (a, b) => byYear(a, b) || byLevel(a, b) || byTitle(a, b),
    title: (a, b) => byTitle(a, b) || byLevel(a, b),
  }[bankPrefs.sort] || byTitle;
  return rows.sort(cmp);
}

// What the test contains: one tag per paper (IQ: subtests), the whole time, and the
// exam window ONLY when one is set.
function testMeta(t) {
  const n = (t.sections || []).length;
  const tags =
    t.level === "IQ"
      ? [`<span class="tag paper">IQ · ${esc(n)} ${ruPlural(n, "субтест", "субтеста", "субтестов")}</span>`]
      : testPapers(t).map((p) => `<span class="tag paper">${esc(PAPER_LABELS[p] || p)}</span>`);
  const mins = t.duration_minutes != null
    ? `<span class="tag mins" title="Время на весь тест">⏱ ${esc(t.duration_minutes)} мин</span>`
    : "";
  let win = "";
  if (t.opens_at || t.closes_at) {
    const w = windowLabel(t);
    win = `<span class="chip win-chip ${esc(w.cls)}" title="${esc(
      "Окно экзамена: когда ученики могут начать этот тест (по часам сервера). " +
        "Задаётся на странице «Ученики» → «Окно экзамена»."
    )}">${esc(w.text)}</span>`;
  }
  return `<div class="test-meta">${tags.join("")}${mins}${win}</div>`;
}

function renderBank() {
  const tests = bankTests || [];
  closeRowMenu();
  renderBankTools(tests);
  const rows = visibleBank(tests);
  const body = $("#testsTable tbody");
  body.innerHTML = "";
  $("#testsEmpty").classList.toggle("hidden", tests.length > 0);
  $("#bankNoMatch").classList.toggle("hidden", !tests.length || rows.length > 0);
  $("#bankCount").textContent = tests.length ? `Показано: ${rows.length} из ${tests.length}` : "";
  rows.forEach((t, i) => {
    const published = t.status === "published";
    const year = testYear(t);
    const tr = document.createElement("tr");
    tr.dataset.testId = t.id;
    tr.dataset.level = t.level;
    tr.dataset.year = year == null ? "" : String(year);
    const menuId = `bankMenu${i}`;
    // Page links are real <a href> (middle-click / new tab); actions are buttons.
    const yearHtml = year == null ? '<span class="muted">без года</span>' : esc(year);
    const pill = `<span class="pill ${esc(t.status)}">${esc(TEST_STATUS[t.status] || t.status)}</span>`;
    tr.innerHTML = `<td class="t-title"><a class="test-link" href="${esc(testHref(t.id, "students"))}">${esc(t.title)}</a>
        ${testMeta(t)}
        <div class="t-mobile" aria-hidden="true"><span>${esc(levelLabel(t.level))}</span><span>·</span><span>${yearHtml}</span>${pill}</div></td>
      <td class="t-level">${esc(levelLabel(t.level))}</td>
      <td class="t-year">${yearHtml}</td>
      <td class="t-status">${pill}</td>
      <td class="t-act"><div class="menu-wrap">
        <button type="button" class="menu-btn" data-act="menu" id="${menuId}Btn" aria-haspopup="menu"
          aria-expanded="false" aria-controls="${menuId}">Действия ▾</button>
        <div class="row-menu hidden" role="menu" id="${menuId}" aria-labelledby="${menuId}Btn">
          <a role="menuitem" data-act="open" href="${esc(testHref(t.id, "students"))}" title="Список учеников, PIN-карточки, части теста, окно экзамена">Ученики</a>
          <a role="menuitem" data-act="results" href="${esc(testHref(t.id, "results"))}" title="Баллы, анализ честности, работы учеников">Результаты</a>
          <a role="menuitem" data-act="view" href="${esc(testHref(t.id, "view"))}" title="Весь тест с ключом ответов">Просмотр</a>
          <a role="menuitem" data-act="edit" href="${esc(testHref(t.id, "edit"))}" title="Исправить вопросы, ключи, тексты, картинки и аудио">Редактировать</a>
          <div class="menu-sep" role="separator"></div>
          <button type="button" role="menuitem" data-act="export" title="Скачать тест вместе с ключом ответов (JSON)">Экспорт JSON</button>
          ${published ? '<button type="button" role="menuitem" data-act="link" title="Одна ссылка на тест для всех учеников">Скопировать ссылку для учеников</button>' : ""}
          ${published ? '<button type="button" role="menuitem" data-act="unpublish">Снять с публикации</button>' : ""}
          <div class="menu-sep" role="separator"></div>
          <button type="button" role="menuitem" data-act="delete" class="danger">Удалить</button>
        </div></div></td>`;
    const btn = tr.querySelector('[data-act="menu"]');
    const menu = tr.querySelector(".row-menu");
    btn.onclick = () => (openMenu && openMenu.menu === menu ? closeRowMenu() : openRowMenu(btn, menu));
    btn.onkeydown = (e) => {
      if (e.key === "ArrowDown" && !(openMenu && openMenu.menu === menu)) {
        e.preventDefault();
        openRowMenu(btn, menu);
      }
    };
    // Every entry closes the menu first (a confirm() must not sit on top of it).
    const act = (sel, context, fn) => {
      const el = tr.querySelector(sel);
      if (el) {
        el.onclick = () => {
          closeRowMenu();
          guard(context, fn)();
        };
      }
    };
    act('[data-act="export"]', "Не удалось скачать тест", () => exportTest(t));
    act('[data-act="link"]', "Не удалось скопировать ссылку", () => copyStudentLink(t));
    act('[data-act="unpublish"]', "Не удалось снять с публикации", () => unpublishTest(t));
    act('[data-act="delete"]', "Не удалось удалить тест", () => deleteTest(t));
    tr.querySelectorAll("a[role=menuitem]").forEach((a) => a.addEventListener("click", () => closeRowMenu()));
    body.appendChild(tr);
  });
}

// -- the row actions menu: one open at a time, never clipped (position: fixed) ---- //
let openMenu = null; // { btn, menu }

function menuItems(menu) {
  return [...menu.querySelectorAll('[role="menuitem"]')];
}

function placeRowMenu(btn, menu) {
  const r = btn.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const left = Math.max(8, Math.min(r.right - mw, vw - mw - 8));
  let top = r.bottom + 4;
  if (top + mh > vh - 8 && r.top - mh - 4 >= 8) top = r.top - mh - 4; // no room below: above
  top = Math.max(8, Math.min(top, vh - mh - 8));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function openRowMenu(btn, menu) {
  closeRowMenu();
  menu.classList.remove("hidden");
  btn.setAttribute("aria-expanded", "true");
  openMenu = { btn, menu };
  placeRowMenu(btn, menu);
  const first = menuItems(menu)[0];
  if (first) first.focus({ preventScroll: true });
}

function closeRowMenu({ focus = false } = {}) {
  if (!openMenu) return;
  const { btn, menu } = openMenu;
  openMenu = null;
  menu.classList.add("hidden");
  btn.setAttribute("aria-expanded", "false");
  if (focus && document.contains(btn)) btn.focus({ preventScroll: true });
}

document.addEventListener("click", (e) => {
  if (!openMenu) return;
  if (openMenu.menu.contains(e.target) || openMenu.btn.contains(e.target)) return;
  closeRowMenu(); // a click anywhere else
});
document.addEventListener("keydown", (e) => {
  if (!openMenu) return;
  const items = menuItems(openMenu.menu);
  const i = items.indexOf(document.activeElement);
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeRowMenu({ focus: true });
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const n = items.length;
    const next = e.key === "ArrowDown" ? (i + 1) % n : (i - 1 + n) % n;
    items[i < 0 ? 0 : next].focus();
  } else if (e.key === "Home" || e.key === "End") {
    e.preventDefault();
    items[e.key === "Home" ? 0 : items.length - 1].focus();
  } else if (e.key === "Tab") {
    closeRowMenu();
  }
});
// The menu is fixed to the viewport: on a scroll / resize it follows its button,
// and closes once the button has left the screen.
function followRowMenu(e) {
  if (!openMenu || (e && e.target instanceof Node && openMenu.menu.contains(e.target))) return;
  const r = openMenu.btn.getBoundingClientRect();
  if (r.bottom < 0 || r.top > window.innerHeight || !r.width) closeRowMenu();
  else placeRowMenu(openMenu.btn, openMenu.menu);
}
window.addEventListener("resize", followRowMenu);
window.addEventListener("scroll", followRowMenu, true);

// -- JSON export / import (the "no Python per test" path) -------------------- //
async function exportTest(t) {
  const resp = await api(`/tests/${encodeURIComponent(t.id)}/export.json`, { raw: true });
  const blob = await resp.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${t.id}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Файл ${t.id}.json скачан (с ключом ответов — не давайте его ученикам).`, "ok");
}

async function importTest() {
  const jsonFile = $("#importJson").files[0];
  if (!jsonFile) {
    toast("Выберите файл теста (JSON).", "error");
    return;
  }
  const form = new FormData();
  form.append("test", jsonFile, jsonFile.name);
  for (const f of $("#importAssets").files) form.append("assets", f, f.name);
  const params = new URLSearchParams();
  if ($("#importReplace").checked) params.set("replace", "true");
  const newId = $("#importNewId").value.trim();
  if (newId) params.set("new_id", newId);
  const qs = params.toString() ? `?${params}` : "";
  const res = await api(`/tests/import${qs}`, { method: "POST", form });
  let msg = `Тест «${res.title}» импортирован как черновик (${res.section_count} разделов, ` +
    `${res.item_count} вопросов). Проверьте его и одобрите в «Проверке черновиков».`;
  if (res.unpublished) {
    msg += "\nВнимание: тест снят с публикации и ждёт одобрения — ученики не смогут " +
      "его начать, пока вы не одобрите его снова.";
  }
  if (res.ignored_assets.length) msg += `\nНе использованы файлы: ${res.ignored_assets.join(", ")}`;
  toast(msg, res.unpublished ? "info" : "ok", { timeout: res.unpublished ? 20000 : 8000 });
  $("#importJson").value = "";
  $("#importAssets").value = "";
  $("#importNewId").value = "";
  $("#importReplace").checked = false;
  await refresh();
}

// The link the student runner reads: apps/web/exam.js takes `?test=<id>`.
function studentLink(testId) {
  return `${location.origin}/web/exam.html?test=${encodeURIComponent(testId)}`;
}

async function copyStudentLink(t) {
  const link = studentLink(t.id);
  let copied = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(link);
      copied = true;
    }
  } catch (_) {
    copied = false;
  }
  if (!copied) {
    // Fallback for http:// (no Clipboard API): a hidden textarea + execCommand.
    const ta = document.createElement("textarea");
    ta.value = link;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      copied = document.execCommand("copy");
    } catch (_) {
      copied = false;
    }
    ta.remove();
  }
  if (copied) toast(`Ссылка для учеников скопирована:\n${link}`, "ok", { timeout: 6000 });
  else window.prompt("Скопируйте ссылку для учеников вручную:", link);
}

async function unpublishTest(t) {
  const stats = await api(`/tests/${encodeURIComponent(t.id)}/stats`);
  let force = false;
  if (stats.active_count > 0) {
    if (!confirm(
      `Тест «${t.title}» сейчас пишут ученики: ${stats.active_count}.\n` +
      "Если снять его с публикации, их работа прервётся. Всё равно снять с публикации?"
    )) return;
    force = true;
  } else if (!confirm(`Снять «${t.title}» с публикации? Тест вернётся в черновики, новые ученики не смогут его открыть.`)) {
    return;
  }
  await api(`/tests/${encodeURIComponent(t.id)}/unpublish${force ? "?force=true" : ""}`, { method: "POST" });
  toast(`Тест «${t.title}» снят с публикации.`, "ok");
  await refresh();
}

async function deleteTest(t) {
  const stats = await api(`/tests/${encodeURIComponent(t.id)}/stats`);
  let force = false;
  if (stats.attempt_count > 0) {
    if (!confirm(
      `Удалить тест «${t.title}»?\n\nВместе с ним будут БЕЗВОЗВРАТНО удалены работы учеников: ` +
      `${stats.attempt_count} (ответы, оценки, отчёты, записи действий) и список из ${stats.roster_count} учеников.`
    )) return;
    force = true;
  } else if (!confirm(
    `Удалить тест «${t.title}»?` +
    (stats.roster_count ? ` Список учеников (${stats.roster_count}) тоже будет удалён.` : "") +
    " Это действие нельзя отменить."
  )) {
    return;
  }
  // Without force the server re-checks: if a student started meanwhile it refuses
  // (409) and the toast explains it — nothing is wiped behind the teacher's back.
  await api(`/tests/${encodeURIComponent(t.id)}${force ? "?force=true" : ""}`, { method: "DELETE" });
  toast(`Тест «${t.title}» удалён.`, "ok");
  if (currentTest && currentTest.id === t.id) {
    resetTestState();
    currentTest = null;
  }
  await refresh();
}

// -- test review (vet the composition, with the answer key) ------------------ //
async function viewTest(testId) {
  const gen = viewGen;
  const t = await api(`/tests/${encodeURIComponent(testId)}`);
  if (gen !== viewGen) return; // the teacher left the page meanwhile
  $("#testViewTitle").textContent =
    `${t.title} (${levelLabel(t.level)}, ${TEST_STATUS[t.status] || t.status}, ${t.duration_minutes} мин)`;
  $("#testViewBody").innerHTML = t.sections.map((s) => renderSectionReview(s, t.level)).join("");
}

function renderSectionReview(sec, level) {
  return `<div class="tv-sec">
    <h3>${esc(sec.title || sec.id)} <span class="tag">${esc(skillLabel(sec.skill))}</span>${
      sec.reported_skill && sec.reported_skill !== sec.skill
        ? ` <span class="tag">в отчёте: ${esc(skillLabel(sec.reported_skill))}</span>`
        : ""}</h3>
    ${renderStimulusReview(sec.stimulus)}
    ${sec.items.map((it) => renderItemReview(it, level)).join("")}
  </div>`;
}

// An asset id is one path segment: percent-encode it (no "../", "?", "#" escaping
// /assets/), then HTML-escape the whole attribute value.
const assetUrl = (id) => esc(`/assets/${encodeURIComponent(String(id ?? ""))}`);

function renderStimulusReview(st) {
  if (!st) return "";
  if (st.kind === "passage_text" || st.kind === "gapped_text") {
    return `<div class="tv-stim">${esc(st.text)}</div>`;
  }
  if (st.kind === "image_set") {
    return `<div>${st.asset_ids.map((a) => `<img class="tv-img" src="${assetUrl(a)}" alt="" />`).join("")}</div>`;
  }
  if (st.kind === "audio_asset") {
    const preview = st.preview_asset_id
      ? `<div class="hist">Проверка звука: <audio controls preload="none" src="${assetUrl(st.preview_asset_id)}"></audio></div>`
      : "";
    return `<div class="tv-stim">🎧 прослушиваний: ${esc(st.plays)}, перемотка запрещена: ${st.locked ? "да" : "нет"}
      <div>Запись: <audio controls preload="none" src="${assetUrl(st.asset_id)}"></audio></div>${preview}</div>`;
  }
  if (st.kind === "matching_pool") {
    const once = st.each_option_once
      ? `<div class="hist">каждый вариант — только к одному вопросу (лишний вариант не используется)</div>`
      : `<div class="hist">варианты можно использовать повторно</div>`;
    const audio = st.audio
      ? `<div class="hist">🎧 Запись: <audio controls preload="none" src="${assetUrl(st.audio.asset_id)}"></audio></div>`
      : "";
    const pics = (st.images || []).map((a) => `<img class="tv-img" src="${assetUrl(a)}" alt="" />`).join("");
    const opts = st.options
      .map(
        (o) =>
          `<b>${esc(o.key)}</b> ${o.image ? `<img class="tv-img" style="max-height:48px;vertical-align:middle" src="${assetUrl(o.image)}" alt="${esc(o.text)}" /> ` : ""}${esc(o.text)}`
      )
      .join(" · ");
    return `<div class="tv-stim">${pics ? `<div>${pics}</div>` : ""}${st.text ? `<div>${esc(st.text)}</div>` : ""}Варианты: ${opts}${once}${audio}</div>`;
  }
  return "";
}

function renderItemReview(it, level) {
  let key = "";
  let body = "";
  if (it.item_type === "single_choice") {
    body = it.options
      .map((o) => {
        const isKey = o.key === it.correct;
        const label = o.kind === "image" ? `[картинка ${esc(o.asset_id)}]` : esc(o.text);
        return `<div class="tv-opt ${isKey ? "ok" : ""}">${isKey ? "✓ " : ""}<b>${esc(o.key)}</b> — ${label}</div>`;
      })
      .join("");
    if (it.shuffle_options === false) {
      body += `<div class="hist">варианты не перемешиваются (порядок как в тесте)</div>`;
    }
  } else if (it.item_type === "gap_fill") {
    const acc = [...(it.accepted || []), ...(it.accepted_variants || [])];
    const extra = [
      it.stem_word ? `исходное слово: <b>${esc(it.stem_word)}</b>` : "",
      it.max_words ? `не больше ${esc(it.max_words)} сл.` : "",
    ].filter(Boolean).join(" · ");
    key = `<span class="ok qkey">принимается: ${acc.map(esc).join(" / ")}</span>${extra ? ` <span class="muted">${extra}</span>` : ""}`;
  } else if (it.item_type === "key_word_transformation") {
    key = `<span class="muted">ключевое слово <b>${esc(String(it.key_word || "").toUpperCase())}</b></span>`;
    body = `<div class="tv-stim">${esc(it.gapped_sentence)}</div>` +
      (it.answers || [])
        .map((a, i) => `<div class="tv-opt ok">${i ? "ИЛИ " : "✓ "}${(a.part_a || []).map(esc).join(" / ")} <b>|</b> ${(a.part_b || []).map(esc).join(" / ")}</div>`)
        .join("") +
      `<div class="hist">по 1 баллу за каждую часть · слов: ${esc(kwtLimits(it, level).join("–"))} (с ключевым словом)</div>`;
  } else if (it.item_type === "matching") {
    key = `<span class="ok qkey">верно: ${esc(it.correct)}</span>`;
  } else if (it.item_type === "open_writing") {
    const mode = it.grade_mode === "manual" ? "вручную" : "ИИ";
    key = `<span class="qkey muted">письмо · минимум ${esc(it.word_min)} слов · оценивание: ${mode}</span>`;
    if (it.bullet_points && it.bullet_points.length) {
      body = `<ul>${it.bullet_points.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`;
    }
  }
  return `<div style="margin:8px 0"><div><span class="tag">${esc(it.id)}</span>${esc(it.prompt)} ${key}</div>${body}</div>`;
}

// -- roster + results -------------------------------------------------------- //
function updateRosterHeader() {
  if (!currentTest) return;
  $("#copyLinkBtn").classList.toggle("hidden", currentTest.status !== "published");
  // IQ tests: a birth date per student (norms by age; teacher-only data).
  const iqTest = isIQTest();
  $("#birthTh").classList.toggle("hidden", !iqTest);
  $("#studentBirth").classList.toggle("hidden", !iqTest);
  $("#bulkBirthHint").classList.toggle("hidden", !iqTest);
  fillWindowForm();
}

const isIQTest = () => !!currentTest && currentTest.level === "IQ";

// -- exam window (schedule) ---------------------------------------------------- //
// The SERVER clock is authoritative (windows + student timers). `serverOffsetMs` =
// server - this computer, measured on every refresh; the header shows the server
// time and warns when this computer's clock is off by more than a minute.
let serverOffsetMs = 0;
let serverClockTimer = null;
let windowFormKey = null; // test id + stored window the form was filled from
const SKEW_WARN_MS = 60 * 1000;
const serverNow = () => new Date(Date.now() + serverOffsetMs);
const fmtShort = (d) =>
  d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

async function loadServerTime() {
  const t0 = Date.now();
  const r = await api("/server-time");
  const t1 = Date.now();
  serverOffsetMs = new Date(r.now).getTime() - (t0 + t1) / 2;
  renderServerClock();
  if (!serverClockTimer) serverClockTimer = setInterval(renderServerClock, 1000);
}

function renderServerClock() {
  const el = $("#serverClock");
  if (!el || !token) return;
  const skew = Math.abs(serverOffsetMs) >= SKEW_WARN_MS;
  el.textContent = `Время сервера: ${serverNow().toLocaleTimeString("ru-RU")}` +
    (skew ? ` — часы этого компьютера расходятся с сервером на ${Math.round(Math.abs(serverOffsetMs) / 60000)} мин` : "");
  el.classList.toggle("warn", skew);
}

// The window as one short label on the SERVER clock (bank list, roster summary).
function windowLabel(t) {
  const opens = t.opens_at ? new Date(t.opens_at) : null;
  const closes = t.closes_at ? new Date(t.closes_at) : null;
  if (!opens && !closes) return { text: "без ограничений", cls: "muted" };
  const grace = Number(t.late_start_grace_minutes || 0);
  const hardClose = closes ? new Date(closes.getTime() + grace * 60000) : null;
  const now = serverNow();
  const graceNote = grace ? ` (+${grace} мин)` : "";
  if (opens && now < opens) {
    return { text: `откроется ${fmtShort(opens)}` + (closes ? `, до ${fmtShort(closes)}${graceNote}` : ""), cls: "warn" };
  }
  if (hardClose && now > hardClose) return { text: `закрыт с ${fmtShort(hardClose)}`, cls: "muted" };
  return { text: closes ? `открыт до ${fmtShort(closes)}${graceNote}` : `открыт с ${fmtShort(opens)}`, cls: "ok" };
}

// <input type="datetime-local"> works in THIS computer's local time; the API in UTC.
function toLocalInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);

// Fill the window form from the stored test — only when the test or its stored
// window changed, so a refresh never wipes what the teacher is typing.
function fillWindowForm({ force = false } = {}) {
  if (!currentTest) return;
  const t = currentTest;
  const label = windowLabel(t);
  const summary = $("#windowSummary");
  summary.textContent = label.text;
  summary.className = label.cls;
  const key = JSON.stringify([t.id, t.opens_at, t.closes_at, t.late_start_grace_minutes]);
  if (!force && key === windowFormKey) return;
  windowFormKey = key;
  $("#windowOpens").value = toLocalInput(t.opens_at);
  $("#windowCloses").value = toLocalInput(t.closes_at);
  $("#windowGrace").value = String(t.late_start_grace_minutes || 0);
  // Default "open now for N": the test's duration + 10 minutes to get everyone in.
  $("#windowNowMinutes").value = String((t.duration_minutes || 30) + 10);
}

async function applyWindow(updated, message) {
  currentTest = updated;
  if (bankTests) bankTests = bankTests.map((t) => (t.id === updated.id ? updated : t));
  fillWindowForm({ force: true });
  toast(message, "ok");
}

async function saveWindow() {
  if (!currentTest) return;
  const body = {
    opens_at: fromLocalInput($("#windowOpens").value),
    closes_at: fromLocalInput($("#windowCloses").value),
    late_start_grace_minutes: Number($("#windowGrace").value || 0),
  };
  const t = await api(`/tests/${encodeURIComponent(currentTest.id)}/window`, { method: "PUT", body });
  await applyWindow(t, `Окно экзамена сохранено: ${windowLabel(t).text}.`);
}

async function clearWindow() {
  if (!currentTest) return;
  const t = await api(`/tests/${encodeURIComponent(currentTest.id)}/window`, { method: "PUT", body: {} });
  await applyWindow(t, "Окно экзамена снято: тест открыт, пока опубликован.");
}

async function openWindowNow() {
  if (!currentTest) return;
  const minutes = Number($("#windowNowMinutes").value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    toast("Укажите, на сколько минут открыть тест (от 1 до 1440).", "error");
    return;
  }
  if (minutes < currentTest.duration_minutes &&
      !confirm(`Тест длится ${currentTest.duration_minutes} мин, а окно — ${minutes} мин: начавшие позже не успеют писать полное время. Открыть всё равно?`)) return;
  const t = await api(`/tests/${encodeURIComponent(currentTest.id)}/window/open-now`, { method: "POST", body: { minutes } });
  await applyWindow(t, `Тест открыт сейчас на ${minutes} мин.`);
}

async function closeWindowNow() {
  if (!currentTest) return;
  if (!confirm("Закрыть тест сейчас? Новые работы начать будет нельзя. Ученики, которые уже пишут, допишут до своего срока.")) return;
  const t = await api(`/tests/${encodeURIComponent(currentTest.id)}/window/close-now`, { method: "POST" });
  await applyWindow(t, "Тест закрыт: новые работы начать нельзя.");
}

// The «Ученики» page: roster + the wrong-PIN monitor.
async function loadRoster() {
  if (!currentTest) return;
  const testId = currentTest.id;
  const gen = viewGen;
  const [roster, pinActivity] = await Promise.all([
    api(`/tests/${encodeURIComponent(testId)}/roster`),
    // The wrong-PIN monitor is advisory: a failure here must not hide the roster.
    api(`/tests/${encodeURIComponent(testId)}/pin-activity`).catch(() => null),
  ]);
  if (gen !== viewGen || !currentTest || currentTest.id !== testId) return; // stale view
  lastRoster = roster;
  renderPinActivity(pinActivity);
  // Live refresh never yanks a half-typed birth date away.
  const typing = document.activeElement && document.activeElement.matches("#rosterTable input[data-birth]");
  if (!typing) renderRoster(roster);
}

// The «Результаты» page: one row per attempt, in the server's suspicious-first order.
async function loadResults() {
  if (!currentTest) return;
  const testId = currentTest.id;
  const gen = viewGen;
  const results = await api(`/tests/${encodeURIComponent(testId)}/results`);
  if (gen !== viewGen || !currentTest || currentTest.id !== testId) return; // stale view
  lastResults = results;
  renderResults();
  const missing = results.filter(
    (o) => o.report_status === "failed" || o.report_status === "missing"
  ).length;
  const fm = $("#finalizeMissingBtn");
  if (fm && !fm.disabled) {
    fm.classList.toggle("hidden", missing === 0);
    fm.textContent = missing ? `Дооценить все (${missing})` : "Дооценить все";
  }
}

function deadlineCell(r) {
  if (!r.deadline) return '<span class="muted">—</span>';
  const dl = new Date(r.deadline);
  const left = Math.round((dl - Date.now()) / 60000);
  if (r.status === "in_progress") {
    return left > 0
      ? `до ${esc(fmtTime(r.deadline))} <span class="muted">(ещё ${left} мин)</span>`
      : `<span class="warn">истёк в ${esc(fmtTime(r.deadline))}</span>`;
  }
  return `<span class="muted">${esc(fmtDateTime(r.deadline))}</span>`;
}

// Wrong-PIN monitor banner: many wrong PINs on this test, locked students, or a
// throttled class address. Advisory — "Снять блокировки" is the remedy.
function renderPinActivity(act) {
  const box = $("#pinAlert");
  const locked = act ? act.students.filter((s) => s.locked_seconds > 0) : [];
  if (!act || (!act.alert && !locked.length && !act.throttled_ips)) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  const parts = [];
  if (act.alert) {
    parts.push(
      `<b>Много неверных PIN для этого теста за последние ${esc(act.window_minutes)} мин: ` +
        `${esc(act.wrong_pins)}</b> (порог ${esc(act.threshold)}). Возможно, кто-то подбирает PIN.`
    );
  }
  if (locked.length) {
    parts.push(
      "<b>Заблокированы:</b> " +
        locked
          .map((s) => `${esc(s.display_name)} (ещё ${esc(Math.ceil(s.locked_seconds / 60))} мин)`)
          .join(", ")
    );
  }
  if (act.throttled_ips) {
    parts.push(
      "<b>Вход с общего адреса класса временно приостановлен</b> — неверные PIN на многих разных учеников."
    );
  }
  const counts = act.students
    .filter((s) => s.wrong_pins > 0)
    .map((s) => `${esc(s.display_name)} — ${esc(s.wrong_pins)}`)
    .join(", ");
  if (counts) parts.push(`Неверных PIN по ученикам: ${counts}.`);
  parts.push(
    "Таймер у заблокированных идёт. Нажмите «Снять блокировки» — ученики смогут сразу войти со своим PIN."
  );
  box.innerHTML = parts.map((p) => `<div>${p}</div>`).join("");
  box.classList.remove("hidden");
}

async function clearPinLocks() {
  if (!currentTest) return;
  const res = await api(`/tests/${encodeURIComponent(currentTest.id)}/pin-locks/clear`, {
    method: "POST",
  });
  toast(
    `Блокировки сняты: учеников — ${res.students_unlocked}, адресов — ${res.ips_unlocked}.`,
    "ok",
    { timeout: 6000 }
  );
  await loadRoster();
}

// -- parts of the test (papers): whole test by default, or the teacher's choice --- //
async function loadPapers() {
  if (!currentTest) return;
  const testId = currentTest.id;
  try {
    const info = await api(`/tests/${encodeURIComponent(testId)}/papers`);
    if (!currentTest || currentTest.id !== testId) return;
    currentPapers = info.papers;
  } catch (e) {
    currentPapers = null; // the roster still works; parts are simply not offered
  }
  renderPapersBox();
}

const paperLabel = (p) => {
  const hit = (currentPapers || []).find((x) => x.paper === p);
  return hit ? hit.label : p;
};
const papersText = (list) => (list && list.length ? list.map(paperLabel).join(" + ") : "Все части");
// Minutes a choice takes (null = the whole test's duration).
function papersMinutes(list) {
  if (!list || !currentPapers) return currentTest ? currentTest.duration_minutes : null;
  return currentPapers.filter((x) => list.includes(x.paper)).reduce((a, x) => a + x.minutes, 0);
}

// A chooser: «Все части» + one checkbox per paper. `selected` null = all.
function papersChooser(name, selected) {
  const all = !selected;
  const boxes = (currentPapers || [])
    .map(
      (x) => `<label class="muted"><input type="checkbox" data-paper="${esc(x.paper)}"
        ${all || selected.includes(x.paper) ? "checked" : ""} ${all ? "disabled" : ""} />
        ${esc(x.label)} <span class="hist">(${esc(x.minutes)} мин)</span></label>`
    )
    .join(" ");
  return `<span class="papers-chooser" data-name="${esc(name)}">
    <label><input type="checkbox" data-paper-all ${all ? "checked" : ""} /> Все части</label>
    ${boxes} <span class="muted" data-papers-sum></span></span>`;
}

// Read a chooser back: null = whole test; [] = nothing ticked (refused on save).
function readChooser(root) {
  if (root.querySelector("[data-paper-all]").checked) return null;
  const picked = [...root.querySelectorAll("[data-paper]")].filter((c) => c.checked).map((c) => c.dataset.paper);
  return currentPapers && picked.length === currentPapers.length ? null : picked;
}

function wireChooser(root, onChange) {
  const all = root.querySelector("[data-paper-all]");
  const sum = () => {
    const sel = readChooser(root);
    const el = root.querySelector("[data-papers-sum]");
    if (el) el.textContent = sel && !sel.length ? "— отметьте хотя бы одну часть" : `= ${papersMinutes(sel)} мин`;
    if (onChange) onChange(sel);
  };
  all.onchange = () => {
    root.querySelectorAll("[data-paper]").forEach((c) => {
      c.disabled = all.checked;
      if (all.checked) c.checked = true;
    });
    sum();
  };
  root.querySelectorAll("[data-paper]").forEach((c) => (c.onchange = sum));
  sum();
}

function renderPapersBox() {
  const box = $("#papersBox");
  const multi = currentPapers && currentPapers.length > 1;
  box.classList.toggle("hidden", !multi);
  if (!multi) return;
  $("#papersSummary").textContent = defaultPapers
    ? `новым ученикам — только ${papersText(defaultPapers)} (${papersMinutes(defaultPapers)} мин)`
    : `новым ученикам — все части (${currentTest.duration_minutes} мин)`;
  const holder = $("#papersDefault");
  holder.innerHTML = `<span>Выдавать:</span> ${papersChooser("default", defaultPapers)}`;
  wireChooser(holder.querySelector(".papers-chooser"), (sel) => {
    defaultPapers = sel && sel.length ? sel : sel === null ? null : defaultPapers;
    $("#papersSummary").textContent = defaultPapers
      ? `новым ученикам — только ${papersText(defaultPapers)} (${papersMinutes(defaultPapers)} мин)`
      : `новым ученикам — все части (${currentTest.duration_minutes} мин)`;
  });
}

// The roster's «Части» cell: what the student gets; editable only before the start.
function papersCell(r) {
  if (!currentPapers || currentPapers.length < 2) return '<span class="muted">—</span>';
  const label = r.papers ? `Только: ${esc(r.papers_label || papersText(r.papers))}` : "Все части";
  const mins = r.minutes != null ? ` <span class="hist">(${esc(r.minutes)} мин)</span>` : "";
  const started = r.status !== "not_started" || r.attempt_id;
  const btn = started
    ? `<button class="small" data-act="papers" disabled title="Ученик уже начал тест — части менять нельзя. Чтобы выдать другие части, сбросьте работу («Сбросить»).">🔒</button>`
    : `<button class="small" data-act="papers" title="Выдать весь тест или только некоторые части">Изменить</button>`;
  // The stored choice no longer matches the (edited) test: say what will happen.
  const warn = r.papers_warning ? ` <span class="warn" data-papers-warning>⚠︎ ${esc(r.papers_warning)}</span>` : "";
  return `<span data-papers-label>${label}</span>${mins} ${btn}${warn}`;
}

async function saveStudentPapers(r, root) {
  const papers = readChooser(root);
  if (papers && !papers.length) {
    toast("Отметьте хотя бы одну часть или «Все части».", "error", { timeout: 4000 });
    return;
  }
  const res = await api(`/roster/${encodeURIComponent(r.roster_entry_id)}/papers`, {
    method: "PUT",
    body: { papers },
  });
  papersEditing = null;
  papersDraft = null;
  toast(`${r.display_name}: ${res.papers ? "только " + papersText(res.papers) : "все части"}.`, "ok");
  await loadRoster();
}

async function applyPapersToClass() {
  if (!currentTest) return;
  const what = defaultPapers ? `только ${papersText(defaultPapers)}` : "все части";
  if (!confirm(`Выдать всем ученикам, которые ещё не начали тест: ${what}?\n\nУ начавших части не изменятся.`)) return;
  const res = await api(`/tests/${encodeURIComponent(currentTest.id)}/roster/papers`, {
    method: "PUT",
    body: { papers: defaultPapers },
  });
  let msg = `Части изменены у учеников: ${res.updated.length}.`;
  if (res.skipped_started.length) msg += `\nУже начали (не изменено): ${res.skipped_started.join(", ")}.`;
  toast(msg, "ok", { timeout: res.skipped_started.length ? 8000 : 4000 });
  await loadRoster();
}

// -- birth date (IQ tests only; teacher-only, never shown to the student) ------- //
function birthCell(r) {
  const today = new Date().toISOString().slice(0, 10);
  return `<td class="birth-cell"><input type="date" data-birth value="${esc(r.birth_date || "")}"
      min="1900-01-01" max="${today}" aria-label="Дата рождения: ${esc(r.display_name)}"
      title="Нужна для норм IQ по возрасту (возраст берётся на момент начала теста)" />
    ${r.birth_date
      ? '<button class="small" data-act="birth-clear" title="Убрать дату рождения">×</button>'
      : '<span class="hist">нет даты</span>'}</td>`;
}

async function saveBirthDate(r, value) {
  await api(`/roster/${encodeURIComponent(r.roster_entry_id)}/birth-date`, {
    method: "PUT",
    body: { birth_date: value || null },
  });
  toast(
    value ? `Дата рождения «${r.display_name}» сохранена.` : `Дата рождения «${r.display_name}» убрана.`,
    "ok",
    { timeout: 2500 }
  );
  // The IQ block of the result is recomputed by the server on every read.
  await loadRoster();
}

function wireBirthCell(tr, r) {
  const input = tr.querySelector("input[data-birth]");
  if (!input) return;
  input.onchange = guard("Не удалось сохранить дату рождения", async () => {
    if (input.value && !/^\d{4}-\d{2}-\d{2}$/.test(input.value)) return;
    if ((input.value || null) === (r.birth_date || null)) return;
    input.blur();
    await saveBirthDate(r, input.value);
  });
  const clr = tr.querySelector('[data-act="birth-clear"]');
  if (clr) clr.onclick = guard("Не удалось убрать дату рождения", () => saveBirthDate(r, null));
}

function renderRoster(roster) {
  const rbody = $("#rosterTable tbody");
  const iqTest = isIQTest();
  rbody.innerHTML = "";
  $("#rosterEmpty").classList.toggle("hidden", roster.length > 0);
  if (papersEditing && !roster.some((r) => r.roster_entry_id === papersEditing && r.status === "not_started")) {
    papersEditing = null; // the student started meanwhile (or was removed): editor closes
    papersDraft = null;
  }
  for (const r of roster) {
    const tr = document.createElement("tr");
    tr.dataset.entry = r.roster_entry_id;
    tr.innerHTML = `<td>${esc(r.display_name)}</td>
      <td><code class="pin" data-pin>${esc(r.pin || "—")}</code></td>
      <td class="papers-cell">${papersCell(r)}</td>
      ${iqTest ? birthCell(r) : ""}
      <td>${esc(rosterStatusLabel(r.status))}</td>
      <td>${deadlineCell(r)}</td>
      <td><div class="actions">
        <button data-act="pin" title="Старый PIN перестанет подходить для входа; уже открытый тест ученика продолжит работать">Сгенерировать новый PIN</button>
        ${r.attempt_id ? '<button data-act="reopen" title="Ответы сохранятся; можно добавить время">Переоткрыть</button>' : ""}
        ${r.attempt_id ? '<button data-act="reset" class="danger" title="Удалить работу, ученик начнёт заново">Сбросить</button>' : ""}
        <button data-act="remove" class="danger">Удалить</button>
      </div></td>`;
    const reopenBtn = tr.querySelector('[data-act="reopen"]');
    if (reopenBtn) reopenBtn.onclick = guard("Не удалось переоткрыть работу", () => reopenAttempt(r));
    const resetBtn = tr.querySelector('[data-act="reset"]');
    if (resetBtn) resetBtn.onclick = guard("Не удалось сбросить работу", () => resetAttempt(r));
    tr.querySelector('[data-act="remove"]').onclick = guard("Не удалось удалить ученика", () => removeStudent(r));
    tr.querySelector('[data-act="pin"]').onclick = guard("Не удалось сменить PIN", () => regeneratePin(r));
    if (iqTest) wireBirthCell(tr, r);
    const pb = tr.querySelector('[data-act="papers"]:not([disabled])');
    if (pb) {
      pb.onclick = () => {
        papersEditing = papersEditing === r.roster_entry_id ? null : r.roster_entry_id;
        papersDraft = r.papers;
        renderRoster(lastRoster);
      };
    }
    rbody.appendChild(tr);
    if (papersEditing === r.roster_entry_id) {
      const ed = document.createElement("tr");
      ed.className = "papers-edit";
      ed.innerHTML = `<td colspan="${iqTest ? 7 : 6}"><div class="row wrap">
        <span>Части для «${esc(r.display_name)}»:</span> ${papersChooser("entry", papersDraft)}
        <button class="primary small" data-act="papers-save">Сохранить</button>
        <button class="small" data-act="papers-cancel">Отмена</button></div></td>`;
      const root = ed.querySelector(".papers-chooser");
      wireChooser(root, (sel) => (papersDraft = sel));
      ed.querySelector('[data-act="papers-save"]').onclick = guard("Не удалось изменить части", () =>
        saveStudentPapers(r, root)
      );
      ed.querySelector('[data-act="papers-cancel"]').onclick = () => {
        papersEditing = null;
        papersDraft = null;
        renderRoster(lastRoster);
      };
      rbody.appendChild(ed);
    }
  }
}

// -- results table: client-side sort + search over the server's rows ---------- //
const STATUS_RANK = { in_progress: 0, reopened: 1, pending: 2, missing: 3, failed: 4, complete: 5 };

function resultStatusKey(o) {
  if (o.report_status === "reopened") return "reopened";
  if (o.attempt_status === "in_progress" && o.report_status === "pending") return "in_progress";
  return o.report_status;
}

function percentOf(o) {
  const finished = o.attempt_status === "submitted" || o.attempt_status === "expired";
  if (!finished || o.report_status === "reopened" || !o.max_score) return -1;
  return o.score / o.max_score;
}

const SORTERS = {
  name: (o) => (o.display_name || o.attempt_id || "").toLocaleLowerCase("ru"),
  percent: percentOf,
  // A re-opened attempt's stored suspicion is stale (shown as "—"): sort it as none.
  suspicion: (o) =>
    o.suspicion_score == null || o.report_status === "reopened" ? -1 : o.suspicion_score,
  status: (o) => STATUS_RANK[resultStatusKey(o)] ?? 9,
  submitted: (o) => (o.submitted_at ? Date.parse(o.submitted_at) : Number.MAX_SAFE_INTEGER),
};

function visibleResults() {
  const q = $("#resultsSearch").value.trim().toLocaleLowerCase("ru");
  let rows = lastResults.filter(
    (o) => !q || (o.display_name || "").toLocaleLowerCase("ru").includes(q)
  );
  if (sortState.key) {
    const key = SORTERS[sortState.key];
    rows = rows
      .map((o, i) => ({ o, i }))
      .sort((a, b) => {
        const ka = key(a.o);
        const kb = key(b.o);
        if (ka < kb) return -sortState.dir;
        if (ka > kb) return sortState.dir;
        return a.i - b.i; // stable: ties keep the server order
      })
      .map((x) => x.o);
  }
  return rows;
}

function onSortClick(key) {
  // asc -> desc -> back to the server's default (suspicious-first) order.
  if (sortState.key !== key) sortState = { key, dir: 1 };
  else if (sortState.dir === 1) sortState = { key, dir: -1 };
  else sortState = { key: null, dir: 1 };
  renderResults();
}

function renderResults() {
  document.querySelectorAll("#resultsTable th.sortable").forEach((th) => {
    const active = th.dataset.sort === sortState.key;
    th.querySelector(".arrow").textContent = active ? (sortState.dir === 1 ? "▲" : "▼") : "";
    th.setAttribute("aria-sort", active ? (sortState.dir === 1 ? "ascending" : "descending") : "none");
  });
  const body = $("#resultsTable tbody");
  body.innerHTML = "";
  const rows = visibleResults();
  const empty = $("#resultsEmpty");
  empty.classList.toggle("hidden", rows.length > 0);
  empty.textContent = lastResults.length ? "Никого не найдено." : "Пока никто не начал тест.";
  for (const o of rows) {
    const finished = o.attempt_status === "submitted" || o.attempt_status === "expired";
    const reopened = o.report_status === "reopened";
    // Offer an in-row re-grade when the finalize failed or never landed.
    const canRegrade = o.report_status === "failed" || (o.report_status === "missing" && finished);
    let score;
    let pct;
    if (reopened) {
      score = '<span class="muted" title="Старая оценка устарела — дождитесь повторной сдачи">—</span>';
      pct = "";
    } else if (!finished) {
      score = `<span class="muted" title="Предварительно — ученик ещё пишет">${esc(o.score)} / ${esc(o.max_score)}</span>`;
      pct = "";
    } else {
      score = `${esc(o.score)} / ${esc(o.max_score)}`;
      pct = o.max_score ? `${Math.round((100 * o.score) / o.max_score)}%` : "";
    }
    const tr = document.createElement("tr");
    tr.dataset.attempt = o.attempt_id;
    const part = o.papers_label
      ? ` <span class="pill draft" title="Балл и проценты — только по выданным частям">${esc(o.papers_label)}</span>`
      : "";
    tr.innerHTML = `<td class="name">${esc(o.display_name || o.attempt_id)}${part}</td>
      <td>${score}</td>
      <td>${pct}</td>
      <td>${gradingStatus(o.report_status, o.attempt_status, o.report_error)}
          ${canRegrade ? '<button data-act="regrade" class="small">Переоценить</button>' : ""}</td>
      <td>${o.needs_review && !reopened ? '<span title="Нужна ручная проверка (письмо)">⚠︎</span>' : ""}</td>
      <td class="susp">${suspicionCell(o)}</td>
      <td class="susp">${o.confidence == null || reopened ? '<span class="muted">—</span>' : esc(fix2(o.confidence))}</td>
      <td>${esc(o.event_count)}</td>
      <td class="hist">${o.submitted_at ? esc(fmtDateTime(o.submitted_at)) : "—"}</td>
      <td><div class="actions">
        <a class="btn" data-act="detail" href="${esc(attemptHref(currentTest.id, o.attempt_id))}" title="Работа ученика на отдельной странице">Подробнее</a>
        ${finished && !reopened ? '<button data-act="print" title="Отчёт для ученика/родителей (без данных о списывании)">Печать отчёта</button>' : ""}
      </div></td>`;
    const pr = tr.querySelector('[data-act="print"]');
    if (pr) pr.onclick = () => openPrintReport(o.attempt_id);
    const rg = tr.querySelector('[data-act="regrade"]');
    if (rg) rg.onclick = guard("Не удалось переоценить", () => regradeRow(rg, o.attempt_id));
    body.appendChild(tr);
  }
}

// The stored advisory suspicion (computed once at finalize by the deterministic
// RULE ENGINE — never by a model) as a coloured chip whose tooltip names the top two
// rules behind it, plus
// a "✍ AI?" marker when any writing task's AI-assist likelihood is >= 0.6. No stored
// verdict yet (still writing / grading / an old report) -> "—". A re-opened attempt
// also shows "—": its stored verdict judges the PREVIOUS submit (the detail still
// shows it, labelled "от прошлой сдачи") and is redone on the re-submit. Advisory only.
function suspicionCell(o) {
  if (o.report_status === "reopened") {
    const old = o.suspicion_score == null ? "" : ` (было ${fix2(o.suspicion_score)})`;
    return `<span class="muted susp-stale" title="${esc(`Подозрение от прошлой сдачи${old} — обновится после повторной сдачи`)}">—</span>`;
  }
  if (o.suspicion_score == null) {
    return '<span class="muted" title="Анализ честности появится после сдачи и оценивания">—</span>';
  }
  const x = o.suspicion_score;
  // Rule titles and the model id are server data: into the title only via esc().
  const top = (o.top_rules || []).slice(0, 2);
  const src = o.verdict_legacy
    ? "анализ в старом формате (до правил) — нажмите «Переоценить»"
    : "по правилам, без ИИ";
  const why = top.length ? ` Главное: ${top.join("; ")}.` : o.verdict_legacy ? "" : " Правила не сработали.";
  const title = `Подозрение ${levelWord(x)} (${src}).${why} Рекомендательно — на балл не влияет.`;
  const chip = `<span class="chip ${levelClass(x)} susp-chip" title="${esc(title)}">${esc(fix2(x))}</span>`;
  const aiSrc = o.verdict_model_id ? `второе мнение Gemini ${o.verdict_model_id}` : "по правилам";
  const ai =
    o.ai_assist_max != null && o.ai_assist_max >= AI_ASSIST_MARK
      ? ` <span class="chip bad ai-mark" title="${esc(`Письмо: вероятность помощи ИИ/посторонней помощи ${fix2(o.ai_assist_max)} (${aiSrc}) — проверьте хронологию`)}">✍ AI?</span>`
      : "";
  return chip + ai;
}

// The finalize state chip for the per-attempt grade + skill report (computed once
// on submit). "pending" = the background grade is still expected (⏳); "complete" =
// ✓; "failed" = the finalize errored — the cause is in the tooltip; "missing" = a
// finished attempt whose finalize was lost (restart) and needs a re-grade;
// "reopened" = the teacher re-opened a graded attempt, its old report is stale.
// A student still working shows "пишет" — there is nothing to grade yet.
function gradingStatus(status, attemptStatus, error) {
  const finished = !attemptStatus || attemptStatus === "submitted" || attemptStatus === "expired";
  if (status === "reopened") {
    return '<span class="chip warn" title="Работа переоткрыта учителем; оценка обновится после повторной сдачи">переоткрыт — ждёт сдачи</span>';
  }
  if (status === "complete") return '<span class="chip ok">✓ готово</span>';
  if (status === "failed") {
    return `<span class="chip bad" title="${esc(error || "ошибка оценивания")}">⚠ ошибка</span>`;
  }
  if (!finished) return '<span class="chip muted">пишет…</span>';
  if (status === "missing") {
    return '<span class="chip warn" title="Оценка не была записана — переоцените">⚠ нет оценки</span>';
  }
  return '<span class="chip muted">⏳ оценивается…</span>';
}

// Re-grade straight from the results row (failed / missing report).
async function regradeRow(btn, attemptId) {
  btn.disabled = true;
  btn.textContent = "Оцениваю…";
  try {
    await api(`/results/${encodeURIComponent(attemptId)}/regrade`, { method: "POST" });
    toast("Работа переоценена.", "ok");
  } finally {
    await loadResults();
  }
}

// Grade every finished attempt of this test whose report is missing or failed.
async function finalizeMissing() {
  const btn = $("#finalizeMissingBtn");
  if (!currentTest || !btn) return;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = "Оцениваю…";
  try {
    const r = await api(`/tests/${encodeURIComponent(currentTest.id)}/finalize-missing`, { method: "POST" });
    toast(`Оценено работ: ${r.attempt_ids.length}.`, "ok");
  } finally {
    btn.disabled = false;
    btn.textContent = label;
    await loadResults();
  }
}

// -- CSV export ------------------------------------------------------------------ //
async function downloadCsv() {
  if (!currentTest) return;
  const resp = await api(`/tests/${encodeURIComponent(currentTest.id)}/results.csv`, { raw: true });
  const blob = await resp.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const safeTitle = (currentTest.title || currentTest.id).replace(/[\\/:*?"<>|]+/g, "_");
  a.download = `Результаты — ${safeTitle}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// -- printable student report ---------------------------------------------------- //
function openPrintReport(attemptId) {
  const w = window.open(`teacher-report.html?attempt=${encodeURIComponent(attemptId)}`, "_blank");
  if (!w) toast("Браузер заблокировал новое окно — разрешите всплывающие окна для этого сайта.", "error");
}

// -- attempt detail ---------------------------------------------------------------- //
async function loadDetail(attemptId) {
  currentAttemptId = attemptId;
  const gen = viewGen;
  let d;
  try {
    d = await api(`/results/${encodeURIComponent(attemptId)}`);
  } catch (e) {
    if (gen === viewGen && e.status === 404) {
      $("#detailBody").innerHTML =
        '<p class="notice">Работа не найдена — возможно, её сбросили или ученика удалили из списка.</p>';
    }
    throw e;
  }
  if (gen !== viewGen || currentAttemptId !== attemptId) return;
  renderDetail(d);
}

// Refresh the open detail in place (Refresh button / live mode): keeps the scroll
// position and which <details> are open; skipped while the teacher is using a
// control inside it (e.g. a half-chosen mark), so nothing is yanked away.
async function refreshDetail() {
  if (!currentAttemptId) return;
  const active = document.activeElement;
  if (active && $("#detailBody").contains(active) && /^(SELECT|INPUT|TEXTAREA)$/.test(active.tagName)) {
    return;
  }
  const attemptId = currentAttemptId;
  const gen = viewGen;
  const d = await api(`/results/${encodeURIComponent(attemptId)}`);
  if (gen !== viewGen || currentAttemptId !== attemptId) return;
  renderDetail(d, { preserve: true });
}

function renderDetail(d, { preserve = false } = {}) {
  const body = $("#detailBody");
  const scrollY = window.scrollY;
  const open = new Set(
    preserve ? [...body.querySelectorAll("details[data-key]")].filter((x) => x.open).map((x) => x.dataset.key) : []
  );
  const renamed = !lastDetail || lastDetail.display_name !== d.display_name;
  lastDetail = d;
  $("#detailTitle").textContent = `Работа ученика — ${d.display_name || d.attempt_id}`;
  if (renamed && currentTest) {
    renderTestNav("attempt");
    setDocTitle("attempt");
  }
  const reopened = d.report_status === "reopened";
  body.innerHTML = `
    <p><strong>${esc(d.display_name || d.attempt_id)}</strong>
       ${gradingStatus(d.report_status, undefined, d.report_error)}
       <button id="regradeBtn" data-attempt="${esc(d.attempt_id)}">Переоценить</button>
       ${reopened ? "" : `<button id="printBtn" data-attempt="${esc(d.attempt_id)}" title="Отчёт для ученика/родителей">Печать отчёта</button>`}</p>
    ${reopened ? '<p class="notice">Работа переоткрыта: ученик может продолжить. Оценка ниже — от прошлой сдачи и обновится после повторной.</p>' : ""}
    ${d.papers_label ? `<p class="notice">${esc(d.papers_label)} — ученику были выданы только эти части; балл, навыки и шкала считаются только по ним.</p>` : ""}
    <p>Балл: <strong>${esc(d.grading.score)} / ${esc(d.grading.max_score)}</strong>
       ${d.grading.needs_review ? '<span class="pill draft">нужна проверка</span>' : ""}</p>
    ${renderIQ(d.iq)}
    ${renderSkillTotals(d)}
    ${renderSkills(d.skills || [], d.summary)}
    ${renderWriting(d.responses || [])}
    ${renderDrawings(d.responses || [])}
    ${renderIntegrity(d)}
    ${renderTimeline(d.timeline || [])}
    <details data-key="raw" style="margin-top:14px">
      <summary class="muted">${esc(d.event_count)} событий в исходном виде — для скриптов и анализа</summary>
      <pre>${esc(JSON.stringify(d.events, null, 2))}</pre>
    </details>
    ${renderDevices(d.devices || [], d.profile)}
    ${renderBreakdown(d.responses || [])}`;
  if (preserve) {
    body.querySelectorAll("details[data-key]").forEach((x) => {
      x.open = open.has(x.dataset.key); // keep exactly what the teacher had open/closed
    });
    window.scrollTo(0, scrollY);
  }
  wireGrading();
  wireDrawingTargets();
  wireEvidence();
  // An open lightbox follows the fresh data (an override, a live refresh).
  if (lightboxItemId) renderLightbox();
  const rb = $("#regradeBtn");
  if (rb) rb.onclick = guard("Не удалось переоценить", () => regrade(rb.dataset.attempt));
  const pb = $("#printBtn");
  if (pb) pb.onclick = () => openPrintReport(pb.dataset.attempt);
}

// -- integrity verdict (advisory; golden rules #2 / #6) ------------------------- //
// The verdict + integrity profile STORED at finalize. The deterministic rule engine
// is the verdict of record: its hits come first (strongest first), each with the
// numbers behind it and a jump to the raw moments in the timeline. An LLM, when
// enabled, only adds a clearly separated "second opinion" on the writing answers.
// Rendered right above the human timeline and the raw events, so the teacher always
// checks the evidence next to the advice. It never changes a grade.
function meter(x, cls) {
  const pct = Math.round(Math.max(0, Math.min(1, x)) * 100);
  return `<span class="meter" aria-hidden="true"><span class="${cls}" style="width:${pct}%"></span></span>`;
}

function flagChips(list) {
  return list
    .map((f) => `<span class="chip warn flag" title="${esc(f)}">${esc(flagLabel(f))}</span>`)
    .join(" ");
}

const INTEGRITY_TITLE = '<h2 style="margin-top:16px">Анализ честности (рекомендательно)</h2>';
const INTEGRITY_DISCLAIMER =
  '<p class="notice disclaimer">Это лишь рекомендация: она никогда не меняет оценку. Прежде чем делать выводы, проверьте хронологию действий ниже.</p>';

function renderIntegrity(d) {
  const v = d.verdict;
  if (!v) {
    // No stored verdict and the live computation failed: "—" + the server's note.
    return `<section class="integrity" data-key-section="integrity">
      ${INTEGRITY_TITLE}
      ${INTEGRITY_DISCLAIMER}
      <div class="verdict-grid"><div>Подозрение: <strong class="muted verdict-none">—</strong></div></div>
      <p class="notice verdict-unavailable">${esc(d.verdict_note || "Анализ честности для этой работы недоступен.")}</p>
    </section>`;
  }
  const legacy = v.rules_version == null;
  const rules = v.rules || [];
  const live =
    d.verdict_source === "live_fallback"
      ? ' <span class="pill draft" title="Итоговый анализ сохраняется при сдаче работы">предварительно — рассчитано сейчас по правилам</span>'
      : d.report_status === "reopened"
      ? ' <span class="pill draft" title="Работа переоткрыта: анализ пересчитается после повторной сдачи">от прошлой сдачи — обновится после повторной</span>'
      : "";
  const source = legacy
    ? `старый формат${v.model_id ? ` (Gemini ${esc(v.model_id)})` : " (формула)"}`
    : "детерминированные правила (без ИИ)";
  const susp = v.suspicion_score;
  const conf = v.confidence;
  const confWord = conf >= 0.6 ? "высокая" : conf >= 0.3 ? "средняя" : "низкая";
  const legacyNote = legacy
    ? '<p class="notice verdict-legacy">Этот анализ выполнен до введения правил: подозрение посчитано по старой схеме. Нажмите «Переоценить», чтобы получить разбор по правилам.</p>'
    : "";
  const hits = rules.length
    ? rules.map((r, i) => renderRuleCard(r, i, d.responses || [])).join("")
    : legacy
    ? v.flags && v.flags.length
      ? `<p>Признаки: ${flagChips(v.flags)}</p>`
      : '<p class="hist">Признаков нарушений не найдено.</p>'
    : '<p class="hist rules-none">Ни одно правило не сработало.</p>';
  return `<section class="integrity" data-key-section="integrity">
    ${INTEGRITY_TITLE}
    ${INTEGRITY_DISCLAIMER}
    <div class="verdict-grid">
      <div>Подозрение: ${meter(susp, levelClass(susp))}
        <strong class="${levelClass(susp)}">${levelWord(susp)}</strong> <span class="hist">(${esc(fix2(susp))})</span></div>
      <div title="Насколько полной была запись действий ученика — а не уверенность в нарушении">Полнота данных: ${meter(conf, "neutral")}
        <strong>${confWord}</strong> <span class="hist">(${esc(fix2(conf))})</span></div>
      <div class="hist">Источник: ${source}${live}</div>
    </div>
    ${v.summary ? `<p class="verdict-summary">${esc(v.summary)}</p>` : ""}
    ${legacyNote}
    <h3 style="margin-top:12px">Сработавшие правила</h3>
    <div class="rule-list">${hits}</div>
    ${renderWritingFeatures((d.profile && d.profile.writing) || [], v, d.responses || [])}
    ${renderSecondOpinion(v, d.responses || [])}
  </section>`;
}

// One rule hit: severity chip, the server's Russian title + explanation (its real
// numbers), the task it concerns, and a button that highlights the raw moments in
// the timeline. `evidence` travels in data-* attributes as JSON via esc().
function renderRuleCard(r, index, responses) {
  const sev = severityKey(r.severity);
  const ev = r.evidence || {};
  const items = ev.item_ids || [];
  const events = ev.events || [];
  const isWriting = items.length === 1 && responses.some((x) => x.item_id === items[0] && x.item_type === "open_writing");
  const where = isWriting ? `<span class="hist rule-item">${writingTitle(items[0], responses)}</span>` : "";
  const refs = events.map((e) => [e.type, Date.parse(e.at), e.item_id == null ? null : e.item_id]);
  const canShow = refs.length > 0 || items.length > 0;
  const count = refs.length ? ` (${refs.length})` : "";
  return `<div class="rule-card sev-${sev}" data-rule="${esc(r.code)}" data-rule-index="${esc(index)}">
    <span class="chip sev-${sev} rule-severity">${esc(SEVERITY_LABELS[sev])}</span>
    <h3>${esc(r.title_ru || flagLabel(r.code))}</h3> ${where}
    <p class="rule-explanation">${esc(r.explanation_ru || "")}</p>
    ${
      canShow
        ? `<button type="button" class="small rule-evidence" data-refs="${esc(JSON.stringify(refs))}" data-items="${esc(JSON.stringify(items))}">Показать в хронологии${count}</button>`
        : ""
    }
  </div>`;
}

// Highlight the timeline rows behind one rule card and scroll to the first one.
// Rows are matched by (event type, trusted time, item) — the same `at` the server
// put in the rule's evidence; with no event pointers, by the rule's item ids.
let activeRuleIndex = null;

function showEvidence(btn, { scroll = true } = {}) {
  const body = $("#detailBody");
  body.querySelectorAll("tr.tl-evidence").forEach((tr) => tr.classList.remove("tl-evidence"));
  body.querySelectorAll(".rule-card.active").forEach((c) => c.classList.remove("active"));
  let refs = [];
  let items = [];
  try {
    refs = JSON.parse(btn.dataset.refs || "[]");
    items = JSON.parse(btn.dataset.items || "[]");
  } catch {
    return;
  }
  const keys = new Set(refs.map((r) => `${r[0]}|${r[1]}|${r[2] == null ? "" : r[2]}`));
  const rows = [...body.querySelectorAll("table.timeline tr[data-at]")];
  let hits = rows.filter((tr) => keys.has(`${tr.dataset.type}|${tr.dataset.at}|${tr.dataset.item || ""}`));
  if (!hits.length && items.length) hits = rows.filter((tr) => items.includes(tr.dataset.item || ""));
  const card = btn.closest(".rule-card");
  if (card) {
    card.classList.add("active");
    activeRuleIndex = card.dataset.ruleIndex;
  }
  if (!hits.length) {
    if (scroll) toast("В хронологии нет записей для этого правила — смотрите исходные события.", "info");
    return;
  }
  hits.forEach((tr) => tr.classList.add("tl-evidence"));
  if (scroll) {
    const details = body.querySelector('details[data-key="timeline"]');
    if (details) details.open = true;
    hits[0].scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function wireEvidence() {
  const body = $("#detailBody");
  body.querySelectorAll("button.rule-evidence").forEach((btn) => {
    btn.onclick = () => showEvidence(btn);
  });
  // A live refresh re-renders the detail: keep the teacher's highlighted rule.
  if (activeRuleIndex != null) {
    const again = body.querySelector(`.rule-card[data-rule-index="${CSS.escape(String(activeRuleIndex))}"] button.rule-evidence`);
    if (again) showEvidence(again, { scroll: false });
    else activeRuleIndex = null;
  }
}

function writingTitle(itemId, responses) {
  const ws = responses.filter((r) => r.item_type === "open_writing");
  const i = ws.findIndex((r) => r.item_id === itemId);
  if (i < 0) return esc(itemId);
  const r = ws[i];
  const no = r.item_no ? ` (задание ${esc(r.item_no)})` : "";
  return `Письмо ${i + 1}${no}${r.section_title ? ` — ${esc(r.section_title)}` : ""}`;
}

function writingFeatureRows(f) {
  if (!f) return '<li class="hist">Нет данных телеметрии по этому заданию.</li>';
  const rows = [];
  const without = (f.non_keyboard_chars || 0) + (f.unexplained_chars || 0);
  const ratio = f.typed_ratio != null ? ` (${Math.round(f.typed_ratio * 100)}% набрано)` : "";
  rows.push(
    `<li>Набрано с клавиатуры: <b>${esc(f.typed_chars)}</b> симв. · появилось без набора: <b class="${without ? "warn" : ""}">${esc(without)}</b> симв.${ratio}` +
      (f.unexplained_chars ? ` <span class="hist">(из них ${esc(f.unexplained_chars)} — без какого-либо события ввода)</span>` : "") +
      ` <span class="hist">· итоговый текст ${esc(f.final_length)} симв.</span></li>`
  );
  rows.push(
    `<li>Попытки вставки: <b class="${f.paste_attempts ? "warn" : ""}">${esc(f.paste_attempts)}</b>` +
      (f.paste_attempts ? ` · максимальная длина <b>${esc(f.max_paste_attempt_length)}</b> симв.` : "") +
      "</li>"
  );
  const speed =
    f.chars_per_active_minute != null ? `<b>≈${Math.round(f.chars_per_active_minute)}</b> симв./мин` : "нет данных";
  const ik = f.inter_key_p50_ms != null ? ` <span class="hist">(медиана между нажатиями ${Math.round(f.inter_key_p50_ms)} мс)</span>` : "";
  rows.push(`<li>Скорость печати: ${speed}${ik}</li>`);
  const away = Math.max(f.hidden_ms_while_writing || 0, f.blur_ms_while_writing || 0);
  rows.push(
    `<li>Время вне вкладки во время письма: <b class="${away >= 30000 ? "warn" : ""}">${esc(fmtSecs(away))}</b>` +
      (f.away_count ? ` <span class="hist">(уходов: ${esc(f.away_count)})</span>` : "") +
      "</li>"
  );
  rows.push(
    `<li>Выходы из полноэкранного режима: <b class="${f.fullscreen_exits_while_writing ? "warn" : ""}">${esc(f.fullscreen_exits_while_writing)}</b></li>`
  );
  if (f.untrusted_inputs) rows.push(`<li class="bad">Ввод, сгенерированный скриптом: ${esc(f.untrusted_inputs)}</li>`);
  if (!f.has_keystroke_telemetry) rows.push('<li class="hist">Телеметрии набора нет (старая версия страницы или данные не дошли).</li>');
  return rows.join("");
}

// A per-item assessment line (likelihood meter + word + number).
function likelihoodLine(a) {
  return `Вероятность помощи ИИ / посторонней помощи: ${meter(a.ai_assist_likelihood, levelClass(a.ai_assist_likelihood))}
    <strong class="${levelClass(a.ai_assist_likelihood)}">${levelWord(a.ai_assist_likelihood)}</strong>
    <span class="hist">(${esc(fix2(a.ai_assist_likelihood))})</span>`;
}

// Deterministic per-writing-task facts (the numbers the writing rules read). Without
// an LLM the verdict's `writing[]` is the rule engine's own assessment and is shown
// here; with one it is the second opinion and is shown in its own block below.
function renderWritingFeatures(features, v, responses) {
  const byRules = !v.model_id; // writing[] produced by the rules (or a legacy verdict's)
  const assessments = byRules ? v.writing || [] : [];
  const ids = features.map((f) => f.item_id);
  for (const a of assessments) if (!ids.includes(a.item_id)) ids.push(a.item_id);
  if (!ids.length) return "";
  const cards = ids
    .map((id) => {
      const f = features.find((x) => x.item_id === id);
      const a = assessments.find((x) => x.item_id === id);
      const signals = a && a.signals.length ? `<div>Сигналы: ${flagChips(a.signals)}</div>` : "";
      return `<div class="tv-sec integrity-writing" data-item="${esc(id)}">
        <h3>${writingTitle(id, responses)}</h3>
        ${a ? `<div>${likelihoodLine(a)} <span class="hist">— по правилам</span></div>` : ""}
        ${signals}
        ${a && a.rationale ? `<div class="hist">${esc(a.rationale)}</div>` : ""}
        <ul class="features">${writingFeatureRows(f)}</ul>
      </div>`;
    })
    .join("");
  return `<h3 style="margin-top:12px">Письменные задания — данные набора текста</h3>${cards}`;
}

// The optional LLM second opinion on the writing answers — only when one exists (or
// was attempted and failed). Clearly advisory: it never moved the suspicion above.
function renderSecondOpinion(v, responses) {
  if (v.rules_version == null) return ""; // a legacy verdict has no separate opinion
  const error = v.error
    ? `<p class="notice verdict-error">Второе мнение ИИ получить не удалось: ${esc(v.error)}. Вердикт по правилам от этого не зависит; нажмите «Переоценить», чтобы повторить запрос.</p>`
    : "";
  if (!v.model_id) return error ? `<div class="second-opinion">${error}</div>` : "";
  const cards = (v.writing || [])
    .map((a) => {
      const signals = a.signals.length ? `<div>Сигналы: ${flagChips(a.signals)}</div>` : "";
      return `<div class="tv-sec opinion-writing" data-item="${esc(a.item_id)}">
        <h3>${writingTitle(a.item_id, responses)}</h3>
        <div>${likelihoodLine(a)}</div>
        ${signals}
        ${a.rationale ? `<div class="hist">${esc(a.rationale)}</div>` : ""}
      </div>`;
    })
    .join("");
  return `<div class="second-opinion">
    <h3>Второе мнение (Gemini) по письму</h3>
    <p class="hist opinion-note">Рекомендательно. Модель ${esc(v.model_id)} оценивала только письменные ответы; на подозрение выше и на сортировку учеников это мнение не влияет.</p>
    ${cards || '<p class="hist">Письменных ответов для оценки нет.</p>'}
    ${error}
  </div>`;
}

// Per-skill pedagogical feedback (strengths/weaknesses), produced once by Gemini at
// submit and read from the persisted report. The teacher's academic-performance view,
// separate from the advisory cheating verdict (golden rules #2/#6).
function renderSkills(skills, summary) {
  if (!skills.length && !summary) return "";
  const cards = skills
    .map(
      (s) => `<div class="tv-sec">
        <h3>${esc(skillLabel(s.skill))} — <strong>${esc(s.score)} / ${esc(s.max_score)}</strong></h3>
        ${s.strengths ? `<div><b>Сильные стороны:</b> ${esc(s.strengths)}</div>` : ""}
        ${s.weaknesses ? `<div><b>Над чем работать:</b> ${esc(s.weaknesses)}</div>` : ""}
      </div>`
    )
    .join("");
  return `<h2 style="margin-top:16px">Анализ по навыкам</h2>
    ${summary ? `<p class="hist">${esc(summary)}</p>` : ""}${cards}`;
}

// B2–C2: per-skill totals (teacher marks included), their mean (Cambridge averages
// five skills; Speaking is not run here) and the approximate Cambridge English Scale.
function renderSkillTotals(d) {
  const totals = d.skill_totals || [];
  if (!totals.length) return "";
  const cs = d.cambridge_scale;
  const scaleOf = {};
  if (cs) for (const r of cs.skills) scaleOf[r.skill] = r;
  const fmtScale = (r) =>
    !r ? "—" : r.scale == null ? `ниже ${esc(cs.min_reported)}` : `${esc(r.scale)}${r.cefr ? ` (${esc(r.cefr)})` : ""}`;
  const rows = totals
    .map((t) => `<tr><td>${esc(skillLabel(t.skill))}</td><td>${esc(t.score)} / ${esc(t.max_score)}</td>
      <td>${t.percent == null ? "—" : `${esc(t.percent)}%`}</td>${cs ? `<td>${fmtScale(scaleOf[t.skill])}</td>` : ""}</tr>`)
    .join("");
  const avg = d.skills_average_percent == null ? "—" : `${esc(d.skills_average_percent)}%`;
  const overall = cs
    ? (cs.overall == null ? `ниже ${esc(cs.min_reported)}` : `${esc(cs.overall)}${cs.overall_cefr ? ` (${esc(cs.overall_cefr)})` : ""}`)
    : "";
  // A partial attempt (only some papers): per-skill values only, no overall.
  const avgRow = d.overall_note
    ? `<tr><td colspan="${cs ? 4 : 3}" class="muted"><b>Общий балл:</b> ${esc(d.overall_note)}</td></tr>`
    : `<tr><td><b>Среднее по навыкам</b> <span class="muted">(без Speaking — не проводится)</span></td><td></td><td><b>${avg}</b></td>${cs ? `<td><b>${overall}</b></td>` : ""}</tr>`;
  return `<h2 style="margin-top:16px">Баллы по навыкам</h2>
    <div class="table-scroll"><table><thead><tr><th>Навык</th><th>Баллы</th><th>%</th>${cs ? "<th>Шкала Cambridge (примерно)</th>" : ""}</tr></thead>
    <tbody>${rows}
      ${avgRow}
    </tbody></table></div>
    ${cs ? `<p class="hist">${esc(cs.note)}</p>` : ""}`;
}

async function regrade(attemptId) {
  const btn = $("#regradeBtn");
  if (btn) { btn.disabled = true; btn.textContent = "Оцениваю…"; }
  try {
    const d = await api(`/results/${encodeURIComponent(attemptId)}/regrade`, { method: "POST" });
    if (currentAttemptId === attemptId) renderDetail(d, { preserve: true });
    toast("Работа переоценена.", "ok");
  } finally {
    const b = $("#regradeBtn");
    if (b) { b.disabled = false; b.textContent = "Переоценить"; }
  }
}

// Each open_writing as its own read-and-grade card (Письмо 1, Письмо 2, …).
function renderWriting(responses) {
  const ws = responses.filter((r) => r.item_type === "open_writing");
  if (!ws.length) return "";
  const cards = ws
    .map((r, i) => {
      // Choose-one writing (B1 Part 2, both tasks written): the uncounted task is
      // stored 0 / 0, but a mark on it is out of the full maximum and makes it the
      // counted task instead of the other one (the server swaps the pair).
      const uncounted = r.max_points === 0;
      // Its counted sibling sits in the same section (choose-one tasks share points);
      // matched by section id — two parts may share a title.
      const sibling = ws.find((w) => w !== r && w.max_points > 0 && w.section_id === r.section_id);
      const full = uncounted ? (sibling ? sibling.max_points : 5) : r.max_points;
      const marked = r.manual && !uncounted;
      const opts = ['<option value="" disabled' + (marked ? "" : " selected") + ">—</option>"];
      for (let p = 0; p <= full; p++) {
        opts.push(`<option value="${p}" ${marked && r.awarded === p ? "selected" : ""}>${p}</option>`);
      }
      const status = uncounted
        ? '<span class="hist">не засчитано (выбрано другое задание) — поставить оценку — засчитать это задание вместо другого</span>'
        : marked
          ? `<span class="ok">✓ оценено: ${esc(r.awarded)} / ${esc(r.max_points)}</span>`
          : '<span class="bad">ещё не оценено учителем</span>';
      return `<div class="tv-sec">
        <h3>Письмо ${i + 1} — ${esc(r.section_title || "")}</h3>
        <div><b>Задание:</b> ${esc(r.prompt)}</div>
        ${r.bullet_points.length ? `<ul>${r.bullet_points.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>` : ""}
        ${r.word_min ? `<div class="hist">минимум ${esc(r.word_min)} слов</div>` : ""}
        <div class="writing">${r.writing_text ? esc(r.writing_text) : "— нет ответа —"}</div>
        <div class="row" style="margin-top:8px">
          <label>Оценка:
            <select data-grade-select data-item="${esc(r.item_id)}">${opts.join("")}</select> / ${esc(full)}
          </label>
          ${status}
        </div>
      </div>`;
    })
    .join("");
  return `<h2 style="margin-top:16px">Письмо — прочитать и оценить</h2>${cards}`;
}

// -- IQ (Phase 17.6): recomputed by the server on every read --------------------- //
const IQ_DISCLAIMER =
  "Неклиническая оценка по брошюре 1993 г. («The Cambridge Self-Scoring I.Q. Test»); это не " +
  "стандартизированный IQ-тест. Подписи «левое / правое полушарие» — из брошюры, а не научный факт.";
// Composite I = odd subtests, II = even ones — the booklet's "left / right brain".
const IQ_COMPOSITE_HINTS = {
  I: "нечётные субтесты — «левое полушарие» по брошюре",
  II: "чётные субтесты — «правое полушарие» по брошюре",
};
const IQ_NOTE_LABELS = {
  no_birth_date: "нет даты рождения — нормы по возрасту не применены (сырые и шкальные баллы показаны)",
  under_min_age: "младше минимального возраста норм (14 лет) — нет норм для возраста",
  no_norms_for_age: "нет норм для возраста ученика",
  overall_incomplete: "общий IQ не рассчитан — не хватает частей",
  mixed_open_bounds: "открытые границы таблицы с разных сторон — показано число без «+» / «<»",
};
const IQ_NOTE_PREFIXES = {
  section_not_graded: "субтест не оценён",
  no_scale_table: "нет таблицы шкальных баллов",
  raw_above_scale_table: "сырой балл выше таблицы",
  raw_below_scale_table: "сырой балл ниже таблицы",
  raw_not_in_scale_table: "сырой балл не найден в таблице",
  incomplete_composite: "композит неполный",
  sum_not_in_table: "сумма не найдена в таблице норм",
  no_norm_value: "в таблице норм нет значения",
};
function iqNoteLabel(f) {
  if (Object.hasOwn(IQ_NOTE_LABELS, f)) return IQ_NOTE_LABELS[f];
  const [head, arg] = String(f).split(":");
  return Object.hasOwn(IQ_NOTE_PREFIXES, head) ? `${IQ_NOTE_PREFIXES[head]}: ${arg}` : f;
}
const iqNum = (x) => (x == null ? "—" : esc(Math.round(Number(x) * 100) / 100));

function renderIQ(iq) {
  if (!iq) return "";
  if (iq.norms_loaded === false) return renderIQRaw(iq); // Phase 20: no norm tables yet
  const rows = (iq.sections || [])
    .map(
      (sc, i) => `<tr><td>${i + 1}. ${esc(sc.title || sc.section_id)}</td>
        <td>${iqNum(sc.raw)}</td><td>${iqNum(sc.raw_max)}</td><td><b>${iqNum(sc.scaled)}</b></td></tr>`
    )
    .join("");
  const comps = (iq.composites || [])
    .map((c) => {
      const hint = Object.hasOwn(IQ_COMPOSITE_HINTS, c.key) ? IQ_COMPOSITE_HINTS[c.key] : "";
      return `<tr><td>${esc(c.label || `Composite ${c.key}`)}${hint ? `<div class="hist">${esc(hint)}</div>` : ""}</td>
        <td>${iqNum(c.scaled_sum)}</td><td><b>${esc(c.score_display ?? "—")}</b></td></tr>`;
    })
    .join("");
  const notes = (iq.notes || []).map((f) => `<li>${esc(iqNoteLabel(f))}</li>`).join("");
  return `<section class="iq-block" id="iqBlock">
    <h2>IQ (по брошюре)</h2>
    <p class="iq-overall">Общий IQ: <b data-iq-overall>${esc(iq.overall_display ?? "—")}</b>
      ${iq.bracket ? ` · <span data-iq-bracket>${esc(iq.bracket)}</span>` : ""}
      · возраст: ${iq.age == null ? "—" : esc(iq.age)}${iq.age_group ? ` <span class="hist">(группа норм: ${esc(iq.age_group)})</span>` : ""}</p>
    ${notes ? `<ul class="iq-notes">${notes}</ul>` : ""}
    <div class="table-scroll"><table class="iq-sections"><thead>
      <tr><th>Субтест</th><th>Сырой балл</th><th>Макс.</th><th>Шкальный</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <div class="table-scroll"><table class="iq-composites"><thead>
      <tr><th>Композит</th><th>Сумма шкальных</th><th>IQ</th></tr></thead>
      <tbody>${comps}</tbody></table></div>
    <p class="muted iq-disclaimer">${esc(IQ_DISCLAIMER)}${iq.note ? ` ${esc(iq.note)}` : ""}</p>
  </section>`;
}

// Phase 20: a test whose norm tables are not loaded (e.g. Amthauer's TSI) — raw
// sums and % of the maximum per subtest and composite, no IQ, no booklet disclaimer.
const IQ_RAW_NOTE = "нормы для перевода в IQ не загружены — показаны сырые баллы";
const iqPct = (x) => (x == null ? "—" : `${esc(Math.round(Number(x) * 10) / 10)}%`);
function renderIQRaw(iq) {
  const rows = (iq.sections || [])
    .map(
      (sc, i) => `<tr><td>${i + 1}. ${esc(sc.title || sc.section_id)}</td>
        <td><b>${iqNum(sc.raw)}</b></td><td>${iqNum(sc.raw_max)}</td><td>${iqPct(sc.percent)}</td></tr>`
    )
    .join("");
  const comps = (iq.composites || [])
    .map(
      (c) => `<tr><td>${esc(c.label || c.key)}</td>
        <td><b>${iqNum(c.raw_sum)}</b></td><td>${iqNum(c.raw_max)}</td><td>${iqPct(c.percent)}</td></tr>`
    )
    .join("");
  const notes = (iq.notes || [])
    .filter((f) => f !== "no_norm_tables")
    .map((f) => `<li>${esc(iqNoteLabel(f))}</li>`)
    .join("");
  return `<section class="iq-block" id="iqBlock" data-iq-raw>
    <h2>Сырые баллы</h2>
    <p class="iq-overall" data-iq-raw-note>${esc(IQ_RAW_NOTE)}
      · возраст: ${iq.age == null ? "—" : esc(iq.age)}</p>
    ${notes ? `<ul class="iq-notes">${notes}</ul>` : ""}
    <div class="table-scroll"><table class="iq-sections"><thead>
      <tr><th>Субтест</th><th>Сырой балл</th><th>Макс.</th><th>% от макс.</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <div class="table-scroll"><table class="iq-composites"><thead>
      <tr><th>Шкала</th><th>Сумма сырых</th><th>Макс.</th><th>% от макс.</th></tr></thead>
      <tbody>${comps}</tbody></table></div>
    ${iq.note ? `<p class="muted iq-disclaimer">${esc(iq.note)}</p>` : ""}
  </section>`;
}

// -- drawings (IQ): the student's strokes next to the reference (target) ---------- //
// Every drawing is shown twice, side by side: «Ответ ученика» (the picture + the
// student's ink, the reference can be laid over it) and «Эталон» (the picture + the
// target zones / lines only). A click on either opens the lightbox: both large, the
// overlay toggle, the grader's note / confidence and the ✓ / ✗ override.
let showDrawingTargets = false; // «наложить эталон» in the drawings section (survives the live re-render)
let lightboxItemId = null; // the drawing open in the lightbox
let lightboxOverlay = false; // «наложить эталон» inside the lightbox
let lightboxOpener = null; // focus goes back here when the lightbox closes
const svgNum = (x) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
};

function drawingTargetSVG(dr, w, h) {
  const t = dr.target;
  if (!t) return "";
  const style = 'fill="rgba(4,108,78,.18)" stroke="#046c4e" stroke-width="' + svgNum(w / 200) + '" stroke-dasharray="6 4"';
  if (t.mode === "region") {
    return (t.zones || [])
      .map((z) =>
        z.kind === "polygon"
          ? `<polygon points="${(z.points || []).map((p) => `${svgNum(p[0] * w)},${svgNum(p[1] * h)}`).join(" ")}" ${style}/>`
          : `<rect x="${svgNum(z.x * w)}" y="${svgNum(z.y * h)}" width="${svgNum(z.w * w)}" height="${svgNum(z.h * h)}" ${style}/>`
      )
      .join("");
  }
  const sq = t.square || dr.square;
  if (!sq) return "";
  const X = (u) => svgNum((sq.x + u * sq.w) * w);
  const Y = (v) => svgNum((sq.y + v * sq.h) * h);
  const box = `<rect x="${X(0)}" y="${Y(0)}" width="${svgNum(sq.w * w)}" height="${svgNum(sq.h * h)}" fill="none" stroke="#046c4e" stroke-width="${svgNum(w / 300)}" stroke-dasharray="4 4"/>`;
  return (
    box +
    (t.segments || [])
      .map(
        (sg) =>
          `<line x1="${X(sg.a[0])}" y1="${Y(sg.a[1])}" x2="${X(sg.b[0])}" y2="${Y(sg.b[1])}" stroke="rgba(4,108,78,.55)" stroke-width="${svgNum(w / 60)}" stroke-linecap="round"/>`
      )
      .join("")
  );
}

// The student's strokes (canvas px; one point = a dot).
function drawingInkSVG(dr, w, h) {
  const sw = svgNum(Math.max(w, h) / 150);
  return (dr.strokes || [])
    .map((st) => {
      const pts = st.map((p) => `${svgNum(p[0])},${svgNum(p[1])}`).join(" ");
      return st.length === 1
        ? `<circle cx="${svgNum(st[0][0])}" cy="${svgNum(st[0][1])}" r="${sw}" fill="#c2410c"/>`
        : `<polyline points="${pts}" fill="none" stroke="#c2410c" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
    })
    .join("");
}

// One figure: the picture (<img>, it sets the aspect ratio) + an SVG overlay in the
// runner's canvas pixels (the canvas covered the picture exactly). `ink` = the
// student's strokes, `target` = the reference layer (in a student view it shows only
// inside a `.dr-wrap.show-target`). A blank answer carries no canvas size: the
// overlay then uses a nominal 1000 × 1000 box stretched over the picture.
function drawingSVG(dr, { ink = true, target = true } = {}) {
  const sized = Number(dr.w) > 1 && Number(dr.h) > 1;
  const w = sized ? svgNum(dr.w) : 1000;
  const h = sized ? svgNum(dr.h) : 1000;
  const ratio = sized ? ` style="aspect-ratio: ${esc(w)} / ${esc(h)}"` : "";
  return `<span class="dr-fig"${ratio}><img src="${assetUrl(dr.asset_id)}" alt="" loading="lazy" />` +
    `<svg class="dr-svg" viewBox="0 0 ${esc(w)} ${esc(h)}" preserveAspectRatio="none" role="img" aria-label="${ink ? "Рисунок ученика" : "Эталон"}">` +
    (target ? `<g class="dr-target">${drawingTargetSVG(dr, w, h)}</g>` : "") +
    (ink ? `<g class="dr-ink">${drawingInkSVG(dr, w, h)}</g>` : "") +
    "</svg></span>";
}

function drawingHasTarget(dr) {
  const t = dr.target;
  if (!t) return false;
  return t.mode === "region" ? (t.zones || []).length > 0 : (t.segments || []).length > 0 && !!(t.square || dr.square);
}

// What the green layer means (the teacher compares by eye).
function drawingTargetCaption(dr) {
  const t = dr.target;
  if (!drawingHasTarget(dr)) return "Эталон не задан — оцените вручную.";
  if (t.mode === "region") return "Зелёные зоны — где должен быть рисунок.";
  return "Зелёные линии — как разделить квадрат." +
    (t.allow_transforms === false ? "" : " Засчитывается и повёрнутый / зеркальный вариант.");
}

// A clickable figure (student or reference) that opens the lightbox.
function drawingZoom(r, kind) {
  const dr = r.drawing;
  const student = kind === "student";
  if (!student && !drawingHasTarget(dr)) return '<span class="muted">эталон не задан</span>';
  return `<button type="button" class="dr-zoom" data-dr-open="${esc(r.item_id)}"
      title="Открыть крупно: ответ ученика рядом с эталоном"
      aria-label="${student ? "Открыть крупно: ответ ученика" : "Открыть крупно: эталон"}">${
    student ? drawingSVG(dr) : drawingSVG(dr, { ink: false })
  }</button>`;
}

function drawingStudentView(r, { thumb = false } = {}) {
  return `<div class="dr-wrap dr-student${thumb ? " dr-thumb" : ""}${showDrawingTargets ? " show-target" : ""}">${drawingZoom(r, "student")}</div>`;
}

function drawingRefView(r, { thumb = false } = {}) {
  return `<div class="dr-ref${thumb ? " dr-thumb" : ""}">${drawingZoom(r, "ref")}</div>`;
}

function drawingVerdict(r) {
  return r.manual
    ? `<span class="ok">оценено учителем: ${esc(r.awarded)} / ${esc(r.max_points)}</span>`
    : r.is_correct
      ? '<span class="ok">✓ автоматически: верно</span>'
      : '<span class="bad">✗ автоматически: неверно</span>';
}

function drawingNotes(dr) {
  return (dr.unreadable ? '<p class="bad">Рисунок не читается (повреждённые данные) — оцените вручную.</p>' : "") +
    (dr.strokes && dr.strokes.length ? "" : '<p class="muted">— ничего не нарисовано —</p>');
}

function drawingOverride(r) {
  return `Исправить:
    <button data-grade data-item="${esc(r.item_id)}" data-awarded="${esc(r.max_points)}" title="Засчитать">✓ засчитать</button>
    <button data-grade data-item="${esc(r.item_id)}" data-awarded="0" title="Не засчитывать">✗ не засчитывать</button>
    ${r.manual ? '<span class="ok">вручную</span>' : ""}`;
}

function renderDrawings(responses) {
  const ds = responses.filter((r) => r.item_type === "drawing" && r.drawing);
  if (!ds.length) return "";
  const cards = ds
    .map((r) => {
      const dr = r.drawing;
      return `<div class="dr-card" data-drawing="${esc(r.item_id)}">
        <h3>${esc(r.section_title || "")} — ${esc(r.prompt)} <span class="tag">${esc(r.item_id)}</span></h3>
        <div class="dr-pair">
          <figure class="dr-col-student"><figcaption>Ответ ученика</figcaption>${drawingStudentView(r)}</figure>
          <figure class="dr-col-ref"><figcaption>Эталон</figcaption>${drawingRefView(r)}
            <div class="hist dr-ref-cap">${esc(drawingTargetCaption(dr))}</div></figure>
        </div>
        ${drawingNotes(dr)}
        <div class="row wrap" style="margin-top:6px">${drawingVerdict(r)}
          ${r.needs_review ? '<span class="pill draft">нужна проверка</span>' : ""}</div>
        ${r.note ? `<div class="hist">${esc(r.note)}</div>` : ""}
        <div class="row wrap" style="margin-top:6px">${drawingOverride(r)}</div>
      </div>`;
    })
    .join("");
  return `<h2 style="margin-top:16px">Рисунки — проверить</h2>
    <div class="row wrap" style="margin-bottom:8px">
      <label class="muted"><input type="checkbox" id="drTargetToggle" ${showDrawingTargets ? "checked" : ""}/>
        наложить эталон на ответ ученика</label>
      <span class="hist">Нажмите на рисунок, чтобы открыть его крупно рядом с эталоном.</span>
    </div>${cards}`;
}

function wireDrawingTargets() {
  const box = $("#drTargetToggle");
  if (!box) return;
  box.onchange = () => {
    showDrawingTargets = box.checked;
    document.querySelectorAll("#detailBody .dr-student").forEach((w) => w.classList.toggle("show-target", showDrawingTargets));
  };
}

// -- the lightbox: one drawing, large, student vs reference ---------------------- //
function openLightbox(itemId, opener) {
  lightboxItemId = itemId;
  lightboxOpener = opener || null;
  renderLightbox();
  if (!lightboxItemId) return; // not a drawing of this attempt
  $("#lightbox").classList.remove("hidden");
  document.body.classList.add("lb-open");
  $("#lbClose").focus();
}

function closeLightbox() {
  if (!lightboxItemId) return;
  const itemId = lightboxItemId;
  lightboxItemId = null;
  $("#lightbox").classList.add("hidden");
  $("#lbBody").innerHTML = "";
  document.body.classList.remove("lb-open");
  // Back to the figure that opened it (re-rendered meanwhile? its fresh twin).
  let back = lightboxOpener;
  lightboxOpener = null;
  if (!back || !document.contains(back)) {
    back = $(`#detailBody [data-dr-open="${CSS.escape(String(itemId))}"]`);
  }
  if (back && !$("#detailSection").classList.contains("hidden")) back.focus();
}

function renderLightbox() {
  const r = lastDetail && (lastDetail.responses || []).find((x) => x.item_id === lightboxItemId && x.drawing);
  if (!r) {
    closeLightbox();
    return;
  }
  const dr = r.drawing;
  $("#lbTitle").textContent = `${r.section_title ? `${r.section_title} — ` : ""}${r.prompt || ""}`;
  $("#lbBody").innerHTML = `
    <div class="lb-pair">
      <figure class="lb-fig lb-student"><figcaption>Ответ ученика</figcaption>
        <div class="dr-wrap${lightboxOverlay ? " show-target" : ""}">${drawingSVG(dr)}</div>
        ${drawingNotes(dr)}
      </figure>
      <figure class="lb-fig lb-ref"><figcaption>Эталон</figcaption>
        ${drawingHasTarget(dr) ? `<div class="dr-ref">${drawingSVG(dr, { ink: false })}</div>` : ""}
        <div class="hist dr-ref-cap">${esc(drawingTargetCaption(dr))}</div>
      </figure>
    </div>
    <div class="lb-tools">
      <label><input type="checkbox" id="lbOverlay" ${lightboxOverlay ? "checked" : ""} ${drawingHasTarget(dr) ? "" : "disabled"}/>
        наложить эталон на ответ ученика</label>
      <span class="muted">Баллы: ${esc(r.awarded)} / ${esc(r.max_points)}</span>
    </div>
    <div class="row wrap" style="margin-top:8px">${drawingVerdict(r)}
      ${r.needs_review ? '<span class="pill draft">нужна проверка</span>' : ""}</div>
    ${r.note ? `<div class="hist lb-note">${esc(r.note)}</div>` : ""}
    <div class="row wrap lb-grade" style="margin-top:8px">${drawingOverride(r)}</div>`;
  const overlay = $("#lbOverlay");
  overlay.onchange = () => {
    lightboxOverlay = overlay.checked;
    $("#lbBody .lb-student .dr-wrap").classList.toggle("show-target", lightboxOverlay);
  };
  $("#lbBody").querySelectorAll("[data-grade]").forEach((b) => {
    b.onclick = guard("Не удалось сохранить оценку", () => gradeItem(b.dataset.item, Number(b.dataset.awarded)));
  });
}

async function gradeItem(itemId, awarded) {
  const attemptId = currentAttemptId;
  const d = await api(`/results/${encodeURIComponent(attemptId)}/grades/${encodeURIComponent(itemId)}`, {
    method: "PUT",
    body: { awarded },
  });
  // Re-render in place: the teacher stays where they were on the page (an open
  // lightbox is redrawn from the fresh result). The results page reloads its rows
  // whenever it is opened, so the merged score is never stale there.
  if (currentAttemptId === attemptId) renderDetail(d, { preserve: true });
  toast("Оценка сохранена.", "ok", { timeout: 2000 });
}

function wireGrading() {
  document.querySelectorAll("[data-grade]").forEach((b) => {
    b.onclick = guard("Не удалось сохранить оценку", () => gradeItem(b.dataset.item, Number(b.dataset.awarded)));
  });
  document.querySelectorAll("[data-grade-select]").forEach((sel) => {
    sel.onchange = guard("Не удалось сохранить оценку", async () => {
      if (sel.value === "") return;
      sel.blur(); // let live refresh resume once the mark is saved
      await gradeItem(sel.dataset.item, Number(sel.value));
    });
  });
}

function renderTimeline(timeline) {
  if (!timeline.length) return "";
  const rows = timeline
    .map((e) => {
      // data-* let a rule card find this row (type + trusted time + item).
      return `<tr class="${e.integrity ? "tl-integrity" : ""}" data-type="${esc(e.type)}" data-at="${esc(Date.parse(e.at))}" data-item="${esc(e.item_id == null ? "" : e.item_id)}">
        <td class="hist" style="white-space:nowrap">${esc(fmtTime(e.at))}</td>
        <td>${esc(e.label)}</td>
      </tr>`;
    })
    .join("");
  return `<details data-key="timeline" open style="margin-top:16px">
    <summary><h2 style="display:inline">Хронология действий</h2></summary>
    <table class="timeline"><tbody>${rows}</tbody></table></details>`;
}

function renderDevices(devices, profile) {
  const changed =
    profile && profile.device_changed
      ? `<p class="bad">⚠︎ Устройство сменилось во время теста — замечено разных устройств: ${esc(profile.device_count)}.</p>`
      : "";
  if (!devices.length) return changed || '<p class="muted">Данных об устройстве нет.</p>';
  const rows = devices
    .map(
      (d) => `<tr>
        <td>${esc(fmtDateTime(d.at))}</td>
        <td class="hist">${esc(d.server_ip || "—")}</td>
        <td class="hist">${esc(d.platform || "—")} · ${esc(d.screen || "—")} · ${esc(d.timezone || "—")} · ${esc(d.language || "—")}</td>
        <td class="hist">${esc(d.user_agent || "—")}</td>
      </tr>`
    )
    .join("");
  return `<h2 style="margin-top:16px">Устройство и сеанс</h2>${changed}
    <div class="table-scroll"><table><thead><tr><th>Время</th><th>IP</th><th>Платформа · экран · часовой пояс · язык</th><th>Браузер</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function renderBreakdown(responses) {
  if (!responses.length) return "";
  const rows = responses.map((r) => {
    const mark =
      r.is_correct === true
        ? '<span class="ok">✓</span>'
        : r.partial
        ? `<span class="warn" title="частично верно">◐ ${esc(r.awarded)}/${esc(r.max_points)}</span>`
        : r.is_correct === false
        ? '<span class="bad">✗</span>'
        : '<span class="muted">—</span>';
    const student = r.drawing
      ? drawingStudentView(r, { thumb: true })
      : r.item_type === "open_writing"
        ? (r.writing_text
            ? `<div class="writing">${esc(r.writing_text)}</div>`
            : '<span class="muted">— нет ответа —</span>')
        : r.student_answer
        ? esc(r.student_answer)
        : '<span class="muted">— нет ответа —</span>';
    // A drawing's reference is a picture: the target zones / lines, no student ink.
    const correct = r.drawing
      ? drawingRefView(r, { thumb: true })
      : r.correct_answer
      ? esc(r.correct_answer)
      : '<span class="muted">вручную / ИИ</span>';
    const note = r.note ? `<div class="hist">${esc(r.note)}</div>` : "";
    const hist =
      r.history && r.history.length > 1
        ? `<div class="hist">варианты: ${r.history.map((h) => esc(h.value)).join(" → ")}</div>`
        : "";
    // Typed-text answers (gap_fill) get a teacher ✓/✗ override — auto fuzzy match
    // can miss an acceptable spelling. Writing is graded in its own section.
    // A gap_fill worth more than 1 (Phase 20: 2 / 1 / 0 open answers) gets 0..max.
    const multi = r.item_type === "gap_fill" && Number(r.max_points) > 1;
    const override =
      (r.item_type === "gap_fill" && !multi) || r.item_type === "drawing"
        ? `<div class="hist">исправить:
             <button data-grade data-item="${esc(r.item_id)}" data-awarded="${esc(r.max_points)}" title="Засчитать">✓</button>
             <button data-grade data-item="${esc(r.item_id)}" data-awarded="0" title="Не засчитывать">✗</button>
             ${r.manual ? '<span class="ok">вручную</span>' : ""}</div>`
        : r.item_type === "key_word_transformation" || multi
        ? `<div class="hist">исправить:
             ${[...Array(Math.max(0, Math.floor(Number(r.max_points) || 0)) + 1).keys()]
               .map((v) => `<button data-grade data-item="${esc(r.item_id)}" data-awarded="${esc(v)}" title="Поставить ${esc(v)}">${esc(v)}</button>`)
               .join(" ")}
             ${r.manual ? '<span class="ok">вручную</span>' : ""}</div>`
        : "";
    return `<tr>
      <td>${mark}</td>
      <td><span class="tag">${esc(r.item_id)}</span>${esc(r.prompt)}</td>
      <td>${student}${hist}${note}</td>
      <td class="ok">${correct}</td>
      <td>${esc(r.awarded)}/${esc(r.max_points)}${r.needs_review ? ' <span class="pill draft">проверка</span>' : ""}${override}</td>
    </tr>`;
  });
  return `<details data-key="breakdown" open style="margin-top:16px">
    <summary><h2 style="display:inline">Ответы по вопросам</h2></summary>
    <div class="table-scroll"><table class="breakdown"><thead>
      <tr><th></th><th>Вопрос</th><th>Ответ ученика</th><th>Правильно</th><th>Баллы</th></tr>
    </thead><tbody>${rows.join("")}</tbody></table></div></details>`;
}

// -- roster actions -------------------------------------------------------------- //
async function addStudent() {
  const name = $("#studentName").value.trim();
  if (!currentTest) return;
  if (!name) {
    toast("Введите имя ученика.", "error", { timeout: 3000 });
    return;
  }
  const birth = isIQTest() ? $("#studentBirth").value || null : null;
  await api(`/tests/${encodeURIComponent(currentTest.id)}/roster`, {
    method: "POST",
    body: { display_name: name, papers: defaultPapers, ...(birth ? { birth_date: birth } : {}) },
  });
  $("#studentName").value = "";
  $("#studentBirth").value = "";
  toast(`Добавлен(а): ${name}${defaultPapers ? ` (только ${papersText(defaultPapers)})` : ""}.`, "ok");
  await loadRoster();
}

async function addStudentsBulk() {
  if (!currentTest) return;
  // IQ tests: "Имя; ГГГГ-ММ-ДД" (or a tab before the date) sets the birth date too.
  const birthDates = {};
  const names = $("#bulkNames")
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((line) => {
      const m = isIQTest() ? line.match(/^(.*?)\s*[;\t]\s*(\d{4}-\d{2}-\d{2})$/) : null;
      if (!m || !m[1].trim()) return line;
      birthDates[m[1].trim()] = m[2];
      return m[1].trim();
    });
  if (!names.length) {
    toast("Впишите имена — по одному в строке.", "error", { timeout: 3000 });
    return;
  }
  const btn = $("#bulkAddBtn");
  btn.disabled = true;
  try {
    const r = await api(`/tests/${encodeURIComponent(currentTest.id)}/roster/bulk`, {
      method: "POST",
      body: {
        names,
        papers: defaultPapers,
        ...(Object.keys(birthDates).length ? { birth_dates: birthDates } : {}),
      },
    });
    let msg = `Добавлено учеников: ${r.added.length}${defaultPapers ? ` (только ${papersText(defaultPapers)})` : ""}.`;
    if (r.skipped.length) msg += `\nПропущены (уже в списке или повтор): ${r.skipped.join(", ")}.`;
    toast(msg, r.added.length ? "ok" : "info", { timeout: r.skipped.length ? 8000 : 4000 });
    $("#bulkNames").value = "";
    $("#bulkBox").classList.add("hidden");
    await loadRoster();
  } finally {
    btn.disabled = false;
  }
}

async function reopenAttempt(r) {
  const past = r.deadline && new Date(r.deadline) <= new Date();
  const answer = prompt(
    `Переоткрыть работу «${r.display_name}»? Ответы сохранятся, ученик сможет войти снова.\n\n` +
      (past
        ? "Срок уже истёк — без продления работа сразу закроется снова.\n"
        : r.deadline ? `Текущий срок: ${fmtTime(r.deadline)}.\n` : "") +
      "Сколько минут дать ученику? (0 — без продления, срок не меняется)",
    past ? "10" : "0"
  );
  if (answer === null) return; // cancelled
  const minutes = Number(answer.trim() || "0");
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
    toast("Укажите целое число минут от 0 до 1440.", "error");
    return;
  }
  if (minutes === 0 && past && !confirm("Срок истёк, а продление не задано — работа сразу закроется снова. Всё равно переоткрыть?")) {
    return;
  }
  await api(`/roster/${encodeURIComponent(r.roster_entry_id)}/reopen`, {
    method: "POST",
    body: minutes > 0 ? { extend_minutes: minutes } : undefined,
  });
  toast(
    minutes > 0
      ? `Работа «${r.display_name}» переоткрыта, добавлено ${minutes} мин.`
      : `Работа «${r.display_name}» переоткрыта.`,
    "ok"
  );
  await loadRoster();
}

async function resetAttempt(r) {
  if (!confirm(`Сбросить работу «${r.display_name}»? Ответы и запись действий будут удалены, ученик напишет тест заново.`)) {
    return;
  }
  await api(`/roster/${encodeURIComponent(r.roster_entry_id)}/reset`, { method: "POST" });
  toast(`Работа «${r.display_name}» сброшена.`, "ok");
  await loadRoster();
}

// A new PIN only matters for FUTURE starts: a student already inside the test
// keeps going (their session token stays valid). It also lifts a wrong-PIN lock.
async function regeneratePin(r) {
  if (
    !confirm(
      `Сгенерировать новый PIN для «${r.display_name}»?\n\n` +
        "Старый PIN перестанет подходить для входа. Если ученик уже пишет тест, " +
        "он продолжит без перерыва. Не забудьте дать ученику новую карточку."
    )
  ) {
    return;
  }
  const res = await api(`/roster/${encodeURIComponent(r.roster_entry_id)}/pin`, { method: "POST" });
  toast(`Новый PIN для «${r.display_name}»: ${res.pin}`, "ok", { timeout: 10000 });
  await loadRoster();
}

// Printable cut-out PIN cards (A4): name + test + link + PIN per student.
function openPinCards() {
  if (!currentTest) return;
  const w = window.open(`teacher-pins.html?test=${encodeURIComponent(currentTest.id)}`, "_blank");
  if (!w) toast("Браузер заблокировал новое окно — разрешите всплывающие окна для этого сайта.", "error");
}

async function removeStudent(r) {
  if (!confirm(`Удалить «${r.display_name}» из списка? Его работа (если есть) тоже будет удалена.`)) {
    return;
  }
  await api(`/roster/${encodeURIComponent(r.roster_entry_id)}`, { method: "DELETE" });
  toast(`«${r.display_name}» удалён(а) из списка.`, "ok");
  await loadRoster();
}

// -- live monitoring: polls ONLY what the current page shows --------------------- //
// «Наблюдать вживую» is one switch per open test; it polls the roster on «Ученики»,
// the results on «Результаты» and the open work on the attempt page, and nothing
// on the other pages (the timer is stopped there, and on a test switch / sign-out).
let liveTimer = null;
let liveWanted = false;
let pollInFlight = false;

async function liveTick() {
  if (pollInFlight || !token || !currentTest) return; // never overlap a slow poll
  pollInFlight = true;
  try {
    const page = currentRoute.page;
    if (page === "students") await loadRoster();
    else if (page === "results") await loadResults();
    else if (page === "attempt") await refreshDetail();
  } catch (e) {
    showError(e, "Обновление вживую");
  } finally {
    pollInFlight = false;
  }
}

// Start / stop the timer to match the switch AND the page.
function syncLive() {
  const pollable = !!token && !!currentTest && LIVE_PAGES.has(currentRoute.page);
  if (liveWanted && pollable) {
    if (!liveTimer) liveTimer = setInterval(liveTick, LIVE_INTERVAL_MS);
  } else if (liveTimer) {
    clearInterval(liveTimer);
    liveTimer = null;
  }
  const box = $("#liveToggle");
  if (box) box.checked = liveWanted;
  const holder = $("#liveBox");
  if (holder) holder.classList.toggle("hidden", !pollable);
}

function startLive() {
  liveWanted = true;
  syncLive();
}

function stopLive() {
  liveWanted = false;
  syncLive();
}

function toggleLive() {
  if ($("#liveToggle").checked) startLive();
  else stopLive();
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// -- wire up ----------------------------------------------------------------- //
$("#loginBtn").onclick = signIn;
$("#password").addEventListener("keydown", (e) => e.key === "Enter" && signIn());
$("#logoutBtn").onclick = () => signOut("");
$("#refreshBtn").onclick = guard("Не удалось обновить", async () => {
  await refresh();
  toast("Обновлено.", "ok", { timeout: 1500 });
});
$("#addStudentBtn").onclick = guard("Не удалось добавить ученика", addStudent);
$("#studentName").addEventListener("keydown", (e) => {
  if (e.key === "Enter") guard("Не удалось добавить ученика", addStudent)();
});
$("#bulkToggleBtn").onclick = () => {
  $("#bulkBox").classList.toggle("hidden");
  if (!$("#bulkBox").classList.contains("hidden")) $("#bulkNames").focus();
};
$("#bulkAddBtn").onclick = guard("Не удалось добавить учеников", addStudentsBulk);
$("#papersApplyAllBtn").onclick = guard("Не удалось изменить части", applyPapersToClass);
// Bank toolbar: every choice is remembered for this viewer (localStorage).
$("#bankSearch").addEventListener("input", () => {
  bankPrefs.q = $("#bankSearch").value;
  saveBankPrefs();
  renderBank();
});
for (const [sel, key] of [["#bankLevel", "level"], ["#bankYear", "year"], ["#bankSort", "sort"]]) {
  $(sel).addEventListener("change", () => {
    bankPrefs[key] = $(sel).value;
    saveBankPrefs();
    renderBank();
  });
}
$("#importToggleBtn").onclick = () => $("#importBox").classList.toggle("hidden");
$("#importBtn").onclick = guard("Не удалось импортировать тест", importTest);
$("#copyLinkBtn").onclick = guard("Не удалось скопировать ссылку", () => currentTest && copyStudentLink(currentTest));
$("#pinCardsBtn").onclick = openPinCards;
$("#clearPinLocksBtn").onclick = guard("Не удалось снять блокировки", clearPinLocks);
$("#liveToggle").addEventListener("change", toggleLive);
$("#finalizeMissingBtn").onclick = guard("Не удалось дооценить", finalizeMissing);
$("#windowSaveBtn").onclick = guard("Не удалось сохранить окно экзамена", saveWindow);
$("#windowClearBtn").onclick = guard("Не удалось снять окно экзамена", clearWindow);
$("#windowOpenNowBtn").onclick = guard("Не удалось открыть тест", openWindowNow);
$("#windowCloseNowBtn").onclick = guard("Не удалось закрыть тест", closeWindowNow);
$("#csvBtn").onclick = guard("Не удалось скачать CSV", downloadCsv);
$("#resultsSearch").addEventListener("input", renderResults);
document.querySelectorAll("#resultsTable th.sortable").forEach((th) => {
  th.onclick = () => onSortClick(th.dataset.sort);
});
// Drawings: a click on a figure (the drawings section or the breakdown) opens the
// lightbox; Esc / a click outside the panel / × close it.
$("#detailBody").addEventListener("click", (e) => {
  const fig = e.target.closest("[data-dr-open]");
  if (fig) openLightbox(fig.getAttribute("data-dr-open"), fig);
});
$("#lbClose").onclick = () => closeLightbox();
$("#lightbox").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeLightbox();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && lightboxItemId) {
    e.preventDefault();
    closeLightbox();
  }
});

if (token) showApp();
