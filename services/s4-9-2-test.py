#!/usr/bin/env python3
"""S4-9-2 production enrollment/invite zero-cost test.

Synthetic keys and fake personal panels only. No real Core User Key, model call,
/public route, or team memory write.
"""
import hashlib
import http.cookiejar
import json
import os
import re
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
INIT = PROJECT / "services" / "s4-9-1-init.py"
SERVICE = PROJECT / "services" / "s4-9-2-enroll.py"
WEB = PROJECT / "web-enroll"
TEMP_ROOT = PROJECT / "state" / "test-enroll-run"
INVENTORY = PROJECT / "state" / "test-enroll-inventory.json"
LOG = PROJECT / "state" / "test-enroll.log"
EVIDENCE = PROJECT / "evidence" / "S4-9-2-READINESS.json"
CONTRACT = json.loads((PROJECT / "config" / "S4-9-PRODUCTION-CONTRACT.json").read_text())
TEST_PORT = 20235
PANELS = {"43": 20312, "51": 20302, "44": 20304}
BASE = "/memory-team-enroll"
ORIGIN = f"http://127.0.0.1:{TEST_PORT}"
KEY = {"43": "test-key-43", "51": "test-key-51", "44": "test-key-44"}
PERSONAL = {"43": "test-personal-43", "51": "test-personal-51", "44": "test-personal-44"}
checks = {}
failures = []


def check(name, condition, detail=""):
    checks[name] = "PASS" if condition else "FAIL"
    if not condition:
        failures.append({"check": name, "detail": str(detail)[:400]})


def inventory():
    return {
        "schema": "s4-9-2-test-inventory-v1",
        "instances": [
            {"label": label, "instanceId": "colleague-" + label + "-v1",
             "panelPort": PANELS[label], "personalUserId": PERSONAL[label],
             "personalTeamId": "personal-team-" + label,
             "personalAgentId": "personal-agent-" + label,
             "personalAssetId": "personal-asset-" + label}
            for label in ("43", "51", "44")
        ],
    }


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
        if label == "43" and key == "test-key-other":
            return self.send_json(200, {"code": 0, "message": "ok",
                                        "data": {"valid": True, "user": {"user_id": "test-personal-other"}}})
        return self.send_json(200, {"code": 0, "message": "ok",
                                    "data": {"valid": False, "user": None}})

    def send_json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("cache-control", "no-store")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def request(self, method, path, body=None, csrf=None, origin=ORIGIN):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{TEST_PORT}{path}",
                                     data=data, method=method)
        req.add_header("Origin", origin)
        if data is not None:
            req.add_header("content-type", "application/json")
        if csrf:
            req.add_header("X-S4-CSRF", csrf)
        try:
            with self.opener.open(req, timeout=10) as r:
                return r.status, json.loads(r.read().decode() or "{}")
        except urllib.error.HTTPError as e:
            raw = e.read().decode()
            try:
                return e.code, json.loads(raw)
            except Exception:
                return e.code, {"raw": raw[:300]}


def fetch_text(path):
    with urllib.request.urlopen(f"http://127.0.0.1:{TEST_PORT}{path}", timeout=10) as r:
        return r.status, r.read().decode()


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
    raise RuntimeError("enrollment service did not become healthy")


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
    if TEMP_ROOT.name != "test-enroll-run" or PROJECT not in TEMP_ROOT.parents:
        raise SystemExit("unexpected test root")
    if TEMP_ROOT.exists():
        shutil.rmtree(TEMP_ROOT)
    TEMP_ROOT.mkdir(parents=True, exist_ok=True)
    os.chmod(TEMP_ROOT, 0o700)
    INVENTORY.write_text(json.dumps(inventory(), ensure_ascii=False, indent=2) + "\n")
    os.chmod(INVENTORY, 0o600)
    env = os.environ.copy()
    env.update({
        "S4_PROD_ROOT": str(TEMP_ROOT),
        "S4_ENROLL_INVENTORY": str(INVENTORY),
        "S4_ENROLL_PORT": str(TEST_PORT),
        "S4_ENROLL_BIND": "127.0.0.1",
        "S4_ENROLL_TEST_MODE": "1",
        "S4_ENROLL_COOKIE_SECURE": "0",
    })
    panels = {}
    proc = None
    try:
        init = run([sys.executable, str(INIT), "--init"], env)
        if init.returncode != 0:
            raise RuntimeError("core init failed: " + (init.stderr or init.stdout)[-400:])
        for label, port in PANELS.items():
            srv = ThreadingHTTPServer(("127.0.0.1", port), FakePanel)
            panels[label] = srv
            import threading
            threading.Thread(target=srv.serve_forever, daemon=True).start()

        log_fd = os.open(str(LOG), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.chmod(LOG, 0o600)
        proc = subprocess.Popen([sys.executable, str(SERVICE)], cwd=str(PROJECT), env=env,
                                stdout=log_fd, stderr=subprocess.STDOUT)
        os.close(log_fd)
        wait_health()

        st, html = fetch_text(BASE + "/")
        check("login_page_200", st == 200 and "S4 生产身份登记" in html, st)
        ids = re.findall(r'id="([^"]+)"', html)
        check("no_duplicate_html_ids", len(ids) == len(set(ids)),
              sorted({x for x in ids if ids.count(x) > 1}))
        st, _ = fetch_text(BASE + "/app.js")
        check("app_js_200", st == 200, st)

        c43 = Client()
        st, b = c43.request("POST", BASE + "/api/login",
                            {"label": "43", "user_key": KEY["43"]})
        check("login_43_admin", st == 200 and b["data"]["role"] == "admin"
              and b["data"]["is_admin"] is True, (st, b))
        csrf43 = b["data"].get("csrf_token", "")
        c51 = Client()
        st, b = c51.request("POST", BASE + "/api/login",
                            {"label": "51", "user_key": KEY["51"]})
        check("login_51_member", st == 200 and b["data"]["role"] == "member"
              and b["data"]["is_admin"] is False, (st, b))
        csrf51 = b["data"].get("csrf_token", "")

        st, admin43 = c43.request("GET", BASE + "/api/admin")
        check("admin_43_200", st == 200 and len(admin43["data"]["members"]) == 2, (st, admin43))
        st, b = c51.request("GET", BASE + "/api/admin")
        check("admin_51_403", st == 403 and b.get("message") == "TEAM_ADMIN_REQUIRED", (st, b))
        st, b = c43.request("POST", BASE + "/api/admin/invite",
                            {"label": "44"}, csrf=csrf43)
        check("invite_44_created", st == 200 and b["data"]["invite_code"], (st, b))
        invite_code = b["data"]["invite_code"]
        st, b = c51.request("POST", BASE + "/api/admin/invite",
                            {"label": "44"}, csrf=csrf51)
        check("invite_51_403", st == 403 and b.get("message") == "TEAM_ADMIN_REQUIRED", (st, b))
        st, b = c43.request("POST", BASE + "/api/admin/invite",
                            {"label": "44"}, csrf=csrf43)
        check("duplicate_invite_409", st == 409, (st, b))

        c44 = Client()
        st, b = c44.request("POST", BASE + "/api/login",
                            {"invite": invite_code, "user_key": KEY["44"]})
        check("invite_44_pending", st == 200 and b["data"]["state"] == "pending_team"
              and b["data"]["is_admin"] is False, (st, b))
        st, b = c44.request("GET", BASE + "/api/admin")
        check("pending_admin_403", st == 403, (st, b))
        st, b = c43.request("GET", BASE + "/api/admin")
        check("pending_visible_to_43", st == 200 and len(b["data"]["pending"]) == 1, (st, b))
        pending = b["data"]["pending"][0]["shared_user_id"]
        st, b = c43.request("POST", BASE + "/api/admin/add",
                            {"shared_user_id": pending}, csrf=csrf43)
        check("add_member_200", st == 200 and len(b["data"]["members"]) == 3, (st, b))
        st, b = Client().request("GET", BASE + "/api/identities")
        labels = [x.get("label") for x in b.get("data", {}).get("identities", [])]
        check("identities_include_active_members",
              "43" in labels and "51" in labels and "44" in labels, labels)
        check("identities_no_personal_ids",
              "test-personal" not in json.dumps(b, ensure_ascii=False), labels)
        st, b = c44.request("GET", BASE + "/api/session")
        check("pending_session_revoked_on_add",
              st == 200 and b["data"]["authenticated"] is False, (st, b))
        st, b = c44.request("POST", BASE + "/api/login",
                            {"label": "44", "user_key": KEY["44"]})
        check("active_member_login", st == 200 and b["data"]["state"] == "active"
              and b["data"]["role"] == "member", (st, b))
        st, b = c43.request("POST", BASE + "/api/admin/remove",
                            {"shared_user_id": "shared-user-51-prod"}, csrf=csrf43)
        check("remove_51_protected", st == 403 and b.get("message") == "PROTECTED_MEMBER", (st, b))
        st, b = c43.request("POST", BASE + "/api/admin/remove",
                            {"shared_user_id": "shared-user-43-prod"}, csrf=csrf43)
        check("remove_43_protected", st == 403 and b.get("message") == "PROTECTED_MEMBER", (st, b))
        st, b = c43.request("POST", BASE + "/api/admin/remove",
                            {"shared_user_id": pending}, csrf=csrf43)
        check("remove_member_200", st == 200 and len(b["data"]["members"]) == 2, (st, b))
        st, b = Client().request("GET", BASE + "/api/identities")
        labels = [x.get("label") for x in b.get("data", {}).get("identities", [])]
        check("identities_exclude_removed_member", "44" not in labels, labels)
        st, b = c44.request("GET", BASE + "/api/session")
        check("member_session_revoked", st == 200 and b["data"]["authenticated"] is False, (st, b))
        st, b = Client().request("POST", BASE + "/api/login",
                                 {"invite": invite_code, "user_key": KEY["44"]})
        check("invite_reuse_401", st == 401 and b.get("message") == "INVALID_INVITE", (st, b))

        st, b = c43.request("POST", BASE + "/api/admin/invite",
                            {"label": "44"})
        check("admin_csrf_403", st == 403 and b.get("message") == "CSRF_REQUIRED", (st, b))
        st, b = c43.request("POST", BASE + "/api/admin/invite",
                            {"label": "44"}, csrf=csrf43, origin="https://evil.example")
        check("admin_origin_403", st == 403 and b.get("message") == "ORIGIN_FORBIDDEN", (st, b))
        st, b = Client().request("POST", BASE + "/api/login",
                                 {"label": "43", "user_key": "wrong-key"})
        check("invalid_key_401", st == 401 and b.get("message") == "INVALID_CORE_KEY", (st, b))
        st, b = Client().request("POST", BASE + "/api/login",
                                 {"label": "43", "user_key": "test-key-other"})
        check("identity_mismatch_401", st == 401, (st, b))

        state_root = TEMP_ROOT / "state"
        team_meta = state_root / "team-root" / "metadata" / "metadata.sqlite"
        team_mem = state_root / "team-root" / "memory" / "memory.sqlite"
        broker_files = [
            "credential-registry.sqlite", "identity-links.sqlite",
            "team-session-revocations.sqlite", "team-delegation-jti.sqlite",
            "enrollment-invites.sqlite", "team-sessions.sqlite", "broker-audit.sqlite",
        ]
        c = sqlite3.connect(f"file:{team_meta}?mode=ro", uri=True)
        try:
            members = c.execute("SELECT count(*) FROM meta_team_members WHERE status='active'").fetchone()[0]
        finally:
            c.close()
        check("final_members_2", members == 2, members)
        c = sqlite3.connect(f"file:{state_root / 'broker' / 'identity-links.sqlite'}?mode=ro", uri=True)
        try:
            total_links = c.execute("SELECT count(*) FROM identity_links").fetchone()[0]
            revoked = c.execute("SELECT count(*) FROM identity_links WHERE status='revoked'").fetchone()[0]
        finally:
            c.close()
        check("links_total_3", total_links == 3, total_links)
        check("removed_link_revoked", revoked >= 1, revoked)
        c = sqlite3.connect(f"file:{state_root / 'broker' / 'team-sessions.sqlite'}?mode=ro", uri=True)
        try:
            active_sessions = c.execute("SELECT count(*) FROM team_sessions WHERE status='active'").fetchone()[0]
        finally:
            c.close()
        check("active_sessions_2", active_sessions == 2, active_sessions)
        blob = "\n".join(db_text(p) for p in [team_meta, team_mem] + [
            state_root / "broker" / f for f in broker_files
        ])
        check("no_key_in_databases", all(KEY[k] not in blob for k in KEY)
              and "wrong-key" not in blob and "test-key-other" not in blob)
        log_text = LOG.read_text(errors="replace") if LOG.exists() else ""
        check("no_key_in_log", all(KEY[k] not in log_text for k in KEY)
              and "wrong-key" not in log_text)
        check("no_auth_header_log", "Authorization" not in log_text and "Bearer" not in log_text)
        service_text = SERVICE.read_text()
        check("service_only_expected_origin",
              service_text.count("https://") == 1
              and "https://api.zhongjx.xyz" in service_text)
        check("service_no_personal_root",
              "personal-client-compat" not in service_text and "owner279" not in service_text)

        for name, path in [("root", TEMP_ROOT), ("state", state_root),
                           ("team_root", state_root / "team-root"),
                           ("broker", state_root / "broker")]:
            check(name + "_0700", stat.S_IMODE(os.stat(path).st_mode) == 0o700,
                  oct(stat.S_IMODE(os.stat(path).st_mode)))
        for name, path in [("team_metadata", team_meta), ("team_memory", team_mem)] + [
                (f.replace(".sqlite", ""), state_root / "broker" / f) for f in broker_files]:
            check(name + "_0600", stat.S_IMODE(os.stat(path).st_mode) == 0o600,
                  oct(stat.S_IMODE(os.stat(path).st_mode)))

        ss = subprocess.run(["ss", "-ltn"], capture_output=True, text=True)
        check("enroll_port_localhost", f"127.0.0.1:{TEST_PORT}" in ss.stdout, ss.stdout[-300:])
        check("production_ports_closed",
              all(f":{p}" not in ss.stdout for p in (20231, 20232, 20233)), ss.stdout[-300:])

        result = "PASS_NON_PUBLIC_READY" if not failures else "FAIL"
        report = {
            "schema": "s4-9-2-readiness-v1",
            "createdAt": "2026-10-20",
            "result": result,
            "scope": "production identity enrollment and member invite flow, non-public",
            "checks": checks,
            "failures": failures,
            "counts": {"initialMembers": 2, "enrolledNewMember": 1,
                       "linksTotal": total_links, "revokedLinks": revoked,
                       "activeSessions": active_sessions},
            "runtime": {"modelCalls": 0, "paidCalls": 0, "realCoreKeysUsed": False,
                        "fakePersonalPanels": True, "formalRoute": "NOT_ENABLED",
                        "teamPage": "NOT_DEPLOYED"},
            "gates": {"REAL_43_51_ENROLLMENT": "PENDING_HUMAN_GATE",
                      "REAL_NEW_MEMBER_INVITE": "PENDING_HUMAN_GATE",
                      "FORMAL_MEMORY_ROUTE": "NOT_ENABLED"},
            "artifacts": ["services/s4-9-2-enroll.py", "web-enroll/index.html",
                          "web-enroll/app.js", "web-enroll/style.css",
                          "services/s4-9-2-test.py",
                          "evidence/S4-9-2-READINESS.json"],
        }
        EVIDENCE.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        os.chmod(EVIDENCE, 0o600)
        print(json.dumps({"result": result, "checks": len(checks),
                          "failed": len(failures), "evidence": str(EVIDENCE),
                          "failures": failures}, ensure_ascii=False, indent=2))
        raise SystemExit(0 if not failures else 1)
    finally:
        stop(proc)
        for srv in panels.values():
            srv.shutdown()
        if TEMP_ROOT.exists():
            shutil.rmtree(TEMP_ROOT)


if __name__ == "__main__":
    main()
