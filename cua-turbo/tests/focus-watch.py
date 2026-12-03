#!/usr/bin/env python3
"""前台焦点监视器：每 250ms 采样最前台应用，只在变化时落一行（带毫秒时间戳）。

用途：验收 cua-turbo「后台操作不抢焦点」这个核心承诺。
事后用时间戳与目标文件 mtime 对齐，就能判断模型操作期间前台有没有被切走。

注意：不用 osascript / System Events（本机对 WorkBuddy 是 -10004 无自动化授权）；
只用 lsappinfo，它第一行形如  "WorkBuddy" ASN:0x0-0x85085: (in front)

用法：python3 focus-watch.py [持续秒数] [输出文件]
"""
import re
import subprocess
import sys
import time

DURATION = int(sys.argv[1]) if len(sys.argv) > 1 else 900
OUT = sys.argv[2] if len(sys.argv) > 2 else "/tmp/cua-focus.log"


def front():
    try:
        asn = subprocess.run(["lsappinfo", "front"], capture_output=True, text=True, timeout=3).stdout.strip()
        if not asn:
            return "?"
        out = subprocess.run(["lsappinfo", "info", "-only", "name", asn],
                             capture_output=True, text=True, timeout=3).stdout
        first = out.splitlines()[0] if out.strip() else ""
        m = re.match(r'\s*"([^"]+)"', first)
        return m.group(1) if m else "?"
    except Exception:
        return "?"


def stamp():
    t = time.time()
    return f"{time.strftime('%H:%M:%S', time.localtime(t))}.{int((t * 1000) % 1000):03d}"


with open(OUT, "w") as f:
    start = time.time()
    last = None
    n = 0
    last_beat = 0.0
    while time.time() - start < DURATION:
        cur = front()
        if cur != last:
            f.write(f"{stamp()}\t{cur}\n")
            f.flush()
            last = cur
            n += 1
        # 心跳：每 10 秒落一行 [alive]，用来区分「前台真的没变」和「监视器已经死了」。
        # 这个区别踩过坑：进程被父 shell 带走后日志停在最后一条，
        # 看上去像「全程没抢焦点」，其实是没数据。
        if time.time() - last_beat >= 10:
            f.write(f"{stamp()}\t[alive]\n")
            f.flush()
            last_beat = time.time()
        time.sleep(0.25)
    f.write(f"{stamp()}\t[监视结束，共 {n} 次切换]\n")
