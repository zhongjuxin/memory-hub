#!/usr/bin/env python3
"""S4-9-4C Team BFF for the official MemoryPanel fork.

Serves the patched official dist under /memory-hub/team/ and implements the
official API subset against the production S4 Team Core. HttpOnly session only;
no Core User Key in localStorage or JavaScript.
"""
import hashlib
import json
import os
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

PROJECT = Path(__file__).resolve().parents[1]
WORKSPACE = PROJECT.parent
DATA_ROOT = Path(os.environ.get("S4_PROD_ROOT", str(PROJECT))).resolve()
if DATA_ROOT != PROJECT and PROJECT not in DATA_ROOT.parents:
    raise SystemExit("refusing production root outside s4-production-v1")
CONTRACT = json.loads((PROJECT / "config" / "S4-9-PRODUCTION-CONTRACT.json").read_text())
INVENTORY_PATH = Path(os.environ.get("S4_BFF_INVENTORY",
                                     str(PROJECT / "evidence" / "S4-9-0-INSTANCE-INVENTORY.json"))).resolve()
REGISTRY_PATH = Path(os.environ.get("S4_BFF_REGISTRY",
                                    str(WORKSPACE / "hub" / "unified-registry.json"))).resolve()
INVENTORY = json.loads(INVENTORY_PATH.read_text())
REGISTRY = json.loads(REGISTRY_PATH.read_text())
INSTANCES = {r["label"]: r for r in INVENTORY["instances"]}
TARGETS = {t["keySha256"]: t for t in REGISTRY.get("targets", [])}
TEAM = CONTRACT["teamId"]
ASSET = CONTRACT["assetId"]
DIST = PROJECT / "official-panel" / "web" / "dist"
PORT = int(os.environ.get("S4_BFF_PORT", "20237"))
BIND = os.environ.get("S4_BFF_BIND", "172.18.0.1")
PUBLIC_PREFIX = "/memory-hub/team"
API_PREFIX = "/memory-hub/team/api/v1"
COOKIE_NAME = "s4_team_session"
TTL = 7200
TEST_MODE = os.environ.get("S4_BFF_TEST_MODE") == "1"
COOKIE_SECURE = True
if os.environ.get("S4_BFF_COOKIE_SECURE") == "0":
    COOKIE_SECURE = False
ALLOWED_ORIGINS = {"https://api.zhongjx.xyz"}
if TEST_MODE:
    ALLOWED_ORIGINS |= {f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"}
os.umask(0o077)
AUTH_LOCK = threading.Lock()
AUTH_FAILURES = {}


def now():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def after(seconds):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z")


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def connect(path, readonly=False):
    if readonly:
        c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        c.execute("PRAGMA query_only=ON")
    else:
        c = sqlite3.connect(path)
    c.row_factory = sqlite3.Row
    return c


def path_of(key):
    return DATA_ROOT / CONTRACT["paths"][key]


def team_db():
    return connect(path_of("teamMetadata"))


def broker(key):
    return connect(path_of(key))


def label_of_instance(instance_id):
    return instance_id.replace("colleague-", "").replace("-v1", "")


def expected_personal(label):
    return INSTANCES.get(label, {}).get("personalUserId")


def member_cfg(label):
    for m in CONTRACT["members"]:
        if m["label"] == label:
            return m
    inst = INSTANCES.get(label)
    if not inst:
        return None
    return {"label": label, "sharedUserId": "shared-user-" + label + "-prod",
            "agentId": "shared-agent-" + label + "-prod", "role": "member"}


def auth_allowed(label):
    cutoff = time.time() - 600
    with AUTH_LOCK:
        bucket = [x for x in AUTH_FAILURES.get(label, []) if x > cutoff]
        AUTH_FAILURES[label] = bucket
        return len(bucket) < 5


def record_auth_failure(label):
    with AUTH_LOCK:
        AUTH_FAILURES.setdefault(label, []).append(time.time())


def verify_panel(target, key):
    body = json.dumps({"user_key": key}).encode()
    req = urllib.request.Request(
        f"http://127.0.0.1:{int(target['panelPort'])}/memory-hub/api/v1/meta/auth/verify",
        data=body, method="POST",
        headers={"content-type": "application/json",
                 "x-tdai-service-id": target["instanceId"],
                 "connection": "close", "cache-control": "no-store"})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            payload = json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        if e.code in (400, 401, 403):
            return False, None
        raise
    data = payload.get("data") or {}
    if not data.get("valid"):
        return False, None
    user_id = (data.get("user") or {}).get("user_id")
    return (True, user_id) if isinstance(user_id, str) and user_id else (False, None)


def user_public(label, shared_user):
    m = team_db()
    try:
        u = m.execute("SELECT * FROM meta_users WHERE user_id=?", (shared_user,)).fetchone()
    finally:
        m.close()
    if not u:
        return None
    user_type = "system_admin" if label == "43" else "user"
    return {
        "user_id": u["user_id"], "auth_provider": u["auth_provider"],
        "external_id": u["external_id"], "username": u["username"],
        "display_name": u["display_name"], "email": u["email"],
        "status": u["status"], "user_type": user_type,
        "created_at": u["created_at"], "updated_at": u["updated_at"],
    }


def identity_link(shared_user):
    c = broker("identityLinks")
    try:
        return c.execute("SELECT * FROM identity_links WHERE shared_core_user_id=? AND shared_team_id=?",
                         (shared_user, TEAM)).fetchone()
    finally:
        c.close()


def team_member(shared_user):
    m = team_db()
    try:
        return m.execute("SELECT * FROM meta_team_members WHERE team_id=? AND user_id=?",
                         (TEAM, shared_user)).fetchone()
    finally:
        m.close()


def team_row():
    m = team_db()
    try:
        return m.execute("SELECT * FROM meta_teams WHERE team_id=?", (TEAM,)).fetchone()
    finally:
        m.close()


def team_public():
    t = team_row()
    return {
        "team_id": t["team_id"], "name": t["name"], "description": t["description"] or "",
        "owner_user_id": t["owner_user_id"], "status": t["status"],
        "created_at": t["created_at"], "updated_at": t["updated_at"],
        "metadata_json": t["metadata_json"],
    }


def member_list():
    m = team_db()
    try:
        rows = m.execute("""SELECT tm.*, u.display_name, u.username
          FROM meta_team_members tm LEFT JOIN meta_users u ON u.user_id=tm.user_id
          WHERE tm.team_id=? AND tm.status='active' ORDER BY tm.role, tm.joined_at""",
          (TEAM,)).fetchall()
    finally:
        m.close()
    out = []
    for r in rows:
        out.append({
            "id": r["id"], "team_id": r["team_id"], "user_id": r["user_id"],
            "role": r["role"], "joined_at": r["joined_at"], "status": r["status"],
            "username": r["display_name"] or r["username"] or r["user_id"],
        })
    return out


def asset_row():
    m = team_db()
    try:
        return m.execute("SELECT * FROM meta_assets WHERE asset_id=?", (ASSET,)).fetchone()
    finally:
        m.close()


def counts():
    m = connect(path_of("teamMemory"), True)
    try:
        l0 = m.execute("SELECT count(*) c FROM l0_records WHERE asset_id=? AND state='PUBLISHED'",
                       (ASSET,)).fetchone()["c"]
        l1 = m.execute("SELECT count(*) c FROM l1_records WHERE asset_id=? AND state='PUBLISHED'",
                       (ASSET,)).fetchone()["c"]
        return {"l0": l0, "l1": l1}
    finally:
        m.close()


def timestamp_ms(iso_text):
    try:
        return int(datetime.fromisoformat(iso_text.replace("Z", "+00:00")).timestamp() * 1000)
    except Exception:
        return 0


def block_public():
    a = asset_row()
    c = counts()
    return {
        "id": ASSET, "title": a["name"], "summary": a["description"] or "团队记忆",
        "uploaded_by_user_id": a["owner_user_id"], "updated_at_ms": timestamp_ms(a["updated_at"]),
        "layer_counts": {"L0_messages": c["l0"], "L1": c["l1"], "L2": 0, "L3": 0},
        "bound_agent_count": 0, "scope": "team",
    }


def layer_payload(layer, limit, offset, before_ts=None):
    if layer not in ("L0", "L1", "L2", "L3"):
        return None
    if layer in ("L2", "L3"):
        return {"layer": layer, "items": [], "total": 0, "limit": limit, "offset": offset}
    table = "l0_records" if layer == "L0" else "l1_records"
    m = connect(path_of("teamMemory"), True)
    try:
        where = "asset_id=? AND state='PUBLISHED'"
        params = [ASSET]
        if before_ts:
            where += " AND created_at < ?"
            params.append(before_ts)
        total = m.execute(f"SELECT count(*) c FROM {table} WHERE {where}", params).fetchone()["c"]
        rows = m.execute(f"""SELECT record_id,content,created_at FROM {table}
          WHERE {where} ORDER BY created_at DESC, record_id DESC LIMIT ? OFFSET ?""",
          params + [limit, offset]).fetchall()
    finally:
        m.close()
    items = []
    for r in rows:
        if layer == "L0":
            items.append({"id": r["record_id"], "role": "assistant", "title": "团队对话",
                          "body": r["content"], "refs": [], "tags": [],
                          "created_at": r["created_at"]})
        else:
            items.append({"id": r["record_id"], "title": "团队记忆", "body": r["content"],
                          "refs": [], "tags": [], "created_at": r["created_at"]})
    return {"layer": layer, "items": items, "total": total, "limit": limit, "offset": offset}


def search_payload(layer, query, limit):
    if layer not in ("L0", "L1"):
        return None
    table = "l0_records" if layer == "L0" else "l1_records"
    m = connect(path_of("teamMemory"), True)
    try:
        rows = m.execute(f"""SELECT record_id,content,created_at FROM {table}
          WHERE asset_id=? AND state='PUBLISHED' AND content LIKE ?
          ORDER BY created_at DESC LIMIT ?""",
          (ASSET, "%" + query + "%", limit)).fetchall()
    finally:
        m.close()
    items = [{"id": r["record_id"], "title": "团队记忆", "body": r["content"],
              "refs": [], "tags": [], "created_at": r["created_at"], "score": 1.0}
             for r in rows]
    return {"items": items, "total": len(items)}


def create_session(label, shared_user, role, auth_epoch):
    token = secrets.token_urlsafe(32)
    c = broker("teamSessions")
    try:
        c.execute("""INSERT INTO team_sessions
          (token_hash,label,shared_user_id,team_id,role,auth_epoch,csrf_token,status,
           created_at,expires_at,revoked_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL)""",
          (sha(token), label, shared_user, TEAM, role, auth_epoch,
           secrets.token_urlsafe(18), "active", now(), after(TTL)))
        c.commit()
    finally:
        c.close()
    return token


def cookie_of(handler):
    for part in handler.headers.get("Cookie", "").split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            if k.strip() == COOKIE_NAME:
                return v.strip()
    return ""


def session_ctx(handler):
    token = cookie_of(handler)
    if not token:
        return None
    c = broker("teamSessions")
    try:
        row = c.execute("SELECT * FROM team_sessions WHERE token_hash=?", (sha(token),)).fetchone()
    finally:
        c.close()
    if not row or row["status"] != "active" or row["expires_at"] <= now():
        return None
    link = identity_link(row["shared_user_id"])
    if not link or link["status"] != "active" or link["auth_epoch"] != row["auth_epoch"]:
        return None
    t = team_row()
    if not t or t["status"] != "active":
        return None
    tm = team_member(row["shared_user_id"])
    if not tm or tm["status"] != "active" or tm["role"] != row["role"]:
        return None
    user = user_public(row["label"], row["shared_user_id"])
    if not user:
        return None
    return {"label": row["label"], "shared_user_id": row["shared_user_id"],
            "role": row["role"], "auth_epoch": row["auth_epoch"],
            "session_hash": row["token_hash"], "expires_at": row["expires_at"],
            "user": user}


def cookie_header(token, clear=False):
    parts = [f"{COOKIE_NAME}={token if not clear else ''}", f"Path={PUBLIC_PREFIX}",
             "HttpOnly", "SameSite=Strict", f"Max-Age={0 if clear else TTL}"]
    if COOKIE_SECURE:
        parts.append("Secure")
    return "; ".join(parts)


def origin_ok(handler):
    return handler.headers.get("Origin", "") in ALLOWED_ORIGINS


def envelope(code, message, data=None):
    return {"code": code, "message": message, "request_id": str(uuid.uuid4()), "data": data}


def send_json(handler, status, obj, extra=None, content_type="application/json; charset=utf-8"):
    body = json.dumps(obj, ensure_ascii=False).encode()
    handler.send_response(status)
    handler.send_header("content-type", content_type)
    handler.send_header("cache-control", "no-store")
    handler.send_header("x-content-type-options", "nosniff")
    handler.send_header("x-frame-options", "DENY")
    handler.send_header("referrer-policy", "no-referrer")
    handler.send_header("x-robots-tag", "noindex, nofollow")
    handler.send_header("content-security-policy",
                        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                        "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'")
    for k, v in (extra or []):
        handler.send_header(k, v)
    handler.send_header("content-length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def send_file(handler, path, cache=False):
    try:
        body = path.read_bytes()
    except OSError:
        return send_json(handler, 404, {"code": 404, "message": "NOT_FOUND", "data": None})
    ext = path.suffix.lower()
    ctype = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
             ".css": "text/css; charset=utf-8", ".png": "image/png",
             ".svg": "image/svg+xml", ".ico": "image/x-icon", ".zip": "application/zip"}.get(
                 ext, "application/octet-stream")
    handler.send_response(200)
    handler.send_header("content-type", ctype)
    handler.send_header("cache-control", "public, max-age=60" if cache else "no-store")
    handler.send_header("x-content-type-options", "nosniff")
    handler.send_header("x-robots-tag", "noindex, nofollow")
    if ext == ".html":
        handler.send_header("x-frame-options", "DENY")
        handler.send_header("referrer-policy", "no-referrer")
        handler.send_header("permissions-policy", "camera=(), microphone=(), geolocation=()")
        handler.send_header("content-security-policy",
                            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                            "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'")
    handler.send_header("content-length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def read_json(handler, max_bytes=65536):
    try:
        n = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        raise ValueError("invalid length")
    if n < 0 or n > max_bytes:
        raise ValueError("too large")
    obj = json.loads(handler.rfile.read(n).decode() or "{}")
    if not isinstance(obj, dict):
        raise ValueError("not object")
    return obj


def static_path(raw_path):
    path = raw_path.split("?", 1)[0]
    if path == PUBLIC_PREFIX:
        return None, 301
    if not path.startswith(PUBLIC_PREFIX + "/"):
        return None, 404
    rel = path[len(PUBLIC_PREFIX) + 1:]
    if not rel or rel.endswith("/"):
        rel += "index.html"
    if rel in ("index.html",):
        return DIST / "index.html", 200
    if rel.startswith("assets/") or rel.startswith("downloads/") or rel == "logo.png":
        target = (DIST / rel).resolve()
        if DIST.resolve() not in target.parents:
            return None, 404
        return target, 200
    # Hash-router path without an extension: serve the SPA shell.
    if "." not in rel.rsplit("/", 1)[-1]:
        return DIST / "index.html", 200
    return None, 404


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        try:
            path = urlparse(self.path).path
            if path == "/health":
                return send_json(self, 200, {"status": "ok", "service": "s4-9-4-team-bff",
                                             "candidate": True, "formalRoute": "NOT_ENABLED",
                                             "modelCalls": 0})
            if path.startswith(API_PREFIX + "/"):
                return self.api("GET", path[len(API_PREFIX):], {})
            target, status = static_path(self.path)
            if status == 301:
                return send_json(self, 301, {"code": 301, "message": "MOVED", "data": None},
                                 [("location", PUBLIC_PREFIX + "/")])
            if not target:
                return send_json(self, 404, {"code": 404, "message": "NOT_FOUND", "data": None})
            return send_file(self, target, cache="/assets/" in str(target))
        except BrokenPipeError:
            pass
        except Exception:
            try:
                send_json(self, 500, {"code": 500, "message": "INTERNAL_ERROR", "data": None})
            except Exception:
                pass

    def do_POST(self):
        try:
            path = urlparse(self.path).path
            if not path.startswith(API_PREFIX + "/"):
                return send_json(self, 404, {"code": 404, "message": "NOT_FOUND", "data": None})
            if not origin_ok(self):
                return send_json(self, 403, envelope(403, "ORIGIN_FORBIDDEN"))
            body = read_json(self)
            return self.api("POST", path[len(API_PREFIX):], body)
        except ValueError:
            return send_json(self, 400, envelope(400, "INVALID_REQUEST"))
        except BrokenPipeError:
            pass
        except Exception:
            try:
                send_json(self, 500, envelope(500, "INTERNAL_ERROR"))
            except Exception:
                pass

    def api(self, method, action, body):
        action = action.split("?", 1)[0]
        if action == "/meta/instances":
            return send_json(self, 200, {
                "instances": [{"instance_id": TEAM, "name": "S4 团队记忆",
                               "gateway_endpoint": "https://api.zhongjx.xyz/memory-hub/team"}],
                "capabilities": {"analyticsEnabled": False},
            })
        if action == "/auth/methods":
            return send_json(self, 200, {"methods": [
                {"id": "user_key", "type": "user_key", "display_name": "Core User Key", "enabled": True}
            ]})
        if action == "/auth/session":
            ctx = session_ctx(self)
            if not ctx:
                return send_json(self, 200, {"authenticated": False})
            return send_json(self, 200, {
                "authenticated": True, "method": "user_key", "instance_id": TEAM,
                "user_id": ctx["shared_user_id"], "user": ctx["user"],
                "expires_at": int(timestamp_ms(ctx["expires_at"]) / 1000),
            })
        if action == "/meta/auth/verify":
            return self.verify(body)
        if action == "/auth/logout":
            token = cookie_of(self)
            if token:
                c = broker("teamSessions")
                try:
                    c.execute("UPDATE team_sessions SET status='revoked',revoked_at=? WHERE token_hash=?",
                              (now(), sha(token)))
                    c.commit()
                finally:
                    c.close()
            return send_json(self, 200, {"ok": True},
                             [("set-cookie", cookie_header("", clear=True))])
        ctx = session_ctx(self)
        if not ctx:
            return send_json(self, 401, envelope(401, "AUTH_REQUIRED"))
        if method == "POST" and not origin_ok(self):
            return send_json(self, 403, envelope(403, "ORIGIN_FORBIDDEN"))
        if action == "/meta/team/list":
            requested = body.get("user_id")
            if requested and requested != ctx["shared_user_id"]:
                return send_json(self, 403, envelope(403, "TEAM_ACCESS_DENIED"))
            return send_json(self, 200, envelope(0, "ok", {
                "items": [team_public()], "total": 1,
                "limit": int(body.get("limit", 20)), "offset": int(body.get("offset", 0)),
            }))
        if action == "/meta/team/get":
            if body.get("team_id") not in (None, TEAM):
                return send_json(self, 403, envelope(403, "TEAM_ACCESS_DENIED"))
            return send_json(self, 200, envelope(0, "ok", team_public()))
        if action == "/meta/team-member/list":
            if body.get("team_id") not in (None, TEAM):
                return send_json(self, 403, envelope(403, "TEAM_ACCESS_DENIED"))
            members = member_list()
            return send_json(self, 200, envelope(0, "ok", {
                "items": members, "total": len(members),
                "limit": int(body.get("limit", 20)), "offset": int(body.get("offset", 0)),
            }))
        if action == "/meta/team-member/remove":
            return self.remove_member(ctx, body)
        if action == "/meta/team-member/add":
            return send_json(self, 200, envelope(501, "USE_ENROLLMENT_ENTRY", None))
        if action == "/meta/user/list":
            users = [user_public("43", "shared-user-43-prod"), user_public("51", "shared-user-51-prod")]
            users = [u for u in users if u]
            return send_json(self, 200, envelope(0, "ok", {
                "items": users, "total": len(users),
                "limit": int(body.get("limit", 20)), "offset": int(body.get("offset", 0)),
            }))
        if action == "/meta/user/get":
            target = body.get("user_id")
            for label in ("43", "51"):
                cfg = member_cfg(label)
                if target == cfg["sharedUserId"]:
                    u = user_public(label, cfg["sharedUserId"])
                    return send_json(self, 200, envelope(0, "ok", u) if u else envelope(404, "NOT_FOUND", None))
            return send_json(self, 200, envelope(404, "NOT_FOUND", None))
        if action == "/meta/agent/list":
            return send_json(self, 200, envelope(0, "ok", {
                "items": [], "total": 0,
                "limit": int(body.get("limit", 20)), "offset": int(body.get("offset", 0)),
            }))
        if action == "/agent-overview/bootstrap":
            return send_json(self, 200, envelope(0, "ok", {
                "assets": {"skills": [], "codeGraphs": [], "wikis": [], "chatMemories": []},
                "counts": {},
            }))
        if action == "/chat-memory/team-assets":
            if body.get("team_id") not in (None, TEAM):
                return send_json(self, 403, envelope(403, "TEAM_ACCESS_DENIED"))
            return send_json(self, 200, envelope(0, "ok", {"items": [block_public()], "total": 1}))
        if action in ("/chat-memory/agent-fixed", "/chat-memory/my-agents"):
            return send_json(self, 200, envelope(0, "ok", {"items": [], "total": 0}))
        if action == "/chat-memory/layer":
            if body.get("block_id") not in (None, ASSET):
                return send_json(self, 403, envelope(403, "TEAM_ACCESS_DENIED"))
            try:
                limit = max(1, min(100, int(body.get("limit", 50))))
                offset = max(0, int(body.get("offset", 0)))
            except (TypeError, ValueError):
                return send_json(self, 200, envelope(400, "INVALID_PAGINATION", None))
            layer = body.get("layer", "L1")
            data = layer_payload(layer, limit, offset, body.get("before_ts"))
            if data is None:
                return send_json(self, 200, envelope(400, "INVALID_LAYER", None))
            return send_json(self, 200, envelope(0, "ok", data))
        if action == "/chat-memory/search":
            if body.get("block_id") not in (None, ASSET):
                return send_json(self, 403, envelope(403, "TEAM_ACCESS_DENIED"))
            layer = body.get("layer", "L1")
            query = body.get("query")
            if not isinstance(query, str) or not query.strip():
                return send_json(self, 200, envelope(400, "QUERY_REQUIRED", None))
            try:
                limit = max(1, min(50, int(body.get("limit", 30))))
            except (TypeError, ValueError):
                limit = 30
            data = search_payload(layer, query.strip(), limit)
            if data is None:
                return send_json(self, 200, envelope(400, "INVALID_LAYER", None))
            return send_json(self, 200, envelope(0, "ok", data))
        if action.startswith("/chat-memory/"):
            return send_json(self, 200, envelope(403, "TEAM_READONLY", None))
        return send_json(self, 200, envelope(501, "NOT_SUPPORTED", None))

    def verify(self, body):
        service_id = self.headers.get("X-Tdai-Service-Id", "").strip()
        if service_id and service_id != TEAM:
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        key = body.get("user_key")
        if not isinstance(key, str) or not key or len(key) > 512:
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        target = TARGETS.get(sha(key))
        if not target:
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        label = label_of_instance(target["instanceId"])
        cfg = member_cfg(label)
        if not cfg:
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        if not auth_allowed(label):
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        valid, personal_user_id = verify_panel(target, key)
        key = None
        if not valid or personal_user_id != expected_personal(label):
            record_auth_failure(label)
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        link = identity_link(cfg["sharedUserId"])
        if not link or link["status"] != "active":
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        tm = team_member(cfg["sharedUserId"])
        t = team_row()
        if not t or t["status"] != "active" or not tm or tm["status"] != "active":
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        user = user_public(label, cfg["sharedUserId"])
        if not user:
            return send_json(self, 200, envelope(0, "ok", {"valid": False, "user": None}))
        token = create_session(label, cfg["sharedUserId"], tm["role"], link["auth_epoch"])
        return send_json(self, 200, envelope(0, "ok", {"valid": True, "user": user}),
                         [("set-cookie", cookie_header(token))])

    def remove_member(self, ctx, body):
        if ctx["label"] != "43" or ctx["role"] != "admin":
            return send_json(self, 200, envelope(403, "TEAM_ADMIN_REQUIRED", None))
        target = body.get("user_id")
        protected = {m["sharedUserId"] for m in CONTRACT["members"]}
        if target in protected:
            return send_json(self, 200, envelope(403, "PROTECTED_MEMBER", None))
        link = identity_link(target) if target else None
        if not target or not link:
            return send_json(self, 200, envelope(404, "MEMBER_NOT_FOUND", None))
        m = team_db()
        try:
            m.execute("UPDATE meta_team_members SET status='removed' WHERE team_id=? AND user_id=?",
                      (TEAM, target))
            m.execute("UPDATE meta_agents SET status='inactive',updated_at=? WHERE team_id=? AND owner_user_id=?",
                      (now(), TEAM, target))
            m.commit()
        finally:
            m.close()
        c = broker("identityLinks")
        try:
            new_epoch = link["auth_epoch"] + 1
            c.execute("""UPDATE identity_links SET status='revoked',auth_epoch=?,updated_at=?,
              revoked_at=? WHERE link_id=?""", (new_epoch, now(), now(), link["link_id"]))
            c.commit()
        finally:
            c.close()
        c = broker("sessionRevocations")
        try:
            c.execute("INSERT INTO team_session_revocations VALUES (?,?,?,?,?,?)",
                      ("rev-" + uuid.uuid4().hex, target, TEAM, new_epoch if 'new_epoch' in locals() else link["auth_epoch"] + 1,
                       "member_removed", now()))
            c.commit()
        finally:
            c.close()
        c = broker("teamSessions")
        try:
            c.execute("UPDATE team_sessions SET status='revoked',revoked_at=? WHERE shared_user_id=?",
                      (now(), target))
            c.commit()
        finally:
            c.close()
        return send_json(self, 200, envelope(0, "ok", {"ok": True}))


def main():
    if not (DIST / "index.html").exists():
        raise SystemExit("official team dist missing")
    if "--check" in os.sys.argv:
        print(json.dumps({"service": "s4-9-4-team-bff", "team": TEAM, "asset": ASSET,
                          "port": PORT, "bind": BIND, "dist": str(DIST),
                          "formalRoute": "NOT_ENABLED", "modelCalls": 0}, ensure_ascii=False))
        return
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    print(json.dumps({"service": "s4-9-4-team-bff", "bind": BIND, "port": PORT,
                      "prefix": PUBLIC_PREFIX, "formalRoute": "NOT_ENABLED"},
                     ensure_ascii=False), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
