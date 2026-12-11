#!/usr/bin/env python3
"""S4-9-3 /memory/v1 zero-cost candidate test.

Fake personal panels + fake model relay. No real Core User Key, no paid model,
no public route.
"""
import hashlib
import json
import os
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
INIT = PROJECT / "services" / "s4-9-1-init.py"
SERVICE = PROJECT / "services" / "s4-9-3-memory-api.py"
TEMP_ROOT = PROJECT / "state" / "test-memory-run"
REGISTRY = PROJECT / "state" / "test-memory-registry.json"
INVENTORY = PROJECT / "state" / "test-memory-inventory.json"
LOG = PROJECT / "state" / "test-memory.log"
EVIDENCE = PROJECT / "evidence" / "S4-9-3-READINESS.json"
CONTRACT = json.loads((PROJECT / "config" / "S4-9-PRODUCTION-CONTRACT.json").read_text())
TEST_PORT = 20236
PANELS = {"43": 20312, "51": 20302, "45": 20304}
MODEL_PORT = 20399
BASE = "/memory/v1"
KEY = {"43": "test-key-43", "51": "test-key-51", "45": "test-key-45"}
PERSONAL = {"43": "test-personal-43", "51": "test-personal-51", "45": "test-personal-45"}
MODEL_KEY = "test-model-key"
checks = {}
failures = []


def check(name, condition, detail=""):
    checks[name] = "PASS" if condition else "FAIL"
    if not condition:
        failures.append({"check": name, "detail": str(detail)[:400]})


class FakePanel(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/memory-hub/api/v1/meta/auth/verify":
            return self.send_json(404, {"code": 404, "message": "NOT_FOUND", "data": None})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(n).decode() or "{}")
        except Exception:
            return self.send_json(400, {"code": 400, "message": "INVALID", "data": None})
        key = body.get("user_key")
        instance = self.headers.get("x-tdai-service-id", "")
        label = None
        for k, port in PANELS.items():
            if self.server.server_port == port and instance == "colleague-" + k + "-v1":
                label = k
                break
        if label and key == KEY[label]:
            return self.send_json(200, {"code": 0, "message": "ok",
                                        "data": {"valid": True, "user": {"user_id": PERSONAL[label]}}})
        return self.send_json(200, {"code": 0, "message": "ok",
                                    "data": {"valid": False, "user": None}})

    def send_json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class FakeModel(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            return self.send_json(404, {"error": "not found"})
        if self.headers.get("Authorization") != "Bearer " + MODEL_KEY:
            return self.send_json(401, {"error": "invalid model key"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            json.loads(self.rfile.read(n).decode() or "{}")
        except Exception:
            return self.send_json(400, {"error": "invalid"})
        return self.send_json(200, {
            "choices": [{"message": {"content": "[fake deepseek-flash] 团队记忆答案"}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        })

    def send_json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def write_fixtures():
    registry = {
        "schema": "test-memory-registry-v1",
        "targets": [
            {"instanceId": "colleague-" + label + "-v1",
             "keySha256": hashlib.sha256(KEY[label].encode()).hexdigest(),
             "panelPort": PANELS[label]} for label in ("43", "51", "45")
        ],
    }
    inventory = {
        "schema": "test-memory-inventory-v1",
        "instances": [
            {"label": label, "instanceId": "colleague-" + label + "-v1",
             "panelPort": PANELS[label], "personalUserId": PERSONAL[label],
             "personalTeamId": "test-personal-team-" + label,
             "personalAgentId": "test-personal-agent-" + label,
             "personalAssetId": "test-personal-asset-" + label}
            for label in ("43", "51", "45")
        ],
    }
    REGISTRY.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + "\n")
    INVENTORY.write_text(json.dumps(inventory, ensure_ascii=False, indent=2) + "\n")
    os.chmod(REGISTRY, 0o600)
    os.chmod(INVENTORY, 0o600)


def seed_links(root):
    p = root / "state" / "broker" / "identity-links.sqlite"
    c = sqlite3.connect(p)
    try:
        for label in ("43", "51"):
            cfg = next(x for x in CONTRACT["members"] if x["label"] == label)
            t = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            c.execute("""INSERT OR REPLACE INTO identity_links
              (link_id,source_instance_id,source_application,source_space,source_subject,
               source_record,source_user_id,shared_core_user_id,shared_team_id,
               shared_agent_id,source_key_id,status,auth_epoch,created_at,updated_at,revoked_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)""",
              ("test-link-" + label, "colleague-" + label + "-v1", "test",
               "test-space-" + label, "colleague-" + label + "-v1",
               PERSONAL[label], PERSONAL[label], cfg["sharedUserId"],
               CONTRACT["teamId"], cfg["agentId"], "panel-verify-v1",
               "active", 1, t, t))
        c.commit()
    finally:
        c.close()


def request(method, path, key=None, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{TEST_PORT}{path}",
                                 data=data, method=method)
    if data is not None:
        req.add_header("content-type", "application/json")
    if key:
        req.add_header("Authorization", "Bearer " + key)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw[:300]}


def run(cmd, env):
    return subprocess.run(cmd, cwd=str(PROJECT), env=env, capture_output=True,
                          text=True, check=False)


def wait_health():
    for _ in range(100):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{TEST_PORT}/health", timeout=1) as r:
                if r.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.1)
    raise RuntimeError("memory api did not become healthy")


def stop(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def db_text(path):
    c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        out = []
        for (t,) in c.execute("SELECT name FROM sqlite_master WHERE type='table'"):
            for row in c.execute(f"SELECT * FROM {t}"):
                out.append(str(tuple(row)))
        return "\n".join(out)
    finally:
        c.close()


def main():
    if TEMP_ROOT.name != "test-memory-run" or PROJECT not in TEMP_ROOT.parents:
        raise SystemExit("unexpected test root")
    if TEMP_ROOT.exists():
        shutil.rmtree(TEMP_ROOT)
    TEMP_ROOT.mkdir(parents=True, exist_ok=True)
    os.chmod(TEMP_ROOT, 0o700)
    write_fixtures()
    env = os.environ.copy()
    env.update({
        "S4_PROD_ROOT": str(TEMP_ROOT),
        "S4_MEMORY_REGISTRY": str(REGISTRY),
        "S4_MEMORY_INVENTORY": str(INVENTORY),
        "S4_MEMORY_PORT": str(TEST_PORT),
        "S4_MEMORY_BIND": "127.0.0.1",
        "S4_MEMORY_MODEL_BASE": f"http://127.0.0.1:{MODEL_PORT}/v1",
        "S4_MEMORY_MODEL_KEY": MODEL_KEY,
        "S4_MEMORY_MODEL_NAME": "deepseek-flash",
        "S4_MEMORY_MAX_TOKENS": "256",
        "S4_MEMORY_TEST_MODE": "1",
    })
    panels = []
    model = None
    proc = None
    try:
        init = run([sys.executable, str(INIT), "--init"], env)
        if init.returncode != 0:
            raise RuntimeError("core init failed: " + (init.stderr or init.stdout)[-400:])
        seed_links(TEMP_ROOT)
        for port in PANELS.values():
            srv = ThreadingHTTPServer(("127.0.0.1", port), FakePanel)
            panels.append(srv)
            import threading
            threading.Thread(target=srv.serve_forever, daemon=True).start()
        model = ThreadingHTTPServer(("127.0.0.1", MODEL_PORT), FakeModel)
        import threading
        threading.Thread(target=model.serve_forever, daemon=True).start()

        log_fd = os.open(str(LOG), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.chmod(LOG, 0o600)
        proc = subprocess.Popen([sys.executable, str(SERVICE)], cwd=str(PROJECT), env=env,
                                stdout=log_fd, stderr=subprocess.STDOUT)
        os.close(log_fd)
        wait_health()

        st, b = request("GET", "/health")
        check("health_200", st == 200 and b["data"]["modelEnabled"] is True, (st, b))
        st, b = request("GET", BASE + "/scopes", KEY["43"])
        check("scopes_43_admin", st == 200 and b["data"]["team"][0]["role"] == "admin", (st, b))
        st, b = request("GET", BASE + "/scopes", KEY["51"])
        check("scopes_51_member", st == 200 and b["data"]["team"][0]["role"] == "member", (st, b))
        st, b = request("GET", BASE + "/scopes", "unknown-key")
        check("unknown_key_401", st == 401 and b.get("message") == "INVALID_CORE_KEY", (st, b))
        st, b = request("GET", BASE + "/scopes", KEY["45"])
        check("nonmember_403", st == 403 and b.get("message") == "IDENTITY_REVOKED", (st, b))

        st, b = request("POST", BASE + "/ingest", KEY["43"], {
            "messages": [{"content": "S4 验收测试记忆，来自 43"}],
            "idempotency_key": "idem-43-1",
        })
        check("ingest_43", st == 200 and b["data"]["counts"] == {"l0": 1, "l1": 1}, (st, b))
        l0_ids = b["data"]["l0_ids"]
        st, b = request("POST", BASE + "/ingest", KEY["43"], {
            "messages": [{"content": "S4 验收测试记忆，来自 43"}],
            "idempotency_key": "idem-43-1",
        })
        check("ingest_idempotent", st == 200 and b["data"]["idempotent"] is True
              and b["data"]["l0_ids"] == l0_ids, (st, b))
        st, b = request("POST", BASE + "/ingest", KEY["51"], {
            "messages": [{"content": "S4 验收测试记忆，来自 51"}],
            "idempotency_key": "idem-51-1",
        })
        check("ingest_51", st == 200 and b["data"]["counts"] == {"l0": 2, "l1": 2}, (st, b))

        st, b = request("POST", BASE + "/search", KEY["43"], {
            "layer": "L1", "query": "验收", "limit": 10, "offset": 0,
        })
        check("search_2", st == 200 and b["data"]["total"] == 2, (st, b))
        st, b = request("POST", BASE + "/recall", KEY["51"], {"query": "验收"})
        check("recall_model_used", st == 200 and b["data"]["modelUsed"] is True
              and "[fake deepseek-flash]" in b["data"]["answer"]
              and b["data"]["usage"]["total_tokens"] == 15, (st, b))
        check("recall_items_2", len(b["data"]["items"]) == 2, b["data"])

        kill = TEMP_ROOT / "state" / "model-kill-switch"
        kill.write_text("1")
        st, b = request("POST", BASE + "/recall", KEY["51"], {"query": "验收"})
        check("kill_switch_fallback", st == 200 and b["data"]["modelUsed"] is False
              and b["data"]["retrievalOnly"] is True, (st, b))
        kill.unlink()

        st, b = request("POST", BASE + "/ingest", KEY["43"], {
            "team_id": "other", "messages": [{"content": "x"}],
        })
        check("tamper_team_403", st == 403 and b.get("message") == "INSTANCE_ROUTE_FORBIDDEN", (st, b))
        st, b = request("POST", BASE + "/ingest", KEY["43"], {
            "asset_id": "other-asset", "messages": [{"content": "x"}],
        })
        check("wrong_asset_403", st == 403 and b.get("message") == "TEAM_ACCESS_DENIED", (st, b))
        st, b = request("GET", BASE + "/scopes?user_key=" + KEY["43"], KEY["43"])
        check("query_key_403", st == 403 and b.get("message") == "QUERY_PARAM_FORBIDDEN", (st, b))

        broker_dir = TEMP_ROOT / "state" / "broker"
        c = sqlite3.connect(f"file:{broker_dir / 'team-delegation-jti.sqlite'}?mode=ro", uri=True)
        try:
            jti = c.execute("SELECT count(*) FROM team_delegation_jti").fetchone()[0]
        finally:
            c.close()
        check("delegation_jti_created", jti > 0, jti)
        c = sqlite3.connect(f"file:{broker_dir / 'broker-audit.sqlite'}?mode=ro", uri=True)
        try:
            usage = c.execute("SELECT count(*) FROM model_usage WHERE result='OK'").fetchone()[0]
            tokens = c.execute("SELECT sum(total_tokens) FROM model_usage WHERE result='OK'").fetchone()[0]
        finally:
            c.close()
        check("model_usage_logged", usage == 1 and tokens == 15, (usage, tokens))
        check("ingest_audit",
              db_text(broker_dir / "broker-audit.sqlite").count("INGEST") >= 2)

        db_blob = "\n".join(db_text(p) for p in [
            TEMP_ROOT / "state" / "team-root" / "metadata" / "metadata.sqlite",
            TEMP_ROOT / "state" / "team-root" / "memory" / "memory.sqlite",
            broker_dir / "identity-links.sqlite",
            broker_dir / "team-delegation-jti.sqlite",
            broker_dir / "broker-audit.sqlite",
        ])
        check("no_keys_in_db", all(KEY[k] not in db_blob for k in KEY)
              and MODEL_KEY not in db_blob and "unknown-key" not in db_blob)
        log_text = LOG.read_text(errors="replace") if LOG.exists() else ""
        check("no_keys_in_log", all(KEY[k] not in log_text for k in KEY)
              and MODEL_KEY not in log_text)
        service_text = SERVICE.read_text()
        check("service_no_real_key", "test-model-key" not in service_text)
        check("service_no_personal_root",
              "personal-client-compat" not in service_text and "owner279" not in service_text)

        ss = subprocess.run(["ss", "-ltn"], capture_output=True, text=True)
        check("test_port_localhost", f"127.0.0.1:{TEST_PORT}" in ss.stdout, ss.stdout[-300:])
        check("production_ports_closed",
              all(f":{p}" not in ss.stdout for p in (20231, 20232, 20233)), ss.stdout[-300:])
        nginx = Path("/opt/api-transfer-station/nginx/nginx.conf").read_text()
        check("no_public_memory_v1", "location /memory/v1" not in nginx
              and "location = /memory/v1" not in nginx)

        result = "PASS_NON_PUBLIC_READY" if not failures else "FAIL"
        report = {
            "schema": "s4-9-3-readiness-v1",
            "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "result": result,
            "scope": "non-public /memory/v1 candidate with fake panels and fake model relay",
            "checks": checks,
            "failures": failures,
            "counts": {"l0": 2, "l1": 2, "members": 2,
                       "delegationJti": jti, "modelUsageRows": usage,
                       "modelTokens": tokens},
            "runtime": {"modelCalls": 1, "paidCalls": 0,
                        "realCoreKeysUsed": False, "fakePanels": True,
                        "fakeModelRelay": True, "formalRoute": "NOT_ENABLED"},
            "gates": {"REAL_43_51_MEMORY_API": "PENDING_HUMAN_GATE",
                      "REAL_DEEPSEEK_FLASH": "PENDING_MODEL_KEY_AND_LIVE_TEST",
                      "TEAM_PAGE": "NOT_DEPLOYED",
                      "FORMAL_MEMORY_ROUTE": "NOT_ENABLED"},
            "artifacts": ["services/s4-9-3-memory-api.py",
                          "config/S4-9-3-MEMORY-API-CONTRACT.json",
                          "services/s4-9-3-test.py",
                          "evidence/S4-9-3-READINESS.json"],
        }
        EVIDENCE.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        os.chmod(EVIDENCE, 0o600)
        print(json.dumps({"result": result, "checks": len(checks),
                          "failed": len(failures), "evidence": str(EVIDENCE),
                          "failures": failures}, ensure_ascii=False, indent=2))
        raise SystemExit(0 if not failures else 1)
    finally:
        stop(proc)
        for srv in panels:
            srv.shutdown()
        if model:
            model.shutdown()
        if TEMP_ROOT.exists():
            shutil.rmtree(TEMP_ROOT)


if __name__ == "__main__":
    main()
