# English School — exam & IQ testing platform

**End-of-year testing for a language school: every student takes the exam on their own
device, gets graded the moment they submit, and the teacher receives per-skill feedback
plus evidence-based integrity flags — not a hunch.**

**In production at a language school: ~500 students per semester.** Marking used to
take the teacher 1–1.5 weeks of 10–12-hour days (answer stencils, reading tasks checked
by hand); now every attempt is graded the moment the student submits.

[![CI](https://github.com/4oy3eh/english-exam-platform/actions/workflows/ci.yml/badge.svg)](https://github.com/4oy3eh/english-exam-platform/actions/workflows/ci.yml)
![tests](https://img.shields.io/badge/tests-1500%2B-brightgreen)
![Python 3.12](https://img.shields.io/badge/python-3.12-3776AB?logo=python&logoColor=white)

<table>
  <tr>
    <td width="50%"><img src="docs/images/student-runner.png" alt="Student taking an A2 Key reading question with a server-side timer"></td>
    <td width="50%"><img src="docs/images/teacher-results.png" alt="Teacher results: scores and integrity suspicion, most suspicious first"></td>
  </tr>
  <tr>
    <td align="center"><sub>Student runner — A2 Key, autosaved answers, server-side clock</sub></td>
    <td align="center"><sub>Teacher results — score, grading status, suspicion ranking</sub></td>
  </tr>
</table>

<sub>All names and attempts in the screenshots are demo data. The teacher dashboard is in
Russian, the school's working language.</sub>

---

## The problem

At the end of the school year a language school has to test every student, grade them
fairly and tell each family what is strong and what needs work. On paper that took the
teacher well over a week of full-time marking every semester. And when a weak student suddenly scores high, the teacher *suspects*
cheating — but a suspicion is not something you can show to a parent.

## What this platform does

| Step | What happens |
|---|---|
| **Take** | One link per test. The student opens it on a phone or laptop, picks their name, types a 4-character PIN from a printed card. Refreshing resumes the same attempt. |
| **Grade** | On submit: objective items are graded deterministically on the server; writing is graded by an LLM against the Cambridge rubric (or routed to a manual queue). |
| **Feedback** | One LLM call per attempt writes per-skill strengths / weaknesses (reading, listening, writing) for the teacher. Scores are computed in code — the model only writes the prose. |
| **Evidence** | The browser records behaviour (tab switches, time away, pastes, fullscreen exits, device changes). A deterministic rule engine turns it into explainable flags with the student's own numbers, next to a raw event replay. |
| **Report** | Live roster, results ranked suspicious-first, printable per-student reports, CSV export. |

It runs real exam sessions at a language school: the teacher starts `make session` on
their PC, shares a tunnel link, and the platform takes care of migrations, a single
worker and a database backup every 15 minutes.

<table>
  <tr>
    <td width="50%"><img src="docs/images/teacher-integrity.png" alt="Integrity analysis: four rule hits with the attempt's own numbers and links to the event timeline"></td>
    <td width="50%"><img src="docs/images/teacher-feedback.png" alt="Per-skill strengths and weaknesses plus the student's writing with its grade"></td>
  </tr>
  <tr>
    <td align="center"><sub>Integrity — rule hits built from the attempt's own numbers, each linked to the raw timeline</sub></td>
    <td align="center"><sub>Feedback — strengths / what to work on per skill, writing with its grade</sub></td>
  </tr>
</table>

## Features

- **Cambridge exams from YLE Starters to C2 Proficiency**: reading, listening with
  play limits, writing, and picture tasks for young learners.
- **IQ tests on the same engine**: timed subtests in strict order, memory tasks, and
  hand-drawn answers graded automatically.
- **Explainable integrity flags**: a deterministic rule engine with the raw event
  replay next to it; a flag never changes a score.
- **Teacher dashboard**: live roster, results, manual overrides, printable PIN cards
  and reports, CSV export.
- **Content pipeline**: PDF + answer key + mp3 → draft items → human review → published.

<table>
  <tr>
    <td width="50%"><img src="docs/images/iq-runner.png" alt="IQ runner on a phone: practice step, a timed mark-the-rows subtest and a drawing item"></td>
    <td width="50%"><img src="docs/images/iq-drawing-review.png" alt="Automatic drawing check: student's drawing next to the target zone, verdict and confidence, manual override"></td>
  </tr>
  <tr>
    <td align="center"><sub>IQ runner on a phone — practice step, timed subtest, drawing item</sub></td>
    <td align="center"><sub>Drawing auto-check — target zone, verdict with confidence, teacher override</sub></td>
  </tr>
</table>
<sub>IQ screenshots use a synthetic demo test; licensed IQ content is never published.</sub>

<details>
<summary><b>Full feature list</b></summary>

### English exams (Cambridge formats)
- **Levels:** YLE Starters, Movers, Flyers · A2 Key · B1 Preliminary · B2 First ·
  C1 Advanced · C2 Proficiency.
- **Item types:** single choice (text or picture options), gap fill with Cambridge
  "acceptable misspellings" and fuzzy matching, matching pools, key word
  transformation, open writing, colour-the-picture (YLE), mark-the-rows, drawing.
- **Listening:** per-part audio with a limited number of plays, progress tracked on the
  server so a reload can't grant an extra listen.
- **Anti-leak randomization:** students get different passages from a pool plus
  shuffled options; item order inside a passage is never shuffled (it would break the
  text).
- **Young learners:** runner buttons and instructions switch to Ukrainian or Russian;
  the test content stays English.

### IQ testing
A separate test family built on the same engine, for norm-referenced cognitive tests:
- **Timed subtests run strictly in order**, each with its own server-side clock that
  does not pause when the tab is hidden. Answers to a closed subtest are rejected.
- **Step-by-step intro** per subtest: instructions → worked example with practice
  problems checked on the spot (never scored) → "ready" screen.
- **Memory subtests:** a study picture is shown for N seconds and then withdrawn; it is
  served only inside its time window, never alongside the recall questions.
- **"Draw what is missing" items** with an automatic pixel/stroke grader that tolerates
  hand-drawn strokes and allowed rotations/reflections; low-confidence drawings go to
  teacher review.
- **"Mark the rows" items** where each false mark cancels a correct one, so marking
  everything scores zero.
- **Norm scoring:** raw score → scaled score per subtest → composites → IQ by age group,
  or raw / percent reports when norm tables are not loaded. Partial credit for open
  answers.
- **Licensed content never enters git.** Only the generic engine ships; booklets, keys
  and norm tables stay in a gitignored folder. An import script for the Amthauer
  Intelligence Structure Test cuts figures out of scans with connected-component
  analysis and verifies its own result (all-correct = full marks, all-wrong = 0).

### Integrity analysis (advisory)
- **Three separate layers:** `telemetry` only records events → `integrity` computes
  reproducible features and fixed-threshold rules → `analysis` adds an optional LLM
  second opinion on writing.
- **Explainable rules:** systematic tab switching, fast answers right after returning
  to the tab, share of the exam spent away, bulk-pasted writing, frequent fullscreen
  exits, device changes, possible screenshots. Each flag has a severity, a sentence
  built from the attempt's own numbers, and links to the raw events.
- **A flag never changes a score.** Grading and integrity are independent by design.

### Teacher dashboard
Live roster (not started / in progress / submitted), results with per-skill breakdown,
manual grade overrides, review queue, content editor with "preview as student",
printable PIN cards and reports, CSV export, password login with rate limiting.

### Content pipeline
Cambridge-style PDF + answer key + mp3 → text and image crops (PyMuPDF) → transcript
(WhisperX) → LLM-structured draft items → **human review** → published. The answer key,
not the transcript, is the source of truth for correct answers.

</details>

## Architecture

```mermaid
flowchart LR
    subgraph Authoring
        PDF[PDF + key + mp3] --> ING[ingestion]
        ING --> CNT[(content<br/>item bank)]
        ED[teacher editor] --> CNT
    end

    STU([student browser]) -->|one link + PIN| DEL[delivery<br/>server timer,<br/>no answer keys]
    CNT --> DEL
    STU -->|behaviour events| TEL[telemetry<br/>append-only]

    DEL -->|submit| GRD[grading<br/>deterministic + LLM writing]
    GRD --> FB[feedback<br/>per-skill prose]
    TEL --> INT[integrity<br/>features + rules]
    INT --> AN[analysis<br/>optional LLM 2nd opinion]

    GRD --> RES[results]
    FB --> RES
    AN --> RES
    RES --> ADM([teacher dashboard])
```

The backend is split into engines with explicit boundaries. Each engine has its own
`CLAUDE.md` stating its inputs, outputs and what it must **not** do, and tests check
the import boundaries (e.g. grading never imports telemetry).

| Engine | Responsibility |
|---|---|
| `contracts/` | Pydantic models — the single source of truth; JSON Schema is generated from them |
| `app/content` | Item bank, pooling and per-student assignment, roster, PINs |
| `app/ingestion` | PDF / audio → draft items, review queue (arq worker) |
| `app/delivery` | Attempt lifecycle, server-authoritative timers, client projection without keys |
| `app/grading` | Deterministic grading, LLM writing grader, drawing / mark grading, norm scoring |
| `app/feedback` | Per-skill strengths / weaknesses for the teacher |
| `app/telemetry` | Append-only behaviour event ingest |
| `app/integrity` | Pure feature extraction + rule engine (no LLM, no clock, no randomness) |
| `app/analysis` | Verdict assembly + optional LLM second opinion |
| `app/results`, `app/admin` | Finalization, reports, teacher API |
| `apps/api`, `apps/web` | FastAPI wiring; vanilla-JS student runner and teacher dashboard |

### Design rules the codebase enforces
1. **Correct answers never reach the client.** A test serializes every student-facing
   model and fails if a key, target or norm table leaks.
2. **Grading ⊥ integrity.** A cheating signal can never move a score.
3. **The timer is server-authoritative** and keeps running when the tab is hidden.
4. **Contracts are the source of truth.** A schema change ships with regenerated JSON
   Schema and an Alembic migration in the same commit.
5. **Imported content is a draft until a human approves it.**
6. **Integrity layers stay separate,** and the teacher always sees the raw replay next
   to the verdict.
7. **Randomize passages and options, never the item order inside a passage.**
8. **Every LLM call logs model id, token usage and latency.**

## Tech stack

| Area | Tools |
|---|---|
| Backend | Python 3.12, FastAPI, Pydantic v2, SQLAlchemy 2.0, Alembic |
| Storage | SQLite (exam sessions on the teacher's PC), PostgreSQL (Docker), MinIO |
| Jobs | Redis + arq worker for ingestion |
| AI | Google Gemini (writing grading, feedback, integrity second opinion), Anthropic Claude (ingestion, alternative graders), WhisperX (speech-to-text) |
| Content | PyMuPDF, rapidfuzz, NumPy + Pillow (figure extraction) |
| Frontend | Vanilla JavaScript + HTML/CSS, canvas drawing, responsive from phone to desktop |
| Quality | pytest, Playwright E2E, mypy `--strict`, ruff, pre-commit, GitHub Actions |
| Ops | Docker Compose, Cloudflare Tunnel / ngrok, online SQLite backups |

## Quality

- **1,500+ automated tests:** unit and golden tests per engine, contract and
  invariant tests (no answer keys on the wire, engine import boundaries, deterministic
  integrity features) and **Playwright browser E2E** for the student runner, IQ runner,
  listening, telemetry and teacher dashboard.
- `mypy --strict` clean, `ruff`, pre-commit hooks, CI on every push and pull request.
- 15 Alembic migrations, all reversible, kept in lockstep with the contracts.
- Structured logging at every boundary (request, attempt lifecycle, grading, every LLM
  call).

## Getting started

**Full stack in Docker** (API, PostgreSQL, Redis, MinIO, ingestion worker). On start it
migrates and loads demo content: a short A2 demo plus A2 Key, B1 Preliminary and YLE
Movers sample papers.

```bash
export TEACHER_PASSWORD=choose-a-password
export ADMIN_TOKEN_SECRET=$(python -c "import secrets; print(secrets.token_urlsafe(32))")
docker compose up --build
```

- Student runner: <http://localhost:8000/web/exam.html?test=seed-a2-demo>
- Teacher dashboard: <http://localhost:8000/web/teacher.html> (log in with `TEACHER_PASSWORD`)

**Local development** (Python 3.12):

```bash
cp .env.example .env
make install          # dependencies + pre-commit hooks
python -m playwright install chromium
make migrate && make seed
make run              # http://localhost:8000 — dashboard password `change-me` (dev, localhost only)
make test             # full suite, incl. browser E2E
make lint && make typecheck
```

Optional: put a `GEMINI_API_KEY` in `.env` to enable automatic writing grading and
feedback; without it writing goes to the manual review queue.

**Exam session on the teacher's PC:** `make session tunnel=cloudflared` checks the
config, migrates, backs up, serves and keeps backing up every 15 minutes. The full
checklist (in Russian) is in [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Project structure

```
contracts/    Pydantic models + generated JSON Schema (source of truth)
app/          engines: content, ingestion, delivery, grading, feedback,
              telemetry, integrity, analysis, results, admin, core
apps/api/     FastAPI application
apps/web/     student runner, IQ runner, teacher dashboard (vanilla JS)
migrations/   Alembic
scripts/      exam session runner, backups, IQ content build tools
tests/        unit, golden, invariant and Playwright E2E tests
docs/         architecture, development plan, operations, prompts
```

## Built with Claude Code

The project was built with [Claude Code](https://claude.com/claude-code) as an
AI-assisted engineering workflow, not as one-shot generation:

- A phased [development plan](docs/DEVELOPMENT_PLAN.md) where every phase ends with a
  test gate, a review pass, a changelog entry and a conventional commit.
- A root [`CLAUDE.md`](CLAUDE.md) with the design rules above, plus a `CLAUDE.md` per
  engine that defines its contract and what it must not touch.
- Verifier and reviewer subagents at the end of each phase, and an edit hook that
  runs the linter on every changed file.
- Prompts for each phase are kept in [docs/PROMPTS.md](docs/PROMPTS.md).

I owned the product decisions, the architecture and the review; the agent wrote code
inside those constraints.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — engines, data flow, item model
- [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md) — phases and their test gates
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — running an exam session (RU)
- [docs/INGEST_VIA_CLAUDE_CODE.md](docs/INGEST_VIA_CLAUDE_CODE.md) — content import workflow
- [CHANGELOG.md](CHANGELOG.md)
