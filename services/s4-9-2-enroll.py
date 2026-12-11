#!/usr/bin/env python3
"""S4-9-2 production identity enrollment and member invite entry.

Temporary, non-/memory/v1 entry. It verifies real Core User Keys against the
existing personal panels, writes production identity links, and lets 43 invite
and add new members only after enrollment.
"""
import argparse
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
DATA_ROOT = Path(os.environ.get("S4_PROD_ROOT", str(PROJECT))).resolve()
if DATA_ROOT != PROJECT and PROJECT not in DATA_ROOT.parents:
    raise SystemExit("refusing production root outside s4-production-v1")
CONTRACT = json.loads((PROJECT / "config" / "S4-9-PRODUCTION-CONTRACT.json").read_text())
INVENTORY_PATH = Path(os.environ.get("S4_ENROLL_INVENTORY",
                                     str(PROJECT / "evidence" / "S4-9-0-INSTANCE-INVENTORY.json"))).resolve()
INVENTORY = json.loads(INVENTORY_PATH.read_text())
INSTANCES = {row["label"]: row for row in INVENTORY["instances"]}
INITIAL = {m["label"]: m for m in CONTRACT["members"]}
TEAM = CONTRACT["teamId"]
PORT = int(os.environ.get("S4_ENROLL_PORT", "20234"))
BIND = os.environ.get("S4_ENROLL_BIND", "172.18.0.1")
TEST_MODE = os.environ.get("S4_ENROLL_TEST_MODE") == "1"
PUBLIC_PREFIX = "/memory-team-enroll"
COOKIE_NAME = "s4_prod_enroll_session"
TTL = 3600
MAX_FAILURES = 5
WINDOW = 600
os.umask(0o077)
ALLOWED_ORIGINS = {"https://api.zhongjx.xyz"}
if TEST_MODE:
    ALLOWED_ORIGINS |= {f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"}
COOKIE_SECURE = True
if os.environ.get("S4_ENROLL_COOKIE_SECURE") == "0":
    COOKIE_SECURE = False
WEB = PROJECT / "web-enroll"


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


def audit(action, actor="", target="", result="OK", detail=""):
    c = broker("brokerAudit")
    try:
        c.execute("INSERT INTO broker_audit VALUES (?,?,?,?,?,?,?,?)",
                  ("audit-" + uuid.uuid4().hex, action, actor, target, TEAM,
                   result, str(detail)[:500], now()))
        c.commit()
    finally:
        c.close()


def member_cfg(label):
    if label in INITIAL:
        m = INITIAL[label]
        return {"label": label, "displayName": m["displayName"],
                "sharedUserId": m["sharedUserId"], "agentId": m["agentId"],
                "role": m["role"]}
    inst = INSTANCES.get(label)
    if not inst:
        return None
    return {"label": label, "displayName": label,
            "sharedUserId": "shared-user-" + label + "-prod",
            "agentId": "shared-agent-" + label + "-prod", "role": "member"}


def expected_personal(label):
    inst = INSTANCES.get(label)
    return inst.get("personalUserId") if inst else None


def verify_core_key(label, user_key):
    inst = INSTANCES.get(label)
    if not inst:
        return False, None, "UNKNOWN_IDENTITY"
    body = json.dumps({"user_key": user_key}).encode()
    req = urllib.request.Request(
        f"http://127.0.0.1:{int(inst['panelPort'])}/memory-hub/api/v1/meta/auth/verify",
        data=body, method="POST",
        headers={"content-type": "application/json",
                 "x-tdai-service-id": inst["instanceId"],
                 "connection": "close", "cache-control": "no-store"})
    try:
        with urllib.request.urlopen(req, timeout=6) as r:
            payload = json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        if e.code in (400, 401, 403):
            return False, None, None
        return False, None, "IDENTITY_SERVICE_UNAVAILABLE"
    except Exception:
        return False, None, "IDENTITY_SERVICE_UNAVAILABLE"
    data = payload.get("data") or {}
    if not data.get("valid"):
        return False, None, None
    user_id = (data.get("user") or {}).get("user_id")
    if not isinstance(user_id, str) or not user_id:
        return False, None, "IDENTITY_SERVICE_UNAVAILABLE"
    return True, user_id, None


def recent_failures(label):
    cutoff = (datetime.now(timezone.utc) - timedelta(seconds=WINDOW)).isoformat().replace("+00:00", "Z")
    c = broker("brokerAudit")
    try:
        return c.execute("""SELECT count(*) FROM broker_audit
          WHERE action='LOGIN_FAILURE' AND actor=? AND created_at>=?""",
          (label, cutoff)).fetchone()[0]
    finally:
        c.close()


def identity_link(label):
    c = broker("identityLinks")
    try:
        return c.execute("SELECT * FROM identity_links WHERE shared_team_id=? AND source_user_id=?",
                         (TEAM, expected_personal(label))).fetchone()
    finally:
        c.close()


def identity_link_by_shared(shared_user):
    c = broker("identityLinks")
    try:
        return c.execute("SELECT * FROM identity_links WHERE shared_core_user_id=? AND shared_team_id=?",
                         (shared_user, TEAM)).fetchone()
    finally:
        c.close()


def create_or_get_link(label, personal_user_id, status):
    cfg = member_cfg(label)
    inst = INSTANCES[label]
    row = identity_link(label)
    if row:
        if row["shared_core_user_id"] != cfg["sharedUserId"]:
            return None, "IDENTITY_CONFLICT"
        if row["status"] not in ("active", "enrolled_pending_team"):
            return None, "IDENTITY_REVOKED"
        return row, None
    c = broker("identityLinks")
    inserted = False
    try:
        t = now()
        c.execute("""INSERT INTO identity_links
          (link_id,source_instance_id,source_application,source_space,source_subject,
           source_record,source_user_id,shared_core_user_id,shared_team_id,
           shared_agent_id,source_key_id,status,auth_epoch,created_at,updated_at,revoked_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)""",
          ("prod-link-" + label + "-" + uuid.uuid4().hex, inst["instanceId"],
           "s4-production-enrollment", inst.get("personalTeamId", ""),
           inst["instanceId"], personal_user_id, personal_user_id,
           cfg["sharedUserId"], TEAM, cfg["agentId"], "panel-verify-v1",
           status, 1, t, t))
        c.commit()
        inserted = True
    finally:
        c.close()
    if inserted:
        audit("FIRST_ENROLLMENT", label, cfg["sharedUserId"], status)
    # New members need a shared user row before team membership.
    if label not in INITIAL:
        m = team_db()
        try:
            m.execute("""INSERT OR IGNORE INTO meta_users
              (user_id,password,auth_provider,external_id,username,display_name,
               email,raw_profile_json,status,user_type,created_at,updated_at,metadata_json)
              VALUES (?,NULL,'s4-production-broker',?,?,?,NULL,'{}','active','normal',?,?,?)""",
              (cfg["sharedUserId"], "pending-team-" + label, "user" + label,
               cfg["displayName"], now(), now(),
               json.dumps({"production": True, "enrollment": "pending_team"}, sort_keys=True)))
            m.commit()
        finally:
            m.close()
    return identity_link(label), None


def team_member(shared_user):
    m = team_db()
    try:
        return m.execute("SELECT * FROM meta_team_members WHERE team_id=? AND user_id=?",
                         (TEAM, shared_user)).fetchone()
    finally:
        m.close()


def team_active():
    m = team_db()
    try:
        r = m.execute("SELECT status FROM meta_teams WHERE team_id=?", (TEAM,)).fetchone()
        return bool(r and r["status"] == "active")
    finally:
        m.close()


def create_session(label, shared_user, role, auth_epoch, state):
    token = secrets.token_urlsafe(32)
    csrf = secrets.token_urlsafe(24)
    c = broker("teamSessions")
    try:
        c.execute("""INSERT INTO team_sessions
          (token_hash,label,shared_user_id,team_id,role,auth_epoch,csrf_token,status,
           created_at,expires_at,revoked_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,NULL)""",
          (sha(token), label, shared_user, TEAM, role, auth_epoch, csrf,
           state, now(), after(TTL)))
        c.commit()
    finally:
        c.close()
    return token, csrf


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
    if not row or row["status"] not in ("active", "pending_team"):
        return None
    if row["expires_at"] <= now():
        return None
    link = identity_link(row["label"])
    if not link or link["auth_epoch"] != row["auth_epoch"]:
        return None
    if row["status"] == "pending_team":
        if link["status"] != "enrolled_pending_team":
            return None
        return {"label": row["label"], "shared_user_id": row["shared_user_id"],
                "role": "member", "state": "pending_team", "csrf_token": row["csrf_token"],
                "auth_epoch": row["auth_epoch"], "session_hash": row["token_hash"]}
    if link["status"] != "active":
        return None
    if not team_active():
        return None
    tm = team_member(row["shared_user_id"])
    if not tm or tm["status"] != "active" or tm["role"] != row["role"]:
        return None
    return {"label": row["label"], "shared_user_id": row["shared_user_id"],
            "role": row["role"], "state": "active", "csrf_token": row["csrf_token"],
            "auth_epoch": row["auth_epoch"], "session_hash": row["token_hash"]}


def revoke_sessions_for(shared_user):
    c = broker("teamSessions")
    try:
        c.execute("UPDATE team_sessions SET status='revoked',revoked_at=? WHERE shared_user_id=? AND status IN ('active','pending_team')",
                  (now(), shared_user))
        c.commit()
    finally:
        c.close()


def get_invite(token):
    if not token:
        return None
    c = broker("enrollmentInvites")
    try:
        return c.execute("SELECT * FROM enrollment_invites WHERE token_sha256=?",
                         (sha(token),)).fetchone()
    finally:
        c.close()


def mark_invite_used(invite_id):
    c = broker("enrollmentInvites")
    try:
        c.execute("UPDATE enrollment_invites SET status='used',used_at=? WHERE invite_id=?",
                  (now(), invite_id))
        c.commit()
    finally:
        c.close()


def identities_payload():
    m = team_db()
    try:
        rows = m.execute("""SELECT user_id,role FROM meta_team_members
          WHERE team_id=? AND status='active'""", (TEAM,)).fetchall()
    finally:
        m.close()
    active = {r["user_id"]: r["role"] for r in rows}
    out = []
    for label in sorted(INSTANCES, key=lambda x: (x not in INITIAL, x)):
        cfg = member_cfg(label)
        if cfg and cfg["sharedUserId"] in active:
            out.append({"label": label, "role": active[cfg["sharedUserId"]]})
    return out


def admin_payload():
    m = team_db()
    try:
        members = [dict(r) for r in m.execute("""SELECT tm.user_id,tm.role,tm.status,u.display_name
          FROM meta_team_members tm LEFT JOIN meta_users u ON u.user_id=tm.user_id
          WHERE tm.team_id=? AND tm.status='active' ORDER BY tm.role,tm.user_id""", (TEAM,))]
    finally:
        m.close()
    c = broker("identityLinks")
    try:
        pending_rows = c.execute("""SELECT link_id,shared_core_user_id,shared_agent_id,
          status,auth_epoch FROM identity_links
          WHERE shared_team_id=? AND status='enrolled_pending_team' ORDER BY created_at""",
          (TEAM,)).fetchall()
    finally:
        c.close()
    pending = []
    for r in pending_rows:
        label = None
        for k in INSTANCES:
            cfg = member_cfg(k)
            if cfg and cfg["sharedUserId"] == r["shared_core_user_id"]:
                label = k
                break
        pending.append({"label": label, "shared_user_id": r["shared_core_user_id"],
                        "status": r["status"], "auth_epoch": r["auth_epoch"]})
    c = broker("enrollmentInvites")
    try:
        invites = [{"label": r["label"], "status": r["status"], "expires_at": r["expires_at"]}
                   for r in c.execute("""SELECT label,status,expires_at FROM enrollment_invites
                     WHERE team_id=? AND status='active' ORDER BY created_at""", (TEAM,))]
    finally:
        c.close()
    return {"members": members, "pending": pending, "invites": invites,
            "candidates": [x for x in INSTANCES if x not in INITIAL]}


def generate_invite(label):
    if label not in INSTANCES or label in INITIAL:
        return 400, "INVALID_INVITE_LABEL", None
    cfg = member_cfg(label)
    if team_member(cfg["sharedUserId"]) and team_member(cfg["sharedUserId"])["status"] == "active":
        return 409, "ALREADY_TEAM_MEMBER", None
    link = identity_link(label)
    if link and link["status"] == "enrolled_pending_team":
        return 409, "ALREADY_ENROLLED_PENDING", None
    c = broker("enrollmentInvites")
    try:
        existing = c.execute("""SELECT 1 FROM enrollment_invites
          WHERE team_id=? AND label=? AND status='active' AND expires_at>?""",
          (TEAM, label, now())).fetchone()
    finally:
        c.close()
    if existing:
        return 409, "INVITE_ALREADY_ACTIVE", None
    token = secrets.token_urlsafe(32)
    c = broker("enrollmentInvites")
    try:
        c.execute("""INSERT INTO enrollment_invites
          (invite_id,label,source_instance_id,expected_personal_user_id,token_sha256,
           team_id,role,status,created_at,expires_at,used_at,revoked_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)""",
          ("invite-" + uuid.uuid4().hex, label, INSTANCES[label]["instanceId"],
           expected_personal(label), sha(token), TEAM, "member", "active",
           now(), after(int(CONTRACT["memberManagement"]["inviteTtlSeconds"]))))
        c.commit()
    finally:
        c.close()
    audit("INVITE_CREATED", "43", label, "ACTIVE")
    return 200, "INVITE_CREATED", {
        "label": label,
        "invite_code": token,
        "invite_url": PUBLIC_PREFIX + "/?invite=" + urllib.parse.quote(token),
        "expires_in_seconds": int(CONTRACT["memberManagement"]["inviteTtlSeconds"]),
    }


def add_pending_member(shared_user):
    link = identity_link_by_shared(shared_user)
    if not link or link["status"] != "enrolled_pending_team":
        return 404, "PENDING_MEMBER_NOT_FOUND", None
    label = None
    for k in INSTANCES:
        if member_cfg(k) and member_cfg(k)["sharedUserId"] == shared_user:
            label = k
            break
    if not label:
        return 404, "UNKNOWN_MEMBER", None
    cfg = member_cfg(label)
    m = team_db()
    try:
        t = now()
        row = m.execute("SELECT status FROM meta_team_members WHERE team_id=? AND user_id=?",
                        (TEAM, shared_user)).fetchone()
        if row:
            m.execute("UPDATE meta_team_members SET status='active',role='member',joined_at=? WHERE team_id=? AND user_id=?",
                      (t, TEAM, shared_user))
        else:
            m.execute("INSERT INTO meta_team_members VALUES (?,?,?,?,?,?)",
                      ("prod-tm-" + label, TEAM, shared_user, "member", t, "active"))
        m.execute("""INSERT OR IGNORE INTO meta_agents VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                  (cfg["agentId"], TEAM, shared_user, "S4 production agent " + label,
                   "production team agent", None, "team", "active", t, t, "{}"))
        m.commit()
    finally:
        m.close()
    c = broker("identityLinks")
    try:
        c.execute("UPDATE identity_links SET status='active',updated_at=? WHERE link_id=?",
                  (now(), link["link_id"]))
        c.commit()
    finally:
        c.close()
    revoke_sessions_for(shared_user)
    audit("MEMBER_ADDED", "43", shared_user, "ACTIVE")
    return 200, "MEMBER_ADDED", admin_payload()


def remove_member(shared_user, actor):
    protected = {m["sharedUserId"] for m in INITIAL.values()}
    if shared_user in protected:
        audit("MEMBER_REMOVE_DENIED", actor, shared_user, "PROTECTED")
        return 403, "PROTECTED_MEMBER", None
    link = identity_link_by_shared(shared_user)
    if not link:
        return 404, "MEMBER_NOT_FOUND", None
    m = team_db()
    try:
        m.execute("UPDATE meta_team_members SET status='removed' WHERE team_id=? AND user_id=?",
                  (TEAM, shared_user))
        m.execute("UPDATE meta_agents SET status='inactive',updated_at=? WHERE team_id=? AND owner_user_id=?",
                  (now(), TEAM, shared_user))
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
                  ("rev-" + uuid.uuid4().hex, shared_user, TEAM,
                   link["auth_epoch"] + 1, "member_removed", now()))
        c.commit()
    finally:
        c.close()
    revoke_sessions_for(shared_user)
    audit("MEMBER_REMOVED", actor, shared_user, "REVOKED")
    return 200, "MEMBER_REMOVED", admin_payload()


def read_json(handler, max_bytes=8192):
    try:
        n = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        return None, 400
    if n < 0 or n > max_bytes:
        return None, 413
    try:
        obj = json.loads(handler.rfile.read(n).decode() or "{}")
    except Exception:
        return None, 400
    return (obj, None) if isinstance(obj, dict) else (None, 400)


def security_headers(handler, content_type="application/json; charset=utf-8"):
    handler.send_header("content-type", content_type)
    handler.send_header("cache-control", "no-store")
    handler.send_header("x-content-type-options", "nosniff")
    handler.send_header("x-frame-options", "DENY")
    handler.send_header("referrer-policy", "no-referrer")
    handler.send_header("x-robots-tag", "noindex, nofollow")
    handler.send_header("content-security-policy",
                        "default-src 'self'; script-src 'self'; style-src 'self'; "
                        "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; "
                        "base-uri 'none'; form-action 'self'")


def send_json(handler, status, code, data=None, extra=None):
    body = json.dumps({"code": status, "message": code, "data": data}, ensure_ascii=False).encode()
    handler.send_response(status)
    security_headers(handler)
    for k, v in (extra or []):
        handler.send_header(k, v)
    handler.send_header("content-length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def send_file(handler, path, content_type):
    try:
        body = path.read_bytes()
    except OSError:
        return send_json(handler, 404, "NOT_FOUND")
    handler.send_response(200)
    security_headers(handler, content_type)
    handler.send_header("content-length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def cookie_header(token, clear=False):
    parts = [f"{COOKIE_NAME}={token if not clear else ''}", f"Path={PUBLIC_PREFIX}",
             "HttpOnly", "SameSite=Strict", f"Max-Age={0 if clear else TTL}"]
    if COOKIE_SECURE:
        parts.append("Secure")
    return "; ".join(parts)


def origin_ok(handler):
    return handler.headers.get("Origin", "") in ALLOWED_ORIGINS


def csrf_ok(handler, ctx):
    token = handler.headers.get("X-S4-CSRF", "")
    return bool(token) and hmac.compare_digest(token, ctx["csrf_token"])


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        try:
            path = self.path.split("?", 1)[0]
            if path == PUBLIC_PREFIX:
                return send_json(self, 301, "MOVED", None, [("location", PUBLIC_PREFIX + "/")])
            if path.startswith(PUBLIC_PREFIX + "/"):
                path = path[len(PUBLIC_PREFIX):]
            if path == "/health":
                return send_json(self, 200, "OK", {"service": "s4-9-2-enroll",
                                                   "candidate": True, "modelCalls": 0})
            if path in ("/", "/index.html"):
                return send_file(self, WEB / "index.html", "text/html; charset=utf-8")
            if path == "/app.js":
                return send_file(self, WEB / "app.js", "text/javascript; charset=utf-8")
            if path == "/style.css":
                return send_file(self, WEB / "style.css", "text/css; charset=utf-8")
            if path == "/api/identities":
                return send_json(self, 200, "OK", {"identities": identities_payload()})
            if path == "/api/session":
                ctx = session_ctx(self)
                if not ctx:
                    return send_json(self, 200, "OK", {"authenticated": False})
                return send_json(self, 200, "OK", {
                    "authenticated": True, "label": ctx["label"],
                    "shared_user_id": ctx["shared_user_id"], "role": ctx["role"],
                    "state": ctx["state"], "is_admin": ctx["role"] == "admin" and ctx["state"] == "active",
                    "csrf_token": ctx["csrf_token"],
                })
            if path == "/api/admin":
                ctx = session_ctx(self)
                if not ctx:
                    return send_json(self, 401, "AUTH_REQUIRED")
                if ctx["state"] != "active" or ctx["role"] != "admin":
                    return send_json(self, 403, "TEAM_ADMIN_REQUIRED")
                return send_json(self, 200, "OK", admin_payload())
            return send_json(self, 404, "NOT_FOUND")
        except BrokenPipeError:
            pass
        except Exception:
            try:
                send_json(self, 500, "INTERNAL_ERROR")
            except Exception:
                pass

    def do_POST(self):
        try:
            path = self.path.split("?", 1)[0]
            if path.startswith(PUBLIC_PREFIX + "/"):
                path = path[len(PUBLIC_PREFIX):]
            if not origin_ok(self):
                return send_json(self, 403, "ORIGIN_FORBIDDEN")
            if path == "/api/login":
                return self.login()
            if path == "/api/logout":
                ctx = session_ctx(self)
                if ctx:
                    c = broker("teamSessions")
                    try:
                        c.execute("UPDATE team_sessions SET status='revoked',revoked_at=? WHERE token_hash=?",
                                  (now(), ctx["session_hash"]))
                        c.commit()
                    finally:
                        c.close()
                    audit("LOGOUT", ctx["label"], "", "OK")
                return send_json(self, 200, "OK", {"authenticated": False},
                                 [("set-cookie", cookie_header("", clear=True))])
            ctx = session_ctx(self)
            if not ctx:
                return send_json(self, 401, "AUTH_REQUIRED")
            if ctx["state"] != "active" or ctx["role"] != "admin":
                return send_json(self, 403, "TEAM_ADMIN_REQUIRED")
            if not csrf_ok(self, ctx):
                return send_json(self, 403, "CSRF_REQUIRED")
            body, err = read_json(self)
            if err:
                return send_json(self, err, "INVALID_REQUEST")
            if path == "/api/admin/invite":
                status, code, data = generate_invite(body.get("label", ""))
                return send_json(self, status, code, data)
            if path == "/api/admin/add":
                target = body.get("shared_user_id")
                if not isinstance(target, str) or not target:
                    return send_json(self, 400, "MISSING_USER_ID")
                status, code, data = add_pending_member(target)
                return send_json(self, status, code, data)
            if path == "/api/admin/remove":
                target = body.get("shared_user_id")
                if not isinstance(target, str) or not target:
                    return send_json(self, 400, "MISSING_USER_ID")
                status, code, data = remove_member(target, ctx["label"])
                return send_json(self, status, code, data)
            return send_json(self, 404, "NOT_FOUND")
        except BrokenPipeError:
            pass
        except Exception:
            try:
                send_json(self, 500, "INTERNAL_ERROR")
            except Exception:
                pass

    def login(self):
        body, err = read_json(self, 4096)
        if err:
            return send_json(self, err, "INVALID_REQUEST")
        user_key = body.get("user_key")
        invite_token = body.get("invite")
        label = body.get("label")
        body = None
        if not isinstance(user_key, str) or not user_key or len(user_key) > 512:
            return send_json(self, 400, "INVALID_REQUEST")
        if invite_token:
            invite = get_invite(invite_token)
            if not invite or invite["status"] != "active":
                return send_json(self, 401, "INVALID_INVITE")
            if invite["expires_at"] <= now():
                return send_json(self, 401, "INVITE_EXPIRED")
            label = invite["label"]
            expected = invite["expected_personal_user_id"]
        else:
            if not isinstance(label, str) or label not in INSTANCES:
                return send_json(self, 400, "INVALID_IDENTITY")
            expected = expected_personal(label)
        if recent_failures(label) >= MAX_FAILURES:
            audit("LOGIN_RATE_LIMITED", label, "", "DENIED")
            return send_json(self, 429, "TOO_MANY_ATTEMPTS")
        valid, personal_user_id, service_error = verify_core_key(label, user_key)
        user_key = None
        if service_error:
            audit("LOGIN_SERVICE_UNAVAILABLE", label, "", service_error)
            return send_json(self, 503, service_error)
        if not valid or personal_user_id != expected:
            audit("LOGIN_FAILURE", label, "", "DENIED")
            return send_json(self, 401, "INVALID_CORE_KEY")
        cfg = member_cfg(label)
        if invite_token:
            link, link_err = create_or_get_link(label, personal_user_id, "enrolled_pending_team")
            if link_err:
                audit("LOGIN_IDENTITY_DENIED", label, "", link_err)
                return send_json(self, 403, link_err)
            mark_invite_used(invite["invite_id"])
            token, csrf = create_session(label, cfg["sharedUserId"], "member",
                                         link["auth_epoch"], "pending_team")
            audit("INVITE_CONSUMED", label, "", "PENDING_TEAM")
            return send_json(self, 200, "OK", {
                "authenticated": True, "label": label, "state": "pending_team",
                "shared_user_id": cfg["sharedUserId"], "role": "member",
                "is_admin": False, "csrf_token": csrf,
            }, [("set-cookie", cookie_header(token))])
        link = identity_link(label)
        if not link:
            if label not in INITIAL:
                return send_json(self, 403, "ENROLLMENT_INVITE_REQUIRED")
            link, link_err = create_or_get_link(label, personal_user_id, "active")
            if link_err:
                return send_json(self, 403, link_err)
        if link["status"] == "revoked":
            return send_json(self, 403, "IDENTITY_REVOKED")
        if link["status"] == "enrolled_pending_team":
            return send_json(self, 403, "ENROLLMENT_PENDING_TEAM")
        if link["status"] != "active":
            return send_json(self, 403, "ENROLLMENT_PENDING_TEAM")
        tm = team_member(cfg["sharedUserId"])
        if not tm or tm["status"] != "active":
            return send_json(self, 403, "TEAM_MEMBERSHIP_MISSING")
        if tm["role"] != cfg["role"]:
            return send_json(self, 403, "ROLE_MISMATCH")
        token, csrf = create_session(label, cfg["sharedUserId"], cfg["role"],
                                     link["auth_epoch"], "active")
        audit("LOGIN_SUCCESS", label, "", "OK")
        return send_json(self, 200, "OK", {
            "authenticated": True, "label": label, "state": "active",
            "shared_user_id": cfg["sharedUserId"], "role": cfg["role"],
            "is_admin": cfg["role"] == "admin", "csrf_token": csrf,
        }, [("set-cookie", cookie_header(token))])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    if args.check:
        print(json.dumps({"service": "s4-9-2-enroll", "team": TEAM,
                          "initial": list(INITIAL), "instances": list(INSTANCES),
                          "port": PORT, "bind": BIND, "formalRoute": "NOT_ENABLED",
                          "modelCalls": 0}, ensure_ascii=False))
        return
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    print(json.dumps({"service": "s4-9-2-enroll", "bind": BIND, "port": PORT,
                      "routePrefix": PUBLIC_PREFIX, "modelCalls": 0}, ensure_ascii=False),
          flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
