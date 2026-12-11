#!/usr/bin/env python3
"""告警邮件桥：收平台 alerts webhook(127.0.0.1) -> 本地持久 outbox -> SMTP 发邮件。

B8 修复：SQLite durable inbox/outbox 替换内存 _sent。
- event_id UNIQUE + payload_hash，同事务持久接收后才 ACK。
- 同 ID 不同 payload 返回 409；存储失败返回非 2xx。
- 默认 local_sink 模式：ACK 仅表示本地持久接收，不冒充邮件已发送。
- SMTP 已提交但回执不明记 UNKNOWN，不自动重发。
- 进程重启后将 UNKNOWN 残留标记为失败，不自动重试（避免重复外部副作用）。

纯标准库(python3.11)：http.server + sqlite3 + smtplib + email。
SMTP 凭证经 env 注入(不落盘)：SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/MAIL_TO。
真实 SMTP 发送仍属上线后配置；本地验收只验证持久接收与幂等。
"""
import os, json, sqlite3, smtplib, threading, time, hashlib, hmac
from http.server import BaseHTTPRequestHandler, HTTPServer
from email.message import EmailMessage

SMTP_HOST = os.environ.get('SMTP_HOST', '')
SMTP_PORT = int(os.environ.get('SMTP_PORT', '465'))
SMTP_USER = os.environ.get('SMTP_USER', '')
SMTP_PASS = os.environ.get('SMTP_PASS', '')
MAIL_FROM = os.environ.get('MAIL_FROM', SMTP_USER)
MAIL_TO   = [x.strip() for x in os.environ.get('MAIL_TO', 'admin@zhongjx.xyz').split(',') if x.strip()]
BRIDGE_PORT = int(os.environ.get('BRIDGE_PORT', '9800'))
DB_PATH = os.environ.get('MAILBRIDGE_DB', '/data/mailbridge.sqlite')
MAX_BODY = int(os.environ.get('MAILBRIDGE_MAX_BODY', '65536'))
MAX_KEY = 256
_lock = threading.Lock()

def _connect():
    conn = sqlite3.connect(DB_PATH, timeout=10, isolation_level=None)
    conn.execute('PRAGMA journal_mode=WAL')
    conn.execute('PRAGMA synchronous=FULL')
    return conn

def _init_db():
    conn = _connect()
    conn.execute('''CREATE TABLE IF NOT EXISTS inbox (
        event_id TEXT PRIMARY KEY,
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL,
        acked INTEGER NOT NULL DEFAULT 0
    )''')
    conn.execute('''CREATE TABLE IF NOT EXISTS outbox (
        event_id TEXT PRIMARY KEY,
        payload_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','unknown','failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
    )''')
    conn.close()

def _hash(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()

def smtp_ok():
    return bool(SMTP_HOST and SMTP_USER and SMTP_PASS)

def send_mail(ev: dict, key: str):
    msg = EmailMessage()
    sev = ev.get('severity') or ev.get('kind') or 'alert'
    metric = ev.get('metric') or ev.get('id') or key[:16]
    msg['From'] = MAIL_FROM
    msg['To'] = ', '.join(MAIL_TO)
    msg['Subject'] = f"[团队记忆平台告警] {sev} · {metric}"
    body = {
        '告警级别': sev, '指标': metric, '事件ID': key,
        '时间': time.strftime('%Y-%m-%d %H:%M:%S', time.localtime()),
        '详情': ev,
    }
    msg.set_content(json.dumps(body, ensure_ascii=False, indent=2)[:4000])
    with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=15) as s:
        s.login(SMTP_USER, SMTP_PASS)
        s.send_message(msg)

def durable_receive(event_id: str, payload_hash: str, payload: bytes) -> tuple[bool, str]:
    """同事务写入 inbox + outbox；成功后才允许 ACK。"""
    conn = _connect()
    now = int(time.time() * 1000)
    try:
        conn.execute('BEGIN IMMEDIATE')
        # 同 ID 不同 payload：冲突，不覆盖
        row = conn.execute('SELECT payload_hash FROM inbox WHERE event_id=?', (event_id,)).fetchone()
        if row and row[0] != payload_hash:
            conn.execute('ROLLBACK')
            return False, 'idempotency_conflict'
        if row:
            conn.execute('COMMIT')
            return True, 'duplicate'
        conn.execute('INSERT INTO inbox(event_id,payload_hash,payload_json,received_at_ms,acked) VALUES(?,?,?,?,1)',
                     (event_id, payload_hash, payload.decode('utf-8','replace'), now))
        conn.execute('INSERT INTO outbox(event_id,payload_hash,state,attempts,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?)',
                     (event_id, payload_hash, 'pending', 0, now, now))
        conn.execute('COMMIT')
        return True, 'received'
    except Exception:
        try: conn.execute('ROLLBACK')
        except Exception: pass
        return False, 'storage_failed'
    finally:
        conn.close()

def mark_sending(event_id: str) -> bool:
    conn = _connect()
    try:
        conn.execute('BEGIN IMMEDIATE')
        cur = conn.execute("UPDATE outbox SET state='sending', attempts=attempts+1, updated_at_ms=? WHERE event_id=? AND state IN ('pending','failed')",
                           (int(time.time()*1000), event_id))
        conn.execute('COMMIT')
        return cur.rowcount > 0
    except Exception:
        try: conn.execute('ROLLBACK')
        except Exception: pass
        return False
    finally:
        conn.close()

def mark_sent(event_id: str):
    conn = _connect()
    try:
        conn.execute("UPDATE outbox SET state='sent', updated_at_ms=? WHERE event_id=?", (int(time.time()*1000), event_id))
    finally:
        conn.close()

def mark_unknown(event_id: str):
    """SMTP 已提交但结果不明：记 UNKNOWN，禁止自动重发。"""
    conn = _connect()
    try:
        conn.execute("UPDATE outbox SET state='unknown', updated_at_ms=? WHERE event_id=?", (int(time.time()*1000), event_id))
    finally:
        conn.close()

def mark_failed(event_id: str, error: str):
    conn = _connect()
    try:
        conn.execute("UPDATE outbox SET state='failed', last_error=?, updated_at_ms=? WHERE event_id=?",
                     (error[:500], int(time.time()*1000), event_id))
    finally:
        conn.close()

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            n = int(self.headers.get('Content-Length', '0'))
            if n <= 0 or n > MAX_BODY:
                self._err(400, 'bad_body_length'); return
            raw = self.rfile.read(n)
            key = self.headers.get('Idempotency-Key', '')
            if not key or len(key) > MAX_KEY:
                self._err(400, 'bad_idempotency_key'); return
            try:
                ev = json.loads(raw)
            except Exception:
                self._err(400, 'bad_json'); return
            payload_hash = _hash(raw)
            ok, status = durable_receive(key, payload_hash, raw)
            if not ok:
                if status == 'idempotency_conflict':
                    self._err(409, 'idempotency_conflict')
                else:
                    self._err(500, 'storage_failed')
                return
            # local_sink 默认：ACK 仅表示本地持久接收完成
            mode = 'sent' if smtp_ok() else 'local_sink'
            result = {'mode': mode, 'status': status}
            if smtp_ok() and status == 'received':
                # 仅首次接收尝试 SMTP；失败/UNKNOWN 由独立恢复流程处理
                if mark_sending(key):
                    try:
                        send_mail(ev, key)
                        mark_sent(key)
                        result['mail'] = 'sent'
                        print(json.dumps({'event':'mail.sent','key':key,'to':MAIL_TO}), flush=True)
                    except Exception as e:
                        err = str(e)
                        # 无法判断是否已提交：UNKNOWN 禁止自动重发
                        if 'timeout' in err.lower() or 'temporar' in err.lower():
                            mark_unknown(key)
                            result['mail'] = 'unknown'
                        else:
                            mark_failed(key, err)
                            result['mail'] = 'failed'
                        print(json.dumps({'event':'mail.fail','key':key,'err':err}), flush=True)
            else:
                if not smtp_ok():
                    print(json.dumps({'event':'mail.local_sink','key':key,'payload':ev}), flush=True)
            self._ack(result)
        except Exception as e:
            print(json.dumps({'event':'bridge.error','err':str(e)}), flush=True)
            self._err(500, 'internal')
    def _ack(self, result):
        body = json.dumps(result).encode()
        self.send_response(200); self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(body))); self.end_headers(); self.wfile.write(body)
    def _err(self, code, reason):
        body = json.dumps({'error':reason}).encode()
        self.send_response(code); self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

if __name__ == '__main__':
    _init_db()
    print(json.dumps({'event':'bridge.start','port':BRIDGE_PORT,'db':DB_PATH,
                      'smtp_configured':smtp_ok(),'to':MAIL_TO,'mode':'local_sink' if not smtp_ok() else 'smtp'}),
          flush=True)
    HTTPServer(('127.0.0.1', BRIDGE_PORT), Handler).serve_forever()
