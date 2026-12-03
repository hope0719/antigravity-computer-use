#!/usr/bin/env python3
"""cua-turbo 双屏 / 跨屏坐标专项测试台。

用法：
  python3 dual-display-test.py                # 自动检测屏数，跑全部可用用例
  python3 dual-display-test.py --only D1,D3   # 只跑指定用例
  python3 dual-display-test.py --list         # 列出用例

判据原则（最重要）：
  不看 peekaboo 的退出码。看「导航是否真的发生」（Finder 标题变化）
  与「文件内容是否真的变了」（save 后读文件）。退出码成功但点在别处，
  在这里一律算 FAIL。
"""
import json
import os
import subprocess
import sys
import time

PB = "/opt/homebrew/bin/peekaboo"
NODE = "/Users/hope/.local/bin/node"
SRV = os.path.expanduser("~/.gemini/config/cua-turbo/server-v2.mjs")
HERE = os.path.dirname(os.path.abspath(__file__))
PROBE = os.path.join(HERE, "displays")
BASE = ["--no-remote"]

ROOT = "/tmp/cua-dual"
RESULTS = []


# ---------------------------------------------------------------- 基础设施

def run(cmd, timeout=20):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.stdout, r.stderr, r.returncode
    except subprocess.TimeoutExpired:
        return "", "timeout", -1


def pb(*args, timeout=20):
    out, err, code = run([PB] + list(args) + BASE, timeout)
    return out, err, code


def pb_json(*args, timeout=20):
    out, err, code = pb(*args, timeout=timeout)
    s = out[out.find("{"):] if "{" in out else ""
    if not s:
        return None
    try:
        return json.loads(s)
    except Exception:
        return None


def displays():
    out, _, _ = run([PROBE], 20)
    try:
        return json.loads(out)
    except Exception:
        return {"count": 0, "screens": [], "union": {}, "has_negative_origin": False, "mixed_scale": False}


def windows(app):
    d = pb_json("window", "list", "--app", app, "--json")
    if not d:
        return []
    return (d.get("data") or {}).get("windows") or []


def find_win(app, title):
    for w in windows(app):
        if w.get("window_title") == title:
            return w
    return None


def set_bounds(wid, x, y, w=None, h=None):
    args = ["window", "set-bounds", "--window-id", str(wid),
            "--x", str(int(x)), "--y", str(int(y))]
    if w is not None:
        args += ["--width", str(int(w))]
    if h is not None:
        args += ["--height", str(int(h))]
    pb(*args)
    time.sleep(0.5)


def win_of(wid, app):
    for w in windows(app):
        if w.get("window_id") == wid:
            return w
    return None


# ---------------------------------------------------------------- MCP 客户端

class MCP:
    def __init__(self):
        self.p = subprocess.Popen([NODE, SRV], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True, bufsize=1)
        self._id = 0
        self.rpc("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                "clientInfo": {"name": "dual-test", "version": "0"}})

    def rpc(self, method, params=None, timeout=180):
        self._id += 1
        rid = self._id
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid,
                                       "method": method, "params": params or {}}) + "\n")
        self.p.stdin.flush()
        t0 = time.time()
        while time.time() - t0 < timeout:
            line = self.p.stdout.readline()
            if not line:
                raise SystemExit("server 进程退出: " + self.p.stderr.read()[:400])
            try:
                o = json.loads(line)
            except Exception:
                continue
            if o.get("id") == rid:
                return o
        raise SystemExit("rpc 超时: " + method)

    def call(self, name, args, timeout=180):
        r = self.rpc("tools/call", {"name": name, "arguments": args}, timeout)
        txt = "".join(c.get("text", "") for c in r["result"]["content"] if c.get("type") == "text")
        try:
            return json.loads(txt)
        except Exception:
            return {"raw": txt, "parse_error": True}

    def close(self):
        try:
            self.p.stdin.close()
            self.p.terminate()
        except Exception:
            pass


# ---------------------------------------------------------------- Finder 场景

def reset_finder(folder=ROOT, expect_title="cua-dual"):
    """清掉测试窗口，重开一个显示 folder 的窗口。返回窗口 dict。"""
    subprocess.run(["open", "-a", "Finder"], capture_output=True)
    time.sleep(0.6)
    for w in windows("Finder"):
        if w.get("window_title") in ("cua-dual", "A", "B"):
            pb("window", "close", "--window-id", str(w["window_id"]))
            time.sleep(0.2)
    time.sleep(0.3)
    subprocess.run(["open", "-a", "Finder", folder], capture_output=True)
    for _ in range(14):
        time.sleep(0.4)
        w = find_win("Finder", expect_title)
        if w:
            return w
    return None


def elem_in(obs, label):
    for e in obs.get("elements") or []:
        if str(e.get("label") or "").strip() == label:
            return e
    return None


def title_of(wid):
    w = win_of(wid, "Finder")
    return w.get("window_title") if w else None


def call_observe(wid, **kw):
    args = {"window_id": wid, "max_elements": kw.pop("max_elements", 40)}
    args.update(kw)
    return MCP_CALL("observe", args)


def call_act(wid, ops, **kw):
    args = {"window_id": wid, "ops": ops}
    args.update(kw)
    return MCP_CALL("act", args)


# 全局 MCP 实例由 main 注入
MCP_CALL = None


# ---------------------------------------------------------------- 断言记录

def skip(name, why):
    RESULTS.append({"case": name, "ok": True, "skipped": True, "detail": why})
    print(f"  [SKIP] {name} — {why}")
    return True


def check(name, ok, detail="", extra=None):
    RESULTS.append({"case": name, "ok": bool(ok), "detail": detail})
    mark = "PASS" if ok else "FAIL"
    print(f"  [{mark}] {name}" + (f" — {detail}" if detail else ""))
    if extra:
        for k, v in extra.items():
            print(f"         {k}: {v}")
    return ok


# ---------------------------------------------------------------- 用例

def case_geometry(disp):
    print("\n[D0 显示器几何]")
    screens = disp.get("screens") or []
    for s in screens:
        print(f"  [{s['index']}] {s['name']}  origin=({s['x']},{s['y']})  "
              f"{s['w']}x{s['h']} @{s['scale']}x  pixel={s['pixel_w']}x{s['pixel_h']}  main={s['main']}")
    u = disp.get("union") or {}
    print(f"  桌面包围盒: ({u.get('x')},{u.get('y')}) {u.get('w')}x{u.get('h')}")
    print(f"  负原点={disp.get('has_negative_origin')}  混合缩放={disp.get('mixed_scale')}")
    check("D0 显示器枚举", len(screens) >= 1, f"{len(screens)} 块")
    return len(screens)


def case_screen_capture(disp):
    print("\n[D0b 逐屏截屏]")
    ok_all = True
    for s in disp.get("screens") or []:
        path = f"/tmp/cua-dual-screen-{s['index']}.jpg"
        out, err, code = pb("see", "--mode", "screen", "--screen-index", str(s["index"]),
                            "--path", path, timeout=30)
        exists = os.path.exists(path)
        size = None
        if exists:
            size = os.path.getsize(path)
        ok = bool(exists and size and size > 2000)
        ok_all = ok_all and ok
        print(f"  screen_index={s['index']} → {'OK' if ok else 'FAIL'} ({size} bytes) {err.strip()[:60]}")
        if exists:
            os.remove(path)
    return check("D0b 每块屏可截屏", ok_all, "")


def case_secondary_relative(mcp, disp):
    """副屏窗口 + 窗口相对坐标：双击 A 应导航进 A。"""
    print("\n[D1 副屏 · 窗口相对坐标]")
    screens = disp.get("screens") or []
    if len(screens) < 2:
        return skip("D1 副屏相对坐标", "只有 1 块屏")
    sec = screens[1]
    w = reset_finder()
    if not w:
        return check("D1 副屏相对坐标", False, "拿不到 Finder 测试窗口")
    wid = w["window_id"]
    set_bounds(wid, sec["x"] + 140, sec["y"] + 140, 760, 520)
    time.sleep(0.6)
    w2 = win_of(wid, "Finder")
    b = w2["bounds"]
    on_sec = sec["x"] <= b["x"] <= sec["x"] + sec["w"]
    obs = call_observe(wid)
    a = elem_in(obs, "A")
    if not a:
        return check("D1 副屏相对坐标", False, f"窗口里找不到元素 A（on_sec={on_sec}）")
    rel = {"x": round(a["bounds"]["x"] - b["x"]), "y": round(a["bounds"]["y"] - b["y"])}
    t0 = time.time()
    r = call_act(wid, [{"op": "double_click", "at": rel}])
    ms = int((time.time() - t0) * 1000)
    time.sleep(0.8)
    t = title_of(wid)
    log = (r.get("log") or [{}])[0]
    ok = t == "A"
    check("D1 副屏相对坐标命中", ok,
          f"标题={t!r} route={log.get('route_used')} coord={log.get('coord')} {ms}ms",
          {"窗口在副屏": on_sec, "相对坐标": rel, "窗口原点": (b["x"], b["y"])})
    return ok


def case_secondary_global(mcp, disp):
    """副屏窗口 + 全局坐标（global:true）：双击 B 应导航进 B。"""
    print("\n[D2 副屏 · 全局坐标换算]")
    screens = disp.get("screens") or []
    if len(screens) < 2:
        return skip("D2 副屏全局坐标", "只有 1 块屏")
    sec = screens[1]
    w = reset_finder()
    if not w:
        return check("D2 副屏全局坐标", False, "拿不到窗口")
    wid = w["window_id"]
    set_bounds(wid, sec["x"] + 180, sec["y"] + 180, 760, 520)
    time.sleep(0.6)
    b = win_of(wid, "Finder")["bounds"]
    obs = call_observe(wid)
    bt = elem_in(obs, "B")
    if not bt:
        return check("D2 副屏全局坐标", False, "找不到元素 B")
    g = {"x": bt["bounds"]["x"], "y": bt["bounds"]["y"], "global": True}
    t0 = time.time()
    r = call_act(wid, [{"op": "double_click", "at": g}])
    ms = int((time.time() - t0) * 1000)
    time.sleep(0.8)
    t = title_of(wid)
    log = (r.get("log") or [{}])[0]
    coord = log.get("coord") or {}
    ok = t == "B"
    check("D2 副屏全局坐标命中", ok,
          f"标题={t!r} route={log.get('route_used')} {ms}ms",
          {"全局坐标": (g["x"], g["y"]), "换算 rel": coord.get("rel"),
           "窗口原点": coord.get("window_origin")})
    return ok


def find_boundary(disp):
    """找出两块屏之间的相邻边界，返回 (axis, value) 或 (None, None)。"""
    screens = disp.get("screens") or []
    if len(screens) < 2:
        return None, None
    for i in range(len(screens)):
        for j in range(len(screens)):
            if i == j:
                continue
            a, b = screens[i], screens[j]
            # 水平相邻：a 的右边缘 == b 的左边缘，且有纵向重叠
            if a["x"] + a["w"] == b["x"]:
                lo = max(a["y"], b["y"])
                hi = min(a["y"] + a["h"], b["y"] + b["h"])
                if hi - lo > 200:
                    return "v", b["x"]
            # 垂直相邻：a 的下边缘 == b 的上边缘，且有横向重叠
            if a["y"] + a["h"] == b["y"]:
                lo = max(a["x"], b["x"])
                hi = min(a["x"] + a["w"], b["x"] + b["w"])
                if hi - lo > 200:
                    return "h", b["y"]
    return None, None


def case_straddle(mcp, disp):
    """窗口横跨两块屏：两侧的坐标点击都要真的命中。"""
    print("\n[D3 跨屏窗口]")
    axis, val = find_boundary(disp)
    if not axis:
        return skip("D3 跨屏窗口", "两屏不相邻")
    w = reset_finder()
    if not w:
        return check("D3 跨屏窗口", False, "拿不到窗口")
    wid = w["window_id"]
    span = 900
    if axis == "v":
        set_bounds(wid, val - span // 2, 200, span, 520)
    else:
        set_bounds(wid, 300, val - 260, span, 520)
    time.sleep(0.7)
    b = win_of(wid, "Finder")["bounds"]
    obs = call_observe(wid)
    res = {}
    for label in ("A", "B"):
        e = elem_in(obs, label)
        if not e:
            check(f"D3 跨屏 {label}", False, "元素不存在")
            res[label] = False
            continue
        gx = e["bounds"]["x"]
        # 判断这个元素落在哪块屏上（全局坐标比较）
        which = None
        for s in disp.get("screens") or []:
            if s["x"] <= gx < s["x"] + s["w"] and s["y"] <= e["bounds"]["y"] < s["y"] + s["h"]:
                which = s["index"]
                break
        rel = {"x": round(gx - b["x"]), "y": round(e["bounds"]["y"] - b["y"])}
        r = call_act(wid, [{"op": "double_click", "at": rel}])
        time.sleep(0.8)
        t = title_of(wid)
        log = (r.get("log") or [{}])[0]
        ok = t == label
        res[label] = ok
        check(f"D3 跨屏 {label}（落在屏 {which}）", ok,
              f"标题={t!r} route={log.get('route_used')}",
              {"元素全局": (gx, e["bounds"]["y"]), "窗口原点": (b["x"], b["y"]), "rel": rel})
        if ok:
            # 导航后需回到根目录才能继续点另一个
            fw = win_of(wid, "Finder")
            if fw:
                set_bounds(wid, b["x"], b["y"], b["w"], b["h"])
            w = reset_finder()
            if w:
                wid = w["window_id"]
                if axis == "v":
                    set_bounds(wid, val - span // 2, 200, span, 520)
                else:
                    set_bounds(wid, 300, val - 260, span, 520)
                time.sleep(0.6)
                b = win_of(wid, "Finder")["bounds"]
                obs = call_observe(wid)
    return check("D3 跨屏窗口两侧均可点", all(res.values()), str(res))


def case_mixed_dpi(mcp, disp):
    """副屏截图的像素比例是否用了「该屏」的 scale，而不是主屏的。"""
    print("\n[D4 混合 DPI 截图比例]")
    screens = disp.get("screens") or []
    if len(screens) < 2:
        return skip("D4 混合 DPI", "只有 1 块屏")
    sec = screens[1]
    w = reset_finder()
    if not w:
        return check("D4 混合 DPI", False, "拿不到窗口")
    wid = w["window_id"]
    set_bounds(wid, sec["x"] + 120, sec["y"] + 120, 700, 480)
    time.sleep(0.6)
    obs = call_observe(wid)
    img = (obs.get("image") or {})
    isz = img.get("size") or {}
    wsz = img.get("window_size") or {}
    if not isz:
        return check("D4 混合 DPI", False, "observe 未回传 image.size")
    scale = sec["scale"]
    expect_raw = wsz.get("width", 0) * scale
    expect = min(expect_raw, 1280)
    got = isz.get("width", 0)
    ok = abs(got - expect) <= 3 or (expect_raw > 1280 and 1200 <= got <= 1282)
    fx = (img.get("at_from_image_px") or {}).get("factor_x")
    check("D4 副屏图像比例跟该屏 scale", ok,
          f"窗口逻辑宽={wsz.get('width')} 该屏 scale={scale} 期望图宽≈{expect:.0f} 实际={got}",
          {"factor_x": fx, "主屏 scale": screens[0]["scale"]})
    return ok


def case_display_index(mcp, disp):
    """observe 自证 display_index 是否等于窗口实际所在屏。"""
    print("\n[D5 display_index 自证]")
    screens = disp.get("screens") or []
    if len(screens) < 2:
        return skip("D5 display_index", "只有 1 块屏")
    sec = screens[1]
    w = reset_finder()
    if not w:
        return check("D5 display_index", False, "拿不到窗口")
    wid = w["window_id"]
    set_bounds(wid, sec["x"] + 160, sec["y"] + 160, 700, 480)
    time.sleep(0.6)
    b = win_of(wid, "Finder")["bounds"]
    cx, cy = b["x"] + b["w"] / 2, b["y"] + b["h"] / 2
    actual = None
    for s in screens:
        if s["x"] <= cx <= s["x"] + s["w"] and s["y"] <= cy <= s["y"] + s["h"]:
            actual = s["index"]
            break
    obs = call_observe(wid)
    cs = obs.get("coordinate_space") or {}
    ok = cs.get("display_index") == actual
    check("D5 display_index 与实际所在屏一致", ok,
          f"自证={cs.get('display_index')} 实际={actual}",
          {"window_origin": cs.get("window_origin"), "window_size": cs.get("window_size")})
    return ok


def case_textedit_secondary(mcp, disp):
    """副屏上的真实编辑 + 保存：press/paste/save 全链路。"""
    print("\n[D6 副屏 · 编辑并保存]")
    screens = disp.get("screens") or []
    if len(screens) < 2:
        return skip("D6 副屏保存", "只有 1 块屏")
    sec = screens[1]
    path = "/tmp/cua-dual-save.txt"
    with open(path, "w") as f:
        f.write("BASE\n")
    subprocess.run(["open", "-a", "TextEdit", path], capture_output=True)
    time.sleep(2.0)
    ws = [w for w in windows("TextEdit") if w.get("window_title")]
    if not ws:
        return check("D6 副屏保存", False, "TextEdit 没开窗口")
    wid = ws[0]["window_id"]
    set_bounds(wid, sec["x"] + 200, sec["y"] + 160, 700, 500)
    time.sleep(0.8)
    payload = f"DUAL-{int(time.time())}"
    t0 = time.time()
    r = call_act(wid, [
        {"op": "press", "keys": "cmd+a"},
        {"op": "paste", "text": payload},
        {"op": "save", "path": path},
    ], max_ms=60000)
    ms = int((time.time() - t0) * 1000)
    content = open(path).read().strip()
    ok = content == payload and r.get("ok")
    detail = f"{ms}ms switches={r.get('route_switches')} file={content[:24]!r}"
    for e in r.get("log") or []:
        detail += f"\n           {e.get('op')}: route={e.get('route_used') or e.get('strategy_used')} fb={e.get('fallback_used')} deg={e.get('degraded')}"
    check("D6 副屏编辑并落盘", ok, "")
    print(f"         {detail}")
    return ok


def case_negative_origin(mcp, disp):
    """若副屏在主屏左/上：负全局坐标会不会被 CLI 吞掉。"""
    print("\n[D7 负原点全局坐标]")
    if not disp.get("has_negative_origin"):
        return check("D7 负原点", True, "当前布局无负原点，跳过（非失败）")
    screens = disp.get("screens") or []
    neg = [s for s in screens if s["x"] < 0 or s["y"] < 0]
    if not neg:
        return check("D7 负原点", True, "跳过")
    sec = neg[0]
    w = reset_finder()
    if not w:
        return check("D7 负原点", False, "拿不到窗口")
    wid = w["window_id"]
    set_bounds(wid, sec["x"] + 100, sec["y"] + 100, 760, 520)
    time.sleep(0.6)
    obs = call_observe(wid)
    a = elem_in(obs, "A")
    if not a:
        return check("D7 负原点", False, "找不到 A")
    gx, gy = a["bounds"]["x"], a["bounds"]["y"]
    if gx >= 0 and gy >= 0:
        return check("D7 负原点", True, f"元素本身不在负区（{gx},{gy}），跳过")
    r = call_act(wid, [{"op": "double_click", "at": {"x": gx, "y": gy, "global": True}}])
    time.sleep(0.8)
    t = title_of(wid)
    log = (r.get("log") or [{}])[0]
    return check("D7 负全局坐标能命中", t == "A",
                 f"标题={t!r} route={log.get('route_used')} 坐标=({gx},{gy})")


def case_scroll_secondary(mcp, disp):
    print("\n[D8 副屏滚动]")
    screens = disp.get("screens") or []
    if len(screens) < 2:
        return skip("D8 副屏滚动", "只有 1 块屏")
    sec = screens[1]
    w = reset_finder()
    if not w:
        return check("D8 副屏滚动", False, "拿不到窗口")
    wid = w["window_id"]
    set_bounds(wid, sec["x"] + 120, sec["y"] + 120, 700, 480)
    time.sleep(0.6)
    t0 = time.time()
    r = call_act(wid, [{"op": "scroll", "direction": "down", "amount": 2}], max_ms=20000)
    ms = int((time.time() - t0) * 1000)
    log = (r.get("log") or [{}])[0]
    check("D8 副屏窗口级滚动", bool(log.get("ok")),
          f"route={log.get('route_used')} {ms}ms")
    return bool(log.get("ok"))


# ---------------------------------------------------------------- 主流程

CASES = [
    ("D1", case_secondary_relative),
    ("D2", case_secondary_global),
    ("D3", case_straddle),
    ("D4", case_mixed_dpi),
    ("D5", case_display_index),
    ("D6", case_textedit_secondary),
    ("D7", case_negative_origin),
    ("D8", case_scroll_secondary),
]


def main():
    global MCP_CALL
    only = None
    for a in sys.argv[1:]:
        if a.startswith("--only"):
            only = set((a.split("=", 1)[1] if "=" in a else sys.argv[sys.argv.index(a) + 1]).split(","))
        if a == "--list":
            print("D0 几何 / D0b 逐屏截屏 /", " / ".join(c[0] for c in CASES))
            return 0

    os.makedirs(os.path.join(ROOT, "A"), exist_ok=True)
    os.makedirs(os.path.join(ROOT, "B"), exist_ok=True)

    disp = displays()
    print("=" * 66)
    print(f"显示器数: {disp.get('count')}  |  负原点: {disp.get('has_negative_origin')}  |  混合缩放: {disp.get('mixed_scale')}")
    print("=" * 66)

    cnt = case_geometry(disp)
    case_screen_capture(disp)

    if cnt < 2:
        print("\n!! 只有 1 块屏，跨屏用例全部跳过。接上第二块屏后重跑本脚本。")

    mcp = MCP()
    MCP_CALL = mcp.call
    try:
        for tag, fn in CASES:
            if only and tag not in only:
                continue
            try:
                fn(mcp, disp)
            except SystemExit:
                raise
            except Exception as e:
                check(f"{tag} 异常", False, f"{type(e).__name__}: {e}")
    finally:
        mcp.close()
        # 清理测试窗口
        subprocess.run(["open", "-a", "Finder"], capture_output=True)
        time.sleep(0.5)
        for w in windows("Finder"):
            if w.get("window_title") in ("cua-dual", "A", "B"):
                pb("window", "close", "--window-id", str(w["window_id"]))
                time.sleep(0.15)

    skipped = [r for r in RESULTS if r.get("skipped")]
    graded = [r for r in RESULTS if not r.get("skipped")]
    passed = sum(1 for r in graded if r["ok"])
    total = len(graded)
    print("\n" + "=" * 66)
    print(f"汇总: {passed}/{total} PASS" + (f"（另 {len(skipped)} 项跳过）" if skipped else ""))
    for r in RESULTS:
        if not r["ok"]:
            print(f"  FAIL  {r['case']}  {r['detail'][:110]}")
    print("=" * 66)
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(main())
