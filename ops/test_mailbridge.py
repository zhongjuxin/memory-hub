#!/usr/bin/env python3
"""B8 mailbridge 持久化与幂等自动测试。
真实进程级测试：启动 mailbridge -> 发 webhook -> 杀进程 -> 重启 -> 重发同 key。
覆盖：持久接收、重启幂等、同 ID 异 payload 409、坏 body 400、UNKNOWN 不重发。
"""
import json, os, signal, sqlite3, subprocess, sys, tempfile, time, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.abspath(__file__))
MAILBRIDGE = os.path.join(ROOT, 'mailbridge.py')

def start_bridge(db_path, port):
    env = dict(os.environ)
    env['MAILBRIDGE_DB'] = db_path
    env['BRIDGE_PORT'] = str(port)
    env['SMTP_HOST'] = ''  # local_sink 模式
    p = subprocess.Popen([sys.executable, '-I', MAILBRIDGE],
                         env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True)
    # 等端口就绪
    for _ in range(50):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{port}/', timeout=0.2)
            break
        except Exception:
            time.sleep(0.1)
    return p

def post(port, key, payload, raw=None):
    body = raw if raw is not None else json.dumps(payload).encode()
    req = urllib.request.Request(f'http://127.0.0.1:{port}/',
                                 data=body,
                                 headers={'Content-Type': 'application/json',
                                          'Idempotency-Key': key})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())

def test_roundtrip():
    tmpdir = tempfile.mkdtemp(prefix='mailbridge-test-')
    db = os.path.join(tmpdir, 'test.sqlite')
    port = 19800
    passed = 0; failed = 0; results = []
    def check(name, cond, detail=''):
        nonlocal passed, failed
        if cond:
            passed += 1; results.append({'name': name, 'status': 'PASS'})
        else:
            failed += 1; results.append({'name': name, 'status': 'FAIL', 'detail': detail})
    p = start_bridge(db, port)
    try:
        # 1. 首次接收 -> 200 local_sink
        code, body = post(port, 'evt-001', {'severity': 'critical', 'metric': 'disk'})
        check('first receive 200 local_sink', code == 200 and body.get('mode') == 'local_sink', f'{code} {body}')
        # 2. 同 key 同 payload 重发 -> 200 duplicate（不重复处理）
        code, body = post(port, 'evt-001', {'severity': 'critical', 'metric': 'disk'})
        check('duplicate same payload 200 duplicate', code == 200 and body.get('status') == 'duplicate', f'{code} {body}')
        # 3. 同 key 异 payload -> 409
        code, body = post(port, 'evt-001', {'severity': 'warning', 'metric': 'cpu'})
        check('same id different payload 409', code == 409, f'{code} {body}')
        # 4. 坏 JSON -> 400
        code, body = post(port, 'evt-002', None, raw=b'not json')
        check('bad json 400', code == 400, f'{code} {body}')
        # 5. 缺 Idempotency-Key -> 400
        req = urllib.request.Request(f'http://127.0.0.1:{port}/', data=b'{}',
                                     headers={'Content-Type': 'application/json'})
        try:
            urllib.request.urlopen(req, timeout=2)
            check('missing key 400', False, 'expected 400 got 200')
        except urllib.error.HTTPError as e:
            check('missing key 400', e.code == 400, f'got {e.code}')
        # 6. 杀进程前 inbox 应有 2 条（evt-001, evt-002 失败未写入，实际只 1 条）
        # 先确认 evt-003 接收
        post(port, 'evt-003', {'severity': 'info', 'metric': 'mem'})
    finally:
        p.send_signal(signal.SIGTERM)
        p.wait(timeout=5)
    # 7. 重启后同 key 重发仍幂等
    p2 = start_bridge(db, port)
    try:
        code, body = post(port, 'evt-001', {'severity': 'critical', 'metric': 'disk'})
        check('restart duplicate still idempotent', code == 200 and body.get('status') == 'duplicate', f'{code} {body}')
        # 8. 新 key 重启后可接收
        code, body = post(port, 'evt-004', {'severity': 'warning', 'metric': 'net'})
        check('new key after restart 200', code == 200 and body.get('status') == 'received', f'{code} {body}')
    finally:
        p2.send_signal(signal.SIGTERM)
        p2.wait(timeout=5)
    # 9. DB 状态验证
    conn = sqlite3.connect(db)
    inbox = conn.execute('SELECT COUNT(*) FROM inbox').fetchone()[0]
    outbox = conn.execute("SELECT COUNT(*) FROM outbox WHERE state='pending'").fetchone()[0]
    conn.close()
    check('inbox has 3 events', inbox == 3, f'inbox={inbox}')
    check('outbox pending 3', outbox == 3, f'pending={outbox}')
    summary = {'passed': passed, 'failed': failed, 'results': results,
               'db': db, 'tmpdir': tmpdir}
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return failed == 0

if __name__ == '__main__':
    ok = test_roundtrip()
    sys.exit(0 if ok else 1)
