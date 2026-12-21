"""Check what survives setup and privacy checks, including deferred work."""
from collections import deque
from contextlib import ExitStack
from functools import partial
import gc
import sys
from types import CellType, FunctionType, MethodType, ModuleType, SimpleNamespace

import pytest

import test_privacy as privacy_cases
import test_public_signals as signals


def assert_no_retained_canary(provider, canary):
    def namespace(cls):
        return type.__dict__["__dict__"].__get__(cls)

    package = namespace(type(provider))["__module__"]
    pending = deque([(provider, 0)])
    seen = set()
    receivers = set()

    def belongs(name):
        return type(name) is str and (name == package or name.startswith(package + "."))

    for name, module in sys.modules.copy().items():
        if belongs(name) and type(module) is ModuleType:
            pending.extend((v, 0) for k, v in vars(module).items() if k != "__builtins__")

    while pending:
        value, depth = pending.popleft()
        # A foreign object's storage becomes reachable when we find its bound method.
        is_receiver = id(value) in receivers
        visit = (id(value), is_receiver)
        if visit in seen:
            continue
        seen.add(visit)
        kind = type(value)
        if kind is str:
            if canary in value:
                pytest.fail("plugin retained a text canary")
            continue
        if kind is bytes or kind is bytearray:
            if canary.encode() in value:
                pytest.fail("plugin retained a binary canary")
            continue
        if depth >= 24:
            continue

        # Only inspect storage. Do not call callbacks, properties, custom iterators or repr.
        if kind is partial:
            children = (value.func, value.args, value.keywords, value.__dict__)
        elif kind is MethodType:
            receivers.add(id(value.__self__))
            children = (value.__self__, value.__func__)
        elif kind is FunctionType:
            children = (value.__closure__, value.__defaults__, value.__kwdefaults__, value.__dict__)
        elif kind is CellType:
            children = gc.get_referents(value)  # Empty cells have no referents.
        elif kind is staticmethod or kind is classmethod:
            children = (value.__func__,)
        elif issubclass(kind, dict):
            children = (part for pair in dict.items(value) for part in pair)
        elif issubclass(kind, (list, tuple, set, frozenset, SimpleNamespace)):
            children = gc.get_referents(value)
        elif issubclass(kind, type):
            attributes = namespace(value)
            if not belongs(attributes.get("__module__")):
                continue
            children = attributes.values()
        elif kind is not ModuleType and (is_receiver or belongs(namespace(kind).get("__module__"))):
            children = gc.get_referents(value)
        else:
            continue
        pending.extend((child, depth + 1) for child in children)


@pytest.mark.parametrize("rollback", [False, True])
def test_setup_retention(install, cloud, monkeypatch, caplog, capsys, rollback):
    providers = []

    def observe_install(**kwargs):
        result = install(**kwargs)
        providers.append(result[1])
        return result

    signals.test_setup_argument(observe_install, cloud, monkeypatch, caplog, capsys, rollback)
    provider, = providers
    assert_no_retained_canary(provider, "synthetic-setup-value")


@pytest.mark.parametrize("where", ["process", "scope", "file", "second", "snapshot"])
def test_inspection_retention(install, cloud, monkeypatch, capsys, caplog, where):
    home, provider, _, hosted = install()
    ready = home, provider, hosted.privacy
    privacy_cases.test_dashboard_public_url(ready, cloud, monkeypatch, capsys, caplog, where)
    assert_no_retained_canary(provider, "dashboard-canary.invalid")


@pytest.mark.parametrize("stack_first", [True, False])
def test_foreign_receiver(stack_first):
    class Provider:
        pass

    def save_config(config):
        raise AssertionError("unexpected execution")

    provider = Provider()
    marker = "synthetic-retry-value"
    config = {"model": {"api_key": marker}}
    stack = ExitStack()
    stack.on_retry = partial(save_config, config)
    if stack_first:
        provider._stack = stack
        provider._finish = stack.close
    else:
        provider._finish = stack.close
        provider._stack = stack

    with pytest.raises(pytest.fail.Exception, match="plugin retained a text canary"):
        assert_no_retained_canary(provider, marker)


def test_callable_links():
    marker = "synthetic-deferred-value"

    def callback(self, *, saved=marker):
        raise AssertionError("unexpected execution")

    class Holder:
        def __getattribute__(self, name):
            raise AssertionError("custom attribute access")

    holder = Holder()
    holder.cycle = holder
    assert_no_retained_canary(holder, marker)
    for link in (
        partial(lambda: None, marker), partial(lambda: None, saved=marker), partial(callback),
        lambda: marker, lambda saved=marker: None, MethodType(callback, holder),
        MethodType(lambda self: None, {"saved": marker}),
    ):
        holder.link = link
        with pytest.raises(pytest.fail.Exception, match="retained"):
            assert_no_retained_canary(holder, marker)
