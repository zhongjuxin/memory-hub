#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""B3 机器验证：自建合成 git 仓库 + Knowledge codegraph 索引接口离线模拟。

全程纯本地、零外部网络、零付费：
  1. 在 /tmp 全新空目录初始化 git 仓库（不克隆任何外部 repo）；
  2. 写入 5 个 .py/.ts 源文件，含已知调用链 a->b, b->c/helper, c->d, tsA->tsB->tsC；
  3. git commit 提交基线；
  4. 离线模拟 Knowledge codegraph 索引/查询契约（routes/code-graph.ts 的
     search / callers / callees 语义），验证调用链边与反向查询；
  5. 输出 JSON 结果到 evidence 目录（result.json + synthetic-src/ 留档）。

用法：
  python3 -I tools/b3-synthetic-repo.py [--evidence-dir DIR] [--keep-repo]

退出码：0 = 全部 PASS；1 = 存在 FAIL。
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

TOOLS_DIR = Path(__file__).resolve().parent
WORKSPACE = TOOLS_DIR.parent
DEFAULT_EVIDENCE_ROOT = WORKSPACE / "evidence"

SCHEMA = "s4-b3-synthetic-repo/v1"

# 已知调用链（索引结果必须精确命中这些边）
EXPECTED_EDGES = {
    ("a", "b"),
    ("b", "c"),
    ("b", "helper"),
    ("c", "d"),
    ("tsA", "tsB"),
    ("tsB", "tsC"),
}

SOURCE_FILES: Dict[str, str] = {
    "src/alpha.py": '''"""Entry module — a() is the chain root."""
from beta import b


def a() -> str:
    return b()
''',
    "src/beta.py": '''"""Middle module — b() fans out to c() and helper()."""
from gamma import c
from delta import helper


def b() -> str:
    return c() + "|" + helper()
''',
    "src/gamma.py": '''"""Tail module — c() delegates to d()."""
from delta import d


def c() -> str:
    return d()
''',
    "src/delta.py": '''"""Leaf module — d() and helper() terminate the chain."""


def d() -> str:
    return "leaf-d"


def helper() -> str:
    return "leaf-helper"
''',
    "src/chain.ts": '''/** TypeScript chain — tsA -> tsB -> tsC. */
export function tsA(): number {
  return tsB();
}
export function tsB(): number {
  return tsC();
}
export function tsC(): number {
  return 42;
}
''',
}


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------

class TestRecorder:
    """记录 PASS/FAIL，与 b2 evidence 的 tests 结构保持一致。"""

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


def run_git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True, text=True, check=check,
    )


# ---------------------------------------------------------------------------
# 离线 codegraph 模拟（对应 knowledge routes/code-graph.ts 查询契约）
# ---------------------------------------------------------------------------

_DEF_PY = re.compile(r"^(\s*)def ([A-Za-z_]\w*)\(")
_DEF_TS = re.compile(r"^(?:export\s+)?function ([A-Za-z_]\w*)\(")
_CALL = re.compile(r"\b([A-Za-z_]\w*)\s*\(")


def _extract_functions(path: Path, text: str) -> List[Dict[str, Any]]:
    """按行块切分函数体，返回 [{name, file, line, body}]。"""
    funcs: List[Dict[str, Any]] = []
    lines = text.splitlines()
    if path.suffix == ".py":
        starts = [i for i, ln in enumerate(lines) if _DEF_PY.match(ln)]
        for idx, start in enumerate(starts):
            indent = len(_DEF_PY.match(lines[start]).group(1))  # type: ignore[union-attr]
            end = len(lines)
            for j in range(start + 1, len(lines)):
                m = _DEF_PY.match(lines[j])
                if m and len(m.group(1)) <= indent:
                    end = j
                    break
            funcs.append({
                "name": _DEF_PY.match(lines[start]).group(2),  # type: ignore[union-attr]
                "file": str(path),
                "line": start + 1,
                "body": "\n".join(lines[start + 1:end]),
            })
    elif path.suffix == ".ts":
        starts = [i for i, ln in enumerate(lines) if _DEF_TS.match(ln)]
        for idx, start in enumerate(starts):
            end = starts[idx + 1] if idx + 1 < len(starts) else len(lines)
            funcs.append({
                "name": _DEF_TS.match(lines[start]).group(1),  # type: ignore[union-attr]
                "file": str(path),
                "line": start + 1,
                "body": "\n".join(lines[start + 1:end]),
            })
    return funcs


class OfflineCodeGraph:
    """Knowledge code-graph 查询接口的离线模拟。

    只实现本验证需要的 search / callers / callees 语义：
    - search(symbol)：按名字前缀找节点，返回 {file, line}；
    - callers(symbol)：谁调用了 symbol；
    - callees(symbol)：symbol 调用了谁。
    模拟的是索引「完成之后」的查询契约，不模拟真实引擎的解析精度。
    """

    def __init__(self, repo: Path) -> None:
        self.nodes: List[Dict[str, Any]] = []
        self.edges: set = set()
        symbols: Dict[str, Dict[str, Any]] = {}
        for f in sorted(repo.rglob("*")):
            if f.suffix not in (".py", ".ts") or not f.is_file():
                continue
            for fn in _extract_functions(f, f.read_text(encoding="utf-8")):
                fn["file"] = str(Path(fn["file"]).relative_to(repo))
                self.nodes.append(fn)
                symbols[fn["name"]] = fn
        for fn in self.nodes:
            for callee in set(_CALL.findall(fn["body"])):
                if callee in symbols and callee != fn["name"]:
                    self.edges.add((fn["name"], callee))

    def search(self, query: str) -> List[Dict[str, Any]]:
        return [
            {"symbol": n["name"], "file": n["file"], "line": n["line"]}
            for n in self.nodes if n["name"].startswith(query)
        ]

    def callers(self, symbol: str) -> List[str]:
        return sorted(src for src, dst in self.edges if dst == symbol)

    def callees(self, symbol: str) -> List[str]:
        return sorted(dst for src, dst in self.edges if src == symbol)


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description="B3 synthetic git repo validation")
    parser.add_argument("--evidence-dir", default=None,
                        help="evidence 输出目录（默认 evidence/b3-synthetic-repo-<UTC时间戳>）")
    parser.add_argument("--keep-repo", action="store_true", help="保留 /tmp 合成仓库不清理")
    args = parser.parse_args()

    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    evidence_dir = Path(args.evidence_dir) if args.evidence_dir else DEFAULT_EVIDENCE_ROOT / f"b3-synthetic-repo-{ts}"
    evidence_dir.mkdir(parents=True, exist_ok=True)

    rec = TestRecorder()
    repo: Optional[Path] = None
    graph: Optional[OfflineCodeGraph] = None
    commit_hash = ""
    git_log = ""

    try:
        # -- 步骤 1：/tmp 全新空目录初始化 git 仓库 -------------------------
        repo = Path(tempfile.mkdtemp(prefix="b3-synthetic-repo-", dir="/tmp"))
        fresh_entries = list(repo.iterdir())
        init = subprocess.run(["git", "-C", str(repo), "init", "-q", "-b", "main"],
                              capture_output=True, text=True)
        run_git(repo, "config", "user.name", "b3-machine-validation")
        run_git(repo, "config", "user.email", "b3-machine-validation@example.invalid")
        run_git(repo, "config", "commit.gpgsign", "false")
        inside = run_git(repo, "rev-parse", "--is-inside-work-tree").stdout.strip()
        rec.record(
            "fresh-empty-dir-git-init",
            init.returncode == 0 and fresh_entries == [] and inside == "true",
            {"tmpDir": str(repo), "wasEmptyBeforeInit": fresh_entries == [],
             "isInsideWorkTree": inside, "networkAccess": "none (local init)"},
        )

        # -- 步骤 2：写入 5 个含已知调用链的源文件 ---------------------------
        for rel, content in SOURCE_FILES.items():
            target = repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        written = sorted(
            str(p.relative_to(repo))
            for p in repo.rglob("*")
            if p.is_file() and ".git" not in p.relative_to(repo).parts
        )
        rec.record(
            "five-source-files-with-known-callchain",
            sorted(SOURCE_FILES.keys()) == written and all((repo / f).stat().st_size > 0 for f in written),
            {"files": written, "expectedChain": ["a->b", "b->c", "b->helper", "c->d", "tsA->tsB", "tsB->tsC"]},
        )

        # -- 步骤 3：git commit ---------------------------------------------
        run_git(repo, "add", "-A")
        run_git(repo, "commit", "-qm", "b3 synthetic baseline: known call chain a->b->c->d, tsA->tsB->tsC")
        commit_count = run_git(repo, "rev-list", "--count", "HEAD").stdout.strip()
        dirty = run_git(repo, "status", "--porcelain").stdout.strip()
        commit_hash = run_git(repo, "rev-parse", "HEAD").stdout.strip()
        git_log = run_git(repo, "log", "--stat", "--oneline").stdout
        rec.record(
            "single-commit-created-clean-tree",
            commit_count == "1" and dirty == "",
            {"commitCount": commit_count, "statusPorcelain": dirty or "(clean)", "commit": commit_hash[:12]},
        )
        tracked = sorted(run_git(repo, "ls-files").stdout.split())
        rec.record(
            "all-five-files-tracked-by-git",
            tracked == sorted(SOURCE_FILES.keys()),
            {"tracked": tracked},
        )

        # -- 步骤 4：Knowledge codegraph 索引接口离线模拟 --------------------
        graph = OfflineCodeGraph(repo)
        edges_found = {tuple(e) for e in graph.edges}
        rec.record(
            "codegraph-offline-index-discovers-all-expected-edges",
            edges_found == EXPECTED_EDGES,
            {"expected": sorted(list(e) for e in EXPECTED_EDGES),
             "found": sorted(list(e) for e in edges_found),
             "nodesIndexed": len(graph.nodes)},
        )
        rec.record(
            "codegraph-callers-callees-contract",
            graph.callers("c") == ["b"]
            and graph.callees("b") == ["c", "helper"]
            and graph.callers("tsC") == ["tsB"]
            and graph.callees("tsA") == ["tsB"]
            and graph.callers("a") == [],
            {"callers(c)": graph.callers("c"), "callees(b)": graph.callees("b"),
             "callers(tsC)": graph.callers("tsC"), "callers(a)": graph.callers("a")},
        )
        hit_a = graph.search("a")
        hit_helper = graph.search("helper")
        rec.record(
            "codegraph-search-locates-symbols",
            any(h["symbol"] == "a" and h["file"] == "src/alpha.py" for h in hit_a)
            and any(h["symbol"] == "helper" and h["file"] == "src/delta.py" for h in hit_helper),
            {"search('a')": hit_a, "search('helper')": hit_helper},
        )
    finally:
        # -- 步骤 5：evidence 落盘 -------------------------------------------
        if repo is not None:
            src_archive = evidence_dir / "synthetic-src"
            src_archive.mkdir(exist_ok=True)
            for rel in SOURCE_FILES:
                dest = src_archive / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(repo / rel, dest)
            (evidence_dir / "git-log.txt").write_text(git_log, encoding="utf-8")
            if not args.keep_repo:
                shutil.rmtree(repo, ignore_errors=True)

    result = {
        "schema": SCHEMA,
        "date": datetime.now(timezone.utc).date().isoformat(),
        "scope": "B3 合成git仓库 + Knowledge codegraph 查询契约离线模拟；零外部repo、零外部网络、零付费",
        "productionChanged": False,
        "externalCalls": 0,
        "tests": rec.tests,
        "summary": {
            "total": len(rec.tests),
            "passed": len(rec.tests) - rec.failed,
            "failed": rec.failed,
        },
        "artifacts": {
            "syntheticCommit": commit_hash,
            "syntheticSrcArchive": "synthetic-src/",
            "gitLog": "git-log.txt",
        },
    }
    (evidence_dir / "result.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(f"\nB3 overall: {'PASS' if rec.failed == 0 else 'FAIL'} "
          f"({len(rec.tests) - rec.failed}/{len(rec.tests)}) -> {evidence_dir}")
    return 0 if rec.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
