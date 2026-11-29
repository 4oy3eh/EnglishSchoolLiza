"""Playwright helpers for the teacher dashboard (`apps/web/teacher.html`)."""

from __future__ import annotations

from typing import Any


def bank_action(page: Any, test_id: str, act: str) -> None:
    """Open a bank row's «Действия ▾» menu and click its `data-act` entry.

    The bank (the «Тесты» page, `#/`) must be showing; every row action lives in that
    one menu (page links: open / results / view / edit; buttons: export / link /
    unpublish / delete).
    """
    row = page.locator(f'#testsTable tr[data-test-id="{test_id}"]')
    row.wait_for()
    row.locator('[data-act="menu"]').click()
    entry = row.locator(f'.row-menu [data-act="{act}"]')
    entry.wait_for()
    entry.click()
