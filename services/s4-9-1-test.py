#!/usr/bin/env python3
"""S4-9-1 non-public production Team Core/Broker zero-cost test.

No real Core User Key, service start, nginx route, model call, or migration.
"""
import hashlib
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
INIT = PROJECT / "services" / "s4-9-1-init.py"
TEMP_ROOT = PROJECT / "state" / "test-run"
EVIDENCE = PROJECT / "evidence" / "S4-9-1-READINESS.json"
CONTRACT = json.loads((PROJECT / "config" / "S4-9-PRODUCTION-CONTRACT.json").read_text())
checks = {}
failures = []


def check(name, condition, detail=""):
    checks[name] = "PASS" if condition else "FAIL"
    if not condition:
        failures.append({"check": name, "detail": str(detail)[:400]})


def connect(path, readonly=True):
    if readonly:
        c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        c.execute("PRAGMA query_only=ON")
    else:
        c = sqlite3.connect(path)
    c.row_factory = sqlite3.Row
    return c


def run_init(root):
    env = os.environ.copy()
    env["S4_PROD_ROOT"] = str(root)
    r = subprocess.run([sys.executable, str(INIT), "--init"], env=env,
                       capture_output=True, text=True, check=False)
    if r.returncode != 0:
        raise RuntimeError("init failed: " + (r.stderr or r.stdout)[-400:])
    return json.loads(r.stdout)


def db_text(path):
    c = connect(path)
    try:
        tables = [r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")]
        out = []
        for t in tables:
            for row in c.execute(f"SELECT * FROM {t}"):
                out.append(str(tuple(row)))
        return "\n".join(out)
    finally:
        c.close()


def main():
    if TEMP_ROOT.name != "test-run" or PROJECT not in TEMP_ROOT.parents:
        raise SystemExit("unexpected test root")
    if TEMP_ROOT.exists():
        shutil.rmtree(TEMP_ROOT)
    TEMP_ROOT.mkdir(parents=True, exist_ok=True)
    os.chmod(TEMP_ROOT, 0o700)
    try:
        ready = run_init(TEMP_ROOT)
        check("team_id", ready.get("teamId") == CONTRACT["teamId"], ready.get("teamId"))
        check("team_active", ready.get("teamStatus") == "active", ready.get("teamStatus"))
        members = {(m["user_id"], m["role"], m["status"]) for m in ready.get("members", [])}
        check("members_43_admin", ("shared-user-43-prod", "admin", "active") in members, members)
        check("members_51_member", ("shared-user-51-prod", "member", "active") in members, members)
        check("users_2", ready.get("users") == 2, ready.get("users"))
        check("agents_2", ready.get("agents") == 2, ready.get("agents"))
        check("asset_approved", ready.get("asset") == {
            "status": "approved", "visibility": "team", "asset_type": "chat_memory"
        }, ready.get("asset"))
        check("no_identity_links", ready.get("identityLinks") == 0, ready.get("identityLinks"))
        check("no_invites", ready.get("enrollmentInvites") == 0, ready.get("enrollmentInvites"))
        check("no_sessions", ready.get("teamSessions") == 0, ready.get("teamSessions"))
        check("no_memory", ready.get("memory") == {"l0": 0, "l1": 0}, ready.get("memory"))
        check("formal_route_not_enabled", ready.get("formalRoute") == "NOT_ENABLED",
              ready.get("formalRoute"))
        check("real_enrollment_pending", ready.get("realEnrollment") == "PENDING",
              ready.get("realEnrollment"))
        check("pilot_deferred", ready.get("pilot") == "DEFERRED_NO_ASSET_SELECTED",
              ready.get("pilot"))
        signing = ready.get("signingKey", {})
        check("signing_key_present", signing.get("present") is True, signing)
        check("signing_key_32_bytes", signing.get("bytes") == 32, signing)
        check("signing_key_0600", signing.get("mode") == "0o600", signing)
        ports = ready.get("ports", {})
        check("ports_not_listening", all(not v.get("listening") for v in ports.values()), ports)
        check("model_calls_zero", ready.get("modelCalls") == 0)
        check("paid_calls_zero", ready.get("paidCalls") == 0)
        check("personal_roots_untouched", ready.get("personalRootsTouched") is False)

        state = TEMP_ROOT / "state"
        team_meta = state / "team-root" / "metadata" / "metadata.sqlite"
        team_mem = state / "team-root" / "memory" / "memory.sqlite"
        broker_files = [
            "credential-registry.sqlite", "identity-links.sqlite",
            "team-session-revocations.sqlite", "team-delegation-jti.sqlite",
            "enrollment-invites.sqlite", "team-sessions.sqlite", "broker-audit.sqlite",
        ]
        for p in [state, state / "team-root", state / "team-root" / "metadata",
                  state / "team-root" / "memory", state / "broker"]:
            check("dir_0700_" + p.name, stat.S_IMODE(os.stat(p).st_mode) == 0o700,
                  oct(stat.S_IMODE(os.stat(p).st_mode)))
        for name, p in [("team_metadata", team_meta), ("team_memory", team_mem)] + [
                (f.replace(".sqlite", ""), state / "broker" / f) for f in broker_files]:
            check("file_0600_" + name, stat.S_IMODE(os.stat(p).st_mode) == 0o600,
                  oct(stat.S_IMODE(os.stat(p).st_mode)))

        c = connect(state / "broker" / "credential-registry.sqlite")
        try:
            cols = [r[1] for r in c.execute("PRAGMA table_info(credential_registry)")]
        finally:
            c.close()
        forbidden = {"key_value", "plaintext", "user_key", "secret"}
        check("credential_no_plaintext_column", not (set(cols) & forbidden), cols)

        blob = "\n".join(db_text(p) for p in [team_meta, team_mem] + [
            state / "broker" / f for f in broker_files
        ])
        check("no_personal_root_strings",
              "personal-client-compat" not in blob and "owner279" not in blob)
        check("no_key_material", "sk-" not in blob and "Bearer " not in blob)

        key_path = state / "broker" / "delegation-signing.key"
        key_hash = hashlib.sha256(key_path.read_bytes()).hexdigest()
        ready2 = run_init(TEMP_ROOT)
        key_hash2 = hashlib.sha256(key_path.read_bytes()).hexdigest()
        check("idempotent_init", ready2.get("members") == ready.get("members")
              and ready2.get("identityLinks") == 0 and ready2.get("memory") == {"l0": 0, "l1": 0})
        check("signing_key_stable", key_hash == key_hash2)

        result = "PASS_NON_PUBLIC_READY" if not failures else "FAIL"
        report = {
            "schema": "s4-9-1-readiness-v1",
            "createdAt": "2026-10-20",
            "result": result,
            "scope": "non-public production Team Core and Identity Broker initialization",
            "checks": checks,
            "failures": failures,
            "counts": {
                "users": ready.get("users"), "members": len(ready.get("members", [])),
                "agents": ready.get("agents"), "identityLinks": ready.get("identityLinks"),
                "invites": ready.get("enrollmentInvites"), "sessions": ready.get("teamSessions"),
                "memory": ready.get("memory"),
            },
            "runtime": {
                "modelCalls": 0, "paidCalls": 0, "productionRoutesChanged": False,
                "serviceStarted": False, "realCoreKeysUsed": False,
                "personalRootsTouched": False,
            },
            "gates": {
                "REAL_43_51_ENROLLMENT": "PENDING_S4_9_2",
                "FORMAL_MEMORY_ROUTE": "NOT_ENABLED",
                "SINGLE_ASSET_PILOT": "DEFERRED",
            },
            "artifacts": [
                "config/S4-9-PRODUCTION-CONTRACT.json",
                "services/s4-9-1-init.py",
                "services/s4-9-1-test.py",
                "evidence/S4-9-1-READINESS.json",
            ],
        }
        EVIDENCE.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        os.chmod(EVIDENCE, 0o600)
        print(json.dumps({"result": result, "checks": len(checks),
                          "failed": len(failures), "evidence": str(EVIDENCE),
                          "failures": failures}, ensure_ascii=False, indent=2))
        raise SystemExit(0 if not failures else 1)
    finally:
        if TEMP_ROOT.exists():
            shutil.rmtree(TEMP_ROOT)


if __name__ == "__main__":
    main()
