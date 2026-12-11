#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""B4-1 机器验证：TencentDB Agent Memory Python SDK 发布包接口形状（离线）。

约束满足：
  - 用 ``python3 -I`` 运行（隔离模式，仅标准库 + 工作副本内 SDK 源码）；
  - 不下载依赖：SDK 唯一第三方依赖 httpx 以最小 fake 注入 sys.modules
    （离线环境未安装 httpx；所有测试均通过 SDK 的 stub 注入点走 fake transport，
    不会实例化真实 HttpStub，因此 fake httpx 只用于通过 import 阶段）；
  - 不访问外部 API：FakeTransport 本地模拟服务端应答 / 业务错误；
  - 正负矩阵：正确参数 / 错误 service key / 错误 user key / 空 team。

用法：
  python3 -I tools/b4-python-sdk-test.py [--evidence-dir DIR]
"""

from __future__ import annotations

import argparse
import asyncio
import inspect
import json
import sys
import types
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

TOOLS_DIR = Path(__file__).resolve().parent
WORKSPACE = TOOLS_DIR.parent
SDK_ROOT = WORKSPACE / "work" / "modules" / "python-sdk"
DEFAULT_EVIDENCE_ROOT = WORKSPACE / "evidence"

SCHEMA = "s4-b4-python-sdk-offline/v1"


# ---------------------------------------------------------------------------
# 最小 fake httpx（仅用于通过 import；真实传输路径不会被触发）
# ---------------------------------------------------------------------------

def _install_fake_httpx() -> None:
    fake = types.ModuleType("httpx")

    class _Client:  # pragma: no cover - 不应被实例化
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            raise RuntimeError("fake httpx.Client must not be instantiated in offline tests")

    class _AsyncClient:  # pragma: no cover - 不应被实例化
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            raise RuntimeError("fake httpx.AsyncClient must not be instantiated in offline tests")

    class _Response:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            self.status_code = 200
            self.headers: Dict[str, str] = {}
            self.text = ""

        def raise_for_status(self) -> None:
            return None

        def json(self) -> Dict[str, Any]:
            return {"code": 0, "data": {}}

    class _URL(str):
        pass

    fake.Client = _Client
    fake.AsyncClient = _AsyncClient
    fake.Response = _Response
    fake.URL = _URL
    sys.modules["httpx"] = fake


# ---------------------------------------------------------------------------
# FakeTransport：本地模拟服务端（含业务错误）
# ---------------------------------------------------------------------------

class FakeTransport:
    """同步 fake transport。mode 决定服务端行为：
    - ok               → 返回封装内层 data 字典（模拟 code=0 解包后）
    - bad_service_key  → 模拟服务端校验 service api_key 失败（40101）
    - bad_user_key     → 模拟服务端校验 user key 失败（40301）
    """

    def __init__(self, mode: str = "ok") -> None:
        self.mode = mode
        self.calls: List[Dict[str, Any]] = []
        self.closed = False

    def post(self, path: str, body: dict, timeout: Optional[float] = None) -> dict:
        self.calls.append({"path": path, "body": body, "timeout": timeout})
        if self.mode == "ok":
            return {"hits": [{"id": "atm-fake-1", "score": 0.99, "content": "fake hit"}],
                    "total": 1, "request_echo": body}
        if self.mode == "bad_service_key":
            from tencentdb_agent_memory.errors import TDAMError
            raise TDAMError(code=40101, message="invalid service api key",
                            request_id="req-fake-svc-1")
        if self.mode == "bad_user_key":
            from tencentdb_agent_memory.errors import TDAMError
            raise TDAMError(code=40301, message="invalid user key",
                            request_id="req-fake-usr-1",
                            details={"user_key_present": True})
        raise AssertionError(f"unknown fake transport mode: {self.mode}")

    def close(self) -> None:
        self.closed = True


class AsyncFakeTransport:
    """异步 fake transport，行为与 FakeTransport 对齐。"""

    def __init__(self, mode: str = "ok") -> None:
        self.mode = mode
        self.calls: List[Dict[str, Any]] = []
        self.closed = False

    async def post(self, path: str, body: dict, timeout: Optional[float] = None) -> dict:
        self.calls.append({"path": path, "body": body, "timeout": timeout})
        if self.mode == "ok":
            return {"hits": [{"id": "atm-fake-async-1", "score": 0.88}], "total": 1}
        if self.mode == "bad_service_key":
            from tencentdb_agent_memory.errors import TDAMError
            raise TDAMError(code=40101, message="invalid service api key",
                            request_id="req-fake-svc-async-1")
        if self.mode == "bad_user_key":
            from tencentdb_agent_memory.errors import TDAMError
            raise TDAMError(code=40301, message="invalid user key",
                            request_id="req-fake-usr-async-1")
        raise AssertionError(f"unknown fake async transport mode: {self.mode}")

    async def close(self) -> None:
        self.closed = True


class TestRecorder:
    def __init__(self) -> None:
        self.tests: List[Dict[str, Any]] = []

    def record(self, name: str, ok: bool, evidence: Optional[Dict[str, Any]] = None) -> None:
        entry: Dict[str, Any] = {"name": name, "status": "PASS" if ok else "FAIL"}
        if evidence is not None:
            entry["evidence"] = evidence
        self.tests.append(entry)
        print(f"[{'PASS' if ok else 'FAIL'}] {name}")

    @property
    def failed(self) -> int:
        return sum(1 for t in self.tests if t["status"] == "FAIL")


ISO = {"team_id": "team-b4", "agent_id": "agent-b4", "user_id": "user-b4"}


def main() -> int:
    parser = argparse.ArgumentParser(description="B4 python SDK offline validation")
    parser.add_argument("--evidence-dir", default=None,
                        help="evidence 输出目录（默认 evidence/b4-sdk-offline-<UTC时间戳>）")
    args = parser.parse_args()

    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    evidence_dir = Path(args.evidence_dir) if args.evidence_dir else DEFAULT_EVIDENCE_ROOT / f"b4-sdk-offline-{ts}"
    evidence_dir.mkdir(parents=True, exist_ok=True)

    rec = TestRecorder()

    # fake httpx 必须先于 SDK import 注入
    _install_fake_httpx()
    sys.path.insert(0, str(SDK_ROOT))

    import tencentdb_agent_memory as tam
    import tencentdb_agent_memory.v2 as v2
    import tencentdb_agent_memory.v3 as v3
    from tencentdb_agent_memory.errors import ParamError, TDAMError

    # -- 1. 包级 import surface -------------------------------------------
    top_level_ok = (
        tam.MemoryClient is v2.MemoryClient
        and tam.AsyncMemoryClient is v2.AsyncMemoryClient
        and tam.TDAMError is TDAMError
        and tam.ParamError is ParamError
        and set(tam.__all__) == {"MemoryClient", "AsyncMemoryClient", "TDAMError", "ParamError"}
    )
    rec.record("package-top-level-import-surface", top_level_ok,
               {"__all__": sorted(tam.__all__), "defaultClient": "v2"})

    # -- 2. v3 子包 import surface -----------------------------------------
    expected_v3 = {
        "MemoryClient", "AsyncMemoryClient", "MetadataClient", "AsyncMetadataClient",
        "MemoryPromptClient", "AsyncMemoryPromptClient",
        "MemoryGenerationLogClient", "AsyncMemoryGenerationLogClient",
        "SkillClient", "AsyncSkillClient",
        "SKILL_ERROR_CODE", "encode_utf8", "encode_base64",
    }
    rec.record("v3-subpackage-import-surface", set(v3.__all__) == expected_v3,
               {"__all__": sorted(v3.__all__)})

    # -- 3. search_atomic 调用签名 ------------------------------------------
    sig = inspect.signature(v3.MemoryClient.search_atomic)
    params = list(sig.parameters.values())
    sig_ok = (
        len(params) >= 1
        and params[0].name == "self"
        and params[1].name == "query"
        and params[1].kind == inspect.Parameter.POSITIONAL_OR_KEYWORD
        and all(p.kind == inspect.Parameter.KEYWORD_ONLY for p in params[2:])
        and set(sig.parameters) >= {"query", "char_budget", "limit", "type",
                                    "time_start", "time_end", "session_id"}
    )
    rec.record("search-atomic-signature", sig_ok,
               {"parameters": [str(p) for p in params]})

    # -- 4. 正例：search_atomic 请求形状 ------------------------------------
    stub = FakeTransport("ok")
    client = v3.MemoryClient(stub=stub, **ISO)
    out = client.search_atomic("q-b4", limit=5, type="fact")
    call = stub.calls[-1]
    body = call["body"]
    positive_ok = (
        call["path"] == "/v3/atomic/search"
        and body.get("team_id") == ISO["team_id"]
        and body.get("agent_id") == ISO["agent_id"]
        and body.get("user_id") == ISO["user_id"]
        and body.get("query") == "q-b4"
        and body.get("limit") == 5
        and body.get("type") == "fact"
        and "session_id" not in body          # 未绑定 session 时不得下发
        and "char_budget" not in body
        and out["total"] == 1                  # 传输层结果原样上抛
    )
    rec.record("positive-search-atomic-request-shape", positive_ok,
               {"path": call["path"], "body": body})

    # -- 5. with_isolation：session 绑定 / 覆盖 / 清除 ------------------------
    c2 = client.with_isolation(session_id="sess-b4")
    c2.search_atomic("q2")
    body2 = stub.calls[-1]["body"]
    c3 = c2.with_isolation(session_id=None)
    c3.search_atomic("q3")
    body3 = stub.calls[-1]["body"]
    iso_ok = (
        body2.get("session_id") == "sess-b4"
        and "session_id" not in body3
        and c2._stub is stub                       # clone 共享 transport
    )
    rec.record("with-isolation-session-override-and-clear", iso_ok,
               {"boundSessionBody": body2.get("session_id"), "clearedSessionAbsent": "session_id" not in body3})

    # -- 6. 负例：错误 service key → TDAMError(40101) -----------------------
    stub_bad = FakeTransport("bad_service_key")
    client_bad = v3.MemoryClient(stub=stub_bad, **ISO)
    svc_ok = False
    svc_evidence: Dict[str, Any] = {}
    try:
        client_bad.search_atomic("q")
    except TDAMError as e:
        svc_ok = e.code == 40101 and "service api key" in e.message and e.request_id == "req-fake-svc-1"
        svc_evidence = {"raised": "TDAMError", "code": e.code, "requestId": e.request_id}
    except Exception as e:  # noqa: BLE001
        svc_evidence = {"raised": type(e).__name__}
    rec.record("negative-wrong-service-key-raises-tdamerror", svc_ok, svc_evidence)

    # -- 7. 负例：错误 user key → TDAMError(40301, details) ------------------
    stub_usr = FakeTransport("bad_user_key")
    client_usr = v3.MemoryClient(stub=stub_usr, **ISO)
    usr_ok = False
    usr_evidence: Dict[str, Any] = {}
    try:
        client_usr.search_atomic("q")
    except TDAMError as e:
        usr_ok = (e.code == 40301 and e.details == {"user_key_present": True})
        usr_evidence = {"raised": "TDAMError", "code": e.code, "details": e.details}
    except Exception as e:  # noqa: BLE001
        usr_evidence = {"raised": type(e).__name__}
    rec.record("negative-wrong-user-key-raises-tdamerror-with-details", usr_ok, usr_evidence)

    # -- 8. 负例：空 team / agent / user → ParamError（构造期） --------------
    empties: Dict[str, str] = {}
    for field in ("team_id", "agent_id", "user_id"):
        kwargs = dict(ISO)
        kwargs[field] = ""
        try:
            v3.MemoryClient(stub=FakeTransport("ok"), **kwargs)
        except ParamError:
            empties[field] = "ParamError"
        except Exception as e:  # noqa: BLE001
            empties[field] = type(e).__name__
    empty_ok = all(v == "ParamError" for v in empties.values())
    rec.record("negative-empty-team-agent-user-raise-paramerror", empty_ok, empties)

    # -- 9. 负例：delete_atomic 空 ids → ParamError（客户端预校验） ----------
    del_ok = False
    try:
        client.delete_atomic([])
    except ParamError:
        del_ok = True
    except Exception:  # noqa: BLE001
        del_ok = False
    rec.record("negative-delete-atomic-empty-ids-raises-paramerror", del_ok,
               {"ids": "[]"})

    # -- 10. 异步正例：AsyncMemoryClient.search_atomic ----------------------
    async def _async_positive() -> Dict[str, Any]:
        astub = AsyncFakeTransport("ok")
        aclient = v3.AsyncMemoryClient(stub=astub, **ISO)
        res = await aclient.search_atomic("async-q", limit=3)
        call = astub.calls[-1]
        await aclient.close()
        return {
            "path": call["path"],
            "body": call["body"],
            "total": res.get("total"),
            "closed": astub.closed,
        }

    a_res = asyncio.run(_async_positive())
    async_ok = (
        a_res["path"] == "/v3/atomic/search"
        and a_res["body"]["query"] == "async-q"
        and a_res["body"]["limit"] == 3
        and a_res["total"] == 1
        and a_res["closed"] is True
    )
    rec.record("async-search-atomic-positive", async_ok, a_res)

    # -- 11. 异步负例：错误 user key 传播 ------------------------------------
    async def _async_negative() -> Dict[str, Any]:
        astub = AsyncFakeTransport("bad_user_key")
        aclient = v3.AsyncMemoryClient(stub=astub, **ISO)
        try:
            await aclient.search_atomic("q")
        except TDAMError as e:
            return {"raised": "TDAMError", "code": e.code}
        return {"raised": "none"}

    a_neg = asyncio.run(_async_negative())
    rec.record("async-negative-wrong-user-key-propagates", a_neg == {"raised": "TDAMError", "code": 40301}, a_neg)

    # -- 12. TDAMError 属性形状 ----------------------------------------------
    err = TDAMError(code=40901, message="stale", request_id="r-1", details={"current_version": 7})
    err_ok = (err.code == 40901 and err.message == "stale" and err.request_id == "r-1"
              and err.details == {"current_version": 7} and "40901" in str(err))
    rec.record("tdamerror-attribute-shape", err_ok,
               {"str": str(err), "details": err.details})

    result = {
        "schema": SCHEMA,
        "date": datetime.now(timezone.utc).date().isoformat(),
        "scope": "B4-1 Python SDK 发布包 public surface（import/初始化/searchAtomic 签名/错误处理）；fake httpx + 本地 fake transport，零外部网络",
        "productionChanged": False,
        "externalCalls": 0,
        "sdkRoot": str(SDK_ROOT),
        "python": sys.version.split()[0],
        "tests": rec.tests,
        "summary": {
            "total": len(rec.tests),
            "passed": len(rec.tests) - rec.failed,
            "failed": rec.failed,
        },
    }
    (evidence_dir / "python-result.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(f"\nB4-python overall: {'PASS' if rec.failed == 0 else 'FAIL'} "
          f"({len(rec.tests) - rec.failed}/{len(rec.tests)}) -> {evidence_dir / 'python-result.json'}")
    return 0 if rec.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
