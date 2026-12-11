#!/usr/bin/env python3
"""S4-9-4C Team BFF zero-cost test.

Temp production core + fake personal panels. No real Core Key, no model call,
no public route, no memory writes.
"""
import hashlib
import http.cookiejar
import json
import os
import shutil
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
SERVICE = PROJECT / "services" / "s4-9-4-team-bff.py"
TEMP_ROOT = PROJECT / "state" / "test-bff-run"
REGISTRY = PROJECT / "state" / "test-bff-registry.json"
INVENTORY = PROJECT / "state" / "test-bff-inventory.json"
LOG = PROJECT / "state" / "test-bff.log"
EVIDENCE = PROJECT / "evidence" / "S4-9-4C-READINESS.json"
CONTRACT = json.loads((PROJECT / "config" / "S4-9-PRODUCTION-CONTRACT.json").read_text())
TEAM = CONTRACT["teamId"]
ASSET = CONTRACT["assetId"]
PORT = 20238
PANELS = {"43": 20312, "51": 20302}
KEY = {"43": "test-key-43", "51": "test-key-51"}
PERSONAL = {"43": "test-personal-43", "51": "test-personal-51"}
BASE = "/memory-hub/team"
API = BASE + "/api/v1"
ORIGIN = f"http://127.0.0.1:{PORT}"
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


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def request(self, method, path, body=None, headers=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=data, method=method)
        req.add_header("Origin", ORIGIN)
        if data is not None:
            req.add_header("content-type", "application/json")
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        try:
            with self.opener.open(req, timeout=10) as r:
                raw = r.read().decode()
                return r.status, json.loads(raw or "{}"), r.headers
        except urllib.error.HTTPError as e:
            raw = e.read().decode()
            try:
                return e.code, json.loads(raw), e.headers
            except Exception:
                return e.code, {"raw": raw[:300]}, e.headers


def fetch_text(path):
    with urllib.request.urlopen(f"http://127.0.0.1:{PORT}{path}", timeout=10) as r:
        return r.status, r.read().decode()


def write_fixtures():
    registry = {
        "schema": "test-bff-registry-v1",
        "targets": [
            {"instanceId": "colleague-" + label + "-v1",
             "keySha256": hashlib.sha256(KEY[label].encode()).hexdigest(),
             "panelPort": PANELS[label]} for label in ("43", "51")
        ],
    }
    inventory = {
        "schema": "test-bff-inventory-v1",
        "instances": [
            {"label": label, "instanceId": "colleague-" + label + "-v1",
             "panelPort": PANELS[label], "personalUserId": PERSONAL[label],
             "personalTeamId": "test-personal-team-" + label,
             "personalAgentId": "test-personal-agent-" + label,
             "personalAssetId": "test-personal-asset-" + label}
            for label in ("43", "51")
        ],
    }
    REGISTRY.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + "\n")
    INVENTORY.write_text(json.dumps(inventory, ensure_ascii=False, indent=2) + "\n")
    os.chmod(REGISTRY, 0o600)
    os.chmod(INVENTORY, 0o600)


def seed_all(root):
    t = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    meta = sqlite3.connect(root / "state" / "team-root" / "metadata" / "metadata.sqlite")
    try:
        meta.execute("""INSERT OR IGNORE INTO meta_users
          (user_id,password,auth_provider,external_id,username,display_name,email,
           raw_profile_json,status,user_type,created_at,updated_at,metadata_json)
          VALUES (?,NULL,'s4-production-broker','test-45','user45','45',NULL,'{}','active','normal',?,?,?)""",
          ("shared-user-45-prod", t, t, "{}"))
        meta.execute("INSERT OR IGNORE INTO meta_team_members VALUES (?,?,?,?,?,?)",
                     ("test-tm-45", TEAM, "shared-user-45-prod", "member", t, "active"))
        meta.execute("""INSERT OR IGNORE INTO meta_agents VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                     ("shared-agent-45-prod", TEAM, "shared-user-45-prod", "45 agent",
                      "test", None, "team", "active", t, t, "{}"))
        meta.commit()
    finally:
        meta.close()
    mem = sqlite3.connect(root / "state" / "team-root" / "memory" / "memory.sqlite")
    try:
        for i in range(2):
            mem.execute("""INSERT OR REPLACE INTO l0_records
              (record_id,asset_id,team_id,user_id,agent_id,session_id,content,state,created_at)
              VALUES (?,?,?,?,?,?,?,?,?)""",
              (f"test-l0-{i}", ASSET, TEAM, "shared-user-43-prod",
               "shared-agent-43-prod", "test-session", f"S4 团队测试对话 {i}",
               "PUBLISHED", f"2026-10-20T00:00:0{i}Z"))
            mem.execute("""INSERT OR REPLACE INTO l1_records
              (record_id,asset_id,team_id,user_id,agent_id,session_id,content,type,state,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)""",
              (f"test-l1-{i}", ASSET, TEAM, "shared-user-43-prod",
               "shared-agent-43-prod", "test-session", f"S4 团队测试记忆 {i}",
               "synthetic", "PUBLISHED", f"2026-10-20T00:00:1{i}Z"))
        mem.commit()
    finally:
        mem.close()
    links = sqlite3.connect(root / "state" / "broker" / "identity-links.sqlite")
    try:
        for label in ("43", "51"):
            cfg = next(m for m in CONTRACT["members"] if m["label"] == label)
            links.execute("""INSERT OR REPLACE INTO identity_links
              (link_id,source_instance_id,source_application,source_space,source_subject,
               source_record,source_user_id,shared_core_user_id,shared_team_id,
               shared_agent_id,source_key_id,status,auth_epoch,created_at,updated_at,revoked_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)""",
              ("test-bff-link-" + label, "colleague-" + label + "-v1", "test",
               "test-space-" + label, "colleague-" + label + "-v1",
               PERSONAL[label], PERSONAL[label], cfg["sharedUserId"], TEAM,
               cfg["agentId"], "panel-verify-v1", "active", 1, t, t))
        links.execute("""INSERT OR REPLACE INTO identity_links
          (link_id,source_instance_id,source_application,source_space,source_subject,
           source_record,source_user_id,shared_core_user_id,shared_team_id,
           shared_agent_id,source_key_id,status,auth_epoch,created_at,updated_at,revoked_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)""",
          ("test-bff-link-45", "colleague-45-v1", "test", "test-space-45",
           "colleague-45-v1", "test-personal-45", "test-personal-45",
           "shared-user-45-prod", TEAM, "shared-agent-45-prod",
           "panel-verify-v1", "active", 1, t, t))
        links.commit()
    finally:
        links.close()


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


def run(cmd, env):
    return subprocess.run(cmd, cwd=str(PROJECT), env=env, capture_output=True,
                          text=True, check=False)


def wait_health():
    for _ in range(100):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=1) as r:
                if r.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.1)
    raise RuntimeError("bff did not become healthy")


def stop(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def main():
    if TEMP_ROOT.name != "test-bff-run" or PROJECT not in TEMP_ROOT.parents:
        raise SystemExit("unexpected test root")
    if TEMP_ROOT.exists():
        shutil.rmtree(TEMP_ROOT)
    TEMP_ROOT.mkdir(parents=True, exist_ok=True)
    os.chmod(TEMP_ROOT, 0o700)
    write_fixtures()
    env = os.environ.copy()
    env.update({
        "S4_PROD_ROOT": str(TEMP_ROOT),
        "S4_BFF_INVENTORY": str(INVENTORY),
        "S4_BFF_REGISTRY": str(REGISTRY),
        "S4_BFF_PORT": str(PORT),
        "S4_BFF_BIND": "127.0.0.1",
        "S4_BFF_TEST_MODE": "1",
        "S4_BFF_COOKIE_SECURE": "0",
    })
    panels = []
    proc = None
    try:
        init = run([sys.executable, str(INIT), "--init"], env)
        if init.returncode != 0:
            raise RuntimeError("core init failed: " + (init.stderr or init.stdout)[-400:])
        seed_all(TEMP_ROOT)
        for port in PANELS.values():
            srv = ThreadingHTTPServer(("127.0.0.1", port), FakePanel)
            panels.append(srv)
            import threading
            threading.Thread(target=srv.serve_forever, daemon=True).start()

        log_fd = os.open(str(LOG), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.chmod(LOG, 0o600)
        proc = subprocess.Popen([sys.executable, str(SERVICE)], cwd=str(PROJECT), env=env,
                                stdout=log_fd, stderr=subprocess.STDOUT)
        os.close(log_fd)
        wait_health()

        st, html = fetch_text(BASE + "/")
        check("page_200", st == 200 and "S4 团队记忆" in html, st)
        import re
        m = re.search(r'src="(/memory-hub/team/assets/[^"]+\.js)"', html)
        check("asset_ref_present", bool(m), html[:200])
        if m:
            st, _ = fetch_text(m.group(1))
            check("asset_200", st == 200, st)

        st, b, _ = Client().request("GET", API + "/meta/instances")
        check("instances_200", st == 200 and b["instances"][0]["instance_id"] == TEAM, (st, b))
        st, b, _ = Client().request("GET", API + "/auth/methods")
        check("methods_200", st == 200 and b["methods"][0]["type"] == "user_key", (st, b))

        c43 = Client()
        st, b, hdrs = c43.request("POST", API + "/meta/auth/verify",
                                  {"user_key": KEY["43"]},
                                  {"X-Tdai-Service-Id": TEAM})
        check("login_43", st == 200 and b["data"]["valid"] is True
              and b["data"]["user"]["user_type"] == "system_admin", (st, b))
        check("login_cookie_httponly", "httponly" in str(hdrs.get("set-cookie", "")).lower(),
              hdrs.get("set-cookie"))
        st, b, _ = c43.request("GET", API + "/auth/session")
        check("session_43", st == 200 and b["authenticated"] is True
              and b["user"]["user_id"] == "shared-user-43-prod", (st, b))

        st, b, _ = c43.request("POST", API + "/meta/team/list",
                               {"user_id": "shared-user-43-prod", "limit": 100, "offset": 0})
        check("team_list", st == 200 and b["data"]["total"] == 1, (st, b))
        st, b, _ = c43.request("POST", API + "/meta/team-member/list",
                               {"team_id": TEAM, "limit": 100, "offset": 0})
        check("member_list", st == 200 and b["data"]["total"] == 3, (st, b))
        st, b, _ = c43.request("POST", API + "/chat-memory/team-assets", {"team_id": TEAM})
        check("team_assets", st == 200 and b["data"]["total"] == 1, (st, b))
        block = b["data"]["items"][0]
        check("block_counts", block["layer_counts"]["L0_messages"] == 2
              and block["layer_counts"]["L1"] == 2, block)
        st, b, _ = c43.request("POST", API + "/chat-memory/layer",
                               {"block_id": ASSET, "layer": "L1", "limit": 20, "offset": 0})
        check("layer_l1", st == 200 and b["data"]["total"] == 2, (st, b))
        st, b, _ = c43.request("POST", API + "/chat-memory/layer",
                               {"block_id": ASSET, "layer": "L2", "limit": 20, "offset": 0})
        check("layer_l2_empty", st == 200 and b["data"]["total"] == 0, (st, b))
        st, b, _ = c43.request("POST", API + "/chat-memory/search",
                               {"block_id": ASSET, "layer": "L1", "query": "测试", "limit": 20})
        check("search", st == 200 and b["data"]["total"] == 2, (st, b))
        st, b, _ = c43.request("POST", API + "/agent-overview/bootstrap",
                               {"team_id": TEAM, "agent_ids": []})
        check("agent_overview_empty", st == 200 and b["data"]["counts"] == {}, (st, b))

        c51 = Client()
        st, b, _ = c51.request("POST", API + "/meta/auth/verify",
                               {"user_key": KEY["51"]},
                               {"X-Tdai-Service-Id": TEAM})
        check("login_51", st == 200 and b["data"]["valid"] is True
              and b["data"]["user"]["user_type"] == "user", (st, b))
        st, b, _ = c51.request("POST", API + "/meta/team-member/remove",
                               {"team_id": TEAM, "user_id": "shared-user-45-prod"})
        check("member_remove_403", st == 200 and b["code"] == 403, (st, b))
        st, b, _ = c43.request("POST", API + "/meta/team-member/remove",
                               {"team_id": TEAM, "user_id": "shared-user-51-prod"})
        check("remove_51_protected", st == 200 and b["code"] == 403
              and b["message"] == "PROTECTED_MEMBER", (st, b))
        st, b, _ = c43.request("POST", API + "/meta/team-member/remove",
                               {"team_id": TEAM, "user_id": "shared-user-45-prod"})
        check("remove_45_ok", st == 200 and b["code"] == 0, (st, b))

        root = TEMP_ROOT / "state"
        s = sqlite3.connect(f"file:{root / 'broker' / 'identity-links.sqlite'}?mode=ro", uri=True)
        try:
            link45 = s.execute("SELECT status,auth_epoch FROM identity_links WHERE shared_core_user_id=?",
                               ("shared-user-45-prod",)).fetchone()
        finally:
            s.close()
        check("link45_revoked", link45 == ("revoked", 2), link45)
        m = sqlite3.connect(f"file:{root / 'team-root' / 'metadata' / 'metadata.sqlite'}?mode=ro", uri=True)
        try:
            member45 = m.execute("SELECT status FROM meta_team_members WHERE user_id=?",
                                 ("shared-user-45-prod",)).fetchone()
        finally:
            m.close()
        check("member45_removed", member45 == ("removed",), member45)

        st, b, _ = c43.request("POST", API + "/auth/logout", {})
        check("logout_43", st == 200 and b.get("ok") is True, (st, b))
        st, b, _ = c43.request("GET", API + "/auth/session")
        check("session_43_revoked", st == 200 and b["authenticated"] is False, (st, b))
        st, b, _ = c51.request("GET", API + "/auth/session")
        check("session_51_still_valid", st == 200 and b["authenticated"] is True, (st, b))

        blob = "\n".join(db_text(root / "team-root" / "metadata" / "metadata.sqlite")
                         for _ in [0])
        blob += "\n" + "\n".join(db_text(p) for p in [
            root / "team-root" / "memory" / "memory.sqlite",
            root / "broker" / "identity-links.sqlite",
            root / "broker" / "team-sessions.sqlite",
            root / "broker" / "broker-audit.sqlite",
        ])
        check("no_key_in_db", all(KEY[k] not in blob for k in KEY))
        log_text = LOG.read_text(errors="replace") if LOG.exists() else ""
        check("no_key_in_log", all(KEY[k] not in log_text for k in KEY))
        check("no_source_maps", not list((PROJECT / "official-panel" / "web" / "dist").rglob("*.map")))
        nginx = Path("/opt/api-transfer-station/nginx/nginx.conf").read_text()
        check("memory_v1_formal_route_present", "location ^~ /memory/v1/" in nginx)
        check("team_route_present", "/memory-hub/team/" in nginx)

        result = "PASS_TEAM_BFF_READY" if not failures else "FAIL"
        report = {
            "schema": "s4-9-4c-readiness-v1",
            "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "result": result,
            "scope": "official MemoryPanel team page BFF, zero-cost regression",
            "checks": checks,
            "failures": failures,
            "runtime": {"modelCalls": 0, "paidCalls": 0, "realCoreKeysUsed": False,
                        "fakePanels": True, "formalRoute": "ENABLED",
                        "teamPage": "DEPLOYED"},
            "counts": {"members": 3, "l0": 2, "l1": 2},
            "artifacts": ["services/s4-9-4-team-bff.py",
                          "official-panel/web/dist",
                          "services/s4-9-4c-test.py",
                          "evidence/S4-9-4C-READINESS.json"],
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
        if TEMP_ROOT.exists():
            shutil.rmtree(TEMP_ROOT)


if __name__ == "__main__":
    main()
