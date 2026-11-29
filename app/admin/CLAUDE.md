# CLAUDE.md — admin (teacher) engine

## Responsibility
The **teacher-facing composition root** and dashboard backend. It is the one engine
allowed to hold grading *and* integrity/analysis at once, because the dashboard
shows them side by side. It owns:

- **bank management** — list / get / delete authored tests (delete guarded, below);
  `stats` (roster / attempts / active attempts) for the confirm dialogs.
- **content editor (no code)** — thin wrappers over `ContentService`'s editing API:
  update meta / section / item, add / remove / reorder, `duplicate_test`
  ("Создать черновик-копию"), JSON export / import, asset upload, and `preview_test`
  (the delivery projection, keyless). `_content()` maps `ContentEditError` to
  `AdminValidationError` / `AdminError` / `AdminStateError` (same Russian text) and logs
  `admin <action> target=… ok|refused`.
- **review queue** — list ingested `draft` tests and **approve** them. This is the
  single `draft -> published` human-approval gate (golden rule #5); approval is the
  ONLY way content goes live. Phase 9 ingestion only ever produces drafts.
  `unpublish` reverts it (guarded, below).
- **roster** — add students (one, or many via `add_students_bulk`); live roster
  status (assigned / in-progress / submitted / expired + the attempt deadline + the
  student's classroom **PIN**); reset / reopen (optionally with extra time) / remove;
  `regenerate_pin` («Сгенерировать новый PIN»).
- **results** — per-attempt score + advisory verdict + raw replay; per-test list
  ranked most-suspicious-first; CSV export; the printable student report. The
  verdict + integrity profile are READ from the frozen `AttemptReport` (computed
  once at finalize by `app/results`), never recomputed by an LLM here.
- **auth** — a single shared teacher password mints a short-lived HMAC-signed bearer
  token; every admin route requires it. Login is rate-limited (per IP + globally);
  the dev-default password/secret are refused fail-closed (below).

## Inputs / Outputs
- **In:** an authenticated teacher (bearer token); `test_id` / `attempt_id` /
  roster names. Reads the item bank, roster, attempts, and the append-only event
  stream through the existing repositories/services (plus a few batched read
  queries written with SQLAlchemy in `service.py` over `app.persistence.models` —
  read-only use; `app/persistence` itself is not edited from here).
- **Out:** `Test` / `RosterEntry` contracts, and the admin view DTOs in `models.py`
  (`ReviewDraft`, `RosterStatus`, `AttemptOverview`, `AttemptResult`, `TestStats`,
  `BulkAddResult`, `StudentReport`); CSV text for the export. The verdict is always
  presented next to the deterministic profile and the raw events (rule #6).
  `AttemptOverview` carries the stored `suspicion_score` / `confidence` /
  `ai_assist_max` (highest per-writing-item likelihood) / `verdict_model_id` — all
  None without a stored verdict; `AttemptResult.verdict_source` is `"stored"` or
  `"live_fallback"`.

## Must NOT
- **Let a cheating signal change a score (golden rule #2).** Grading and
  integrity/analysis are computed on independent paths and only *bundled*;
  "rank suspicious-first" reorders rows, it never edits a score.
- **Auto-publish (golden rule #5).** `approve` only flips an existing `draft`; it
  never invents content and refuses anything not currently a draft.
- **Send an answer key to a student.** This is a teacher surface; it serves
  authoring `Test`s for review, never to the runner.
- **Put integrity data on the student/parent report.** `StudentReport` carries
  scores, the stored per-skill feedback and writing marks only — no suspicion,
  verdict, events or devices; it is built without calling analysis or grading.
- **Grade or call an LLM on a read.** The results table, CSV and student report
  read the frozen `AttemptReport` + manual marks (the results table keeps its
  LLM-free deterministic fallback for an un-finalized attempt; the CSV leaves those
  cells empty). Only `regrade` / `finalize_missing` run the LLM — the writing
  grader, the feedback analyst AND the integrity analyst. `AdminService.__init__`
  raises if its read-path `AnalysisService` carries an analyst, and
  `build_admin_service` always builds it with `llm=None` (the `analysis_llm`
  argument goes to the regrade `ResultsService` only).
- **Publish from the editor.** Imports and copies are drafts in the review queue;
  editing never changes `status`; `approve` stays the one publish path.
- **Send a key through the preview.** `preview_test` returns `ClientTest` (built by
  `app.delivery.projection.project_test` over the default one-pool-per-section bank,
  `PREVIEW_SEED` option shuffle) — structurally keyless. The editor page itself does
  hold the authoring test (keys included): it is a teacher surface.
- **Add a persisted table / migration.** The view models are read-side DTOs (like
  `app/ingestion/models.py`), not contracts — no schema change (rule #4).

## Key invariants
- **Approval is the publish gate.** `approve(test_id)` → `ContentService.publish` →
  `draft -> published`, logged loudly. The only state transition to `published`.
- **Destructive actions are guarded server-side.** `delete_test` → 409 while the
  test has any attempt unless `force=True` (then attempts + roster are wiped
  explicitly, not via FK cascade); `unpublish` → 409 while an attempt is
  `in_progress` unless `force=True`. The dashboard reads `stats` first and tells
  the teacher how many attempts would be wiped before sending `force`.
- **Reopen keeps the deadline unless the teacher grants time.** Plain reopen keeps
  the original deadline (past it, the attempt re-expires at once).
  `reopen_attempt(..., extend_minutes=N)` sets `deadline = max(old, now + N)` for
  that one attempt, written through `AttemptRepository.update_attempt`, logged at
  INFO ("TEACHER EXTENDED"). This is a deliberate teacher override — golden rule #3
  forbids the student timer *pausing* (e.g. on a hidden tab), not a teacher
  granting extra time. It is the ONE caller allowed to pass a changed deadline to
  `update_attempt` (delivery always passes it back untouched).
- **The teacher's extension wins over the exam window.** Delivery caps the deadline
  at `ExamWindow.hard_close` only when it fixes it at start
  (`min(started_at + duration, hard_close)`); `reopen_attempt` does NOT re-apply
  that cap, so the result is exactly `max(old, now + N)` even past `hard_close`.
  Intended: the extension is an explicit, logged, per-student teacher action (the
  API bounds N to 1..1440 min), and delivery never re-reads the window for an
  existing attempt (it enforces the stored deadline only). Scheduled windows are live
  now (below); keep this precedence (or change it here, in the test and in the UI text
  together).
- **Only a finished attempt can be reopened.** `reopen_attempt` → 409
  (`AdminStateError`, WARNING log) unless the attempt is `submitted` / `expired`,
  or still `in_progress` in the DB but already past its deadline (lazy expiry not
  run yet — the roster shows it as "истёк"). An attempt being written inside its
  time is never logged as a reopen nor silently extended.
- **A reopened graded attempt is not shown with its stale grade.** While the
  attempt is `in_progress` and a report exists, `report_status` is `"reopened"`
  ("переоткрыт — ждёт сдачи"); the resubmit re-runs finalize (the report is older
  than the new finish). The results list likewise shows "—" (tooltip "от прошлой
  сдачи") in the suspicion / confidence columns instead of the previous submit's
  chip and "✍ AI?" marker; the API still carries the stored numbers (the detail
  shows them, labelled stale) and the server's suspicious-first order still uses
  them.
- **Polled views are batched.** `results_for_test` / `roster_status` load
  attempts, reports, manual marks and event counts in one query each per test
  (never per student); the suspicion columns come from those same batched reports.
- **The verdict is read, not computed.** List / CSV: `report.verdict` or nothing
  ("—" in the table, an empty CSV cell) — never a per-row analysis. "Suspicious
  first" sorts by the STORED `suspicion_score` (rows without one last, ties in
  roster order). Detail (`_integrity_view`): the stored verdict + stored profile
  verbatim; a crash-path report without a profile gets one re-extracted by
  `IntegrityService` (no LLM); with no stored verdict at all (still writing,
  finalize pending, a pre-`e5f6a7b8c9d0` report) the deterministic formula is
  computed for display through the LLM-free `AnalysisService`
  (`verdict_source="live_fallback"`, nothing persisted). Both recompute paths pass
  the submitted texts + the test's open_writing ids, so `WritingFeatures` appear.
  A re-opened attempt keeps showing its stored verdict (labelled "от прошлой
  сдачи") until the re-submit re-finalizes it.
- **The timeline speaks Russian for writing telemetry too.** `field_focus` /
  `field_blur` / `input_burst` / `paste_attempt` / `fullscreen_exit` each get a
  sentence (`_writing_event_label`); `writing_stats` flushes and short keyboard
  bursts of one field are folded into ONE "набор текста" line per focus session
  (`_TypingFold`). Capture only: integrity's thresholds are reused solely to pick
  what to highlight (⚠︎), and the raw `events` stay complete next to it (rule #6).
- **Manual marks need no grading pass.** `set_manual_grade` takes `max_points` from
  the stored report, else from the item definition (`app.grading.item_max_points`:
  the item's `points`, else objective 1, writing/colour 5 — the grader's own
  numbers; the dashboard's mark picker is 0..`max_points`). Exception: every task of a
  B1 Writing Part 2 "choose one" group is markable out of ITS OWN group's maximum — the
  counted sibling's `max_points`, else the item's `item_max_points` (`_choose_one_max`
  over `GradingService.choose_one_groups`; never another part's writing task, so Part 1
  worth 10 + a Part 2 group worth 5 → the uncounted Part 2 task is out of 5, the same
  number `_override_choose_one` enforces); marking the uncounted task makes it the
  counted one (`GradingService.apply_override`). The dashboard finds the counted sibling
  by `ItemResponse.section_id` (titles may repeat). A review row of an ungraded item
  (the blank choose-one task) shows `item_max_points(item)`.
- **Listening notes in the timeline.** An `audio_play` event with `payload.note`
  (`play_refused` / `load_error` / `skipped`, sent by the runner when a recording stops
  or cannot be played) is rendered as a ⚠︎ Russian sentence (`_AUDIO_NOTE_RU`) — a
  technical note, never a cheating signal.
- **Auth is enforced.** No admin route resolves without a valid, unexpired token;
  signature check is constant-time and the secret never leaves the server.
- **The dev-default password/secret are refused fail-closed.** While
  `TEACHER_PASSWORD` or `ADMIN_TOKEN_SECRET` is still the dev default, login AND
  every token are refused (503, ERROR log) — the default secret is public, so a
  token signed with it proves nothing. The single exception needs BOTH:
  1. `ENVIRONMENT` is *explicitly* "dev"/"test" (process env or `.env`).
     `Settings.environment` defaults to "production", so a deployment that never
     configured anything (`make run` behind ngrok with no `.env`) is refused instead
     of inheriting dev leniency. `.env.example` ships `ENVIRONMENT=dev`.
  2. the request is local (`auth.is_local_request`): the peer is a loopback IP AND
     it carries no proxy/tunnel forwarding header (`X-Forwarded-For`, `Forwarded`,
     `X-Real-IP`, `Via`, …). So `make run` + a browser on the same machine logs in
     with `change-me`; another device, or the far end of a tunnel, gets a 503 that
     says to set the two variables.
  Why both: the loopback check alone is defeated by anything on this host that
  relays without a header (a raw TCP tunnel, a bare reverse proxy — every client
  then *is* 127.0.0.1); the environment check alone would leave an explicit dev
  server wide open once it is tunnelled. Rule of thumb: the defaults are for the
  developer's own browser only — set both variables before sharing the dashboard.
- **Login is rate-limited per IP and globally** (`LoginRateLimiter`, sliding
  window `login_window_seconds`, default 300 s → 429 + Retry-After, WARNING log).
  `login_max_failures` (default 10) wrong passwords lock one client IP; a good login
  clears that IP. `login_global_max_failures` (default 30, 0 = off) caps wrong
  passwords from ALL clients together and is the real brute-force bound (rotating
  IPs buy nothing: ≤ 30 guesses / 5 min in total). While the global cap is hit even
  the right password is refused — accepting it would defeat the bound — so a
  distributed guesser can keep NEW logins locked; a teacher already signed in is
  unaffected (8 h token), and the cap can be raised via the env. The lockout check,
  the password compare and the failure count are ONE atomic step
  (`LoginRateLimiter.attempt`, under a lock); keys with no failure left in the
  window are dropped on every call. In-memory (single uvicorn worker), like the
  finalize locks.
- **Client IP = `request.client.host` — know your proxy.** uvicorn rewrites it from
  `X-Forwarded-For` only when the header comes from a trusted proxy
  (`--proxy-headers`, on by default; `--forwarded-allow-ips`, default `127.0.0.1`,
  which covers a local ngrok/cloudflared agent). Behind a proxy on another host, or
  one that sends no such header, EVERY client shares the proxy's address as one
  rate-limit key: ten wrong guesses by anyone then lock the teacher's login for the
  window. Run uvicorn with `--proxy-headers --forwarded-allow-ips=<proxy ip>` there
  (never `*` on a directly reachable port — the header is then attacker-controlled).
  The per-IP limit is deliberately lenient and the global cap carries the
  brute-force protection for exactly this reason.
- **PINs are teacher data (Phase 14).** `RosterStatus.pin` / the `RosterEntry` returned
  by add / bulk add carry the student's 4-char PIN (stored plaintext on purpose — see
  app/delivery/CLAUDE.md). `POST /admin/roster/{id}/pin` → `regenerate_pin`: a new PIN
  unique in the test, logged at INFO WITHOUT the PIN; only FUTURE starts need it (an
  open exam tab keeps its session token — reset the attempt to stop it); the API then
  COMMITS and only afterwards calls `get_pin_limiter().reset_entry`
  (`app.delivery.access`) so a locked-out student can start right away — never an
  unlocked entry with the old PIN still valid, nothing lifted if the commit fails. A
  reset keeps the PIN (retake with the same card). PINs never go into the results CSV
  or the student report. Dashboard: a «PIN» column (`code.pin`), «Сгенерировать новый
  PIN» per row (confirm explains "future starts only"; toast shows the new PIN) and
  «Печать PIN-карточек» → `apps/web/teacher-pins.html?test=<id>` (A4, 10 cut-out cards per
  sheet: test title, name, PIN, the share link, one-line how-to — plus Ukrainian /
  Russian for YLE tests; reads `/admin/tests/{id}` + `/admin/tests/{id}/roster` with the
  teacher token like `teacher-report.html`; every value through `esc()`).
- **Wrong-PIN monitor + «Снять блокировки» (Phase 14).** `GET
  /admin/tests/{id}/pin-activity` → `PinActivityResponse` (window minutes, threshold,
  wrong PINs in the window, `alert`, throttled IPs, and per student with wrong PINs or
  a lock: name, count, `locked_seconds` — never a PIN; locked first). `POST
  /admin/tests/{id}/pin-locks/clear` → `clear_test` on the delivery limiter: every
  student lock of the test + the throttle of every IP that failed on it (PINs
  unchanged), INFO `admin clear_pin_locks`. Both 404 for an unknown test. Dashboard:
  `loadRoster` also fetches the activity (a failure there never hides the roster) and
  `#pinAlert` shows «Много неверных PIN для этого теста за последние N мин…»,
  «Заблокированы: …», a throttled-address line and the counts per student; the
  «Снять блокировки» button (`#clearPinLocksBtn`) toasts the counts and reloads.
- **B2 / C1 / C2 results (FIVE_SKILL_LEVELS).** Marks are summed per SCORE skill
  (`Section.score_skill`: Reading and Use of English Parts 2–4 report
  `use_of_english`). The detail adds `skill_totals` (merged grade incl. teacher marks),
  `skills_average_percent` (mean of the per-skill percentages — Cambridge averages five
  skills; Speaking is not run here, the dashboard says so) and `cambridge_scale`
  («оценка по шкале Cambridge (примерно)», `cambridge_scale.py`: the conversion guide's
  four anchor points per skill, linear between them, full mark → 190 / 210 / 230, below
  the lowest anchor "ниже 122 / 142 / 162", proportional for shortened tests; overall
  = mean of the reported skills). The CSV of such a test gets `use_of_english_score /
  _max` after reading and a trailing `skills_avg_percent`; other levels keep the
  historical columns. The student report lists Use of English and the average. The
  review row of a key word transformation carries `partial` (1/2 → "◐ 1/2") and
  `note` (the grader's per-half verdict), the key renders as "a | b  ИЛИ  c | d", and
  the dashboard offers 0 / 1 / 2 override buttons.
- **Papers (partial assignments).** `test_papers` (`GET /admin/tests/{id}/papers`:
  paper, label, effective minutes, official minutes, counts, `explicit`),
  `set_paper_minutes` (`PUT …/paper-minutes`, timing meta, any test), add / bulk add
  with `papers`, `set_student_papers` (`PUT /admin/roster/{id}/papers`) and
  `set_class_papers` (`PUT /admin/tests/{id}/roster/papers`, skips started students →
  `skipped_started`). Unknown paper code → FastAPI 422; a paper the test lacks / an
  empty list → `AdminUnprocessableError` 422 (Russian); a change after the start →
  409 `STARTED_PAPERS_MESSAGE` (reset unlocks it). `RosterStatus.papers / papers_label /
  minutes` (the attempt's snapshot once started). Results over the SERVED test only
  (`served_test(test, attempt.papers)`): review rows, `_item_max_points`, student report
  writing; `AttemptOverview` / `AttemptResult.papers_label` = «Частично: Listening»;
  the detail timeline gets a leading metadata entry `type="papers"` ("Выданы только
  части: Listening (35 мин)", not an integrity flag); the CSV gets a LAST column
  `parts` ("все части" / «Частично: …») so historical positions stay. Dashboard: «Части
  теста» panel (default for new students + «Применить ко всему классу»), a «Части»
  roster column with an inline editor (🔒 + reason once started), a chip in the results,
  a notice in the detail; PIN cards print «Только: Listening (N мин)»; the print report
  shows the label; the editor has «Время по частям» with a live «сумма = N мин» check.
- **CSV cells cannot be formulas.** Every free-text cell of `results_csv`
  (`display_name` is typed by people) goes through `_csv_text`: a value starting
  with `=`, `+`, `-`, `@` (or their full-width forms), tab, CR or LF is prefixed
  with `'`, so Excel / LibreOffice / Sheets show it as text.
- **Every server value is escaped in the dashboard.** `teacher.js` /
  `teacher-report.html` build HTML strings, so each interpolated value — names,
  writing text, prompts, LLM summary / rationale / signals / model id, IP,
  user-agent, even numbers — passes through `esc()` (text and quoted attributes
  alike); asset ids are `encodeURIComponent`-ed into `/assets/…` (`assetUrl`);
  dialogs / toasts use `textContent`. New renderers must do the same.
- **Teacher-facing messages are Russian.** `AdminError` messages become the API's
  `detail` and are shown verbatim in the dashboard toast; log lines stay English.
- **Editor HTTP surface** (`apps/api/admin.py`, all teacher-only): `PATCH
  /admin/tests/{id}` (title/level/duration), `PATCH …/sections/{sid}`, `POST
  …/sections` (+ `position`), `DELETE …/sections/{sid}`, `POST …/sections/reorder`,
  `POST …/sections/{sid}/items` (+ `position`), `POST …/sections/{sid}/items/reorder`,
  `PUT …/items/{item_id}` (the whole authoring item), `DELETE …/items/{item_id}`,
  `POST …/duplicate`, `GET …/export.json` (attachment, WITH the key), `GET …/preview`
  (`ClientTest`), `POST /admin/tests/import` (multipart `test` + repeated `assets`,
  `?replace=&new_id=`), `POST /admin/assets` (multipart `file`). Edit bodies are plain
  JSON objects validated by the content engine (400 Russian, not FastAPI's 422);
  `?force=true` is the explicit "typo fix on a locked test" (published or with
  attempts). Upload caps are module-level (tests shrink them): per file
  `ASSET_MAX_BYTES` (50 MB, 400) / `IMPORT_JSON_MAX_BYTES` (5 MB, 400); per REQUEST
  `ASSET_REQUEST_MAX_BYTES` (55 MB) / `IMPORT_REQUEST_MAX_BYTES` (200 MB), enforced by
  `UploadLimitMiddleware` (registered in `apps/api/main.py`) BEFORE the body is
  buffered: a declared Content-Length over the cap → 413 (Russian JSON `detail`)
  without reading; otherwise the streamed bytes are counted and the 413 replaces
  whatever the app would answer (chunked / lying Content-Length). The two upload routes
  parse their multipart form themselves in a dependency that runs AFTER
  `require_teacher` (an anonymous body is never spooled), with Starlette `max_files`
  (`IMPORT_MAX_FILES` = 200 assets + the JSON → Russian 400; one file for `/admin/assets`)
  and `max_fields`; the spooled parts are passed to the service as file objects and
  streamed to storage. `ImportResult.unpublished` = a `replace` turned a published test
  back into a draft. Needs `python-multipart`.
- **Editor UI** (`apps/web/editor.js`, loaded after `teacher.js` and reusing its
  `api` / `guard` / `esc` / `assetUrl` / `renderStimulusReview`): «Редактировать» in the
  bank opens collapsible sections with per-type item forms (single_choice options +
  correct radio, gap_fill accepted / variants / «Неверные формы» (`rejected`, never
  accepted, authoring-only) as comma-or-line lists, matching letter
  from the section pool, open_writing prompt / bullets / word_min / rubric / grade
  mode, colour task), stimulus forms (text, matching pool "буква: текст" lines, audio /
  images with «Загрузить файл…» → `POST /admin/assets`), Save per item with the Russian
  error inline + toast, section / item add / delete / arrows (item arrows only where
  `can_reorder_items`). A locked test (published, or with attempts — `editorLocked()`
  mirrors `editor.is_locked`) shows a banner: «Создать черновик-копию», «Снять с
  публикации» (only when published AND no attempts — with attempts it would not unlock
  anything), and the «исправить только опечатки» checkbox (confirm explains option /
  A–H texts and the key stay locked → saves send `?force=true`). An import whose result
  has `unpublished` shows "тест снят с публикации и ждёт одобрения". «Предпросмотр как ученик» renders `GET …/preview`. The bank has
  «Экспорт JSON» and an «Импорт теста (JSON)…» box (`api(…, { form })` sends
  multipart). Every interpolated value goes through `esc()` / `assetUrl()`.
- **Exam window (schedule meta).** `set_window` / `open_window_now(N)` (opens now,
  closes now + N, grace kept) / `close_window_now` (closes now, grace 0, a future
  `opens_at` dropped) → `ContentService.set_schedule` (three columns only — allowed on a
  published test with attempts, no `force`). HTTP: `PUT /admin/tests/{id}/window`
  (`opens_at` / `closes_at` ISO with a zone, `late_start_grace_minutes` 0..1440; naive or
  reversed → Russian 400), `POST …/window/open-now` (`minutes` 1..1440), `POST
  …/window/close-now`, `GET /admin/server-time`. Dashboard: «Окно экзамена» panel on the
  «Ученики» page (datetime-local pickers in the teacher's local time ↔ UTC ISO; refilled
  only when the stored window changes, so polling never wipes typing), a window chip under
  the bank title ONLY when a window is set (`windowLabel`, on the SERVER clock; tooltip
  explains it; no chip = unrestricted), «Время сервера» in the header
  with a skew warning ≥ 1 min, the window on the PIN cards. Tests:
  `tests/test_exam_window.py`, `tests/test_window_runner_e2e.py`.
- **Log every admin action** at INFO (auditability): approve, unpublish, delete,
  add_student(s), reopen (+ extension), reset, remove, manual marks, results reads,
  CSV export, student report. Refusals log at WARNING.

## IQ report, birth date, drawings (Phase 17.4 / 17.6 backend)
- **IQ report = recomputed on every read, never persisted.** `AttemptResult.iq` and
  `StudentReport.iq` (`IQReport`, None for a test without `norm_scoring`) come from
  `GradingService.iq_report(merged grade)` — the frozen report's grade WITH the
  teacher's `ManualGrade` overlay — and the roster entry's `birth_date` at the
  attempt start. Pure and cheap (no LLM, no integrity input — rule #2), so a drawing
  override (`PUT /admin/results/{id}/grades/{item}`, the existing path; the response
  is the refreshed `AttemptResult`) or a later birth-date change shows at once; no
  stale copy, no migration. A failure logs WARNING and leaves `iq` None (the page
  still renders).
- **CSV** (`results.csv`, IQ tests only, appended AFTER `parts` so every historical
  column keeps its position): `iq_s<n>_raw`, `iq_s<n>_scaled` per subtest (test
  order), `iq_<key>_sum`, `iq_<key>_score` per composite (score as printed: "130+"),
  `iq_overall` (display), `iq_bracket`, `iq_notes` (space-separated norm-scoring notes), `iq_age`. Built
  with the pure `app.grading.build_iq_report` from the already-loaded rows (no
  per-row DB reads); empty cells while there is no report (still grading / reopened),
  like the score cells. A non-IQ CSV is byte-for-byte unchanged. Phase 20: when the
  norms have a `basis="raw"` composite, each subtest also gets `iq_s<n>_pct` and each
  raw composite `iq_<key>_raw`, `iq_<key>_pct`, `iq_<key>_score` (instead of `_sum` /
  `_score`); a report with `norms_loaded=False` renders as a raw block on the
  dashboard and the print report (raw / max / %, "нормы для перевода в IQ не
  загружены"). gap_fill rows show the `partial` list in `correct_answer` and the
  grader's partial / "not in the key" note; a gap_fill worth > 1 gets 0..max buttons.
- **Birth date** (teacher-only, `RosterEntry.birth_date`): `PUT
  /admin/roster/{entry_id}/birth-date {"birth_date": "YYYY-MM-DD" | null}` →
  `RosterStatus` (now carrying `birth_date`); allowed any time (age is taken at the
  attempt start, the report recomputes). Also `birth_date` on `POST
  /admin/tests/{id}/roster` and `birth_dates: {name: date}` on `…/roster/bulk`. A
  future or pre-1900 date → 400 (`AdminValidationError`); unknown entry → 404. Logged
  as "set=True/False", never the date. The student roster list, `/info`, `/start`,
  the `ClientTest` and every `/exam` payload never carry it (nor norms, targets or
  IQ) — tested.
- **Drawings in the results payload.** `ItemResponse.drawing` (`DrawingResponse`):
  `asset_id`, `mode`, `square`, the authoring `target` (teacher surface: the key is
  allowed) and the student's strokes `w`, `h`, `strokes` (canvas px, parsed by
  `grading.drawing.parse_drawing`; `unreadable=true` + no strokes for an absurd
  payload). `note` = the grader's detail + confidence; `needs_review` + the override
  buttons use the existing manual-grade path (`item_max_points` = the drawing's
  points). `student_answer` is a short summary ("рисунок: линий 2"), not the JSON.
  `mark_toggle` rows render "отмечено" / "не отмечено" vs "отметить" / "не
  отмечать"; `is_correct` = marked as it should be (a distractor row is worth 0, so
  points alone can't tell); `note` = the cancellation feedback.
- **Teacher UI (17.6, `apps/web/teacher.js` + `teacher-report.html`):** birth-date
  column / add fields on IQ tests, the IQ block (card + print) with the non-clinical
  disclaimer, drawing cards (✓ / ✗ override).
- **Drawing comparison.** Every drawing is shown as «Ответ ученика» (picture + ink;
  «наложить эталон» lays the target over it) next to «Эталон» (picture + target zones /
  lines only, never ink) — in the drawings section and in the breakdown's «Правильно»
  column. One renderer: `drawingSVG(dr, {ink, target})` = an `<img>` (sets the aspect
  ratio) + an SVG overlay in the runner's canvas px (`drawingInkSVG` /
  `drawingTargetSVG`; a blank answer without a canvas size uses a nominal 1000 × 1000
  box). A click on either figure opens the lightbox (`#lightbox`, `openLightbox` /
  `renderLightbox` / `closeLightbox`): both large side by side (stacked on phones), the
  overlay toggle, points, the grader's note (detail + confidence) and the ✓ / ✗ override
  through the same `gradeItem` path; it re-renders from every fresh detail (override,
  live refresh) and closes on Esc / a click outside / × / any navigation. The print
  report has no drawings (the `StudentReport` carries none), so nothing to compare there.

## Layout
- `auth.py` — `TokenSigner` (mint/verify HMAC bearer token) + `verify_password` +
  `AuthError` + `insecure_defaults` / `is_local_request` / `is_loopback_host` (the
  fail-closed dev-default guard) + `LoginRateLimiter` / `LoginDecision`.
  `fastapi-users` is the documented upgrade path for multi-teacher.
- `models.py` — read-side DTOs. Compose contracts; persist nothing.
- `service.py` — `AdminService` (bank / review / roster / results / export / report)
  + `AdminError` (404) / `AdminValidationError` (400) / `AdminStateError` (409) +
  `build_admin_service` factory (wires every composed engine from a session).
- The HTTP surface lives in `apps/api/admin.py`; the dashboard in
  `apps/web/teacher.html` + `teacher.js` (Russian UI; one toast error path; 401 →
  sign out once; non-overlapping live polling of the current page only; one page per
  screen, see «Dashboard pages» below) and the A4 print pages `apps/web/teacher-report.html` (student report) and
  `apps/web/teacher-pins.html` (PIN cards).
- Dashboard verdict UI (`teacher.js`): the results table shows the stored suspicion
  as a chip (ok < 0.3 <= warn < 0.6 <= bad) plus "✍ AI?" when `ai_assist_max` >= 0.6;
  the detail's "Анализ честности (рекомендательно)" section (`renderIntegrity`) sits
  directly above the timeline and the raw events: advisory disclaimer, suspicion /
  confidence bars, source ("Gemini <model>" / "формула без LLM"), summary, flags,
  the `error` note and one card per writing task (likelihood, signals, rationale,
  key `WritingFeatures`). `FLAG_LABELS` must hold a Russian label for EVERY flag
  the integrity / analysis code emits (a test scans the sources); unknown codes
  (Gemini's extras) are shown raw.

## Dashboard pages (hash router in `teacher.js`)
ONE page is visible at a time (`showPage`; the others get `.hidden`), scroll goes to the
top on every navigation, and every navigation is a real `<a href>` (Back / Forward,
reload, middle-click / new tab work; the token lives in `sessionStorage`, so a new tab
is signed in only when the browser copies it — otherwise it asks for the password once):

| route | page (section) |
|---|---|
| `#/` | «Тесты» (`#testsPage`): review queue, bank (see below), import |
| `#/test/<id>/students` | «Ученики» (`#rosterSection`): add / bulk add, PIN cards, clear locks, «Части теста», «Окно экзамена», PIN alert, roster |
| `#/test/<id>/results` | «Результаты» (`#resultsSection`): sort / search, CSV, «Дооценить все»; «Подробнее» links to the attempt |
| `#/test/<id>/attempt/<attemptId>` | «Работа ученика» (`#detailSection`): the whole detail, «← К результатам» |
| `#/test/<id>/view` | «Просмотр теста» (`#testViewSection`) |
| `#/test/<id>/edit` | «Редактор» (`#editorSection`, `editor.js`; leaving the page calls `closeEditor`) |

**The bank** (`renderBank`, client-side over the `/tests` list): a toolbar — title search,
level filter («Все уровни» + levels present), year filter («Все годы» + years present +
«без года»), sort (по уровню = Pre A1 → A1 → A2 Flyers → A2 Key → B1 → B2 → C1 → C2, IQ
last; по году = newest first, no year last; по названию) — remembered per viewer in
`localStorage` (`teacher_bank_view`, every access in try/catch). The year is not a field:
`testYear` = the first 19xx / 20xx in the title, else in the id. Columns: Тест · Уровень ·
Год · Статус · menu (phones: one card, level · year · status inside the title cell). Under
each title: one tag per paper (`paperFor` mirrors `contracts/papers.py paper_for`; IQ →
«IQ · N субтестов»), «⏱ N мин» (`duration_minutes`), and the window chip only when a
window is set. ONE «Действия ▾» button per row (`data-act="menu"`, `aria-haspopup` /
`aria-expanded`) opens its `.row-menu` (`role="menu"`, `position: fixed` placed by JS so the
table's overflow never clips it; follows its button on scroll / resize): links Ученики
(`open`) / Результаты / Просмотр / Редактировать (real `<a href>`), then Экспорт JSON,
Скопировать ссылку для учеников + Снять с публикации (published only), then Удалить. One
menu open at a time; Esc (focus back to the button), an outside click, Tab or any
navigation close it; ↑ / ↓ / Home / End move between entries. Nothing matching →
«Ничего не найдено…». E2E helper: `tests/dashboard_helpers.bank_action(page, id, act)`.

A persistent top bar (title, «Тесты», server clock, «Обновить» / «Выйти») and, on
test pages, `#testNav`: crumbs «Тесты › <test> › <page>» (attempt: «… › Результаты ›
<student>»), title + status pill, tabs Ученики · Результаты · Просмотр · Редактировать
(the attempt page highlights «Результаты») and «Наблюдать вживую». `renderRoute` loads
the test by id from the bank list (`ensureTest`: the cached `/tests` list, else a fresh
one — a deep link / reload works); an unknown / deleted id → toast «Тест не найден…» +
`location.replace("#/")`; a malformed hash → `#/`. A test switch resets the per-test
state (`resetTestState`: live off, sort / search, papers, tables cleared). `refresh()`
reloads only what the current page shows (the editor page keeps its state: unsaved edits
survive). Live polling (`syncLive`): roster on «Ученики», results on «Результаты», the
open detail on the attempt page, nothing elsewhere. Each route bumps `viewGen`, so a
late response for the previous page is dropped. Sign-out keeps the hash: signing in
again lands on the same page. Print pages (`teacher-report.html`, `teacher-pins.html`)
stay separate windows.

## Tests
`tests/test_iq_delivery.py` (teacher part) — the IQ block on the result + printable
report, its refresh after a drawing override and after a birth-date change / clear
(no_birth_date: raw + scaled still shown), the drawing strokes + target + confidence
note, mark_toggle rows, the CSV IQ columns (empty before the finalize, filled after),
birth-date API (single / bulk / clear / 400 / 404), nothing on the student side, no
IQ anywhere for a non-IQ test (CSV header unchanged).
`tests/test_admin.py` — auth enforced (401 without/with bad/expired token; login →
token works); approve flips draft→published and is the only publish path; results
endpoint returns score + verdict + event count; ranked suspicious-first; admin
actions logged; report-status chip; finalize-missing; reset / reopen.
`tests/test_admin_dashboard.py` — CSV (BOM, Cyrillic, per-skill, manual marks, no
grading, no formula cells), bulk add + dedupe, delete / unpublish guards + stats,
the login limiter (per IP, global cap across IPs, atomic under threads, no leaked
keys), the fail-closed dev-default guard (explicit env + loopback + no forwarding
header; unset env refused), reopen (409 while still writing, overdue allowed,
extension == max(old, now + N), never shortens, endpoint validation, "reopened"
status), student report (no integrity data, no grading/analysis), manual mark
max-points without grading, batched results reads. The HTTP fixtures run as a
loopback client in `environment="test"` (the token secret stays the dev default).
`tests/test_roster_pin.py` — PINs in add / bulk / roster (teacher-only, never on the
share-link list), regenerate (401 anonymous, old PIN 403, new PIN resumes the same
attempt, an open session survives, lock lifted — only after the commit, PIN not
logged), `pin-activity` / `pin-locks/clear` (401 anonymous, 404 unknown test, counts
per student, alert, no PINs, INFO log, the student gets in again), no PIN in the CSV,
reset drops the sessions but keeps the PIN, the PIN-cards page escapes its values.
`tests/test_admin_e2e.py` — Playwright (skips without Chromium). Smoke: login
(wrong password message), link button, page links (`href`), exactly one page visible,
crumbs + active tab, the attempt on its own page, its deep link reloaded, Back /
Forward, «← К результатам», an unknown test id → toast + `#/`; the bank
(`test_bank_menu_tags_filters_and_sort`, a synthetic `/tests` list): paper tags + minutes,
no window chip when unrestricted, year column, the three sorts, level / year filters,
search, «Ничего не найдено», choices kept over a reload, the menu (aria, Esc + focus,
outside click, one at a time, inside the viewport, export download + a page link from it,
phone width); the roster's PIN column
matches the API,
«Сгенерировать новый PIN» changes it (toast), «Печать PIN-карточек» renders one card per
student with name + PIN + link, bulk add, sort + search, a 409 surfaced as a
Russian toast; the XSS test also opens the PIN cards.
`test_pin_lock_banner_and_clear_button`: 5 wrong PINs on Anna → the roster banner
lists her as locked with her count (no PIN), «Снять блокировки» toasts and clears it,
her right PIN works again. XSS: a student really named `<img src=x onerror=…>` plus a payload
injected into every string of the admin JSON (model id, summary, flags, signals,
rationale, timeline, devices, prompts, asset ids, a whole injected drawing response)
executes nothing and adds no element / `on*` attribute in the roster, the list, the
detail (+ breadcrumbs), the drawing lightbox, the test review, the bank (poisoned `/tests`
list: titles, tags, level filter, row menu hrefs) and the print report; a re-opened row shows "—" instead of the stale suspicion chip.
`tests/test_admin_editor.py` — every editor route is teacher-only (401); meta /
item / section / reorder / add / remove over HTTP; Russian 400 / 404 / 409; the
published guard + `?force=true`; duplicate → review queue → approve; export JSON
carries the key; multipart import round trip, collision / replace, assets stored +
served, missing assets listed, traversal names ignored, bad JSON, deep JSON → 400,
missing `test` part → 400, replace of a published test → `unpublished`; draft with
attempts locked over HTTP; option-text swap → 409; asset upload (type, magic bytes,
size cap, traversal name); upload limits: Content-Length over the cap → 413 with ZERO
`receive` calls (ASGI-level), a lying Content-Length / chunked body stopped by the
streamed count, import + asset 413 over HTTP (nothing stored), too many files → 400
(exactly the limit OK), two files on `/admin/assets` → 400, the upload reaches the
service as a stream; an anonymous upload is 401; the preview has no key field anywhere.
`tests/test_assets_api.py` — `/assets`: nosniff, `no-cache` + ETag, 304 on
`If-None-Match` (weak too), a replaced blob gets a new ETag, content-hash ETag fallback,
extension-less AAC not labelled mp3.
`tests/test_content_editor_e2e.py` (Playwright, skips without Chromium) — login,
import JSON + image via the dashboard, edit one gap_fill accepted answer and one option
text, a Russian inline error, preview (no key in the response), approve in the review
queue, then `exam.html?test=<id>` shows the edited text and no `/exam/` response
contains `correct` or the gap_fill key; after the student starts, the editor banner says
"уже есть работы учеников (1)" without «Снять с публикации», a forced key change shows
the inline «Создать черновик-копию» error, the copy opens as a free draft, and a
`replace` import over the approved copy toasts "снят с публикации и ждёт одобрения".
`tests/test_admin_verdict.py` — list / detail / CSV / student report read the stored
verdict with zero analyst calls (spy) and no recompute; the read-path analyst guard;
regrade is the only recompute; no stored verdict -> None in the list + the
deterministic live fallback with writing features in the detail (nothing persisted);
crash-path profile re-extraction; ranking + CSV by the stored suspicion (scores
untouched); the HTTP JSON; no integrity fields on the student report; a Russian
timeline sentence per writing event type (stats folded per focus session); every
emitted flag has a Russian label in `teacher.js`.
`tests/test_writing_telemetry_e2e.py` (Playwright) ends in the dashboard: a
finalized attempt with a blocked 300-char paste shows the "Анализ честности"
section, the writing card with the translated large-paste signal and the timeline
sentence above the raw events; a Gemini-shaped (intercepted) response renders the
"✍ AI?" marker; the print report shows no integrity text.
