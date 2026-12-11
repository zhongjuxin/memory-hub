#!/usr/bin/env python3
"""S4-9-1 non-public production Team Core and Identity Broker initializer.

No service is started, no nginx route is added, no real Core User Key is read.
"""
import argparse
import json
import os
import secrets
import socket
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
ROOT = Path(os.environ.get("S4_PROD_ROOT", str(PROJECT))).resolve()
if ROOT != PROJECT and PROJECT not in ROOT.parents:
    raise SystemExit("refusing production root outside s4-production-v1")
CONTRACT_PATH = PROJECT / "config" / "S4-9-PRODUCTION-CONTRACT.json"
CONTRACT = json.loads(CONTRACT_PATH.read_text())
os.umask(0o077)


def now():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def connect(path):
    c = sqlite3.connect(path)
    c.row_factory = sqlite3.Row
    return c


def path_of(key):
    return ROOT / CONTRACT["paths"][key]


def init_metadata():
    p = path_of("teamMetadata")
    p.parent.mkdir(parents=True, exist_ok=True)
    m = connect(p)
    m.executescript("""
    CREATE TABLE IF NOT EXISTS meta_users (
      user_id TEXT PRIMARY KEY, password TEXT, auth_provider TEXT NOT NULL,
      external_id TEXT NOT NULL, username TEXT NOT NULL, display_name TEXT,
      email TEXT, raw_profile_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'active', user_type TEXT NOT NULL DEFAULT 'normal',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS meta_teams (
      team_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
      owner_user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS meta_team_members (
      id TEXT PRIMARY KEY, team_id TEXT NOT NULL, user_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member', joined_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', UNIQUE(team_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS meta_agents (
      agent_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
      name TEXT NOT NULL, description TEXT, prompt TEXT,
      visibility TEXT NOT NULL DEFAULT 'team', status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS meta_assets (
      asset_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, asset_type TEXT NOT NULL,
      name TEXT NOT NULL, description TEXT, owner_user_id TEXT NOT NULL,
      source_type TEXT NOT NULL, source_ref TEXT, version INTEGER NOT NULL DEFAULT 1,
      visibility TEXT NOT NULL DEFAULT 'team', status TEXT NOT NULL DEFAULT 'draft',
      confidence REAL, expires_at TEXT, last_used_at TEXT, usage_count INTEGER NOT NULL DEFAULT 0,
      content_ref TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS meta_asset_acl (
      id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, subject_type TEXT NOT NULL,
      subject_id TEXT NOT NULL, permission TEXT NOT NULL, effect TEXT NOT NULL DEFAULT 'allow',
      granted_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(asset_id, subject_type, subject_id, permission)
    );
    CREATE TABLE IF NOT EXISTS s4_production_meta (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    );
    """)
    m.commit()
    if not m.execute("SELECT 1 FROM meta_teams WHERE team_id=?", (CONTRACT["teamId"],)).fetchone():
        t = now()
        users = [(mem["sharedUserId"], None, "s4-production-broker",
                  "pending-production-enrollment-" + mem["label"],
                  "user" + mem["label"], mem["displayName"], None, "{}",
                  "active", "normal", t, t,
                  json.dumps({"production": True, "enrollment": "pending"}, sort_keys=True))
                 for mem in CONTRACT["members"]]
        m.executemany("INSERT OR IGNORE INTO meta_users VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", users)
        owner = next(x for x in CONTRACT["members"] if x["label"] == "43")
        m.execute("INSERT INTO meta_teams VALUES (?,?,?,?,?,?,?,?)",
                  (CONTRACT["teamId"], CONTRACT["teamName"],
                   "S4 production team; non-public until formal acceptance",
                   owner["sharedUserId"], "active", t, t,
                   json.dumps({"production": True, "formal": False}, sort_keys=True)))
        for mem in CONTRACT["members"]:
            m.execute("INSERT OR IGNORE INTO meta_team_members VALUES (?,?,?,?,?,?)",
                      ("prod-tm-" + mem["label"], CONTRACT["teamId"], mem["sharedUserId"],
                       mem["role"], t, "active"))
            m.execute("INSERT OR IGNORE INTO meta_agents VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                      (mem["agentId"], CONTRACT["teamId"], mem["sharedUserId"],
                       "S4 production agent " + mem["label"], "production team agent",
                       None, "team", "active", t, t, "{}"))
        m.execute("""INSERT OR IGNORE INTO meta_assets
          (asset_id,team_id,asset_type,name,description,owner_user_id,source_type,
           source_ref,version,visibility,status,confidence,expires_at,last_used_at,
           usage_count,content_ref,created_at,updated_at,metadata_json)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
          (CONTRACT["assetId"], CONTRACT["teamId"], "chat_memory", CONTRACT["assetName"],
           "S4 production team chat memory", owner["sharedUserId"], "production",
           "production://s4-43-51", 1, "team", "approved", 1.0, None, None, 0,
           "memory://" + CONTRACT["assetId"], t, t,
           json.dumps({"production": True, "formal": False}, sort_keys=True)))
        for mem in CONTRACT["members"]:
            for perm in ("read", "write"):
                m.execute("INSERT OR IGNORE INTO meta_asset_acl VALUES (?,?,?,?,?,?,?,?,?)",
                          ("prod-acl-" + mem["label"] + "-" + perm, CONTRACT["assetId"],
                           "user", mem["sharedUserId"], perm, "allow",
                           owner["sharedUserId"], t, t))
        m.executemany("INSERT OR REPLACE INTO s4_production_meta VALUES (?,?)", [
            ("schema_version", "s4-9-production-v1"),
            ("created_at", t),
            ("team_id", CONTRACT["teamId"]),
            ("formal_route", "NOT_ENABLED"),
            ("real_enrollment", "PENDING"),
        ])
        m.commit()
    m.close()


def init_memory():
    p = path_of("teamMemory")
    p.parent.mkdir(parents=True, exist_ok=True)
    m = connect(p)
    m.executescript("""
    CREATE TABLE IF NOT EXISTS l0_records (
      record_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, team_id TEXT NOT NULL,
      user_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
      content TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS l1_records (
      record_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, team_id TEXT NOT NULL,
      user_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
      content TEXT NOT NULL, type TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_refs_v1 (
      ref_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, team_id TEXT NOT NULL,
      from_record_id TEXT NOT NULL, to_record_id TEXT NOT NULL,
      relation TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS extraction_jobs_v1 (
      job_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, team_id TEXT NOT NULL,
      state TEXT NOT NULL, receipt_digest TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operation_gate_v2 (
      gate_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, team_id TEXT NOT NULL,
      state TEXT NOT NULL, receipt_digest TEXT NOT NULL, created_at TEXT NOT NULL
    );
    """)
    m.commit()
    m.close()


def init_broker():
    broker = path_of("brokerRoot")
    broker.mkdir(parents=True, exist_ok=True)
    specs = {
        "credentialRegistry": """
          CREATE TABLE IF NOT EXISTS credential_registry (
            source_instance_id TEXT NOT NULL, source_key_id TEXT NOT NULL,
            key_sha256 TEXT NOT NULL, status TEXT NOT NULL,
            created_at TEXT NOT NULL, revoked_at TEXT,
            PRIMARY KEY(source_instance_id, source_key_id)
          )""",
        "identityLinks": """
          CREATE TABLE IF NOT EXISTS identity_links (
            link_id TEXT PRIMARY KEY, source_instance_id TEXT NOT NULL,
            source_application TEXT NOT NULL, source_space TEXT NOT NULL,
            source_subject TEXT NOT NULL, source_record TEXT NOT NULL,
            source_user_id TEXT NOT NULL, shared_core_user_id TEXT NOT NULL,
            shared_team_id TEXT NOT NULL, shared_agent_id TEXT NOT NULL,
            source_key_id TEXT NOT NULL, status TEXT NOT NULL,
            auth_epoch INTEGER NOT NULL, created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL, revoked_at TEXT,
            UNIQUE(source_instance_id, source_user_id, shared_team_id),
            UNIQUE(shared_core_user_id, shared_team_id)
          )""",
        "sessionRevocations": """
          CREATE TABLE IF NOT EXISTS team_session_revocations (
            revocation_id TEXT PRIMARY KEY, shared_core_user_id TEXT NOT NULL,
            team_id TEXT NOT NULL, auth_epoch INTEGER NOT NULL,
            reason TEXT NOT NULL, created_at TEXT NOT NULL
          )""",
        "delegationJti": """
          CREATE TABLE IF NOT EXISTS team_delegation_jti (
            jti TEXT PRIMARY KEY, shared_core_user_id TEXT NOT NULL,
            team_id TEXT NOT NULL, issued_at TEXT NOT NULL,
            expires_at TEXT NOT NULL, revoked_at TEXT
          )""",
        "enrollmentInvites": """
          CREATE TABLE IF NOT EXISTS enrollment_invites (
            invite_id TEXT PRIMARY KEY, label TEXT NOT NULL,
            source_instance_id TEXT NOT NULL, expected_personal_user_id TEXT NOT NULL,
            token_sha256 TEXT NOT NULL UNIQUE, team_id TEXT NOT NULL,
            role TEXT NOT NULL, status TEXT NOT NULL,
            created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
            used_at TEXT, revoked_at TEXT
          )""",
        "teamSessions": """
          CREATE TABLE IF NOT EXISTS team_sessions (
            token_hash TEXT PRIMARY KEY, label TEXT NOT NULL,
            shared_user_id TEXT NOT NULL, team_id TEXT NOT NULL,
            role TEXT NOT NULL, auth_epoch INTEGER NOT NULL,
            csrf_token TEXT NOT NULL, status TEXT NOT NULL,
            created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT
          )""",
        "brokerAudit": """
          CREATE TABLE IF NOT EXISTS broker_audit (
            audit_id TEXT PRIMARY KEY, action TEXT NOT NULL,
            actor TEXT, target TEXT, team_id TEXT,
            result TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
          )""",
    }
    for key, sql in specs.items():
        p = path_of(key)
        c = connect(p)
        c.execute(sql)
        c.commit()
        c.close()


def ensure_signing_key():
    p = path_of("delegationSigningKey")
    p.parent.mkdir(parents=True, exist_ok=True)
    if not p.exists():
        p.write_bytes(secrets.token_bytes(32))
    os.chmod(p, 0o600)
    return p.stat().st_size


def port_listening(host, port):
    with socket.socket() as s:
        s.settimeout(0.2)
        return s.connect_ex((host, port)) == 0


def readiness():
    m = connect(path_of("teamMetadata"))
    m.row_factory = sqlite3.Row
    team = m.execute("SELECT status FROM meta_teams WHERE team_id=?", (CONTRACT["teamId"],)).fetchone()
    members = m.execute("""SELECT user_id,role,status FROM meta_team_members
      WHERE team_id=? AND status='active' ORDER BY role,user_id""", (CONTRACT["teamId"],)).fetchall()
    asset = m.execute("SELECT status,visibility,asset_type FROM meta_assets WHERE asset_id=?",
                      (CONTRACT["assetId"],)).fetchone()
    users = m.execute("SELECT count(*) c FROM meta_users").fetchone()["c"]
    agents = m.execute("SELECT count(*) c FROM meta_agents").fetchone()["c"]
    m.close()

    def count(key, sql):
        c = connect(path_of(key))
        try:
            return c.execute(sql).fetchone()[0]
        finally:
            c.close()

    mem = connect(path_of("teamMemory"))
    try:
        l0 = mem.execute("SELECT count(*) c FROM l0_records").fetchone()["c"]
        l1 = mem.execute("SELECT count(*) c FROM l1_records").fetchone()["c"]
    finally:
        mem.close()
    key_path = path_of("delegationSigningKey")
    ports = {}
    for name, port in CONTRACT["ports"].items():
        ports[name] = {
            "port": port,
            "listening": port_listening("127.0.0.1", port) or port_listening("172.18.0.1", port),
        }
    return {
        "service": "s4-production-core",
        "stage": "S4-9-1",
        "teamId": CONTRACT["teamId"],
        "teamStatus": team["status"] if team else None,
        "users": users,
        "members": [dict(r) for r in members],
        "agents": agents,
        "asset": dict(asset) if asset else None,
        "identityLinks": count("identityLinks", "SELECT count(*) FROM identity_links"),
        "enrollmentInvites": count("enrollmentInvites", "SELECT count(*) FROM enrollment_invites"),
        "teamSessions": count("teamSessions", "SELECT count(*) FROM team_sessions"),
        "revocations": count("sessionRevocations", "SELECT count(*) FROM team_session_revocations"),
        "memory": {"l0": l0, "l1": l1},
        "signingKey": {
            "present": key_path.exists(),
            "bytes": key_path.stat().st_size if key_path.exists() else 0,
            "mode": oct(key_path.stat().st_mode & 0o777) if key_path.exists() else None,
        },
        "ports": ports,
        "formalRoute": "NOT_ENABLED",
        "realEnrollment": "PENDING",
        "pilot": CONTRACT.get("pilot"),
        "model": CONTRACT.get("model"),
        "modelCalls": 0,
        "paidCalls": 0,
        "personalRootsTouched": False,
    }


def init_all():
    init_metadata()
    init_memory()
    init_broker()
    ensure_signing_key()
    state = ROOT / "state"
    for p in (state, path_of("teamRoot"), path_of("teamRoot") / "metadata",
              path_of("teamRoot") / "memory", path_of("brokerRoot")):
        p.mkdir(parents=True, exist_ok=True)
        os.chmod(p, 0o700)
    for key in ("teamMetadata", "teamMemory", "credentialRegistry", "identityLinks",
                "sessionRevocations", "delegationJti", "enrollmentInvites",
                "teamSessions", "brokerAudit"):
        p = path_of(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        if p.exists():
            os.chmod(p, 0o600)
    return readiness()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--init", action="store_true")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    if args.init:
        print(json.dumps(init_all(), ensure_ascii=False))
        return
    print(json.dumps(readiness(), ensure_ascii=False))


if __name__ == "__main__":
    main()
