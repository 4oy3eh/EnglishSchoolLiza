"""Teacher dashboard smoke test in a real browser (Phase 13 hardening).

Boots uvicorn on a throwaway sqlite DB seeded with the published demo test (the
`tests/test_e2e_full.py` pattern, `SKIP_STARTUP_SWEEP=1` via conftest), starts two
real attempts, then drives `apps/web/teacher.html`: sign in, open the test, check the
"copy student link" button exists, bulk-add two students, sort the results table,
and trigger a server refusal (delete a test that has attempts without force) to
assert the Russian error toast appears. The dashboard is one page per screen (hash
router): the smoke test also walks the pages by link, opens an attempt on its own
page, reloads that deep link, uses Back / Forward and opens an unknown test.

Skips cleanly when Playwright/Chromium isn't installed.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import app.persistence.models  # noqa: F401  (register tables on Base.metadata)
from app.content.seed import SEED_TEST_ID, seed
from app.content.storage import FilesystemStorage
from app.core.db import Base
from tests.dashboard_helpers import bank_action

sync_api = pytest.importorskip("playwright.sync_api")

from playwright.sync_api import Error as PlaywrightError  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent
PASSWORD = "e2e-teacher-pw"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _wait_for_health(url: str, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1) as resp:
                if resp.status == 200:
                    return
        except (urllib.error.URLError, ConnectionError, OSError):
            time.sleep(0.2)
    raise RuntimeError(f"server at {url} did not become healthy in {timeout}s")


def _get_json(url: str) -> object:
    with urllib.request.urlopen(url, timeout=5) as resp:
        return json.load(resp)


# Phase 14: attempt calls carry the session token the PIN start returned.
_TOKENS: dict[str, str] = {}


def _post_json(url: str) -> dict:
    req = urllib.request.Request(url, data=b"", method="POST")
    for attempt_id, tok in _TOKENS.items():
        if f"/attempts/{attempt_id}/" in url:
            req.add_header("X-Attempt-Token", tok)
    with urllib.request.urlopen(req, timeout=5) as resp:
        body = resp.read()
    return json.loads(body) if body else {}


def _teacher_roster(base_url: str) -> list[dict]:
    """The roster as the teacher sees it (names + PINs), via the admin API."""
    token = _admin_json(base_url, "/admin/login", body={"password": PASSWORD})["token"]
    req = urllib.request.Request(
        f"{base_url}/admin/tests/{SEED_TEST_ID}/roster",
        headers={"Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.load(resp)


@pytest.fixture
def live_server(tmp_path: Path) -> Iterator[str]:
    db_path = tmp_path / "dash.db"
    db_url = f"sqlite:///{db_path.as_posix()}"
    assets_dir = tmp_path / "assets"
    engine = create_engine(db_url)
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as s:
        seed(s, FilesystemStorage(assets_dir))
        s.commit()
    engine.dispose()

    port = _free_port()
    env = {
        **os.environ,
        "DATABASE_URL": db_url,
        "ASSETS_DIR": str(assets_dir),
        "LOG_LEVEL": "INFO",
        "TEACHER_PASSWORD": PASSWORD,
        "ENVIRONMENT": "dev",
        "SKIP_STARTUP_SWEEP": "1",
        "GEMINI_API_KEY": "",  # never a paid call from the smoke test
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "apps.api.main:app", "--port", str(port)],
        cwd=REPO_ROOT,
        env=env,
    )
    try:
        _wait_for_health(f"http://127.0.0.1:{port}/health")
        yield f"http://127.0.0.1:{port}"
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:  # pragma: no cover
            proc.kill()


def _start(base_url: str, name: str) -> str:
    """Pick the name on the share link and type the PIN the teacher handed out."""
    roster = _get_json(f"{base_url}/exam/tests/{SEED_TEST_ID}/roster")
    assert isinstance(roster, list)
    assert all("pin" not in e for e in roster)  # the share link never serves PINs
    entry = next(e for e in roster if e["display_name"] == name)
    pin = next(r["pin"] for r in _teacher_roster(base_url) if r["display_name"] == name)
    req = urllib.request.Request(
        f"{base_url}/exam/roster/{entry['roster_entry_id']}/start",
        data=json.dumps({"pin": pin}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        started = json.load(resp)
    _TOKENS[started["attempt_id"]] = started["token"]
    return str(started["attempt_id"])


def _names(page: object) -> list[str]:
    return page.eval_on_selector_all(  # type: ignore[attr-defined]
        "#resultsTable tbody td.name", "els => els.map(e => e.textContent.trim())"
    )


def _visible_pages(page: object) -> list[str]:
    """The ids of the dashboard pages currently shown (exactly one is expected)."""
    return page.eval_on_selector_all(  # type: ignore[attr-defined]
        "#app main > .page",
        "els => els.filter(e => !e.classList.contains('hidden')).map(e => e.id)",
    )


def test_teacher_dashboard_smoke(live_server: str) -> None:
    base_url = live_server
    bao = _start(base_url, "Bao")
    _start(base_url, "Anna")
    _post_json(f"{base_url}/exam/attempts/{bao}/submit")

    try:
        with sync_api.sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page()
            dialogs: list[str] = []

            def _accept(dialog) -> None:  # noqa: ANN001
                dialogs.append(dialog.message)
                dialog.accept()

            page.on("dialog", _accept)
            page_errors: list[str] = []
            page.on("pageerror", lambda exc: page_errors.append(str(exc)))

            page.goto(f"{base_url}/web/teacher.html")
            # A wrong password says so (not a network error).
            page.fill("#password", "nope")
            page.click("#loginBtn")
            page.wait_for_function(
                "() => document.querySelector('#loginErr').textContent.includes('Неверный пароль')"
            )
            page.fill("#password", PASSWORD)
            page.click("#loginBtn")

            row = page.locator(f'#testsTable tr[data-test-id="{SEED_TEST_ID}"]')
            row.wait_for()
            # Published test -> the student-link button exists (we don't copy).
            link_btn = row.locator('[data-act="link"]')
            assert link_btn.count() == 1
            assert "Скопировать ссылку для учеников" in link_btn.inner_text()

            # Page links are real <a href> (middle-click / new tab work).
            assert row.locator('[data-act="open"]').get_attribute("href") == (
                f"#/test/{SEED_TEST_ID}/students"
            )
            row.locator('[data-act="menu"]').click()  # the row's «Действия ▾» menu
            row.locator('.row-menu [data-act="open"]').click()
            page.locator("#rosterSection").wait_for(state="visible")
            assert page.locator("#copyLinkBtn").is_visible()
            # Exactly one page at a time; the test bar shows the crumbs + active tab.
            assert _visible_pages(page) == ["rosterSection"]
            assert page.locator("#testNav").is_visible()
            assert "Тесты" in page.inner_text("#crumbs")
            assert page.locator("#testTabs a.active").get_attribute("data-tab") == "students"

            # PINs: the roster table shows each student's PIN (teacher data).
            pins = {r["display_name"]: r["pin"] for r in _teacher_roster(base_url)}
            page.wait_for_function(
                "() => document.querySelectorAll('#rosterTable tbody tr').length >= 4"
            )
            shown = dict(
                page.eval_on_selector_all(
                    "#rosterTable tbody tr",
                    "rows => rows.map(r => [r.cells[0].textContent, "
                    "r.querySelector('code.pin').textContent])",
                )
            )
            assert shown == pins
            # "Сгенерировать новый PIN" -> confirm -> a new PIN in the table + toast.
            anna = page.locator("#rosterTable tbody tr", has_text="Anna")
            anna.locator('[data-act="pin"]').click()
            page.locator(".toast.ok", has_text="Новый PIN для «Anna»").wait_for()
            page.wait_for_function(
                "(old) => { const r = [...document.querySelectorAll('#rosterTable tbody tr')]"
                ".find(r => r.cells[0].textContent === 'Anna');"
                " return r && r.querySelector('code.pin').textContent !== old; }",
                arg=pins["Anna"],
            )
            new_anna = page.locator("#rosterTable tbody tr", has_text="Anna").locator(
                "code.pin"
            ).inner_text()
            assert new_anna == next(
                r["pin"] for r in _teacher_roster(base_url) if r["display_name"] == "Anna"
            )
            assert any("Сгенерировать новый PIN" in d for d in dialogs)

            # "Печать PIN-карточек": one cut-out card per student (name + test + link + PIN).
            with page.expect_popup() as popup_info:
                page.click("#pinCardsBtn")
            cards_page = popup_info.value
            cards_page.locator(".card").first.wait_for()
            roster_now = _teacher_roster(base_url)
            assert cards_page.locator(".card").count() == len(roster_now)
            link = f"{base_url}/web/exam.html?test={SEED_TEST_ID}"
            for r in roster_now:
                card = cards_page.locator(".card", has_text=r["display_name"]).first
                text = card.inner_text()
                assert r["pin"] in text and link in text
            assert cards_page.locator(".sheet").count() == 1  # <= 10 cards: one A4 sheet
            cards_page.close()

            # Bulk add two students (one name per line).
            page.click("#bulkToggleBtn")
            page.fill("#bulkNames", "Пётр Иванов\n\nЗоя\n")
            page.click("#bulkAddBtn")
            page.wait_for_function(
                "() => [...document.querySelectorAll('#rosterTable tbody td:first-child')]"
                ".map(td => td.textContent).filter(n => n === 'Пётр Иванов' || n === 'Зоя')"
                ".length === 2"
            )
            page.locator(".toast.ok", has_text="Добавлено учеников: 2").wait_for()

            # Results (their own page): two attempts; sort by name asc, then desc.
            page.click('#testTabs a[data-tab="results"]')
            page.locator("#resultsSection").wait_for(state="visible")
            assert _visible_pages(page) == ["resultsSection"]
            assert page.url.endswith(f"#/test/{SEED_TEST_ID}/results")
            page.wait_for_function(
                "() => document.querySelectorAll('#resultsTable tbody tr').length === 2"
            )
            page.click('#resultsTable th[data-sort="name"]')
            assert _names(page) == ["Anna", "Bao"]
            page.click('#resultsTable th[data-sort="name"]')
            assert _names(page) == ["Bao", "Anna"]
            assert "▼" in page.inner_text('#resultsTable th[data-sort="name"]')
            # Search filters client-side.
            page.fill("#resultsSearch", "ann")
            assert _names(page) == ["Anna"]
            page.fill("#resultsSearch", "")

            # The attempt opens on its own page (a link), with a way back.
            detail_link = page.locator(
                f'#resultsTable tr[data-attempt="{bao}"] [data-act="detail"]'
            )
            assert detail_link.get_attribute("href") == f"#/test/{SEED_TEST_ID}/attempt/{bao}"
            detail_link.click()
            page.locator("#detailBody section.integrity").wait_for()
            assert _visible_pages(page) == ["detailSection"]
            assert "Bao" in page.text_content("#detailTitle")
            assert "Bao" in page.inner_text("#crumbs")
            assert page.locator("#testTabs a.active").get_attribute("data-tab") == "results"
            # A deep link survives a reload (the test is loaded by id first).
            page.reload()
            page.locator("#detailBody section.integrity").wait_for()
            assert _visible_pages(page) == ["detailSection"]
            assert "Bao" in page.text_content("#detailTitle")
            # Browser Back / Forward walk the pages.
            page.go_back()
            page.locator("#resultsSection").wait_for(state="visible")
            page.wait_for_function(
                "() => document.querySelectorAll('#resultsTable tbody tr').length === 2"
            )
            page.go_back()
            page.locator("#rosterSection").wait_for(state="visible")
            assert _visible_pages(page) == ["rosterSection"]
            page.go_forward()
            page.locator("#resultsSection").wait_for(state="visible")
            # «← К результатам» on the attempt page.
            page.locator(f'#resultsTable tr[data-attempt="{bao}"] [data-act="detail"]').click()
            page.locator("#detailSection").wait_for(state="visible")
            page.click("#backToResults")
            page.locator("#resultsSection").wait_for(state="visible")

            # A deep link to an unknown test: a toast and back to the list.
            page.goto(f"{base_url}/web/teacher.html#/test/no-such-test/results")
            page.locator(".toast.error", has_text="Тест не найден").wait_for()
            page.wait_for_function("() => location.hash === '#/'")
            page.locator("#testsPage").wait_for(state="visible")
            assert _visible_pages(page) == ["testsPage"]
            assert page.locator("#testNav").is_hidden()
            page.locator(".toast.error button").first.click()

            # Trigger a server refusal: the stats read is stale (says no attempts), so
            # the UI deletes WITHOUT force -> the server refuses (409) -> Russian toast.
            row.wait_for()
            page.route(
                f"**/admin/tests/{SEED_TEST_ID}/stats",
                lambda route: route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps(
                        {
                            "test_id": SEED_TEST_ID,
                            "roster_count": 0,
                            "attempt_count": 0,
                            "active_count": 0,
                        }
                    ),
                ),
            )
            row.locator('[data-act="menu"]').click()  # the row's «Действия ▾» menu
            row.locator('.row-menu [data-act="delete"]').click()
            toast = page.locator(".toast.error", has_text="В тесте уже есть работы учеников")
            toast.wait_for()
            assert "Не удалось удалить тест" in toast.inner_text()
            assert any("Удалить тест" in d for d in dialogs)
            # Nothing was deleted, and the toast is dismissible.
            assert page.locator(f'#testsTable tr[data-test-id="{SEED_TEST_ID}"]').count() == 1
            toast.locator("button").click()
            assert page.locator(".toast.error").count() == 0
            assert page_errors == []

            browser.close()
    except PlaywrightError as exc:  # pragma: no cover - environment-dependent
        if "Executable doesn't exist" in str(exc) or "playwright install" in str(exc):
            pytest.skip(f"Chromium not installed: {exc}")
        raise


# --------------------------------------------------------------------------- #
# XSS: every server value reaches the DOM escaped (list, detail, test view, print).
# --------------------------------------------------------------------------- #
# A roster name is typed by a person; a model id / summary / rationale / signal comes
# from an LLM; an IP / user-agent comes from the student's device. None is trusted.
XSS_NAME = "<img src=x onerror=window.__xss=1>"
# Breaks out of text, double- and single-quoted attributes if any of them is unescaped.
XSS = (
    '"><img src=x onerror=window.__xss=1><svg onload=window.__xss=1>'
    "' onmouseover='window.__xss=1' x=\""
)
# Discriminators / timestamps the renderers branch on or parse (never interpolated raw).
_KEEP_KEYS = frozenset(
    {"at", "client_ts", "server_ts", "graded_at", "finished_at", "type", "item_type", "kind"}
)
_PROBE = """() => ({
  flag: typeof window.__xss,
  injected: document.querySelectorAll('img[src="x"], svg[onload]').length,
  handlers: [...document.querySelectorAll('*')]
    .filter((el) => [...el.attributes].some((a) => a.name.toLowerCase().startsWith('on')))
    .length,
})"""
_CLEAN = {"flag": "undefined", "injected": 0, "handlers": 0}


def _poison(value: object, key: str | None = None) -> object:
    """Append the payload to every string in a JSON document (except `_KEEP_KEYS`)."""
    if isinstance(value, dict):
        return {k: _poison(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [_poison(v, key) for v in value]
    if isinstance(value, str) and key not in _KEEP_KEYS:
        return value + XSS
    return value


def _admin_json(base_url: str, path: str, *, token: str | None = None, body: dict) -> dict:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(
        f"{base_url}{path}", data=json.dumps(body).encode("utf-8"), headers=headers, method="POST"
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.load(resp)


def _hostile_detail(data: dict) -> dict:
    """The real attempt detail with every string poisoned + rule hits and a
    Gemini-shaped second opinion, a timeline line and a device row made of the
    payload."""
    data = _poison(data)  # type: ignore[assignment]
    writing = [r["item_id"] for r in data["responses"] if r["item_type"] == "open_writing"]
    at = "2026-06-21T12:00:00Z"
    data["verdict"].update(
        suspicion_score=0.7,
        confidence=0.5,
        model_id=XSS,
        summary=XSS,
        error=XSS,
        flags=[XSS, "long_hidden", "constructor"],
        rules_version=1,
        rules=[
            {  # every string of a rule hit is hostile, its severity included
                "code": XSS,
                "title_ru": XSS,
                "severity": XSS,
                "explanation_ru": XSS,
                "evidence": {
                    "item_ids": [XSS],
                    "events": [{"type": "x", "at": at, "item_id": None}],
                },
            },
            {  # no title: falls back to the code's label — own keys only
                "code": "constructor",
                "title_ru": "",
                "severity": "constructor",
                "explanation_ru": "",
                "evidence": {"item_ids": [], "events": []},
            },
        ],
        writing=[
            {
                "item_id": writing[0] if writing else XSS,
                "ai_assist_likelihood": 0.9,
                "signals": [XSS, "large_paste_attempt", "constructor"],
                "rationale": XSS,
            }
        ],
    )
    data["timeline"].append(
        {"at": at, "type": "x", "item_id": None, "item_no": XSS, "label": XSS, "integrity": True}
    )
    data["devices"].append(
        {
            "at": at, "user_agent": XSS, "platform": XSS, "timezone": XSS, "language": XSS,
            "screen": XSS, "viewport": XSS, "server_ip": XSS,
        }
    )
    data["profile"]["device_changed"] = True
    data["skills"] = [
        {"skill": XSS, "score": 1, "max_score": 2, "strengths": XSS, "weaknesses": XSS}
    ]
    # A hostile drawing (the demo test has none): every string is the payload, so
    # the drawing cards, the breakdown's reference and the lightbox are covered too.
    data["responses"].append(
        {
            "item_id": XSS, "item_no": XSS, "section_id": XSS, "section_title": XSS,
            "skill": XSS, "item_type": "drawing", "prompt": XSS, "bullet_points": [],
            "word_min": None, "student_answer": XSS, "writing_text": None,
            "correct_answer": None, "is_correct": False, "partial": False, "note": XSS,
            "awarded": 0, "max_points": 1, "needs_review": True, "manual": False,
            "history": [],
            "drawing": {
                "asset_id": XSS, "mode": XSS, "square": None,
                "target": {
                    "mode": "lines", "square": {"x": 0.1, "y": 0.1, "w": 0.8, "h": 0.8},
                    "segments": [{"a": [0, 0], "b": [1, 1]}], "allow_transforms": XSS,
                },
                "w": 200, "h": 100, "strokes": [[[10, 10], [150, 80]], [[30, 30]]],
                "unreadable": False,
            },
        }
    )
    data.update(summary=XSS, report_status="failed", report_error=XSS, verdict_source="stored")
    return data


def test_dashboard_escapes_hostile_server_values(live_server: str) -> None:
    """A student named `<img onerror>` and a model id with a quote execute nothing.

    The hostile roster name is REAL data (added through the admin API, then a real
    attempt); the LLM-/device-sourced strings are injected by rewriting the admin
    API's JSON on the wire, so every renderer gets a payload in every string field.
    Also checks that a re-opened row shows "—" instead of the stale suspicion chip.
    """
    base_url = live_server
    token = _admin_json(base_url, "/admin/login", body={"password": PASSWORD})["token"]
    _admin_json(
        base_url,
        f"/admin/tests/{SEED_TEST_ID}/roster",
        token=token,
        body={"display_name": XSS_NAME},
    )
    evil = _start(base_url, XSS_NAME)
    _post_json(f"{base_url}/exam/attempts/{evil}/submit")
    bao = _start(base_url, "Bao")

    def _rewrite(route, transform) -> None:  # noqa: ANN001
        response = route.fetch()
        if response.status != 200:
            route.fulfill(response=response)
            return
        route.fulfill(response=response, json=transform(response.json()))

    def _hostile_list(rows: list[dict]) -> list[dict]:
        for row in rows:
            if row["attempt_id"] == evil:
                # A finalized attempt judged by a model whose id carries a quote.
                row.update(
                    suspicion_score=0.7, confidence=0.5, ai_assist_max=0.9,
                    verdict_model_id=XSS, report_status="failed", report_error=XSS,
                    top_rules=[XSS, "second" + XSS], verdict_legacy=False,
                )
            elif row["attempt_id"] == bao:
                # Re-opened by the teacher: the stored verdict is from the last submit.
                row.update(
                    report_status="reopened", attempt_status="in_progress",
                    suspicion_score=0.8, confidence=0.4, ai_assist_max=0.9,
                    verdict_model_id=XSS,
                )
        return rows

    try:
        with sync_api.sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context()
            context.route(
                f"**/admin/tests/{SEED_TEST_ID}/results",
                lambda route: _rewrite(route, _hostile_list),
            )
            context.route(
                f"**/admin/results/{evil}", lambda route: _rewrite(route, _hostile_detail)
            )
            context.route(
                f"**/admin/results/{evil}/report", lambda route: _rewrite(route, _poison)
            )
            context.route(
                f"**/admin/tests/{SEED_TEST_ID}", lambda route: _rewrite(route, _poison)
            )
            page = context.new_page()
            page_errors: list[str] = []
            page.on("pageerror", lambda exc: page_errors.append(str(exc)))
            page.on("dialog", lambda dialog: dialog.dismiss())

            def assert_clean(target, where: str) -> None:  # noqa: ANN001
                target.wait_for_timeout(300)  # give a stray onerror / onload time to fire
                assert target.evaluate(_PROBE) == _CLEAN, f"markup injected in {where}"

            page.goto(f"{base_url}/web/teacher.html")
            page.fill("#password", PASSWORD)
            page.click("#loginBtn")
            row = page.locator(f'#testsTable tr[data-test-id="{SEED_TEST_ID}"]')
            row.wait_for()
            row.locator('[data-act="menu"]').click()  # the row's «Действия ▾» menu
            row.locator('.row-menu [data-act="open"]').click()
            page.wait_for_function(
                "(n) => [...document.querySelectorAll('#rosterTable tbody td:first-child')]"
                ".some(e => e.textContent === n)",
                arg=XSS_NAME,
            )
            assert_clean(page, "the roster")
            page.click('#testTabs a[data-tab="results"]')
            page.wait_for_function(
                "() => document.querySelectorAll('#resultsTable tbody tr').length === 2"
            )

            # -- list: the name is text; the model id stays inside the title ------ #
            assert XSS_NAME in _names(page)
            evil_row = page.locator(f'#resultsTable tr[data-attempt="{evil}"]')
            chip = evil_row.locator(".susp-chip")
            assert chip.inner_text() == "0.70"
            # The rule titles (server data) stay inside the tooltip, as text.
            assert f"Главное: {XSS}; second{XSS}." in (chip.get_attribute("title") or "")
            assert evil_row.locator(".ai-mark").count() == 1
            ai_title = evil_row.locator(".ai-mark").get_attribute("title") or ""
            assert f"Gemini {XSS}" in ai_title
            assert evil_row.locator(".chip.bad", has_text="ошибка").get_attribute("title") == XSS
            # A re-opened attempt: "—" + a tooltip, never the previous submit's chip.
            bao_row = page.locator(f'#resultsTable tr[data-attempt="{bao}"]')
            assert bao_row.locator(".susp-chip").count() == 0
            assert bao_row.locator(".ai-mark").count() == 0
            stale = bao_row.locator(".susp-stale")
            assert stale.inner_text() == "—"
            assert "от прошлой сдачи" in (stale.get_attribute("title") or "")
            assert [c.strip() for c in bao_row.locator("td.susp").all_inner_texts()] == ["—", "—"]
            assert_clean(page, "the results list")

            # -- detail: verdict, writing cards, timeline, devices, breakdown ----- #
            evil_row.locator('[data-act="detail"]').click()
            page.locator("#detailBody section.integrity").wait_for()
            detail = page.locator("#detailBody")
            assert detail.locator(".verdict-error").count() == 1
            # Rule cards: title / explanation are text; a hostile severity falls back
            # to the weakest label and class; a card without a title shows its code.
            cards = detail.locator(".integrity .rule-card")
            assert cards.count() == 2
            assert cards.first.locator("h3").inner_text() == XSS
            assert cards.first.locator(".rule-explanation").inner_text() == XSS
            assert cards.first.locator(".rule-severity").inner_text() == "слабый сигнал"
            assert cards.first.get_attribute("data-rule") == XSS
            assert "sev-weak" in (cards.first.get_attribute("class") or "")
            assert cards.nth(1).locator("h3").inner_text() == "constructor"
            assert cards.nth(1).locator("button.rule-evidence").count() == 0  # no evidence
            # Its evidence button highlights the matching timeline row (and nothing runs).
            cards.first.locator("button.rule-evidence").click()
            assert detail.locator("table.timeline tr.tl-evidence").count() == 1
            assert XSS in detail.locator("table.timeline tr.tl-evidence").inner_text()
            # The second opinion: model id, signals and rationale are text too.
            opinion = detail.locator(".integrity .second-opinion")
            assert XSS in opinion.locator(".opinion-note").inner_text()
            flags = opinion.locator(".opinion-writing .chip.flag")
            assert flags.first.get_attribute("title") == XSS
            assert flags.first.inner_text() == XSS  # an unknown code is shown raw, as text
            assert flags.nth(2).inner_text() == "constructor"  # not Object.prototype's
            assert detail.locator(".integrity-writing").count() >= 1
            assert XSS in detail.locator("table.timeline").inner_text()
            assert "<img src=x" in detail.inner_text()
            assert XSS_NAME in page.inner_text("#crumbs")  # the name in the breadcrumbs
            assert_clean(page, "the attempt detail")

            # -- the drawing lightbox (student vs reference) ---------------------- #
            card = detail.locator(".dr-card").first
            assert card.locator(".dr-ref .dr-target line").count() == 1
            assert detail.locator("table.breakdown .dr-ref").count() == 1
            card.locator(".dr-student [data-dr-open]").click()
            page.locator("#lightbox").wait_for(state="visible")
            assert XSS in page.inner_text("#lbTitle")
            assert XSS in page.inner_text("#lbBody .lb-note")
            src = page.locator("#lbBody img").first.get_attribute("src") or ""
            assert src.startswith("/assets/") and "/" not in src[len("/assets/"):]
            assert_clean(page, "the drawing lightbox")
            page.keyboard.press("Escape")
            page.locator("#lightbox").wait_for(state="hidden")

            # -- test review (item prompts, options, stimulus, asset ids) --------- #
            page.click('#testTabs a[data-tab="view"]')
            page.locator("#testViewBody .tv-sec").first.wait_for()
            assert "<img src=x" in page.inner_text("#testViewBody")
            for src in page.eval_on_selector_all(
                "#testViewBody img, #testViewBody audio",
                "els => els.map(e => e.getAttribute('src'))",
            ):
                # An asset id is one encoded path segment: it cannot leave /assets/.
                assert src.startswith("/assets/") and "/" not in src[len("/assets/"):]
                assert "<" not in src and '"' not in src
            assert_clean(page, "the test review")

            # -- printable report (its own page + its own esc) -------------------- #
            page.click('#testTabs a[data-tab="results"]')
            evil_row.wait_for()
            with page.expect_popup() as popup_info:
                evil_row.locator('[data-act="print"]').click()
            report = popup_info.value
            report.locator("#page h1").wait_for()
            assert XSS_NAME in report.inner_text("#page h1")
            assert "<img src=x" in report.inner_text("#page")
            assert_clean(report, "the print report")
            assert_clean(page, "the dashboard after the report opened")

            # -- PIN cards (their own page + their own esc) ----------------------- #
            page.click('#testTabs a[data-tab="students"]')
            page.locator("#pinCardsBtn").wait_for(state="visible")
            with page.expect_popup() as popup_info:
                page.click("#pinCardsBtn")
            cards_page = popup_info.value
            cards_page.locator(".card").first.wait_for()
            assert XSS_NAME in cards_page.inner_text("#pages")
            assert_clean(cards_page, "the PIN cards")

            # -- the bank: titles, tags, level / year filters, the row menu -------- #
            context.route("**/admin/tests", lambda route: _rewrite(route, _poison))
            page.click("#navTests")
            bank_row = page.locator("#testsTable tbody tr").first
            bank_row.wait_for()
            assert XSS in bank_row.locator(".test-link").inner_text()
            assert XSS in page.inner_text("#bankLevel")  # an unknown level, as text
            bank_row.locator('[data-act="menu"]').click()
            bank_row.locator(".row-menu").wait_for(state="visible")
            for href in bank_row.locator(".row-menu a").evaluate_all(
                "els => els.map(e => e.getAttribute('href'))"
            ):
                assert href.startswith("#/test/") and "<" not in href and '"' not in href
            assert_clean(page, "the bank and its row menu")
            assert page_errors == []

            browser.close()
    except PlaywrightError as exc:  # pragma: no cover - environment-dependent
        if "Executable doesn't exist" in str(exc) or "playwright install" in str(exc):
            pytest.skip(f"Chromium not installed: {exc}")
        raise


def _synthetic_bank(rows: list[dict]) -> list[dict]:
    """The real bank + four fabricated tests (copies of the seed's sections) so the
    level / year filters and the sorts have something to work on (client-side only)."""
    seed_test = next(t for t in rows if t["id"] == SEED_TEST_ID)

    def clone(test_id: str, title: str, level: str, status: str = "published") -> dict:
        t = json.loads(json.dumps(seed_test))
        t.update(id=test_id, title=title, level=level, status=status)
        t.update(opens_at=None, closes_at=None)
        return t

    return [
        *rows,
        clone("syn-b1-2020", "B1 Preliminary 2020 (sample)", "B1_PRELIMINARY", "draft"),
        clone("syn-movers", "Movers 2018 Vol 1 (sample)", "A1_MOVERS"),
        clone("syn-iq", "Synthetic IQ", "IQ"),
        clone("syn-c1-2022", "C1 Advanced 2022", "C1_ADVANCED"),
    ]


def _bank_ids(page: object) -> list[str]:
    return page.eval_on_selector_all(  # type: ignore[attr-defined]
        "#testsTable tbody tr", "rows => rows.map(r => r.dataset.testId)"
    )


def test_bank_menu_tags_filters_and_sort(live_server: str) -> None:
    """The bank: one «Действия ▾» menu per row (Esc / outside click close it, one at a
    time, never clipped, actions work from it), the contents tags + minutes under
    each title, no window chip for an unrestricted test, level / year filters, the
    three sorts, the search, «Ничего не найдено», and the choices remembered."""
    base_url = live_server
    try:
        with sync_api.sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page()
            page_errors: list[str] = []
            page.on("pageerror", lambda exc: page_errors.append(str(exc)))

            def _bank(route) -> None:  # noqa: ANN001
                response = route.fetch()
                route.fulfill(response=response, json=_synthetic_bank(response.json()))

            page.route("**/admin/tests", _bank)
            page.goto(f"{base_url}/web/teacher.html")
            page.fill("#password", PASSWORD)
            page.click("#loginBtn")
            seed_row = page.locator(f'#testsTable tr[data-test-id="{SEED_TEST_ID}"]')
            seed_row.wait_for()

            # -- what each test contains ------------------------------------------ #
            tags = seed_row.locator(".test-meta .tag.paper").all_inner_texts()
            assert tags == ["Reading & Writing", "Listening"]
            assert "30 мин" in seed_row.locator(".test-meta .tag.mins").inner_text()
            assert seed_row.locator(".win-chip").count() == 0  # unrestricted: no chip
            assert seed_row.locator(".t-year").inner_text() == "без года"
            b1 = page.locator('#testsTable tr[data-test-id="syn-b1-2020"]')
            assert b1.locator(".tag.paper").all_inner_texts() == [
                "Reading",
                "Listening",
                "Writing",
            ]
            assert b1.locator(".t-year").inner_text() == "2020"
            c1 = page.locator('#testsTable tr[data-test-id="syn-c1-2022"]')
            assert c1.locator(".tag.paper").first.inner_text() == "Reading & Use of English"
            iq = page.locator('#testsTable tr[data-test-id="syn-iq"]')
            assert iq.locator(".tag.paper").all_inner_texts() == ["IQ · 4 субтеста"]
            assert "черновик" in b1.locator(".t-status").inner_text()  # status stays as info

            # -- sorts: level (default, CEFR order, IQ last), year, title ---------- #
            assert _bank_ids(page) == [
                "syn-movers",
                SEED_TEST_ID,
                "syn-b1-2020",
                "syn-c1-2022",
                "syn-iq",
            ]
            page.select_option("#bankSort", "year")
            assert _bank_ids(page) == [
                "syn-c1-2022",
                "syn-b1-2020",
                "syn-movers",
                SEED_TEST_ID,
                "syn-iq",
            ]
            page.select_option("#bankSort", "title")
            assert _bank_ids(page) == [
                SEED_TEST_ID,
                "syn-b1-2020",
                "syn-c1-2022",
                "syn-movers",
                "syn-iq",
            ]

            # -- filters + search ------------------------------------------------- #
            levels = page.locator("#bankLevel option").all_inner_texts()
            assert levels[0] == "Все уровни" and levels[-1] == "IQ-тест"
            years = page.locator("#bankYear option").all_inner_texts()
            assert years == ["Все годы", "2022", "2020", "2018", "без года"]
            page.select_option("#bankLevel", "B1_PRELIMINARY")
            assert _bank_ids(page) == ["syn-b1-2020"]
            page.select_option("#bankLevel", "")
            page.select_option("#bankYear", "none")
            assert _bank_ids(page) == [SEED_TEST_ID, "syn-iq"]
            page.select_option("#bankYear", "2018")
            assert _bank_ids(page) == ["syn-movers"]
            page.select_option("#bankYear", "")
            page.fill("#bankSearch", "zzz")
            assert _bank_ids(page) == []
            assert page.locator("#bankNoMatch").is_visible()
            page.fill("#bankSearch", "movers")
            assert _bank_ids(page) == ["syn-movers"]
            assert page.locator("#bankNoMatch").is_hidden()
            # Remembered for this viewer (localStorage) across a reload.
            page.select_option("#bankLevel", "A1_MOVERS")
            page.reload()
            page.locator('#testsTable tr[data-test-id="syn-movers"]').wait_for()
            assert page.input_value("#bankSearch") == "movers"
            assert page.input_value("#bankLevel") == "A1_MOVERS"
            assert page.input_value("#bankSort") == "title"
            page.fill("#bankSearch", "")
            page.select_option("#bankLevel", "")
            page.select_option("#bankSort", "level")
            assert len(_bank_ids(page)) == 5

            # -- the row menu ------------------------------------------------------ #
            btn = seed_row.locator('[data-act="menu"]')
            menu = seed_row.locator(".row-menu")
            assert btn.get_attribute("aria-haspopup") == "menu"
            assert menu.is_hidden()
            hrefs = dict(
                menu.locator("a").evaluate_all(
                    "els => els.map(e => [e.dataset.act, e.getAttribute('href')])"
                )
            )
            pages = {"open": "students", "results": "results", "view": "view", "edit": "edit"}
            assert hrefs == {a: f"#/test/{SEED_TEST_ID}/{p}" for a, p in pages.items()}
            # Published: link + unpublish; a draft has neither.
            assert menu.locator('[data-act="link"]').count() == 1
            assert menu.locator('[data-act="unpublish"]').count() == 1
            assert b1.locator('.row-menu [data-act="link"]').count() == 0
            assert b1.locator('.row-menu [data-act="unpublish"]').count() == 0
            btn.click()
            menu.wait_for(state="visible")
            assert btn.get_attribute("aria-expanded") == "true"
            # Not clipped: the whole menu is inside the viewport.
            box = menu.bounding_box()
            vp = page.viewport_size
            assert box and vp and box["x"] >= 0 and box["y"] >= 0
            assert box["x"] + box["width"] <= vp["width"]
            assert box["y"] + box["height"] <= vp["height"]
            page.keyboard.press("Escape")
            menu.wait_for(state="hidden")
            assert btn.get_attribute("aria-expanded") == "false"
            assert page.evaluate("document.activeElement?.dataset.act") == "menu"
            # Outside click closes it; opening another closes the first.
            btn.click()
            menu.wait_for(state="visible")
            page.click("#testsPage h2")
            menu.wait_for(state="hidden")
            btn.click()
            b1.locator('[data-act="menu"]').click()
            b1.locator(".row-menu").wait_for(state="visible")
            assert menu.is_hidden()
            assert page.locator(".row-menu:not(.hidden)").count() == 1
            page.keyboard.press("Escape")

            # Actions from the menu: export (a download), then a page link.
            with page.expect_download() as dl:
                bank_action(page, SEED_TEST_ID, "export")
            assert dl.value.suggested_filename == f"{SEED_TEST_ID}.json"
            bank_action(page, SEED_TEST_ID, "results")
            page.locator("#resultsSection").wait_for(state="visible")
            assert page.locator(".row-menu:not(.hidden)").count() == 0

            # Phones: a card per test, the menu still fits, no sideways scroll.
            page.click("#navTests")
            seed_row.wait_for()
            if os.environ.get("BANK_SHOT"):  # optional: a desktop screenshot for review
                page.screenshot(path=os.environ["BANK_SHOT"].replace(".png", "-desktop.png"))
            page.set_viewport_size({"width": 390, "height": 844})
            btn.click()
            menu.wait_for(state="visible")
            box = menu.bounding_box()
            assert box and box["x"] >= 0 and box["x"] + box["width"] <= 390
            assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
            if os.environ.get("BANK_SHOT"):  # optional: a phone screenshot for review
                page.screenshot(path=os.environ["BANK_SHOT"])
            page.keyboard.press("Escape")
            assert page_errors == []
            browser.close()
    except PlaywrightError as exc:  # pragma: no cover - environment-dependent
        if "Executable doesn't exist" in str(exc) or "playwright install" in str(exc):
            pytest.skip(f"Chromium not installed: {exc}")
        raise


def test_pin_lock_banner_and_clear_button(live_server: str) -> None:
    """Someone types 5 wrong PINs on Anna's name: the roster view shows the wrong-PIN
    banner with Anna locked; «Снять блокировки» lifts it and Anna gets in at once."""
    base_url = live_server
    roster = _get_json(f"{base_url}/exam/tests/{SEED_TEST_ID}/roster")
    anna = next(e for e in roster if e["display_name"] == "Anna")  # type: ignore[union-attr]
    pin = next(r["pin"] for r in _teacher_roster(base_url) if r["display_name"] == "Anna")
    wrong = "ZZZZ" if pin != "ZZZZ" else "YYYY"
    codes = []
    for _ in range(5):
        req = urllib.request.Request(
            f"{base_url}/exam/roster/{anna['roster_entry_id']}/start",
            data=json.dumps({"pin": wrong}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            urllib.request.urlopen(req, timeout=5)
        except urllib.error.HTTPError as err:
            codes.append(err.code)
    assert codes == [403, 403, 403, 403, 429]
    try:
        with sync_api.sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page()
            page.goto(f"{base_url}/web/teacher.html")
            page.fill("#password", PASSWORD)
            page.click("#loginBtn")
            row = page.locator(f'#testsTable tr[data-test-id="{SEED_TEST_ID}"]')
            row.wait_for()
            row.locator('[data-act="menu"]').click()  # the row's «Действия ▾» menu
            row.locator('.row-menu [data-act="open"]').click()
            banner = page.locator("#pinAlert")
            banner.wait_for(state="visible")
            text = banner.inner_text()
            assert "Заблокированы:" in text and "Anna" in text
            assert "Anna — 5" in text
            assert pin not in text  # never a PIN in the banner
            page.click("#clearPinLocksBtn")
            page.wait_for_function(
                "() => [...document.querySelectorAll('.toast')]"
                ".some(t => t.textContent.includes('Блокировки сняты: учеников — 1'))"
            )
            page.wait_for_function(
                "() => !(document.querySelector('#pinAlert').textContent || '')"
                ".includes('Заблокированы')"
            )
            browser.close()
    except PlaywrightError as exc:  # pragma: no cover - environment-dependent
        if "Executable doesn't exist" in str(exc) or "playwright install" in str(exc):
            pytest.skip(f"Chromium not installed: {exc}")
        raise
    assert _start(base_url, "Anna")  # the right PIN works again right away
