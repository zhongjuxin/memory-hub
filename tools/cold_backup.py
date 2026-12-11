#!/usr/bin/env python3
"""B6 一致冷备工具（纯标准库，python3 -I 运行）。

用法：
    python3 -I cold_backup.py <源data root> <目标备份目录>   # 执行备份
    python3 -I cold_backup.py --verify <目标备份目录>        # 校验已有备份

行为约定：
- 源目录必须存在；目标目录必须不存在或为空目录，否则直接拒绝（退出码 2，不写 INCOMPLETE）。
- 递归复制全部文件（SQLite 库、-wal、-journal 等 sidecar 一视同仁），保留权限位与
  mtime（纳秒精度）。符号链接按链接本身复制；fifo/socket/设备等特殊文件拒绝备份。
- manifest.json 在目标根记录逐文件条目：path / sha256 / bytes / mtime(纳秒) / mode。
  sha256 以源文件为准（复制前扫描计算），因此复制后校验能覆盖 源->目标 端到端完整性。
- 复制完成立即自校验：重算目标全部文件 hash 与元数据，与 manifest 比对；全部一致打印 PASS。
- 任何阶段失败都会在目标目录写 INCOMPLETE 标记（含错误信息）并非 0 退出；
  带 INCOMPLETE 标记的备份在 --verify 时直接判 FAIL。
- 源根顶层不允许存在 manifest.json / INCOMPLETE（避免与备份自身标记冲突，提前拒绝）。
- 本工具不停止/启动任何容器；生产切换由主代理统一编排后才执行本工具。
"""
import sys, os, json, hashlib, stat, time
from datetime import datetime, timezone

MANIFEST_NAME = "manifest.json"
INCOMPLETE_NAME = "INCOMPLETE"
COPY_BUF = 1024 * 1024
RESERVED_TOP = {MANIFEST_NAME, INCOMPLETE_NAME}


class BackupError(Exception):
    """可预期的备份/校验失败（对外打印为 FAIL，不暴露堆栈）。"""


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def sha256_file(path):
    """流式计算文件 sha256，返回 (hex, 字节数)。"""
    h = hashlib.sha256()
    n = 0
    with open(path, "rb") as f:
        while True:
            b = f.read(COPY_BUF)
            if not b:
                break
            h.update(b)
            n += len(b)
    return h.hexdigest(), n


def _check_relpath(rel):
    """防路径逃逸：拒绝绝对路径与 .. 组件。"""
    if rel.startswith("/") or os.path.isabs(rel):
        raise BackupError(f"非法相对路径: {rel!r}")
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise BackupError(f"非法相对路径: {rel!r}")


def scan_source(root):
    """递归扫描源目录，返回按 path 排序的条目列表。

    文件条目含 sha256（以源为准）；符号链接记录 target；目录记录 mode/mtime。
    遇到 fifo/socket/设备等特殊文件直接抛 BackupError。
    """
    entries = []

    def rec(dirpath, rel):
        with os.scandir(dirpath) as it:
            subs = sorted(it, key=lambda e: e.name)
        for e in subs:
            r = f"{rel}/{e.name}" if rel else e.name
            _check_relpath(r)
            st = e.stat(follow_symlinks=False)
            if e.is_symlink():
                entries.append({
                    "type": "symlink", "path": r, "target": os.readlink(e.path),
                    "mtime_ns": st.st_mtime_ns, "mode": stat.S_IMODE(st.st_mode),
                })
            elif e.is_dir(follow_symlinks=False):
                entries.append({
                    "type": "dir", "path": r,
                    "mtime_ns": st.st_mtime_ns, "mode": stat.S_IMODE(st.st_mode),
                })
                rec(e.path, r)
            elif e.is_file(follow_symlinks=False):
                digest, nbytes = sha256_file(e.path)
                entries.append({
                    "type": "file", "path": r, "sha256": digest, "bytes": nbytes,
                    "mtime_ns": st.st_mtime_ns, "mode": stat.S_IMODE(st.st_mode),
                })
            else:
                raise BackupError(f"不支持的特殊文件类型（fifo/socket/设备等）: {e.path}")

    rec(root, "")
    entries.sort(key=lambda x: x["path"])
    return entries


def copy_tree(entries, src_root, dst_root):
    """按条目复制。目录先以 0o700 暂存（保证子项可写入），结束后再自底向上恢复权限/时间。"""
    dirs = []
    for en in entries:
        dst = os.path.join(dst_root, en["path"])
        if en["type"] == "dir":
            os.makedirs(dst, exist_ok=True)
            os.chmod(dst, 0o700)
            dirs.append(en)
        elif en["type"] == "file":
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            copy_file(os.path.join(src_root, en["path"]), dst, en)
        elif en["type"] == "symlink":
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            os.symlink(en["target"], dst)
            try:
                os.utime(dst, ns=(en["mtime_ns"], en["mtime_ns"]), follow_symlinks=False)
            except OSError:
                # 平台不支持 lutimes 时该链接不校验 mtime（mode 对符号链接无意义）
                en["mtime_ns"] = None
    for en in sorted(dirs, key=lambda x: x["path"], reverse=True):
        dst = os.path.join(dst_root, en["path"])
        os.chmod(dst, en["mode"])
        os.utime(dst, ns=(en["mtime_ns"], en["mtime_ns"]))


def copy_file(src, dst, en):
    """流式复制单文件并核对字节数；权限/mtime 按条目恢复。"""
    n = 0
    with open(src, "rb") as f, open(dst, "wb") as g:
        while True:
            b = f.read(COPY_BUF)
            if not b:
                break
            g.write(b)
            n += len(b)
    if n != en["bytes"]:
        raise BackupError(f"复制字节数不一致（源在复制过程中可能发生变化）: {src}")
    os.chmod(dst, en["mode"])
    os.utime(dst, ns=(en["mtime_ns"], en["mtime_ns"]))


def write_manifest(dst_root, manifest):
    tmp = os.path.join(dst_root, MANIFEST_NAME + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, os.path.join(dst_root, MANIFEST_NAME))


def scan_target(dst_root):
    """扫描目标备份目录实际内容（排除 manifest.json 自身），结构与 scan_source 对齐。"""
    entries = []

    def rec(dirpath, rel):
        with os.scandir(dirpath) as it:
            subs = sorted(it, key=lambda e: e.name)
        for e in subs:
            r = f"{rel}/{e.name}" if rel else e.name
            if rel == "" and e.name == MANIFEST_NAME:
                continue
            _check_relpath(r)
            st = e.stat(follow_symlinks=False)
            if e.is_symlink():
                entries.append({
                    "type": "symlink", "path": r, "target": os.readlink(e.path),
                    "mtime_ns": st.st_mtime_ns, "mode": stat.S_IMODE(st.st_mode),
                })
            elif e.is_dir(follow_symlinks=False):
                entries.append({
                    "type": "dir", "path": r,
                    "mtime_ns": st.st_mtime_ns, "mode": stat.S_IMODE(st.st_mode),
                })
                rec(e.path, r)
            elif e.is_file(follow_symlinks=False):
                digest, nbytes = sha256_file(e.path)
                entries.append({
                    "type": "file", "path": r, "sha256": digest, "bytes": nbytes,
                    "mtime_ns": st.st_mtime_ns, "mode": stat.S_IMODE(st.st_mode),
                })
            else:
                entries.append({"type": "unsupported", "path": r})

    rec(dst_root, "")
    return {e["path"]: e for e in entries}


def verify_backup(dst_root):
    """校验已有备份：与 manifest 全量比对。不一致抛 BackupError，列出差异样例。"""
    inc = os.path.join(dst_root, INCOMPLETE_NAME)
    if os.path.lexists(inc):
        raise BackupError("备份目录带 INCOMPLETE 标记：先前备份未完成，拒绝判为完整")
    mpath = os.path.join(dst_root, MANIFEST_NAME)
    if not os.path.isfile(mpath):
        raise BackupError(f"缺少 {MANIFEST_NAME}")
    try:
        with open(mpath, "r", encoding="utf-8") as f:
            manifest = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        raise BackupError(f"manifest 读取/解析失败: {e}")
    if not isinstance(manifest, dict) or not isinstance(manifest.get("entries"), list):
        raise BackupError("manifest 结构非法（缺 entries）")

    actual = scan_target(dst_root)
    expected = {}
    for en in manifest["entries"]:
        _check_relpath(en.get("path", ""))
        if en["path"] in expected:
            raise BackupError(f"manifest 内路径重复: {en['path']}")
        expected[en["path"]] = en

    problems = []
    for path in sorted(set(expected) | set(actual)):
        exp = expected.get(path)
        act = actual.get(path)
        if exp is None:
            problems.append(f"多余条目: {path}")
            continue
        if act is None:
            problems.append(f"缺失条目: {path}")
            continue
        if exp["type"] != act["type"]:
            problems.append(f"类型不符: {path} (manifest={exp['type']} 实际={act['type']})")
            continue
        if exp["type"] == "file":
            for k in ("sha256", "bytes", "mtime_ns", "mode"):
                if exp.get(k) != act.get(k):
                    problems.append(f"文件字段不符: {path} ({k}: manifest={exp.get(k)!r} 实际={act.get(k)!r})")
        elif exp["type"] == "dir":
            for k in ("mtime_ns", "mode"):
                if exp.get(k) != act.get(k):
                    problems.append(f"目录字段不符: {path} ({k})")
        elif exp["type"] == "symlink":
            if exp.get("target") != act.get("target"):
                problems.append(f"链接目标不符: {path}")
            if exp.get("mtime_ns") is not None and exp.get("mtime_ns") != act.get("mtime_ns"):
                problems.append(f"链接 mtime 不符: {path}")
    if problems:
        head = "\n  ".join(problems[:20])
        more = f"\n  ... 另有 {len(problems) - 20} 项差异" if len(problems) > 20 else ""
        raise BackupError(f"校验发现 {len(problems)} 项差异：\n  {head}{more}")
    return len(expected)


def mark_incomplete(dst_root, err):
    """尽力写入 INCOMPLETE 标记；标记本身失败不掩盖原始错误。"""
    try:
        os.makedirs(dst_root, exist_ok=True)
        with open(os.path.join(dst_root, INCOMPLETE_NAME), "w", encoding="utf-8") as f:
            json.dump({"error": str(err)[:2000], "at": utc_now()}, f, ensure_ascii=False, indent=2)
            f.write("\n")
    except OSError as e:
        print(f"[B6] WARN: 写入 INCOMPLETE 标记失败: {e}", file=sys.stderr)


def usage():
    print(__doc__, file=sys.stderr)


def main(argv):
    args = argv[1:]
    if args and args[0] == "--verify":
        if len(args) != 2:
            usage()
            return 2
        dst = os.path.abspath(args[1])
        try:
            n = verify_backup(dst)
        except BackupError as e:
            print(f"[B6] FAIL: {e}")
            return 1
        print(f"[B6] PASS: 备份完整，{n} 个条目全部与 manifest 一致")
        return 0

    if len(args) != 2:
        usage()
        return 2
    src = os.path.abspath(args[0])
    dst = os.path.abspath(args[1])

    # 预检：违反输入约束直接拒绝（尚未开始复制，不写 INCOMPLETE）
    if not os.path.isdir(src):
        print(f"[B6] FAIL: 源目录不存在或不是目录: {src}")
        return 2
    with os.scandir(src) as it:
        clash = {e.name for e in it} & RESERVED_TOP
    if clash:
        print(f"[B6] FAIL: 源根顶层保留名冲突: {', '.join(sorted(clash))}")
        return 2
    if os.path.lexists(dst):
        if not os.path.isdir(dst) or os.path.islink(dst):
            print(f"[B6] FAIL: 目标已存在且不是普通目录: {dst}")
            return 2
        with os.scandir(dst) as it:
            if any(True for _ in it):
                print(f"[B6] FAIL: 目标目录非空，拒绝覆盖: {dst}")
                return 2

    t0 = time.monotonic()
    try:
        entries = scan_source(src)
        os.makedirs(dst, exist_ok=True)
        copy_tree(entries, src, dst)
        manifest = {
            "version": 1,
            "created_at": utc_now(),
            "source_root": src,
            "entries": entries,
        }
        write_manifest(dst, manifest)
        n = verify_backup(dst)
    except Exception as e:
        mark_incomplete(dst, e)
        print(f"[B6] FAIL: {e}")
        return 1

    dt = time.monotonic() - t0
    nfile = sum(1 for e in entries if e["type"] == "file")
    nbytes = sum(e.get("bytes", 0) for e in entries if e["type"] == "file")
    ndir = sum(1 for e in entries if e["type"] == "dir")
    nlink = sum(1 for e in entries if e["type"] == "symlink")
    print(f"[B6] 源: {src}")
    print(f"[B6] 目标: {dst}")
    print(f"[B6] 复制: 文件 {nfile} 个 / {nbytes} 字节，目录 {ndir} 个，符号链接 {nlink} 个")
    print(f"[B6] 校验: {n} 个条目 hash/元数据全部一致（耗时 {dt:.2f}s）")
    print("[B6] PASS: 冷备完成")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
