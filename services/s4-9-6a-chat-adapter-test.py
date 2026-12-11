#!/usr/bin/env python3
"""S4-9-6A Memory Chat Adapter zero-cost test.

Fake personal panels + fake OpenAI-compatible model relay. Proves that the
formal /memory/v1 can serve Chat Completions with the Core User Key, injects
team L1 memory server-side, forwards non-stream and SSE responses, and never
logs or stores any key.
"""
import hashlib
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
INIT = PROJECT / "services" / "s4-9-1-init.py"
SERVICE = PROJECT / "services" / "s4-9-3-memory-api.py"
TEMP_ROOT = PROJECT / "state" / "test-chat-adapter-run"
REGISTRY = PROJECT / "state" / "test-chat-adapter-registry.json"
INVENTORY = PROJECT / "state" / "test-chat-adapter-inventory.json"
LOG = PROJECT / "state" / "test-chat-adapter.log"
EVIDENCE = PROJECT / "evidence" / "S4-9-6A-CHAT-ADAPTER-READINESS.json"
CONTRACT = json.loads((PROJECT / "config" / "S4-9-PRODUCTION-CONTRACT.json").read_text())
TEST_PORT = 20238
PANELS = {"43": 20313, "51": 20303, "45": 20305}
MODEL_PORT = 20397
BASE = "/memory/v1"
KEY = {"43": "adapter-test-key-43", "51": "adapter-test-key-51", "45": "adapter-test-key-45"}
PERSONAL = {"43": "adapter-personal-43", "51": "adapter-personal-51",
            "45": "adapter-personal-45"}
MODEL_KEY = "adapter-test-model-key"
checks = {}
failures = []
LAST_MODEL_REQUEST = {}


def check(name, condition, detail=""):
    checks[name] = "PASS" if condition else "FAIL"
    if not condition:
        failures.append({"check": name, "detail": str(detail)[:500]})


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
                                        "data": {"valid": True,
                                                 "user": {"user_id": PERSONAL[label]}}})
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
        global LAST_MODEL_REQUEST
        if self.path != "/v1/chat/completions":
            return self.send_json(404, {"error": "not found"})
        if self.headers.get("Authorization") != "Bearer " + MODEL_KEY:
            return self.send_json(401, {"error": {"message": "invalid model key"}})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(n).decode() or "{}")
        except Exception:
            return self.send_json(400, {"error": {"message": "invalid body"}})
        LAST_MODEL_REQUEST = body
        messages = body.get("messages") or []
        blob = "\n".join(str(m.get("content", "")) for m in messages if isinstance(m, dict))
        context_ok = ("以下是团队已发布记忆" in blob
                      and "验收测试记忆，来自 43" in blob
                      and "验收测试记忆，来自 51" in blob)
        long_ok = "LONGHISTORY" in blob and len(blob) > 140000
        marker = f"ctx={context_ok} long={long_ok} model={body.get('model')} max_tokens={body.get('max_tokens')}"
        if body.get("stream"):
            self.send_response(200)
            self.send_header("content-type", "text/event-stream; charset=utf-8")
            self.send_header("cache-control", "no-store")
            self.send_header("connection", "close")
            self.end_headers()
            self.close_connection = True
            for part in ("[fake-adapter] ", marker, " stream-ok"):
                chunk = {"choices": [{"delta": {"content": part}, "index": 0}]}
                self.wfile.write(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode())
                self.wfile.flush()
                time.sleep(0.02)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return
        self.send_json(200, {
            "id": "chatcmpl-fake-adapter",
            "object": "chat.completion",
            "model": body.get("model"),
            "choices": [{"index": 0, "message": {"role": "assistant",
                                                 "content": "[fake-adapter] " + marker},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18},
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
        "schema": "test-chat-adapter-registry-v1",
        "targets": [
            {"instanceId": "colleague-" + label + "-v1",
             "keySha256": hashlib.sha256(KEY[label].encode()).hexdigest(),
             "panelPort": PANELS[label]} for label in ("43", "51", "45")
        ],
    }
    inventory = {
        "schema": "test-chat-adapter-inventory-v1",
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


def request(method, path, key=None, body=None, timeout=20):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{TEST_PORT}{path}",
                                 data=data, method=method)
    if data is not None:
        req.add_header("content-type", "application/json")
    if key:
        req.add_header("Authorization", "Bearer " + key)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode(errors="replace")
            return r.status, dict(r.headers), raw
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode(errors="replace")


def json_body(raw):
    try:
        return json.loads(raw)
    except Exception:
        return {}


def header_value(headers, name):
    for k, v in headers.items():
        if k.lower() == name:
            return v
    return None


def raw_too_large():
    s = socket.create_connection(("127.0.0.1", TEST_PORT), timeout=5)
    try:
        s.sendall((f"POST {BASE}/chat/completions HTTP/1.1\r\n"
                   "Host: 127.0.0.1\r\n"
                   "Authorization: Bearer " + KEY["43"] + "\r\n"
                   "Content-Type: application/json\r\n"
                   f"Content-Length: {8 * 1024 * 1024 + 1}\r\n"
                   "Connection: close\r\n\r\n").encode())
        s.settimeout(3)
        data = b""
        while len(data) < 16384:
            try:
                chunk = s.recv(4096)
            except socket.timeout:
                break
            if not chunk:
                break
            data += chunk
        return data.decode(errors="replace")
    finally:
        s.close()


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
    if TEMP_ROOT.name != "test-chat-adapter-run" or PROJECT not in TEMP_ROOT.parents:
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
            threading.Thread(target=srv.serve_forever, daemon=True).start()
        model = ThreadingHTTPServer(("127.0.0.1", MODEL_PORT), FakeModel)
        threading.Thread(target=model.serve_forever, daemon=True).start()

        log_fd = os.open(str(LOG), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.chmod(LOG, 0o600)
        proc = subprocess.Popen([sys.executable, str(SERVICE)], cwd=str(PROJECT), env=env,
                                stdout=log_fd, stderr=subprocess.STDOUT)
        os.close(log_fd)
        wait_health()

        st, headers, raw = request("GET", BASE + "/models", KEY["43"])
        body = json_body(raw)
        ids = [m.get("id") for m in body.get("data", [])]
        check("models_200", st == 200 and body.get("object") == "list", (st, raw[:300]))
        check("models_allowlist", {"deepseek-flash", "gpt-6.1-sol", "gpt-6-sol"} <= set(ids), ids)
        check("models_no_key_leak", MODEL_KEY not in raw and KEY["43"] not in raw)
        st, headers, raw = request("GET", BASE + "/models", "unknown-key")
        check("models_invalid_key_401", st == 401
              and json_body(raw).get("error", {}).get("type") == "authentication_error",
              (st, raw[:300]))

        st, headers, raw = request("POST", BASE + "/ingest", KEY["43"], {
            "messages": [{"content": "验收测试记忆，来自 43"}],
            "idempotency_key": "adapter-idem-43-1",
        })
        check("ingest_43", st == 200 and json_body(raw)["data"]["counts"] == {"l0": 1, "l1": 1},
              raw[:300])
        st, headers, raw = request("POST", BASE + "/ingest", KEY["51"], {
            "messages": [{"content": "验收测试记忆，来自 51"}],
            "idempotency_key": "adapter-idem-51-1",
        })
        check("ingest_51", st == 200 and json_body(raw)["data"]["counts"] == {"l0": 2, "l1": 2},
              raw[:300])

        long_history = "LONGHISTORY " + ("A" * 150000)
        chat_body = {
            "model": "deepseek-flash",
            "messages": [
                {"role": "system", "content": "You are a chat client assistant."},
                {"role": "assistant", "content": long_history},
                {"role": "user", "content": "请结合团队记忆回答验收问题"},
            ],
            "max_tokens": 64,
            "stream": False,
        }
        request_bytes = len(json.dumps(chat_body).encode())
        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], chat_body)
        body = json_body(raw)
        content = body.get("choices", [{}])[0].get("message", {}).get("content", "")
        check("chat_request_gt_128k", request_bytes > 131072, request_bytes)
        check("chat_200", st == 200, (st, raw[:300]))
        check("chat_openai_shape", body.get("object") == "chat.completion"
              and body.get("choices", [{}])[0].get("finish_reason") == "stop", body.keys())
        check("chat_model_answer", "ctx=True" in content and "long=True" in content, content)
        check("chat_model_allowlisted", "model=deepseek-flash" in content, content)
        check("chat_max_tokens_clamped", "max_tokens=64" in content, content)
        check("chat_recall_header", header_value(headers, "x-memory-recalled") == "2",
              header_value(headers, "x-memory-recalled"))
        check("chat_usage_logged", body.get("usage", {}).get("total_tokens") == 18, body.get("usage"))
        check("chat_model_received_context",
              "以下是团队已发布记忆" in json.dumps(LAST_MODEL_REQUEST, ensure_ascii=False))

        stream_body = {
            "model": "deepseek-flash",
            "messages": [{"role": "user", "content": "验收流式"}],
            "max_tokens": 128,
            "stream": True,
        }
        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], stream_body)
        check("chat_stream_200", st == 200, st)
        check("chat_stream_content_type",
              "text/event-stream" in (header_value(headers, "content-type") or ""),
              header_value(headers, "content-type"))
        check("chat_stream_sse", "data: " in raw and "[DONE]" in raw
              and "stream-ok" in raw, raw[:300])
        check("chat_stream_recall_header", header_value(headers, "x-memory-recalled") == "2",
              header_value(headers, "x-memory-recalled"))

        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], {
            "model": "deepseek-flash",
            "messages": [
                {"role": "User", "content": {"type": "text", "text": "验收对象内容"}},
            ],
        })
        check("chat_content_object_200", st == 200, (st, raw[:300]))

        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], {
            "model": "deepseek-flash",
            "messages": [
                {"role": "user", "content": "验收工具消息"},
                {"role": "assistant", "content": None,
                 "tool_calls": [{"id": "call_1", "type": "function",
                                 "function": {"name": "lookup", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "call_1", "content": "tool result"},
            ],
        })
        check("chat_tool_message_200", st == 200, (st, raw[:300]))

        many = []
        for i in range(125):
            many.append({"role": "user", "content": f"history user {i}"})
            many.append({"role": "assistant", "content": f"history assistant {i}"})
        many.append({"role": "user", "content": "验收长历史"})
        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], {
            "model": "deepseek-flash",
            "messages": many,
        })
        check("chat_many_messages_200", st == 200, (st, raw[:300]))

        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], {
            "model": "not-allowlisted",
            "messages": [{"role": "user", "content": "x"}],
        })
        check("chat_model_rejected", st == 400
              and json_body(raw).get("error", {}).get("code") == "MODEL_NOT_ALLOWED", (st, raw[:300]))

        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], {
            "model": "deepseek-flash", "messages": [],
        })
        check("chat_invalid_messages", st == 400
              and json_body(raw).get("error", {}).get("code") == "INVALID_MESSAGES", (st, raw[:300]))

        st, headers, raw = request("POST", BASE + "/chat/completions", "unknown-key", chat_body)
        check("chat_invalid_key_401", st == 401
              and json_body(raw).get("error", {}).get("type") == "authentication_error",
              (st, raw[:300]))

        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], {
            "model": "deepseek-flash",
            "messages": [{"role": "user", "content": "x" * 3000000}],
        }, timeout=60)
        check("chat_3mib_request_200", st == 200, (st, raw[:300]))

        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], {
            "model": "deepseek-flash",
            "messages": [{"role": "user", "content": "x" * 5000000}],
        }, timeout=60)
        check("chat_5mib_request_200", st == 200, (st, raw[:300]))

        raw413 = raw_too_large()
        check("chat_413_openai_shape", " 413 " in raw413.splitlines()[0]
              and "REQUEST_TOO_LARGE" in raw413, raw413[:300])

        kill = TEMP_ROOT / "state" / "model-kill-switch"
        kill.write_text("1")
        st, headers, raw = request("POST", BASE + "/chat/completions", KEY["43"], {
            "model": "deepseek-flash",
            "messages": [{"role": "user", "content": "验收"}],
        })
        check("chat_kill_switch_503", st == 503
              and json_body(raw).get("error", {}).get("code") == "MODEL_KEY_NOT_CONFIGURED",
              (st, raw[:300]))
        kill.unlink()

        broker_dir = TEMP_ROOT / "state" / "broker"
        c = sqlite3.connect(f"file:{broker_dir / 'broker-audit.sqlite'}?mode=ro", uri=True)
        try:
            rows = c.execute("SELECT action,result,count(*) FROM broker_audit "
                             "WHERE action IN ('CHAT','CHAT_STREAM') GROUP BY action,result").fetchall()
            usage = c.execute("SELECT count(*),sum(total_tokens) FROM model_usage "
                              "WHERE result='OK'").fetchone()
        finally:
            c.close()
        check("chat_audit_rows", dict(((a, r), n) for a, r, n in rows).get(("CHAT", "OK")) == 6
              and dict(((a, r), n) for a, r, n in rows).get(("CHAT_STREAM", "OK")) == 1, rows)
        check("chat_model_usage", usage[0] == 6 and usage[1] == 108, usage)

        db_blob = "\n".join(db_text(p) for p in [
            TEMP_ROOT / "state" / "team-root" / "metadata" / "metadata.sqlite",
            TEMP_ROOT / "state" / "team-root" / "memory" / "memory.sqlite",
            broker_dir / "identity-links.sqlite",
            broker_dir / "team-delegation-jti.sqlite",
            broker_dir / "broker-audit.sqlite",
        ])
        check("chat_no_keys_in_db", all(KEY[k] not in db_blob for k in KEY)
              and MODEL_KEY not in db_blob)
        log_text = LOG.read_text(errors="replace") if LOG.exists() else ""
        check("chat_no_keys_in_log", all(KEY[k] not in log_text for k in KEY)
              and MODEL_KEY not in log_text)
        service_text = SERVICE.read_text()
        check("chat_service_no_test_key", MODEL_KEY not in service_text)

        ss = subprocess.run(["ss", "-ltn"], capture_output=True, text=True)
        check("chat_test_port_localhost", f"127.0.0.1:{TEST_PORT}" in ss.stdout)
        nginx = Path("/opt/api-transfer-station/nginx/nginx.conf").read_text()
        check("chat_formal_route_present", "^~ /memory/v1/" in nginx)
        check("chat_nginx_body_8m", "client_max_body_size 8m" in nginx)

        result = "PASS_CHAT_ADAPTER_READY" if not failures else "FAIL"
        report = {
            "schema": "s4-9-6a-chat-adapter-readiness-v1",
            "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "result": result,
            "scope": "formal /memory/v1 OpenAI-compatible Chat Completions adapter",
            "checks": checks,
            "failures": failures,
            "counts": {"l0": 2, "l1": 2, "members": 2,
                       "models": ids, "maxRequestBodyBytes": 8 * 1024 * 1024},
            "runtime": {"modelCalls": 7, "paidCalls": 0, "realCoreKeysUsed": False,
                        "fakePanels": True, "fakeModelRelay": True,
                        "formalRoute": "ENABLED"},
            "gates": {"CHAT_ADAPTER": "PASS" if not failures else "FAIL",
                      "REAL_DEEPSEEK_FLASH_CHAT": "PENDING_REAL_MODEL_KEY_AND_HUMAN_TEST",
                      "TEAM_PAGE": "DEPLOYED",
                      "MEMORY_TRIAL_OFFLINE": "USER_TRIGGERED_ONLY"},
            "artifacts": ["services/s4-9-3-memory-api.py",
                          "services/s4-9-6a-chat-adapter-test.py",
                          "config/S4-9-6A-CHAT-ADAPTER-CONTRACT.json",
                          "evidence/S4-9-6A-CHAT-ADAPTER-READINESS.json"],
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
