"""Exercise the local conftest on its own, before function-scoped redirection."""
from pathlib import Path
import runpy

import pytest


@pytest.fixture(scope="module")
def session_paths():
    checks = Path(__file__).parents[1] / "hosted_test" / "test_suite_home.py"
    runpy.run_path(str(checks))["resolve_suite_paths"]()


def test_local_paths(session_paths):
    assert Path.home() == pytest._cairn_hermes_home
