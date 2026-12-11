#!/usr/bin/env python3
"""B7 有界负载 runner（纯标准库：http.client + threading，零外部依赖）。

用法：
    python3 -I load_runner.py --url http://host:port/path            # 默认 dry-run，只打印计划
    python3 -I load_runner.py --url ... --real                       # 真实发压
    python3 -I load_runner.py --selftest                             # 本地回环自测（只打 127.0.0.1）

默认参数：并发档 [1,5,10,20,30]，每档 20s；每请求 timeout 5s，响应体上限 1MiB。
监控每 0.5s 采样 MemAvailable(/proc/meminfo) 与 loadavg(os.getloadavg)；
触发任一阈值（p95>5000ms、错误率>5%、MemAvailable<1GiB、load1>3.5）即：
立即停止新请求、放弃在途请求、不进入下一档。
整体清理预算 30s：到点仍有线程未退则记 leftover 并直接退出（daemon 线程兜底）。

语义约定：
- 错误 = 传输异常/超时/响应体超限/HTTP 5xx；4xx 视为服务端正常应答，不计错误。
- p50/p95 取本档成功请求延迟（最近秩法）；rps = 本档总请求数 / 本档墙钟耗时。
- 延迟/错误率阈值需本档累计 >= 10 个样本才判定（避免小样本噪声误触发）；
  系统阈值（内存/load）无样本量门槛。
- 安全约束：不加 --real 不发出任何网络请求；--selftest 只访问本机回环地址。
"""
import argparse
import http.client
import json
import os
import socket
import sys
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

DEFAULT_LEVELS = [1, 5, 10, 20, 30]
DEFAULT_DURATION_S = 20.0
REQUEST_TIMEOUT_S = 5.0
MAX_BODY_BYTES = 1024 * 1024
MONITOR_INTERVAL_S = 0.5
CLEANUP_BUDGET_S = 30.0
MIN_SAMPLES_FOR_JUDGE = 10  # 延迟/错误率阈值的最小样本量


class AbortedByStop(Exception):
    """在途请求被停止信号打断：不计入成功也不计入错误。"""


@dataclass
class Thresholds:
    p95_max_ms: float = 5000.0
    err_max_pct: float = 5.0
    mem_min_kib: int = 1024 * 1024  # 1GiB
    load_max: float = 3.5


# ---------------------------------------------------------------- 指标采集

class LevelState:
    """单档并发级别的采样状态（线程安全）。"""

    def __init__(self, level, duration_s):
        self.level = level
        self.duration_s = duration_s
        self.lock = threading.Lock()
        self.lat_ms = []       # 成功请求延迟
        self.attempts = 0      # 成功 + 失败总数
        self.errors = 0
        self.reasons = {}      # 错误原因 -> 次数
        self.samples = []      # 监控采样 [{"t", "mem_available_kib", "load1"}]
        self.start_mono = None
        self.end_mono = None

    def add_ok(self, ms):
        with self.lock:
            self.attempts += 1
            self.lat_ms.append(ms)

    def add_err(self, reason):
        with self.lock:
            self.attempts += 1
            self.errors += 1
            self.reasons[reason] = self.reasons.get(reason, 0) + 1

    def add_sample(self, sample):
        with self.lock:
            self.samples.append(sample)

    def stats(self):
        """返回 (attempts, errors, p95_ms)。p95 基于当前成功样本。"""
        with self.lock:
            n_err = self.errors
            n_att = self.attempts
            if not self.lat_ms:
                return n_att, n_err, None
            s = sorted(self.lat_ms)
            k = max(1, -(-len(s) * 95 // 100))  # ceil(0.95*n)
            return n_att, n_err, s[k - 1]

    def percentiles(self):
        with self.lock:
            if not self.lat_ms:
                return None, None
            s = sorted(self.lat_ms)
            k50 = max(1, -(-len(s) * 50 // 100))
            k95 = max(1, -(-len(s) * 95 // 100))
            return round(s[k50 - 1], 2), round(s[k95 - 1], 2)


def percentile_nearest_rank(sorted_vals, p):
    if not sorted_vals:
        return None
    k = max(1, -(-len(sorted_vals) * p // 100))
    return sorted_vals[k - 1]


def read_mem_available_kib():
    try:
        with open("/proc/meminfo", "r") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1])
    except OSError:
        pass
    return None


def read_load1():
    try:
        return os.getloadavg()[0]
    except OSError:
        return None


# ---------------------------------------------------------------- 请求执行

def parse_target(url):
    p = urlsplit(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise ValueError(f"URL 非法（仅支持 http/https）: {url}")
    use_tls = p.scheme == "https"
    port = p.port or (443 if use_tls else 80)
    path = p.path or "/"
    if p.query:
        path += "?" + p.query
    return p.hostname, port, use_tls, path


def classify_error(e):
    if isinstance(e, (socket.timeout, TimeoutError)):
        return "timeout"
    if isinstance(e, ConnectionRefusedError):
        return "conn_refused"
    if isinstance(e, http.client.HTTPException):
        return "http_client:" + type(e).__name__
    m = str(e)
    if m.startswith("body_too_large"):
        return "body_too_large"
    if m.startswith("http_"):
        return m.split()[0][:24]
    return type(e).__name__[:40]


def do_request(host, port, use_tls, path, timeout_s, max_body, stop_event):
    """单次 GET；返回耗时 ms。抛 AbortedByStop 表示被停止信号打断（调用方不计错误）。"""
    conn_cls = http.client.HTTPSConnection if use_tls else http.client.HTTPConnection
    conn = conn_cls(host, port, timeout=timeout_s)
    t0 = time.monotonic()
    try:
        conn.request("GET", path, headers={"Connection": "close", "User-Agent": "load-runner/1.0"})
        resp = conn.getresponse()
        got = 0
        while True:
            if stop_event.is_set():  # 在途取消：每块检查停止信号
                raise AbortedByStop()
            chunk = resp.read(65536)
            if not chunk:
                break
            got += len(chunk)
            if got > max_body:
                raise RuntimeError("body_too_large")
        ms = (time.monotonic() - t0) * 1000.0
        if resp.status >= 500:
            raise RuntimeError(f"http_{resp.status}")
        return ms
    finally:
        conn.close()


def worker(host, port, use_tls, path, timeout_s, max_body, level_done, stop_event, ls):
    """工作线程：两事件之一置位即不再发起新请求。"""
    while not level_done.is_set():
        if stop_event.is_set():
            return
        try:
            ms = do_request(host, port, use_tls, path, timeout_s, max_body, stop_event)
        except AbortedByStop:
            return
        except Exception as e:
            ls.add_err(classify_error(e))
        else:
            ls.add_ok(ms)


# ---------------------------------------------------------------- 运行器

class RunnerState:
    """跨线程共享状态：当前档、全局停止信号、首个触发原因、线程登记。"""

    def __init__(self, thresholds):
        self.th = thresholds
        self.lock = threading.Lock()
        self.current_ls = None
        self.level_done = threading.Event()
        self.stop_event = threading.Event()
        self.monitor_stop = threading.Event()
        self.first_reason = None
        self.workers = []


def monitor_loop(state):
    """每 0.5s 采样系统指标并评估阈值；命中即全局停止。"""
    while not state.monitor_stop.is_set():
        time.sleep(MONITOR_INTERVAL_S)
        mem_kib = read_mem_available_kib()
        load1 = read_load1()
        with state.lock:
            ls = state.current_ls
            level_done = state.level_done
        if ls is not None:
            ls.add_sample({
                "t": round(time.time(), 3),
                "mem_available_kib": mem_kib,
                "load1": load1,
            })
        if state.stop_event.is_set():
            continue
        th = state.th
        reason = None
        if mem_kib is not None and mem_kib < th.mem_min_kib:
            reason = "threshold:mem_available"
        elif load1 is not None and load1 > th.load_max:
            reason = "threshold:loadavg"
        elif ls is not None:
            n_att, n_err, p95 = ls.stats()
            total = n_att
            if total >= MIN_SAMPLES_FOR_JUDGE:
                if p95 is not None and p95 > th.p95_max_ms:
                    reason = "threshold:p95"
                elif total > 0 and (n_err / total * 100.0) > th.err_max_pct:
                    reason = "threshold:error_rate"
        if reason is not None:
            with state.lock:
                if state.first_reason is None:
                    state.first_reason = reason
            state.stop_event.set()
            level_done.set()


def run_level(state, host, port, use_tls, path, level, duration_s, timeout_s, max_body):
    """执行单档：起 level 个工作线程，到点或全局停止后收拢。"""
    ls = LevelState(level, duration_s)
    level_done = threading.Event()
    with state.lock:
        state.current_ls = ls
        state.level_done = level_done
    ls.start_mono = time.monotonic()
    deadline = ls.start_mono + duration_s
    started = []
    for _ in range(level):
        w = threading.Thread(target=worker, args=(host, port, use_tls, path, timeout_s, max_body,
                                                  level_done, state.stop_event, ls), daemon=True)
        state.workers.append(w)
        started.append(w)
        w.start()
    while time.monotonic() < deadline:
        if state.stop_event.is_set():
            break
        time.sleep(min(0.1, deadline - time.monotonic()))
    level_done.set()  # 到点：工人不再发新请求，在途请求尽快收尾
    join_budget = timeout_s + 2.0
    for w in started:
        w.join(timeout=join_budget)
    ls.end_mono = time.monotonic()
    with state.lock:
        state.current_ls = None
    return ls


def level_report(ls, state, skipped=False):
    if skipped:
        return {"level": ls.level if isinstance(ls, LevelState) else ls,
                "skipped": True, "stop_reason": "skipped_after_global_stop"}
    p50, p95 = ls.percentiles()
    wall = (ls.end_mono or time.monotonic()) - (ls.start_mono or time.monotonic())
    mem_vals = [s["mem_available_kib"] for s in ls.samples if s["mem_available_kib"] is not None]
    load_vals = [s["load1"] for s in ls.samples if s["load1"] is not None]
    with state.lock:
        reason = state.first_reason
    return {
        "level": ls.level,
        "duration_s": round(ls.duration_s, 3),
        "wall_s": round(wall, 3),
        "req_count": ls.attempts,
        "error_count": ls.errors,
        "rps": round(ls.attempts / wall, 2) if wall > 0 else 0.0,
        "p50_ms": p50,
        "p95_ms": p95,
        "error_rate_pct": round(ls.errors / ls.attempts * 100.0, 2) if ls.attempts else 0.0,
        "stop_reason": reason if reason else "duration_reached",
        "min_mem_available_kib": min(mem_vals) if mem_vals else None,
        "max_load1": max(load_vals) if load_vals else None,
        "error_reasons": dict(sorted(ls.reasons.items(), key=lambda kv: -kv[1])[:10]),
    }


def run_load(url, levels, duration_s, th, timeout_s=REQUEST_TIMEOUT_S, max_body=MAX_BODY_BYTES):
    """真实发压主流程，返回报告 dict。只应被 --real 与本地自测调用。"""
    host, port, use_tls, path = parse_target(url)
    state = RunnerState(th)
    t0 = time.monotonic()
    wall0 = time.time()
    monitor = threading.Thread(target=monitor_loop, args=(state,), daemon=True)
    monitor.start()
    level_results = []
    executed = 0
    try:
        for i, level in enumerate(levels):
            if state.stop_event.is_set():
                break
            ls = run_level(state, host, port, use_tls, path, level, duration_s, timeout_s, max_body)
            level_results.append(level_report(ls, state))
            executed += 1
            if state.stop_event.is_set():
                break
        for level in levels[executed:]:
            level_results.append(level_report(level, state, skipped=True))
    finally:
        state.monitor_stop.set()
        cleanup_deadline = time.monotonic() + CLEANUP_BUDGET_S
        leftover = 0
        for w in state.workers:
            w.join(timeout=max(0.0, cleanup_deadline - time.monotonic()))
            if w.is_alive():
                leftover += 1
        monitor.join(timeout=2.0)
        if monitor.is_alive():
            leftover += 1
    wall_total = time.monotonic() - t0
    with state.lock:
        first_reason = state.first_reason
    total_att = sum(r.get("req_count", 0) for r in level_results)
    total_err = sum(r.get("error_count", 0) for r in level_results)
    return {
        "tool": "load_runner",
        "version": 1,
        "mode": "real",
        "url": url,
        "started_at": datetime.fromtimestamp(wall0, timezone.utc).isoformat(),
        "finished_at": datetime.fromtimestamp(time.time(), timezone.utc).isoformat(),
        "total_wall_s": round(wall_total, 3),
        "params": {
            "levels": list(levels),
            "duration_s": duration_s,
            "timeout_s": timeout_s,
            "max_body_bytes": max_body,
            "monitor_interval_s": MONITOR_INTERVAL_S,
            "cleanup_budget_s": CLEANUP_BUDGET_S,
            "min_samples_for_judge": MIN_SAMPLES_FOR_JUDGE,
        },
        "thresholds": {
            "p95_max_ms": th.p95_max_ms,
            "err_max_pct": th.err_max_pct,
            "mem_min_kib": th.mem_min_kib,
            "load_max": th.load_max,
        },
        "stopped_early": first_reason is not None,
        "first_stop_reason": first_reason,
        "levels": level_results,
        "summary": {
            "levels_executed": executed,
            "total_req": total_att,
            "total_errors": total_err,
            "overall_error_rate_pct": round(total_err / total_att * 100.0, 2) if total_att else 0.0,
        },
        "cleanup": {
            "budget_s": CLEANUP_BUDGET_S,
            "leftover_threads": leftover,
            "completed_within_budget": leftover == 0,
        },
    }


def dry_run_report(url, levels, duration_s, th, timeout_s, max_body):
    """dry-run：不发起任何请求，只输出计划与报告骨架。"""
    return {
        "tool": "load_runner",
        "version": 1,
        "mode": "dry_run",
        "note": "dry-run：未发起任何网络请求；加 --real 才会真实发压",
        "url": url,
        "params": {
            "levels": list(levels),
            "duration_s": duration_s,
            "timeout_s": timeout_s,
            "max_body_bytes": max_body,
            "monitor_interval_s": MONITOR_INTERVAL_S,
            "cleanup_budget_s": CLEANUP_BUDGET_S,
        },
        "thresholds": {
            "p95_max_ms": th.p95_max_ms,
            "err_max_pct": th.err_max_pct,
            "mem_min_kib": th.mem_min_kib,
            "load_max": th.load_max,
        },
        "levels": [{"level": lv, "planned_duration_s": duration_s, "executed": False}
                   for lv in levels],
    }


# ---------------------------------------------------------------- 本地自测

def _make_handler(mode):
    """构造回环测试 handler：ok / slow / error / big 四种模式。"""
    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            if mode == "slow":
                time.sleep(0.25)
                body, status = b"ok", 200
            elif mode == "error":
                body, status = b"internal error", 500
            elif mode == "big":
                body, status = b"x" * (2 * 1024 * 1024), 200
            else:
                body, status = b"ok", 200
            self.send_response(status)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def log_message(self, *a):
            pass
    return H


def _start_server(mode):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(mode))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_port}/"


def selftest():
    """只用 127.0.0.1 回环验证：基础采集、错误率/p95/内存阈值触发与早停。"""
    checks = []

    def check(name, cond, detail=""):
        checks.append((name, bool(cond), detail))

    # 1) 基础功能：正常服务，跑满单档
    srv1, url1 = _start_server("ok")
    try:
        rep = run_load(url1, [2], 2.0, Thresholds())
        lv = rep["levels"][0]
        check("basic_completed", lv["stop_reason"] == "duration_reached", f"stop_reason={lv['stop_reason']}")
        check("basic_req_count", lv["req_count"] > 0, f"req_count={lv['req_count']}")
        check("basic_no_error", lv["error_count"] == 0, f"errors={lv['error_count']} reasons={lv['error_reasons']}")
        check("basic_rps", lv["rps"] > 0, f"rps={lv['rps']}")
        check("basic_p50", lv["p50_ms"] is not None and lv["p50_ms"] > 0, f"p50={lv['p50_ms']}")
        check("basic_monitor_samples", lv["min_mem_available_kib"] is not None,
              f"min_mem={lv['min_mem_available_kib']}")
        check("basic_load_sampled", lv["max_load1"] is not None, f"max_load1={lv['max_load1']}")
    finally:
        srv1.shutdown()
        srv1.server_close()

    # 2) 错误率阈值：全部 500，err 阈值 1%，触发后不得进入下一档
    srv2, url2 = _start_server("error")
    try:
        rep = run_load(url2, [3, 6], 3.0, Thresholds(err_max_pct=1.0))
        lv = rep["levels"][0]
        check("err_stop_reason", lv["stop_reason"] == "threshold:error_rate", f"stop_reason={lv['stop_reason']}")
        check("err_no_next_level", len(rep["levels"]) == 2 and rep["levels"][1].get("skipped") is True,
              f"levels={len(rep['levels'])}")
        check("err_early_flag", rep["stopped_early"] is True)
    finally:
        srv2.shutdown()
        srv2.server_close()

    # 3) p95 阈值：慢服务(250ms)，p95 阈值 80ms，触发早停
    srv3, url3 = _start_server("slow")
    try:
        rep = run_load(url3, [3, 6], 4.0, Thresholds(p95_max_ms=80.0))
        lv = rep["levels"][0]
        check("p95_stop_reason", lv["stop_reason"] == "threshold:p95", f"stop_reason={lv['stop_reason']}")
        check("p95_value", lv["p95_ms"] is not None and lv["p95_ms"] >= 200, f"p95={lv['p95_ms']}")
    finally:
        srv3.shutdown()
        srv3.server_close()

    # 4) 内存阈值：注入不可能满足的 mem_min_kib，须确定性触发
    srv4, url4 = _start_server("ok")
    try:
        mem_now = read_mem_available_kib() or (2 * 1024 * 1024)
        rep = run_load(url4, [2, 4], 2.0, Thresholds(mem_min_kib=mem_now + 10**8))
        lv = rep["levels"][0]
        check("mem_stop_reason", lv["stop_reason"] == "threshold:mem_available",
              f"stop_reason={lv['stop_reason']}")
    finally:
        srv4.shutdown()
        srv4.server_close()

    # 5) 响应体上限：2MiB 响应须记 body_too_large 错误
    srv5, url5 = _start_server("big")
    try:
        rep = run_load(url5, [2], 2.0, Thresholds())
        lv = rep["levels"][0]
        check("big_body_counted", lv["error_reasons"].get("body_too_large", 0) > 0,
              f"reasons={lv['error_reasons']}")
    finally:
        srv5.shutdown()
        srv5.server_close()

    print("[SELFTEST] B7 load_runner 本地回环自测结果：")
    all_ok = True
    for name, ok, detail in checks:
        tag = "PASS" if ok else "FAIL"
        line = f"  [{tag}] {name}"
        if detail:
            line += f"  ({detail})"
        print(line)
        all_ok = all_ok and ok
    print(f"[SELFTEST] {'PASS' if all_ok else 'FAIL'}: {sum(1 for c in checks if c[1])}/{len(checks)} 项通过")
    return 0 if all_ok else 1


# ---------------------------------------------------------------- CLI

def parse_levels(s):
    try:
        levels = [int(x) for x in s.split(",") if x.strip()]
    except ValueError:
        raise argparse.ArgumentTypeError(f"并发档位解析失败: {s!r}")
    if not levels or any(v <= 0 for v in levels):
        raise argparse.ArgumentTypeError("并发档位必须为正整数")
    return levels


def main(argv=None):
    ap = argparse.ArgumentParser(description="B7 有界负载 runner（默认 dry-run）")
    ap.add_argument("--url", help="目标 URL（仅 http/https）")
    ap.add_argument("--levels", type=parse_levels, default=DEFAULT_LEVELS,
                    help="并发档位，逗号分隔，默认 1,5,10,20,30")
    ap.add_argument("--duration", type=float, default=DEFAULT_DURATION_S, help="每档持续秒数，默认 20")
    ap.add_argument("--real", action="store_true", help="真实发压；缺省为 dry-run")
    ap.add_argument("--selftest", action="store_true", help="本地回环自测（只打 127.0.0.1）")
    ap.add_argument("--report", help="把 JSON 报告写入该文件（同时仍打印到 stdout）")
    ap.add_argument("--timeout", type=float, default=REQUEST_TIMEOUT_S, help="单请求超时秒数，默认 5")
    ap.add_argument("--max-body", type=int, default=MAX_BODY_BYTES, help="响应体上限字节，默认 1MiB")
    ap.add_argument("--p95-ms", type=float, default=5000.0, help="p95 阈值 ms")
    ap.add_argument("--err-pct", type=float, default=5.0, help="错误率阈值 %%")
    ap.add_argument("--mem-min-kib", type=int, default=1024 * 1024, help="MemAvailable 阈值 KiB，默认 1GiB")
    ap.add_argument("--load-max", type=float, default=3.5, help="load1 阈值")
    args = ap.parse_args(argv)

    if args.selftest:
        if args.real:
            print("[B7] FAIL: --selftest 与 --real 互斥", file=sys.stderr)
            return 2
        return selftest()

    if not args.url:
        ap.error("非 --selftest 模式必须提供 --url")
    th = Thresholds(p95_max_ms=args.p95_ms, err_max_pct=args.err_pct,
                    mem_min_kib=args.mem_min_kib, load_max=args.load_max)

    if not args.real:
        print("[B7] dry-run：不发起任何网络请求；确认参数无误后加 --real 真实发压")
        report = dry_run_report(args.url, args.levels, args.duration, th, args.timeout, args.max_body)
    else:
        if args.timeout <= 0 or args.duration <= 0 or args.max_body <= 0:
            print("[B7] FAIL: timeout/duration/max-body 必须为正数", file=sys.stderr)
            return 2
        try:
            report = run_load(args.url, args.levels, args.duration, th, args.timeout, args.max_body)
        except Exception as e:
            print(f"[B7] FAIL: 运行异常: {e}", file=sys.stderr)
            return 1

    out = json.dumps(report, ensure_ascii=False, indent=2)
    print(out)
    if args.report:
        try:
            with open(args.report, "w", encoding="utf-8") as f:
                f.write(out + "\n")
            print(f"[B7] 报告已写入: {args.report}", file=sys.stderr)
        except OSError as e:
            print(f"[B7] WARN: 报告写入失败: {e}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
