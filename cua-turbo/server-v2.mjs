#!/Users/hope/.local/bin/node
/**
 * cua-turbo v2 — 窗口级后台 Computer Use MCP
 *
 * 与 v1 的差别（三条结构改动）：
 *  1. 观测：按 window_id 单窗离屏抓图（被其他窗口遮挡也能看见），标注图 + 仅可交互元素，
 *     图片以 MCP image content 内联返回，模型不必再读一次文件。
 *  2. 动作：默认后台投递（--window-id + snapshot + actionFirst），不激活窗口、不动物理鼠标；
 *     仅在返回 unconfirmed 且 AX 状态确无变化时才降级 --foreground，并标记 degraded。
 *  3. 自愈：内置 assert / wait_for / retry 与动作后 AX 校验，一次调用完成「动作→校验」。
 *
 * 明确未实现：desktop_task 的自动 grounding（需要本地视觉模型，属 P2）。不用假实现充数。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
import nodePath from "node:path";
import readline from "node:readline";

const PEEKABOO = "/opt/homebrew/bin/peekaboo";
const SIPS = "/usr/bin/sips";
const VHID_CLICK = "/Users/hope/.gemini/antigravity/scratch/vhid-click/vhid-click";
const VHID_CTL = "/Users/hope/.gemini/antigravity/scratch/vhid-click/vhid-ctl";
const VISION_KIT = "/Users/hope/.gemini/antigravity/scratch/vision-kit/vision-kit";
const OMNIPARSER_PY = "/Users/hope/.gemini/antigravity/scratch/OmniParser/.venv/bin/python";
const OMNIPARSER_SCRIPT = "/Users/hope/.gemini/antigravity/scratch/OmniParser/parse_screen.py";
const OMNIPARSER_DAEMON = "/Users/hope/.gemini/antigravity/scratch/OmniParser/omni_daemon.py";
const OMNIPARSER_URL = "http://127.0.0.1:58912/parse";
const APP_ROUTES_FILE = "/Users/hope/.gemini/config/cua-turbo/app-routes.json";
const DEFAULT_VHID_APPS = ["wpsoffice", "wps office", "wechat", "微信", "capcut", "剪映", "figma", "lark", "feishu", "飞书"];
const BASE = ["--no-remote"];
const MAX_IMG_BYTES = 180 * 1024;
// peekaboo 的 --max-elements 会在「树顺序」上截断，把预算先给菜单栏/侧边栏这些
// 不可交互的壳。所以原始预算必须给足，裁剪留到我们自己按 is_actionable 过滤之后做。
const AX_RAW_BUDGET = 800;
const AX_RETURN_CAP = 40; // 真正回给模型的元素上限（过滤后）
const ACT_FINAL_ELEMS = 12; // act 末尾「轻量快照」带回的元素条数（复用已有 AX 树，不额外取图）

function pb(args, timeoutMs = 25000) {
  const t0 = Date.now();
  const r = spawnSync(PEEKABOO, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const i = out.indexOf("{");
  let data = null;
  if (i >= 0) {
    try {
      data = JSON.parse(out.slice(i));
    } catch {}
  }
  // 第三类结果：动作确实派发了，但系统不给回执（effect=unverifiable / may_have_dispatched）。
  // 既不等于成功也不等于失败 —— 只能由后续客观证据（文件变了 / AX 变了 / 窗口真成 key）来判。
  //
  // 关键纠错（2026-11-25）：peekaboo 的「拒绝」会是 退出码 0 + success:false，
  // 例如 `menu click --app Finder` 会被判 "executable-name fuzzy match, not allowed for
  // mutation"，JSON 里明写 success:false / effect:refused，但进程照样 exit 0。
  // 旧实现只看 r.status===0，于是把这种硬拒绝当成成功：菜单点了、文件夹没建，
  // 返回值还在说 ok:true（实测复现）。所以必须看 JSON 的 success/effect，不能只看退出码。
  const explicitFail = !!data && data.success === false;
  const refused = explicitFail && String(data?.effect || "") === "refused";
  const unverifiable =
    !!data &&
    (String(data.effect || "") === "unverifiable" ||
      String(data?.outcome?.state || "") === "dispatched_unverified");
  const softText =
    /did not return a confirmed outcome|Click dispatched but not verified|Click was dispatched|final target identity validation failed|did not return an accepted outcome|may have pasted|may-have-pasted/i.test(
      out,
    );
  // 实测（2026-11-25）：点「保存」按钮后 sheet 立刻消失，peekaboo 复核元素身份时目标已不在，
  // 于是返回 success:false + "Click was dispatched, but final target identity validation failed"。
  // 动作**确实派发并生效了**（文件写成了），只是事后无法复核 —— 这属于软成功，
  // 不能算硬失败，但也不能直接算成功：交给后续客观证据（文件变化 / AX 差异）判定。
  const dispatchHint = /Click was dispatched|final target identity validation failed/i.test(out);
  const soft = !refused && (softText || unverifiable || dispatchHint);
  // effect=unverifiable 有时与 success:false 同时出现（例如「该点上没有可按的 AX 元素」），
  // 这种是「确实没派发」，必须算失败，不能借 unverifiable 洗成成功。
  const ok = !explicitFail && (r.status === 0 || softText);
  const dispatched = !refused && (dispatchHint || (!explicitFail && (unverifiable || /may_have_dispatched|completion_unknown/.test(out))));
  const refusalMsg = explicitFail
    ? String(data?.error?.message || data?.error?.code || "peekaboo 明确拒绝该操作").slice(0, 220)
    : "";
  return { ok, soft, dispatched, refused, explicitFail, refusalMsg, ms: Date.now() - t0, data, raw: out };
}

function sleepSync(ms) {
  const c = Math.max(0, Math.min(15000, Number(ms) || 0));
  if (c > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, c);
}

/* ---------- 状态收敛原语（v2.7.0）----------
 * 十轮实测的共同形状：界面从不「瞬间」完成，而代码里散着 21 处 sleepSync(300) ——
 * 用「猜多久」代替「等到了」。猜短了状态没到（假失败 + 重试），猜长了白等（一次 act 30s），
 * 猜对了也照样慢。三个毛病，一颗病根。
 *
 * 从此 UI 侧只允许两种等待：
 *   ① until(谓词)      —— 等到某个可观测状态成立（本函数）
 *   ② waitFileChange() —— 等到文件系统真的变了
 * 裸 sleepSync 只留给「给动画留时间」这类确实没有可观测判据的地方，且必须写注释说明为什么。
 * tests/lint-waits.mjs 会扫出所有没有注释的裸 sleep，防止这个约定随改版一起烂掉。
 */
function until(pred, { timeout = 4000, interval = 100, label = "" } = {}) {
  const t0 = Date.now();
  let tries = 0;
  let lastErr = null;
  for (;;) {
    tries++;
    let v = null;
    try {
      v = pred();
    } catch (e) {
      lastErr = String(e?.message || e).slice(0, 160);
    }
    if (v) return { settled: true, value: v, waited_ms: Date.now() - t0, tries };
    const spent = Date.now() - t0;
    if (spent >= timeout) {
      return {
        settled: false,
        timed_out: true,
        label,
        value: null,
        waited_ms: spent,
        tries,
        ...(lastErr ? { error: lastErr } : {}),
      };
    }
    sleepSync(Math.min(interval, Math.max(0, timeout - spent)));
  }
}

/* ---------- 证据分级：ok 不再由各分支手写 ----------
 * 十条实测教训（沙盒预判假成功 / 假归因 / 面板残留 / goto 拼接 / confirm_overwrite 假成功 /
 * 两次修复动作写坏靶场）形状完全一样：返回值说成功，世界没变。
 * 根因是每个分支各自 return ok:true，把「我发出去了」当成「它生效了」。
 *
 * 证据只有两级算数，其余一律不算：
 *   L3 durable  文件系统证据（file_sig / file_changed）—— 字节、mtime、大小
 *   L2 state    AX 状态证据（ax_gone / ax_changed）—— 控件消失、树哈希变化
 *   L1 weak     退出码 / peekaboo 自述 / 软派发 —— 只能证明「我喊了」
 *   L0 dirty    现场还留着模态面板或对话框 —— 事实上没完成
 *
 * 注意 ok 的语义：它表示「动作被派发并被执行器确认」，不表示「生效」。
 * 生效只看 verified。这个分离是刻意的 —— 把所有无证据的点击一刀切成 ok:false，
 * 模型会以为失败并反复重试，反而制造出比假成功更糟的现场。真正要杀的是
 * 「声称成功、证据却说没成」这一类，见下面的 block()。
 */
const EVIDENCE_L3 = new Set(["file_sig", "file_changed"]);
const EVIDENCE_L2 = new Set(["ax_gone", "ax_changed", "ax_changed_after_unconfirmed", "window_opened", "pixel_diff"]);
// 无副作用的 op：不参与降级判断，否则 assert/sleep 会被当成「未验证的动作」。
const NO_SIDE_EFFECT_OPS = new Set(["assert", "sleep", "wait_for", "observe"]);

const DOWNGRADE_HINT =
  "该动作已派发，但没有独立证据证明它生效，因此不能当作成功。下一步请先复核现场（observe / windows），" +
  "不要在前一步未确认的情况下继续叠加操作。要客观判据：改文件的操作给 watch 指向那个文件；" +
  "保存类动作给 save.path；点按钮类动作看返回的 ax_changed 是否为 true。";

function evidenceOf(res) {
  const vb = String(res?.verified_by || "");
  if (EVIDENCE_L3.has(vb)) return { level: 3, kind: "durable", verified: true };
  if (EVIDENCE_L2.has(vb)) return { level: 2, kind: "state", verified: true };
  if (vb === "exit_code_only") return { level: 1, kind: "weak", verified: false };
  if (res?.unverified === true || res?.soft === true) return { level: 1, kind: "weak", verified: false };
  return { level: 0, kind: "none", verified: false };
}

function settle(res, opts = {}) {
  if (!res || typeof res !== "object" || res.ok !== true) return res;
  // 只读 / 预演：本来就没有「生效」这回事，不该被要求证据。
  if (opts.sideEffect === false || res.dry_run || res.readonly) {
    return { ...res, verified: true, evidence: "readonly" };
  }

  const block = (evidence, why) => ({
    ...res,
    ok: false,
    dispatched: res.dispatched ?? true,
    verified: false,
    evidence,
    ok_downgraded: true,
    downgrade_reason: why,
    hint: opts.hint || DOWNGRADE_HINT,
  });

  // ⓐ 现场脏 = 事实上的失败。哪怕文件真写进去了，留着的模态 sheet 会静默吃掉
  // 后续所有按键 —— 对下一步来说这就是失败（它会莫名其妙全部落空）。
  if (res.panel_closed === false || res.leftover_panel_closed === false) {
    return block("L0_dirty_scene", "声称成功，但保存面板 / 覆盖确认框没有收掉，现场还留着模态层");
  }
  if (res.blocking_dialog && (res.blocking_dialog.detected ?? res.blocking_dialog.buttons)) {
    return block("L0_blocked_dialog", "声称成功，但仍有模态对话框挡着，动作没有落到主界面");
  }

  const vb = String(res.verified_by || "");
  // weak_state：AX 哈希变了但结构没变（按压态 / hover / 光标刷新）。
  // 这类变化不是「结果证据」，绝不能升成 L2 —— WPS 的「+ 新建」就是这么骗过旧判据的。
  const weak = res.weak_state === true;
  if (EVIDENCE_L3.has(vb)) return { ...res, verified: true, evidence: "L3_durable" };
  if (!weak && (EVIDENCE_L2.has(vb) || res.ax_changed === true)) {
    return { ...res, verified: true, evidence: "L2_state", ...(vb ? {} : { verified_by: "ax_changed" }) };
  }
  if (weak) {
    return {
      ...res,
      verified: false,
      evidence: "L2_weak_visual",
      hint:
        res.hint ||
        "这一步只看到视觉层面的变化（按压态/hover/光标），没有任何结构性结果。先 observe 确认效果，别当成成功继续往下走。",
    };
  }
  if (vb === "exit_code_only" || res.unverified === true) {
    return block("L1_weak", "只有退出码 / 派发回执，没有任何独立证据");
  }
  if (res.soft === true && !vb) {
    return block("L1_soft_only", "执行器只确认了派发，既没有回执也没有观测到状态变化");
  }

  // 派发确认、但没有独立证据：不动 ok（避免把正常点击判死），只明确要求复核。
  return {
    ...res,
    verified: false,
    evidence: vb ? `L1_${vb}` : "L1_dispatched",
    ...(res.ax_changed === false
      ? {
          observed_change: false,
          verify_hint:
            "派发已确认，但 AX 树前后一致。若这一步本来就只改视觉（排序箭头、hover、光标），属正常；" +
            "否则很可能没生效 —— 先 observe 复核，或改用坐标点击。",
        }
      : {}),
    ...(res.ax_changed === true ? { observed_change: true } : {}),
  };
}

/* 批次级聚合：一次 act 里可能有 5 条 op，证据强弱各不相同。
 * 顶层只看 ok 会把「其中一条用 file_sig 验过」和「一条都没验过」混成同一个答案。
 * 这里按 log 里最强的一条定 verified，并把没证据的那几步点名 —— 模型才知道
 * 到底哪一步要靠它自己去复核。 */
function settleBatch(res, ctx = {}) {
  if (!res || typeof res !== "object") return res;
  const log = Array.isArray(res.log) ? res.log : [];
  // 失败也要给下一步指示。以前失败只回一句 reason，模型只能原地重试或瞎猜；
  // 而失败之后最重要的一条信息是「先看现场，别叠加动作」。
  if (res.ok !== true) {
    return {
      ...res,
      verified: false,
      evidence: res.evidence || "L0_none",
      ...(res.hint
        ? {}
        : {
            hint: "这一步没有成功执行（看 reason 或 log 最后一条）。先 observe 确认现场，再决定重试还是换手段；不要在未确认的状态上继续叠加动作。",
          }),
    };
  }
  const vbOf = (x) => String(x?.verified_by || "");
  const hasL3 = log.some((x) => EVIDENCE_L3.has(vbOf(x))) || ctx.fileChanged === true;
  // weak_state 的日志条目（按压态/flash）不算 L2 证据，也不算「世界动了」。
  const hasL2 = log.some((x) => EVIDENCE_L2.has(vbOf(x)) && x.weak_state !== true);
  const softSteps = log.filter((x) => x.soft === true && !vbOf(x)).map((x) => x.i);
  const weakSteps = log.filter((x) => vbOf(x) === "exit_code_only" || x.unverified === true).map((x) => x.i);
  const dirtySteps = log.filter((x) => x.panel_closed === false || x.leftover_panel_closed === false).map((x) => x.i);
  const mutatedSteps = log.filter((x) => MUTATING_OPS.has(x.op) && !x.dry_run && x.ok !== false);
  const changedSteps = log.filter((x) => x.ax_changed === true && x.weak_state !== true);

  const verified = hasL3 || hasL2;
  const evidence = hasL3 ? "L3_durable" : hasL2 ? "L2_state" : res.ok ? "L1_dispatched" : "L0_none";

  // 世界没动：整批含变更动作、AX 一条都没变、也没有任何被监听文件变化。
  // 这是最通用的「我说成功了但世界是原样」检测 —— 前面十几轮的表象各不相同，
  // 底层几乎都能被这一条覆盖。注意不降级 ok（可能本来就是只改视觉的动作），
  // 但必须把结论摆到模型面前，并禁止它在这一步之上继续叠加。
  const noObservedChange =
    res.ok === true &&
    mutatedSteps.length > 0 &&
    changedSteps.length === 0 &&
    ctx.fileChanged !== true &&
    !ctx.dryRun;

  const out = { ...res, verified, evidence };
  if (softSteps.length) out.soft_steps = softSteps;
  if (weakSteps.length) out.unverified_steps = weakSteps;
  if (dirtySteps.length) out.dirty_steps = dirtySteps;
  if (!verified && (softSteps.length || weakSteps.length || dirtySteps.length)) {
    out.verify_hint = DOWNGRADE_HINT;
    if (!out.hint) out.hint = DOWNGRADE_HINT;
  }
  if (noObservedChange) {
    out.batch_effect = "no_observed_change";
    out.verify_hint =
      "本批动作全部返回成功，但 AX 树一条都没变、被监听的文件也一个字节没动 —— 极可能整体没生效。" +
      "不要在上面继续叠加操作：先 observe 看现场，或用 windows 确认窗口还在。" +
      "若这些动作本来就只改视觉（选中高亮、排序箭头、光标位置），可以忽略本提示。";
    if (!out.hint) out.hint = out.verify_hint;
  }
  return out;
}

/* ---------- 焦点探针 ----------
 * 目的：不再靠「路线名字听起来像后台」来判断有没有抢焦点，而是每步动作前后各测一次
 * 系统最前台应用，拿客观事实说话。实测教训：set_value 的 mark_dirty 分支里
 * 有一句 focusWindow()，它把目标应用顶到前台，但结果里 degraded 仍是 false ——
 * 也就是说「后台不抢焦点」这条承诺被悄悄破了，返回值却还在说没问题。
 */
function _lsappinfo(args) {
  try {
    return spawnSync("/usr/bin/lsappinfo", args, { encoding: "utf8", timeout: 2500 }).stdout || "";
  } catch {
    return "";
  }
}
function _asnOf(text) {
  const m = /0x[0-9a-f]+-0x[0-9a-f]+/i.exec(text || "");
  return m ? m[0].toLowerCase() : null;
}
function frontNow() {
  const asn = _asnOf(_lsappinfo(["front"]));
  if (!asn) return null;
  const m = /^\s*"([^"]+)"/.exec(_lsappinfo(["info", "-only", "name", `ASN:${asn}`]));
  return { asn, name: m ? m[1] : null };
}
// 目标应用是否就是当前前台应用。菜单栏是「前台应用」的资源，后台应用的菜单栏
// 根本没被渲染，peekaboo 派发出去的点击不会产生任何效果（实测 Finder / TextEdit
// 都是 success:true 但什么都没发生）。所以后台菜单路线只在它已经在前台时才有意义。
function isFrontmost(win) {
  const f = frontNow();
  if (!f) return false;
  const mine = appAsnOf(String(win.app || ""));
  return !!mine && mine === f.asn;
}
function appAsnOf(appName) {
  const bid = bundleIdOf(appName);
  if (!bid) return null;
  return _asnOf(_lsappinfo(["find", `bundleID=${bid}`]));
}

/* ---------- 窗口解析 ---------- */
const winCache = new Map();

function listWindows(app) {
  const r = pb(["window", "list", "--app", app, "--json", ...BASE]);
  const wins = r.data?.data?.windows || [];
  return wins;
}

// peekaboo 的 window list 会混进「应用级占位条目」：有 CG 窗口号，但匹配不到 AX 窗口。
// 实测特征：没有 subrole、observation_capability=pixels_only、
// observation_capability_reason=no_matching_accessibility_window、标题为空、不在屏上。
// 拿这种 id 去 observe/act，只会得到 "AX tree incomplete ... does not provide a
// reusable snapshot" —— 模型无法据此判断下一步，只会白白卡住一轮。必须单独识别。
function isRealAxWindow(w) {
  if (w?.subrole) return true;
  const why = String(w?.observation_capability_reason || "");
  if (why === "no_matching_accessibility_window") return false;
  return String(w?.observation_capability || "").startsWith("combined");
}

// 把「这个 id 根本不是窗口」变成可执行的结论，而不是把 peekaboo 的原文丢给模型。
function notARealWindowError(appName, windowId) {
  const all = listWindows(String(appName || ""));
  const realOnes = all.filter(isRealAxWindow);
  const describe = (xs) =>
    xs.map((x) => `${x.window_id}「${(x.window_title || "无标题").slice(0, 24)}」`).join("、");
  return {
    error_kind: "not_a_real_window",
    window_id: windowId,
    error: `${windowId} 不是该应用的真实交互窗口：peekaboo 匹配不到它的 AX 窗口，属应用级占位条目（通常标题为空、不在屏上）。`,
    hint: realOnes.length
      ? `该应用现存可交互窗口 ${realOnes.length} 个：${describe(realOnes)}。请改用其中之一；若仍不对，重新调用 windows 取最新 id。`
      : "该应用当前没有任何可交互窗口：文档可能已关闭、被最小化、或位于其他 Space。先让应用打开一个文档窗口（例如 open -a TextEdit <路径>）再重试。",
    ...(realOnes.length ? { suggested_window_ids: realOnes.map((x) => x.window_id) } : {}),
  };
}

const winInfoCache = new Map();

/* ---------- 取 PID（菜单变更必须用 --pid） ----------
 * 实测：`peekaboo menu click --app Finder` 会被拒绝 ——
 *   "Application target 'Finder' is only an executable-name or fuzzy match,
 *    which is not allowed for mutation. Candidate PIDs: 657."
 * 而这次拒绝是 退出码 0 + success:false，旧 pb 会把它当成功，于是出现
 * 「菜单点了、文件夹没建、返回 ok:true」的假成功。菜单一律走 --pid。
 * window list 不返回 pid，app list 的名字又可能与应用显示名不一致（ Finder vs 访达），
 * 所以从 see 的 focused_element.processIdentifier 取，并缓存。
 */
const pidCache = new Map();
// 应用级 pid：菜单/面板按键只要「这个应用的 pid」，和窗口是否在前台无关。
// 实测坑（2026-11-25 第二轮）：windowPid 原来只能从 see 的 focused_element 拿，
// 而目标窗口不在前台时 focused_element 是 null —— 于是 save 走到 panel 直接
// 报「拿不到 PID，面板按键无法派发」，整条保存链在最后一步崩掉。
// 应用 pid 有两条不依赖焦点的来源：
//   ① peekaboo window list 的 data.target_application_info.pid（之前误以为没有）
//   ② lsappinfo info -only pid -app <bundleid>（不受本地化应用名影响）
const appPidCache = new Map();
function appPid(appName) {
  if (!appName) return null;
  if (appPidCache.has(appName)) return appPidCache.get(appName);
  let pid = null;
  const bid = bundleIdOf(appName);
  for (const q of [bid, appName].filter(Boolean)) {
    const out = _lsappinfo(["info", "-only", "pid", "-app", q]);
    const m = /pid=(\d+)/.exec(out);
    if (m) {
      pid = Number(m[1]);
      break;
    }
  }
  if (!pid) {
    const low = String(appName).toLowerCase();
    const hit =
      appTable().find((a) => (a.name || "").toLowerCase() === low || String(a.bundle_id || "").toLowerCase() === low) ||
      appTable().find((a) => String(a.bundle_id || "").toLowerCase().endsWith(`.${low}`));
    if (hit?.pid) pid = Number(hit.pid);
  }
  if (pid) appPidCache.set(appName, pid);
  return pid;
}

function windowPid(win) {
  const id = Number(win?.window_id);
  if (pidCache.has(id)) return pidCache.get(id);
  const cached = windowInfo(id);
  if (cached?.pid) {
    pidCache.set(id, cached.pid);
    return cached.pid;
  }
  // 不依赖窗口焦点：先按应用名取 pid（几十毫秒，权限也最宽松）。
  // 目标窗口在别的 Space / 被遮挡时，下面那条 see 路线会拿不到 focused_element。
  const byApp = appPid(win?.app || appNameOfWindow(id));
  if (byApp) {
    pidCache.set(id, byApp);
    winInfoCache.set(id, { ...(cached || {}), window_id: id, pid: byApp, ts: Date.now() });
    return byApp;
  }
  // windowInfo 为了省时间用了 --max-elements 1，而该参数会让 peekaboo 直接不返回
  // focused_element（实测），pid 就取不到。这里补一次完整 see（~120ms）。
  const r = pb(["see", "--window-id", String(id), "--json", "--tree", "--no-screenshot", ...BASE], 15000);
  const pid = Number(r.data?.data?.focused_element?.processIdentifier) || null;
  if (pid) {
    pidCache.set(id, pid);
    winInfoCache.set(id, { ...(cached || {}), window_id: id, pid, ts: Date.now() });
  }
  return pid;
}

function appNameOfWindow(id) {
  const c = winInfoCache.get(Number(id));
  return c?.app || null;
}

// 按 window_id 反查所属应用与窗口框。用于保存（需要 app 名）与全局坐标换算。
function windowInfo(window_id) {
  const id = Number(window_id);
  const c = winInfoCache.get(id);
  if (c && Date.now() - c.ts < 12000) return c;
  const r = pb(
    ["see", "--window-id", String(id), "--json", "--tree", "--no-screenshot", "--max-elements", "1", ...BASE],
    15000,
  );
  const d = r.data?.data || {};
  const app = d.application_name || "";
  let bounds = null;
  if (app) {
    const hit = listWindows(app).find((w) => Number(w.window_id) === id);
    if (hit) bounds = hit.bounds;
  }
  const rec = {
    window_id: id,
    app,
    title: d.window_title || "",
    bounds,
    pid: Number(d.focused_element?.processIdentifier) || null,
    ts: Date.now(),
  };
  winInfoCache.set(id, rec);
  return rec;
}

function resolveWindow({ app, window_id }) {
  if (window_id) {
    const info = windowInfo(window_id);
    if (!info.app && !app) {
      // 窗口关掉/重建后 ID 会失效。明确告知，让模型去重新 windows 而不是拿原始报错瞎猜。
      throw new Error(
        `窗口 ${window_id} 已不存在或不可访问（可能是窗口被关闭、或应用已退出）。请先用 windows 重新获取 window_id。`,
      );
    }
    return { ...info, app: app || info.app };
  }
  if (!app) throw new Error("必须提供 app 或 window_id");
  const c = winCache.get(app);
  if (c && Date.now() - c.ts < 12000) return c;
  const wins = listWindows(app);
  const w =
    wins.find((x) => x.is_on_screen && x.layer === 0) ||
    wins.find((x) => x.is_on_screen) ||
    wins[0];
  if (!w) throw new Error(`未找到 ${app} 的窗口（可能已最小化，需先 restore）`);
  const rec = {
    window_id: w.window_id,
    app,
    bounds: w.bounds,
    title: w.window_title,
    ts: Date.now(),
  };
  winCache.set(app, rec);
  return rec;
}

/* ---------- 观测 ---------- */
// 读图片真实像素尺寸（不依赖内存解码）：模型看到的是压缩后的图，
// 若它按「看图估像素」给坐标，必须知道图与逻辑点的比例，否则 Retina 下会差一倍。
function imageSize(path) {
  try {
    const fd = fs.openSync(path, "r");
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, 4096, 0);
    fs.closeSync(fd);
    const b = head.subarray(0, n);
    if (b[0] === 0x89 && b[1] === 0x50) {
      return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < n) {
        if (b[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = b[i + 1];
        const len = b.readUInt16BE(i + 2);
        // SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 段里带尺寸
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch {}
  return null;
}

function compressImage(path) {
  try {
    if (fs.statSync(path).size <= MAX_IMG_BYTES) return path;
    const out = path.replace(/\.jpg$/, "-sm.jpg");
    spawnSync(SIPS, ["-Z", "1280", "-s", "format", "jpeg", "-s", "formatOptions", "68", path, "--out", out], {
      timeout: 10000,
    });
    return fs.existsSync(out) ? out : path;
  } catch {
    return path;
  }
}

// 一次 AX 树读取，同时产出「可比较的签名」和「可复用的快照」。
//
// 两个历史 bug 合在这里修掉：
// 1) 原来不带 --json，于是拿不到 snapshot_id / window_title（data 为 null），
//    ax_nodes 有了、快照却永远是 null，模型没法复用；
// 2) freshSnapshot 原来带 --json 却想从 stdout 里正则抓 `elem_N [role] ...` 文本行 ——
//    --json 输出是纯 JSON，树文本根本不存在，lines 恒为空，
//    于是 relocateElement 的候选集永远是空、只能报 vanished。
// 现在统一走 --json，把 ui_elements 重新序列化成规范行（带引号的标签），
// 下游 parseElemLine / linesHave / detectDialog 只认这一种格式。
function axTree(win, maxElements = AX_RAW_BUDGET) {
  const r = pb(
    ["see", "--window-id", String(win.window_id), "--json", "--tree", "--no-screenshot", "--max-elements", String(maxElements), ...BASE],
    15000,
  );
  const d = r.data?.data || null;
  const els = Array.isArray(d?.ui_elements) ? d.ui_elements : [];
  const lines = els.map((e) => {
    const label = String(e.label ?? e.title ?? e.value ?? "").replace(/"/g, "'");
    return `elem_${String(e.id).replace(/^elem_/, "")} [${e.role}] "${label}"`;
  });
  // 指纹不能只用 role+label：**选中态不在里面**。
  // 实测点选一个文件（最常用的一步）时，role 和 label 全都没变、选中的行换了 ——
  // 哈希不变 → 被判「界面没反应」→ 点击降级成 L1_weak（ok:false）。
  // 于是模型连"选个文件"都做不成，还会以为工具坏了。
  // 这里把 is_selected / value 一起纳入指纹；lines 保持原样，不污染给模型的文本解析。
  const fingerprint = els.map((e) => {
    const label = String(e.label ?? e.title ?? "").replace(/"/g, "'");
    // 只加 is_selected：value 在时钟/进度条/播放位置上会自己跳，纳入指纹会让
    // 「界面稳定」永远等不到（ax_stable 类条件会被拖死）。
    return `${e.role}\u0001${label}\u0001${e.is_selected === true ? 1 : 0}`;
  });
  const hash = crypto.createHash("sha1").update(fingerprint.join("|")).digest("hex").slice(0, 10);
  return {
    hash,
    count: lines.length,
    lines,
    els,
    // snapshot_id 为 null 说明这个 id 拿不到可复用的 AX 快照（应用级占位条目/窗口已失效）。
    // 占位条目照样会吐出整条菜单栏的元素，所以「树为空」不是可靠判据，这个才是。
    snapshot_id: d?.snapshot_id || null,
    title: d?.window_title ?? null,
  };
}

function axSignature(win) {
  return axTree(win);
}

/* ---------- 应用 AX 画像 ----------
 * 同一个动作，在不同应用里的可信度完全不同：
 *   · AppKit（TextEdit/Finder）：AX 完整且能执行，元素点击可靠；
 *   · Qt（WPS 系）：控件会「登记」给 AX，但 AXPress 常常回成功、界面纹丝不动；
 *   · 自绘/Electron（微信、部分国产客户端）：AX 稀疏，只能靠坐标 + 像素判断。
 * 以前工具默认「所有应用都像 TextEdit」，模型拿到 ok:true 一路往下冲，全链崩在同一个假设上。
 * 这里在首次接触某个应用时采一次样，把「这个应用的 AX 能不能信」变成显式结论，
 * 让模型在动手之前就知道该走元素还是走坐标。
 *
 * 判据刻意保守：只把「真的读不出东西」判成 sparse，宁可漏报也不误杀正常应用
 * —— 误判成 sparse 会让模型放弃可靠的元素路线，代价比漏报更大。
 */
const PROFILE_TTL_MS = 10 * 60 * 1000;
const profileCache = new Map();
function axProfile(win, sig = null) {
  const key = String(win.app || win.window_id || "");
  const hit = profileCache.get(key);
  if (hit && Date.now() - hit.at < PROFILE_TTL_MS) return hit.p;
  let p;
  try {
    const t = sig || axTree(win, 240);
    const els = t.els || [];
    const nodes = els.length;
    const labeled = els.filter((e) => String(e.label ?? e.title ?? "").trim()).length;
    const actionable = els.filter((e) => e.is_actionable === true).length;
    const menuOnly = nodes > 0 && !els.some((e) => !/^menu/i.test(String(e.role || ""))) && labeled > 0;
    const sparse = nodes === 0 || labeled < 4 || menuOnly || (nodes < 30 && actionable <= 2);
    p = {
      ax: sparse ? "sparse" : "rich",
      ax_nodes: nodes,
      ax_labeled: labeled,
      ax_actionable: actionable,
      ...(t.snapshot_id ? {} : { snapshot_unavailable: true }),
      ...(sparse
        ? {
            ax_unreliable: true,
            note:
              "该应用 AX 很稀疏或只挂了菜单栏（Qt / 自绘 / Electron 常见）：元素点击与 AXPress 可能回 ok 但界面不动。" +
              "优先用 observe 的 bounds 走坐标点击（at），并用「窗口标题/文本/文件真的变了」复核，别只看 ok。",
          }
        : {}),
    };
  } catch (e) {
    p = { ax: "unknown", error: String(e?.message || e).slice(0, 120) };
  }
  profileCache.set(key, { at: Date.now(), p });
  return p;
}

// 典型的模态按钮词表。出现两个以上、或命中强特征，即判定被模态面板挡住。
const DIALOG_BTN_RE =
  /^(好|好的|确定|取消|是|否|允许|不允许|继续|放弃|关闭|仍要保存|不保存|保存|存储|不要再问|稍后|现在|删除|移除|替换|覆盖|清空|清倒|抹掉|OK|Cancel|Allow|Deny|Continue|Don'?t Save|Do Not Save|Save|Close|Delete|Remove|Replace|Overwrite|Later|Now)$/i;
const DIALOG_STRONG_RE = /仍要保存|不保存|Don'?t Save|Do Not Save|不要再问|未保存|unsaved/i;

function detectDialog(sig) {
  const btns = [];
  for (const l of sig?.lines || []) {
    const m = l.match(/^elem_\d+\s+\[button[^\]]*\]\s*(?:"([^"]*)"|([^\s"].*))?$/);
    if (!m) continue;
    const label = String(m[1] ?? m[2] ?? "").trim();
    if (label && label !== "组" && label !== "group") btns.push(label);
  }
  const hits = btns.filter((x) => DIALOG_BTN_RE.test(x));
  const strong = btns.some((x) => DIALOG_STRONG_RE.test(x));
  if (!(hits.length >= 2 || strong)) return null;
  return { detected: true, buttons: btns.slice(0, 8), typical_buttons: hits.slice(0, 6) };
}

// 每轮观测都会落临时图（含 peekaboo 自己的 *_annotated.png），不清会堆到几百个。
// 30 分钟前的一律回收：这些只是给模型看的中间产物，没有留存价值。
function pruneTemp(keepMs = 30 * 60 * 1000) {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync("/tmp")) {
      if (!f.startsWith("cua-obs-") && !f.startsWith("cua-ps-")) continue;
      const p = `/tmp/${f}`;
      try {
        if (now - fs.statSync(p).mtimeMs > keepMs) fs.unlinkSync(p);
      } catch {}
    }
  } catch {}
}

function observe(opts = {}) {
  pruneTemp();  const win = resolveWindow({ app: opts.app, window_id: opts.window_id });
  const out = `/tmp/cua-obs-${Date.now()}.jpg`;
  const args = [
    "see",
    "--window-id",
    String(win.window_id),
    "--json",
    "--format",
    "jpg",
    // 注意：peekaboo 的 --max-elements 是「按树顺序截断」，先来先占，
    // 它数的是所有节点（含菜单栏、侧边栏这些不可交互的壳）。
    // 一旦按 40 取，Finder/Chrome/Electron 这类深树会在壳上把预算吃光，
    // is_actionable 的元素一个都进不来 —— 收进来的就是空数组。
    // 所以这里给 peekaboo 一个远大于实际需要的预算，真正的裁剪由我们
    // 过滤出 actionable 之后再切 opts.max_elements 来做。
    "--max-elements",
    String(AX_RAW_BUDGET),
    "-o",
    out,
    ...BASE,
  ];
  if (opts.annotate !== false) args.push("--annotate");
  if (opts.ocr !== false) args.push("--ocr");
  if (opts.roi) {
    let roi = String(opts.roi);
    if (opts.roi_global) {
      // roi 也吃全局坐标：前两个数换算成窗口相对，宽高不变
      const parts = roi.split(",").map((x) => Number(x.trim()));
      const p = toRelPoint(win, { x: parts[0], y: parts[1], global: true }, "roi");
      if (p.ok) roi = [p.rel.x, p.rel.y, ...parts.slice(2)].join(",");
      else return { error: p.error, hint: p.hint, error_kind: p.error_kind, window_id: win.window_id };
    }
    args.push(`--roi=${roi}`);
  }

  const r = pb(args);
  if (!r.ok || !r.data?.success) {
    const rawMsg = r.data?.error?.message || r.raw.slice(0, 300);
    // 失败先判一件事：目标是不是压根不是窗口。占位条目在这里只会回
    // "AX tree incomplete ... 无 reusable snapshot"，那句话没有任何可操作性。
    const allW = listWindows(String(opts.app || win.app || ""));
    const meta = allW.find((x) => Number(x.window_id) === Number(win.window_id));
    if (meta && !isRealAxWindow(meta)) {
      return notARealWindowError(opts.app || win.app, win.window_id);
    }
    return {
      error: rawMsg,
      error_kind: "observe_failed",
      window_id: win.window_id,
    };
  }
  const d = r.data.data;
  const dlg = detectDialog({
    lines: (d.ui_elements || []).map(
      (e) =>
        `elem_${String(e.id).replace(/^elem_/, "")} [${e.role}] "${String(e.label || e.title || e.value || "")}"`,
    ),
  });
  const cc = d.coordinate_context || null;
  const lb = cc?.logical_bounds;
  // coordinate_context.logical_bounds 是 peekaboo 自己换算 --at 时用的那一份，
  // 比 window list 的 bounds 更权威（个别应用/显示器上两者会差边框）。有就优先用它。
  // 但带 --roi 时它描述的是「裁剪区域」而不是整个窗口，拿它当坐标基准会整体偏移，
  // 所以只在没有裁剪时采用。
  const cropped = !!opts.roi;
  const coordBounds =
    !cropped && Array.isArray(lb) && lb.length === 2
      ? { x: lb[0][0], y: lb[0][1], width: lb[1][0], height: lb[1][1] }
      : null;
  winInfoCache.set(Number(win.window_id), {
    window_id: Number(win.window_id),
    pid: Number(d.focused_element?.processIdentifier) || null,
    app: d.application_name || win.app || "",
    title: d.window_title || win.title || "",
    bounds: win.bounds,
    coord_bounds: coordBounds,
    display_index: cc?.display?.index ?? null,
    ts: Date.now(),
  });
  const all = d.ui_elements || [];
  const toItem = (e) => ({
    id: e.id,
    role: e.role,
    label: String(e.label || e.title || e.value || "").slice(0, 48),
    bounds: e.bounds,
    ...(e.is_actionable ? {} : { interactive: false }),
  });
  const usableLabel = (e) => e.label && e.label !== "组" && e.label !== "group";
  const actionableAll = all.filter((e) => e.is_actionable).map(toItem).filter(usableLabel);
  // 兜底：一个 actionable 都没有时，绝不回空数组谎称「无可操作元素」。
  // 图标视图 / canvas / 自绘界面里，文件条目常被标成 role=image 但不可交互，
  // 这些带 label 的节点对模型仍有价值（能看图、能按坐标点），照实给出并标 interactive:false。
  const labeledAll = all.map(toItem).filter(usableLabel);
  const src = actionableAll.length ? actionableAll : labeledAll;
  const cap = Number(opts.max_elements) > 0 ? Number(opts.max_elements) : AX_RETURN_CAP;
  const elements = src.slice(0, cap);
  const img = compressImage(out);
  // 坐标空间自证要用「整个窗口」的原点，不能用裁剪区域的原点
  const ob = win.bounds || coordBounds || null;
  const isz = imageSize(img);
  return {
    window_id: win.window_id,
    title: d.window_title || win.title || "",
    snapshot_id: d.snapshot_id || null,
    elements,
    // 截断必须说实话：以前只看 max_depth_reached，而 --max-elements 砍掉元素
    // 不设这个标志，结果「被截空」也报 truncated:false。
    truncated: !!(d.truncation?.max_depth_reached || src.length > elements.length),
    elements_total: all.length,
    actionable_total: actionableAll.length,
    ...(actionableAll.length
      ? {}
      : { elements_fallback: "窗口里没有标记为可交互的节点，以下是带 label 的节点（interactive:false），只能用坐标点击" }),
    ...(src.length > elements.length ? { elements_truncated: true, hint_elements: `窗口内带 label 节点共 ${src.length} 个，只回前 ${elements.length} 个；需要更全可用 max_elements 调大` } : {}),
    // 看图估坐标时的换算依据：at = 图内像素 × (窗口逻辑宽/图宽)
    ...(isz && ob
      ? {
          image: {
            // 客户端可能把 image content 落盘成文件、只把文件链接给模型（Antigravity 实测会
            // 生成 brain/<conv>/.system_generated/steps/N/media_0.jpg）。文本里保留我们自己的
            // 路径，模型/调用方仍能定位这张图。
            path: out,
            size: { width: isz.w, height: isz.h },
            window_size: { width: ob.width, height: ob.height },
            at_from_image_px: {
              factor_x: Number((ob.width / isz.w).toFixed(4)),
              factor_y: Number((ob.height / isz.h).toFixed(4)),
              formula: "at.x = image_x * factor_x, at.y = image_y * factor_y（若用 roi 裁剪，还需加上 roi 左上角偏移）",
            },
          },
        }
      : {}),
    ...(cropped
      ? {
          roi_applied: {
            roi: String(opts.roi),
            space: opts.roi_global ? "global(已换算)" : "window_relative",
            note: "截图是裁剪区域。--at 仍是相对整个窗口；裁剪快照不要拿去驱动坐标点击（会整体偏移）。",
          },
        }
      : {}),
    // 坐标空间自证：模型据此知道自己手上是哪种坐标，副屏负原点时尤其重要
    coordinate_space: {
      at_expects: "window_relative",
      origin: "top_left",
      window_origin: ob ? { x: ob.x, y: ob.y } : null,
      window_size: ob ? { width: ob.width, height: ob.height } : null,
      display_index: cc?.display?.index ?? null,
      ...(ob && (ob.x < 0 || ob.y < 0)
        ? {
            note: "该窗口原点为负（副屏在主屏左侧/上方）。截图里的像素坐标可直接当相对坐标用；只有自己算的全局坐标才需要 global:true。",
          }
        : {}),
    },
    ...(dlg ? { blocking_dialog: dlg, dialog_hint: "该窗口有模态面板，键鼠先落到它身上。要操作主界面必须先处理它。" } : {}),
    ...(opts.omniparser === true && fs.existsSync(out)
      ? (() => {
          const fx = isz && ob ? ob.width / isz.w : 1;
          const fy = isz && ob ? ob.height / isz.h : 1;
          const vp = runOmniParser(out, fx, fy, opts.max_vision_elements || 40);
          return vp.ok
            ? {
                vision_elements: vp.elements,
                vision_meta: { device: vp.device, count: vp.count, elapsed_ms: vp.elapsed_ms },
              }
            : { vision_error: vp.error };
        })()
      : {}),
    ...(opts.fast_ocr === true && fs.existsSync(out)
      ? (() => {
          const fx = isz && ob ? ob.width / isz.w : 1;
          const fy = isz && ob ? ob.height / isz.h : 1;
          const ocrRes = runVisionOcr(out, fx, fy, opts.max_ocr_elements || 80);
          return ocrRes.ok
            ? {
                ocr_elements: ocrRes.elements,
                ocr_meta: { count: ocrRes.count, elapsed_ms: ocrRes.elapsed_ms },
              }
            : { ocr_error: ocrRes.error };
        })()
      : {}),
    elapsed_ms: r.ms,
    image_path: img,
  };
}

function runVisionOcr(imgPath, fx = 1, fy = 1, maxItems = 80) {
  if (!fs.existsSync(VISION_KIT)) return { ok: false, error: "vision-kit 未安装" };
  const r = spawnSync(VISION_KIT, ["ocr", imgPath, String(maxItems)], {
    encoding: "utf8",
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const raw = String(r.stdout || "");
  const idx = raw.indexOf("{");
  if (r.status !== 0 || idx < 0) return { ok: false, error: (r.stderr || raw || "vision_ocr_failed").slice(0, 200) };
  try {
    const parsed = JSON.parse(raw.slice(idx));
    if (!parsed.ok) return { ok: false, error: parsed.error || "vision_ocr_error" };
    const elements = (parsed.elements || []).map((el) => {
      const [cx, cy] = el.center_px || [0, 0];
      return {
        text: el.text,
        at: { x: Math.round(cx * fx), y: Math.round(cy * fy) },
        confidence: el.confidence,
      };
    });
    return { ok: true, width: parsed.width, height: parsed.height, count: elements.length, elapsed_ms: parsed.elapsed_ms, elements };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function captureWindowShot(win, tag) {
  const p = `/tmp/cua-ps-${tag}-${Date.now()}.jpg`;
  const r = spawnSync("/usr/sbin/screencapture", ["-x", "-o", "-l", String(win.window_id), "-t", "jpg", p], {
    encoding: "utf8",
    timeout: 4000,
  });
  return r.status === 0 && fs.existsSync(p) ? p : null;
}

function runPixelDiff(p1, p2) {
  if (!p1 || !p2 || !fs.existsSync(VISION_KIT)) return null;
  const r = spawnSync(VISION_KIT, ["diff", p1, p2], { encoding: "utf8", timeout: 4000 });
  try {
    fs.unlinkSync(p1);
    fs.unlinkSync(p2);
  } catch {}
  const raw = String(r.stdout || "");
  const idx = raw.indexOf("{");
  if (r.status !== 0 || idx < 0) return null;
  try {
    const parsed = JSON.parse(raw.slice(idx));
    return parsed.ok ? parsed : null;
  } catch {
    return null;
  }
}

function shouldPreferVhid(appName) {
  const name = String(appName || "").toLowerCase();
  if (!name) return false;
  let list = DEFAULT_VHID_APPS;
  try {
    if (fs.existsSync(APP_ROUTES_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(APP_ROUTES_FILE, "utf8"));
      if (Array.isArray(cfg?.vhid_apps)) list = cfg.vhid_apps.map((s) => String(s).toLowerCase());
    }
  } catch {}
  return list.some((k) => name.includes(k));
}

function runOmniParser(imgPath, fx = 1, fy = 1, maxItems = 40) {
  if (!fs.existsSync(OMNIPARSER_PY) || !fs.existsSync(OMNIPARSER_SCRIPT)) {
    return { ok: false, error: "OmniParser 未安装或路径不存在" };
  }
  const formatResult = (parsed, via) => {
    const elements = (parsed.elements || []).map((el) => {
      const [x1, y1, x2, y2] = el.bbox_px || [0, 0, 0, 0];
      const [cx, cy] = el.center_px || [0, 0];
      return {
        id: el.id,
        at: { x: Math.round(cx * fx), y: Math.round(cy * fy) },
        bounds_rel: {
          x: Math.round(x1 * fx),
          y: Math.round(y1 * fy),
          width: Math.round((x2 - x1) * fx),
          height: Math.round((y2 - y1) * fy),
        },
        confidence: el.confidence,
      };
    });
    return { ok: true, via, device: parsed.device, count: elements.length, elapsed_ms: parsed.elapsed_ms, elements };
  };

  // 1. 优先连按需常驻服务（127.0.0.1:58912，热推理 ~150ms，3 分钟无调用自动休眠释放内存）
  const body = JSON.stringify({ image: imgPath, max: maxItems });
  const c = spawnSync("/usr/bin/curl", ["-s", "--max-time", "12", "-X", "POST", "-H", "Content-Type: application/json", "-d", body, OMNIPARSER_URL], {
    encoding: "utf8",
    timeout: 13000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (c.status === 0 && c.stdout && c.stdout.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(c.stdout);
      if (parsed.ok) return formatResult(parsed, "omni_daemon");
    } catch {}
  }

  // 2. 常驻服务未启动：后台按需拉起（供下次极速命中），本次走单次脚本兜底不阻塞
  if (fs.existsSync(OMNIPARSER_DAEMON)) {
    try {
      const child = spawn(OMNIPARSER_PY, [OMNIPARSER_DAEMON], { detached: true, stdio: "ignore" });
      child.unref();
    } catch {}
  }
  const r = spawnSync(OMNIPARSER_PY, [OMNIPARSER_SCRIPT, imgPath, "--max", String(maxItems)], {
    encoding: "utf8",
    timeout: 25000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const raw = String(r.stdout || "");
  const idx = raw.indexOf("{");
  if (r.status !== 0 || idx < 0) {
    return { ok: false, error: (r.stderr || raw || "omniparser_failed").slice(0, 240) };
  }
  try {
    const parsed = JSON.parse(raw.slice(idx));
    if (!parsed.ok) return { ok: false, error: parsed.error || "omniparser_error" };
    return formatResult(parsed, "omni_oneshot");
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function imageContent(path) {
  try {
    return { type: "image", data: fs.readFileSync(path).toString("base64"), mimeType: "image/jpeg" };
  } catch {
    return null;
  }
}

/* ---------- 条件 DSL ---------- */
function evalCond(cond, win, ctx) {
  const s = String(cond || "").trim();
  let m;
  if ((m = s.match(/^element_exists\(\s*["']?(.+?)["']?\s*\)$/))) {
    const sig = axSignature(win);
    return { pass: sig.lines.some((l) => l.includes(m[1])), detail: `ax_count=${sig.count}` };
  }
  if ((m = s.match(/^element_absent\(\s*["']?(.+?)["']?\s*\)$/))) {
    const sig = axSignature(win);
    return { pass: !sig.lines.some((l) => l.includes(m[1])), detail: `ax_count=${sig.count}` };
  }
  if ((m = s.match(/^text_contains\(\s*["']([\s\S]+)["']\s*\)$/))) {
    const sig = axSignature(win);
    return { pass: sig.lines.join("\n").includes(m[1]), detail: "ax_text" };
  }
  if ((m = s.match(/^title_matches\(\s*\/?(.+?)\/?\s*\)$/))) {
    const wins = listWindows(win.app || "");
    const re = new RegExp(m[1]);
    return { pass: wins.some((w) => re.test(w.window_title || "")), detail: `windows=${wins.length}` };
  }
  if ((m = s.match(/^file_exists\(\s*["'](.+?)["']\s*\)$/))) {
    const now = fileSig(m[1]);
    return { pass: now.exists, detail: `${m[1]} exists=${now.exists} size=${now.size}` };
  }
  if ((m = s.match(/^file_changed\(\s*["'](.+?)["']\s*\)$/))) {
    const before = ctx.watch.get(m[1]) || null;
    const now = fileSig(m[1]);
    if (!before) {
      ctx.watch.set(m[1], now);
      return { pass: false, detail: `首次见到该文件，已记录基线(未比较)：size=${now.size}` };
    }
    return {
      pass: fileChanged(before, now),
      detail: `mtime ${before.mtime}→${now.mtime}, size ${before.size}→${now.size}`,
    };
  }
  if ((m = s.match(/^file_contains\(\s*["'](.+?)["']\s*,\s*["']([\s\S]+)["']\s*\)$/))) {
    try {
      const txt = fs.readFileSync(m[1], "utf8");
      return { pass: txt.includes(m[2]), detail: `len=${txt.length}` };
    } catch {
      return { pass: false, detail: "读取失败" };
    }
  }
  if (s === "ax_changed()") {
    const sig = axSignature(win);
    const pass = ctx.beforeHash ? sig.hash !== ctx.beforeHash : false;
    return { pass, detail: `${ctx.beforeHash || "?"}→${sig.hash}` };
  }
  if (s === "ax_stable()") {
    const a = axSignature(win).hash;
    // 无判据：这条断言要求的正是「一段时间内不变」，采样间隔本身就是判据。
    sleepSync(400);
    const b = axSignature(win).hash;
    return { pass: a === b, detail: `${a}/${b}` };
  }
  return { pass: false, detail: `无法解析条件: ${s}` };
}

/* ---------- 动作 ---------- */
/* ---------- 坐标换算（多显示器/@负坐标 的关键路径） ----------
 * 事实（peekaboo 4.9 实测，click --help 明确写着）：
 *   --at 在「带 target 标志（--app/--window-id）」时是**窗口相对坐标**，无论前后台；
 *        不带 target 时才按全局坐标解释。--global 可强制全局。
 *   AX bounds / window list bounds 都是全局逻辑点（global_display_points）。
 * 于是副屏挂在主屏左侧/上方时，窗口原点本身是负数（如 -1920），
 * 两套坐标差一个原点，混用就会「看着对、点错地方」。
 *
 * 这里统一做四件事：
 *  1) 坐标空间显式化：global:true 必须换算，拿不到窗口原点就报错，绝不把全局值当相对值瞎点；
 *  2) 落点校验：换算后越界超过 4pt 即判定「坐标空间搞错」，直接返回修正方法；
 *  3) 参数一律用 --at=x,y 等号形式：peekaboo 的解析器会把 "-5,10" 当成未知选项，
 *     只有等号形式能传负值（副屏在左/上时相对坐标确实可能为负）；
 *  4) 后台坐标点击自动补 snapshot：peekaboo 会硬拒「空快照的坐标点击」，
 *     以前这一步失败会白白升到前台抢焦点。
 */
const POINT_TOLERANCE = 4;

function toRelPoint(win, pt, where) {
  const b = win?.coord_bounds || win?.bounds || null;
  const gx = Number(pt?.x);
  const gy = Number(pt?.y);
  if (!Number.isFinite(gx) || !Number.isFinite(gy)) {
    return { ok: false, error_kind: "bad_coordinates", error: `${where} 坐标非法：${pt?.x},${pt?.y}` };
  }
  const isGlobal = pt.global === true || pt.space === "global";
  let rx = gx;
  let ry = gy;
  if (isGlobal) {
    if (!b) {
      return {
        ok: false,
        error_kind: "window_origin_unknown",
        error: `${where} 声明了 global:true，但拿不到该窗口的原点（bounds 为空，窗口可能刚重建或最小化）。`,
        hint: "全局坐标必须知道窗口原点才能换算。先 windows 重新取 window_id，或直接改传窗口相对坐标（截图像素坐标就是相对坐标）。",
      };
    }
    rx = gx - b.x;
    ry = gy - b.y;
  }
  if (b) {
    const t = POINT_TOLERANCE;
    if (rx < -t || ry < -t || rx > b.width + t || ry > b.height + t) {
      return {
        ok: false,
        error_kind: "point_outside_window",
        error: `${where} 落点在窗口外：按${isGlobal ? "全局→相对换算" : "相对坐标"}得到 (${Math.round(rx)},${Math.round(ry)})，而窗口只有 ${b.width}x${b.height}（原点 ${b.x},${b.y}）。`,
        hint: isGlobal
          ? "这组全局坐标不属于该窗口（或 window_id 选错了）。副屏在主屏左侧/上方时全局坐标是负数，最容易与相对坐标混淆。"
          : "at 带 window_id 时按「窗口相对坐标」解释（0,0 = 窗口左上角）。若手上是全局坐标请加 global:true；若来自窗口截图，直接用图像像素坐标。",
        coordinate: {
          given: { x: gx, y: gy, space: isGlobal ? "global" : "window" },
          window_bounds: { x: b.x, y: b.y, width: b.width, height: b.height },
        },
      };
    }
  }
  return {
    ok: true,
    at: `${Math.round(rx)},${Math.round(ry)}`,
    rel: { x: Math.round(rx), y: Math.round(ry) },
    converted: isGlobal,
    window_origin: b ? { x: b.x, y: b.y } : null,
  };
}

function doClick(win, op, foreground) {
  const flags = [];
  if (op.double) flags.push("--double");
  if (op.right) flags.push("--right");
  if (op.triple) flags.push("--triple");
  if (Array.isArray(op.modifiers) && op.modifiers.length && foreground) {
    flags.push("--modifiers", op.modifiers.join(","));
  }
  if (foreground) flags.push("--foreground");
  else flags.push("--input-strategy", "actionFirst");

  let coord = null;
  let mkArgs;
  if (op.on) {
    const snap = op.snapshot || null;
    mkArgs = () => [
      "click", "--window-id", String(win.window_id), "--on", String(op.on),
      ...(snap ? ["--snapshot", snap] : []), ...flags, ...BASE,
    ];
  } else if (op.at || typeof op.x === "number") {
    const p = toRelPoint(win, op.at || { x: op.x, y: op.y, global: op.global }, "click");
    if (!p.ok) {
      return { ok: false, hard: true, error: p.error, hint: p.hint, error_kind: p.error_kind };
    }
    coord = p;
    let snap = op.snapshot || null;
    if (!snap && !foreground) {
      // 后台坐标点击必须带「同一窗口、带像素的新鲜快照」，否则 peekaboo 直接拒派发。
      // 注意不能用 freshSnapshot()（--tree --no-screenshot 的快照没有像素，会被判 empty snapshot）。
      snap = pixelSnapshot(win);
      if (!snap) {
        return {
          ok: false,
          hard: true,
          error_kind: "snapshot_unavailable",
          error: "后台坐标点击需要带像素的 snapshot，但本次取不到（窗口可能不可捕获/刚重建）。",
          hint: "改用 on 元素点击，或先 observe 复现窗口后再坐标点击。",
        };
      }
    }
    mkArgs = () => [
      "click", "--window-id", String(win.window_id), `--at=${p.at}`,
      ...(snap ? ["--snapshot", snap] : []), ...flags, ...BASE,
    ];
  } else {
    return { ok: false, error: "click 需要 on / at / x,y" };
  }

  let r = pb(mkArgs());
  let snapshotRefreshed = false;
  // 快照是「用一次即失效」的：同一快照再点一下会被判 stale（实测 peekaboo 明确报
  // "already drove a mutation"）。坐标点击不依赖快照内容，重拍一张即可；
  // 元素点击不能这么补 —— elem id 是快照作用域的，换快照可能解析到别的元素（会点错）。
  if (!r.ok && coord && !foreground && /stale|refresh the target|empty snapshot|require --snapshot/i.test(r.raw)) {
    const snap2 = pixelSnapshot(win);
    if (snap2) {
      const p2 = toRelPoint(win, op.at || { x: op.x, y: op.y, global: op.global }, "click");
      if (p2.ok) {
        r = pb([
          "click", "--window-id", String(win.window_id), `--at=${p2.at}`,
          "--snapshot", snap2, ...flags, ...BASE,
        ]);
        snapshotRefreshed = true;
      }
    }
  }
  const stale = /already drove a mutation|snapshot is stale/i.test(r.raw);
  // 能力边界（实测，2026-11-25）：被完全遮挡 / 位于其他 Space 的窗口，
  // 截图与合成点击会被拒（"window off-screen / rejected for coordinate targeting"），
  // 而「带 AXPress 的元素点击」不受影响（Finder 视图切换在遮挡下后台点成功、零焦点变化）。
  // 这条差别必须写进错误里，否则模型只会反复重试同一个动作。
  const offscreen = /window off-screen|rejected for coordinate targeting|off_screen|no pressable accessibility element/i.test(r.raw);
  return {
    ok: r.ok,
    soft: r.soft,
    ms: r.ms,
    // hard = 明确的硬失败（元素不存在 / 参数非法 / 退出码非 0 且无 unverifiable 语义）。
    // 这种失败不能拿「AX 变了」当挡箭牌 —— 那是窗口自己在动，不是我们动成的。
    hard: !r.ok && !r.soft && !r.dispatched,
    error: r.ok ? undefined : r.raw.slice(0, 240),
    ...(offscreen && !r.ok && !coord
      ? {
          error_kind: "needs_visible_window",
          hint:
            "该控件没有可用的 AXPress，只能靠坐标/合成点击；而目标窗口当前不在屏上（被完全遮挡或位于其他 Space），系统拒绝截屏与合成点击。" +
            "两条出路：① 只点「带 AXPress 的元素」（后台可用，遮挡也生效）；② 让窗口可见后重试（focusWindow 或 front，会抢焦点，返回值会标 degraded/focus_stolen）。",
        }
      : {}),
    ...(stale && !r.ok
      ? {
          error_kind: "stale_snapshot",
          hint: "快照只能用一次。重新 observe 拿新 snapshot 与新元素 id；纯坐标点击则可省掉 snapshot（服务端会自动补）。",
        }
      : {}),
    ...(coord ? { coord: { rel: coord.rel, from_global: coord.converted, window_origin: coord.window_origin } } : {}),
    ...(snapshotRefreshed ? { snapshot_refreshed: true } : {}),
  };
}

function runVhidCmd(args) {
  const t0 = Date.now();
  // 优先走常驻 Unix Socket 客户端（vhid-ctl，延迟 <40ms，无需 root setuid）
  if (fs.existsSync(VHID_CTL) && fs.existsSync("/tmp/vhid-ctl.sock")) {
    const r = spawnSync(VHID_CTL, args, { encoding: "utf8", timeout: 6000 });
    const ms = Date.now() - t0;
    if (r.status === 0 && /^(OK|PONG)\b/.test(String(r.stdout || ""))) {
      return { ok: true, via: "vhid_daemon", ms, out: String(r.stdout || "").trim() };
    }
  }
  // 降级：仅 click/dclick/rclick 回退到单次直连版 vhid-click
  if (fs.existsSync(VHID_CLICK) && /^(click|dclick|rclick)$/.test(String(args[0] || ""))) {
    const r = spawnSync(VHID_CLICK, args, { encoding: "utf8", timeout: 12000 });
    const ms = Date.now() - t0;
    const ok = r.status === 0 && /OK\s+/.test(String(r.stdout || ""));
    return {
      ok,
      via: "vhid_oneshot",
      ms,
      out: String(r.stdout || "").trim(),
      error: ok ? undefined : `${r.stderr || r.stdout || "vhid_click_failed"}`.trim().slice(0, 240),
    };
  }
  return { ok: false, via: "none", ms: Date.now() - t0, error: "vhid-server 未运行且无可用回退二进制" };
}

function doVhidClick(win, op) {
  if (!fs.existsSync(VHID_CTL) && !fs.existsSync(VHID_CLICK)) {
    return { ok: false, hard: true, error_kind: "vhid_not_installed", error: `未找到 ${VHID_CTL} 或 ${VHID_CLICK}` };
  }
  const p = toRelPoint(win, op.at || { x: op.x, y: op.y, global: op.global }, "click");
  if (!p.ok) {
    return { ok: false, hard: true, error: p.error, hint: p.hint, error_kind: p.error_kind };
  }
  if (!p.window_origin) {
    return { ok: false, hard: true, error_kind: "window_origin_unknown", error: "缺少窗口原点，无法换算虚拟鼠标全局坐标" };
  }
  const gx = Math.round(p.window_origin.x + p.rel.x);
  const gy = Math.round(p.window_origin.y + p.rel.y);
  const mode = op.right ? "rclick" : op.double ? "dclick" : "click";
  focusWindow(win);
  const beforeShot = op.pixel_diff !== false ? captureWindowShot(win, "pre") : null;
  const r = runVhidCmd([mode, String(gx), String(gy)]);
  let diff = null;
  if (r.ok && beforeShot) {
    // 窗口动画/弹出菜单渲染缓冲（无法仅靠 AX 树观测，用 220ms 后截图像素差判定）
    const afterShot = captureWindowShot(win, "post");
    diff = runPixelDiff(beforeShot, afterShot);
  }
  return {
    ok: r.ok,
    soft: false,
    ms: r.ms,
    hard: !r.ok,
    vhid_via: r.via,
    coord: { rel: p.rel, from_global: p.converted, window_origin: p.window_origin },
    global_point: { x: gx, y: gy },
    ...(diff ? { pixel_diff: { changed: diff.changed, changed_pixels_pct: diff.changed_pixels_pct, mean_diff_pct: diff.mean_diff_pct } } : {}),
    ...(diff?.changed ? { verified: true, verified_by: "pixel_diff", evidence: "L2_state" } : {}),
    ...(r.ok ? {} : { error: r.error || "vhid_click_failed" }),
  };
}

function doVhidScroll(win, op) {
  const pt = op.at || (win.bounds ? { x: Math.round(win.bounds.width / 2), y: Math.round(win.bounds.height / 2) } : null);
  if (!pt) return { ok: false, hard: true, error: "scroll 缺少坐标或窗口尺寸" };
  const p = toRelPoint(win, pt, "scroll");
  if (!p.ok || !p.window_origin) return { ok: false, hard: true, error: p.error || "window_origin_unknown" };
  const gx = Math.round(p.window_origin.x + p.rel.x);
  const gy = Math.round(p.window_origin.y + p.rel.y);
  const amt = Math.max(1, Number(op.amount ?? 5));
  const dir = String(op.direction || "down").toLowerCase();
  const dy = dir === "up" ? amt : dir === "down" ? -amt : 0;
  const dx = dir === "left" ? amt : dir === "right" ? -amt : 0;
  focusWindow(win);
  const r = runVhidCmd(["scroll", String(gx), String(gy), String(dy), String(dx)]);
  return { ok: r.ok, ms: r.ms, vhid_via: r.via, error: r.error };
}

function doVhidDrag(win, op) {
  if (!op.from || !op.to) return { ok: false, hard: true, error: "drag 需要 from 与 to 坐标" };
  const a = toRelPoint(win, op.from, "drag.from");
  if (!a.ok || !a.window_origin) return { ok: false, hard: true, error: a.error || "window_origin_unknown" };
  const b = toRelPoint(win, op.to, "drag.to");
  if (!b.ok || !b.window_origin) return { ok: false, hard: true, error: b.error || "window_origin_unknown" };
  const x1 = Math.round(a.window_origin.x + a.rel.x);
  const y1 = Math.round(a.window_origin.y + a.rel.y);
  const x2 = Math.round(b.window_origin.x + b.rel.x);
  const y2 = Math.round(b.window_origin.y + b.rel.y);
  focusWindow(win);
  const r = runVhidCmd(["drag", String(x1), String(y1), String(x2), String(y2)]);
  return { ok: r.ok, ms: r.ms, vhid_via: r.via, error: r.error };
}

function doVhidPress(win, op) {
  const keys = Array.isArray(op.keys) ? op.keys : [String(op.keys || "")];
  if (!keys.length || !keys[0]) return { ok: false, hard: true, error: "press 缺少 keys" };
  focusWindow(win);
  const results = [];
  let totalMs = 0;
  for (const ch of keys) {
    const r = runVhidCmd(["key", String(ch)]);
    totalMs += r.ms || 0;
    results.push({ ch: String(ch), ok: r.ok, via: r.via, ...(r.ok ? {} : { error: r.error }) });
    if (!r.ok) return { ok: false, hard: true, ms: totalMs, results, error: r.error || `vhid key ${ch} failed` };
  }
  return { ok: true, soft: false, ms: totalMs, vhid_via: "vhid_daemon", results };
}

function doClickText(win, op) {
  const query = String(op.text || "").trim();
  if (!query) return { ok: false, hard: true, error: "click_text 需要非空 text 参数" };
  const shot = captureWindowShot(win, "ocr");
  if (!shot) return { ok: false, hard: true, error: "click_text 抓图失败" };
  const ocrRes = runVisionOcr(shot, 1, 1, 120);
  try {
    fs.unlinkSync(shot);
  } catch {}
  if (!ocrRes.ok) return { ok: false, hard: true, error: `click_text OCR 失败: ${ocrRes.error}` };
  const b = windowInfo(win.window_id)?.coord_bounds || windowInfo(win.window_id)?.bounds || win.bounds;
  const fx = b && ocrRes.width ? b.width / ocrRes.width : 1;
  const fy = b && ocrRes.height ? b.height / ocrRes.height : 1;
  const exact = op.exact === true;
  const qLow = query.toLowerCase();
  const matches = (ocrRes.elements || []).filter((el) => {
    const t = String(el.text || "").trim();
    return exact ? t === query : t.toLowerCase().includes(qLow);
  });
  if (!matches.length) {
    return {
      ok: false,
      hard: true,
      error_kind: "text_not_found",
      error: `窗口内未识别到文字「${query}」`,
      ocr_sample: (ocrRes.elements || []).slice(0, 12).map((e) => e.text),
    };
  }
  const idx = Math.max(0, Math.min(matches.length - 1, Number(op.index || 0)));
  const hit = matches[idx];
  const relAt = { x: Math.round(hit.at.x * fx), y: Math.round(hit.at.y * fy) };
  const clickOp = { ...op, at: relAt, on: undefined, double: op.double, right: op.right };
  const useVhid = op.hid !== false && (op.hid === true || shouldPreferVhid(win.app) || fs.existsSync("/tmp/vhid-ctl.sock"));
  const clickRes = useVhid ? doVhidClick(win, clickOp) : doClick(win, clickOp, true);
  return {
    ...clickRes,
    matched_text: hit.text,
    matched_count: matches.length,
    ocr_ms: ocrRes.elapsed_ms,
    route_used: useVhid ? "vhid_ocr" : "fg_ocr",
  };
}

// paste 的换路计划：默认只有后台。
// 切前台会 focusWindow，而 focusWindow 会抢走焦点 —— 在行内重命名、单元格编辑
// 这类「瞬时态」里，抢焦点等于把编辑态提交/取消，第二段粘贴落到别处。
// 所以降级必须是调用方显式授权（allow_foreground:true），不能由工具自己决定。
function pasteRoutePlan(op) {
  return op && op.allow_foreground === true ? ["background", "foreground"] : ["background"];
}
function doPaste(win, op, foreground) {
  const args = ["paste", "--window-id", String(win.window_id), "--text", String(op.text ?? "")];
  args.push("--restore-delay", String(op.restore_delay_ms ?? 250));
  if (foreground) args.push("--foreground");
  args.push(...BASE);
  const r = pb(args);
  return { ok: r.ok, soft: r.soft, ms: r.ms, hard: !r.ok && !r.soft && !r.dispatched, error: r.ok ? undefined : r.raw.slice(0, 200) };
}

// 前台降级的致命前提：目标窗口必须是应用的 key window。
// 同一应用开了多个窗口时，cmd+s 会发给「当前 key 的那个」，可能根本不是你要保存的文件。
function focusWindow(win) {
  // 3s 上限：窗口若有模态 sheet（「存储为」面板等）挡着，focus 会一直等到超时，
  // 8s 会把整次调用拖垮。超时即视为「可能被模态框阻塞」，交由上层提示。
  const r = pb(["window", "focus", "--window-id", String(win.window_id), ...BASE], 3000);
  // peekaboo 对 focus 通常回 unverifiable（动作已派发但不给回执），因此「派发」即视为已完成，
  // 真正是否生效由随后的按键结果与文件/AX 变化来证伪。
  const slow = r.ms >= 2900;
  return {
    ok: r.ok || r.dispatched || slow,
    dispatched: !!r.dispatched,
    maybe_modal_blocked: slow && !r.ok && !r.dispatched,
    ms: r.ms,
  };
}

function doPress(win, op, foreground) {
  if (foreground) focusWindow(win);
  const chords = Array.isArray(op.keys) ? op.keys : [String(op.keys ?? op.key ?? "")];
  const results = [];
  for (const ch of chords) {
    if (!ch) continue;
    const args = ["press", ch, "--window-id", String(win.window_id)];
    if (foreground) args.push("--foreground");
    args.push(...BASE);
    const r = pb(args);
    results.push({ ch, ok: r.ok, soft: r.soft });
    if (op.delay_ms) sleepSync(op.delay_ms);
  }
  const allOk = results.every((x) => x.ok);
  return { ok: allOk, results, hard: !allOk && results.every((x) => !x.ok && !x.soft) };
}

function fileSig(p) {
  try {
    const st = fs.statSync(p);
    return { exists: true, mtime: Math.round(st.mtimeMs), size: st.size };
  } catch {
    return { exists: false, mtime: 0, size: 0 };
  }
}

function fileChanged(before, now) {
  if (!before || !now) return false;
  return now.mtime !== before.mtime || now.size !== before.size;
}

/* ---------- 换路（fallback routing） ----------
 * 一次动作往往有多条「达成同一目的」的路线，可靠性差别极大：
 *   后台元素点击 > 退到坐标（若调用方给了坐标）> 退到前台
 *   set_value 直写 > 聚焦+全选+粘贴（后台） > 同上但前台
 *   applescript 保存 > 菜单（多个候选标签） > 前台快捷键 > 菜单(前台) > 直写文件
 * 注意 click 故意没有「换新快照再点同一 elem id」这一跳：elem id 是快照作用域的，
 * 换快照重放旧 id 可能解析到别的控件（点错比失败危险）。
 * 早前版本只在 click/paste/press 上做了「后台被拒 → 前台」这一跳，
 * 且保存的 direct 只能手动指定。此处的 tryRoutes 把「换路」变成统一能力：
 * 逐条试，前一条拿不到可信证据才走下一跳，并把走过哪几条路如实报给模型。
 */
const MAX_ROUTES = 4; // 单动作最多换几跳，防止全失败时把调用时限吃光
const ROUTE_BUDGET_MS = 22000;

function axChangedSince(win, hash) {
  if (!hash) return false;
  try {
    return axSignature(win).hash !== hash;
  } catch {
    return false;
  }
}

// 拿一份新快照（不截图，快）：元素点击失败最常见的原因就是 snapshot 过期。
// 注意 --no-screenshot 必须配 --tree，否则 peekaboo 直接 VALIDATION_ERROR。
// 同时把元素行一起解析出来，省得再读一次 AX 树。
function freshSnapshot(win, maxElements = AX_RAW_BUDGET) {
  // 与 axSignature 共用同一次读取逻辑：以前这里用正则从 --json 的 stdout 里捞树文本，
  // 一行都捞不到（lines 恒空），relocate 的候选集因此永远是空。
  const t = axTree(win, maxElements);
  return { snapshot_id: t.snapshot_id, lines: t.lines, els: t.els, title: t.title };
}

// AX 行形如 `elem_12 [button] "保存"`：判断某个 id 是否真在这棵树里。
// 比 labelMap 可靠——labelMap 只收「有可读标签」的元素，稀疏窗口会全空。
function linesHave(lines, id) {
  const re = new RegExp(`^${String(id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  return (lines || []).some((l) => re.test(l));
}

// 从 AX 行解析出 id/role/label。两种真实格式都得吃：
//   `elem_12 [button] "保存"`            —— 规范序列化（axTree 自己产的）
//   `elem_7 [image] 时钟`                —— peekaboo 的树文本，标签不带引号
//   `elem_6 [other] 最近使用 value="最近使用"` —— 带尾部属性
// 以前只认第一种，于是从树文本里解析全部返回 null（relocate 的候选集因此恒空）。
function parseElemLine(line) {
  const m = /^(elem_\d+)\s+\[([^\]]+)\]\s*(.*)$/.exec(String(line || "").trim());
  if (!m) return null;
  let label = m[3].trim();
  label = label.replace(/(?:\s+[A-Za-z_][\w-]*="[^"]*")+\s*$/, "").trim(); // 去掉尾部 key="value"
  if (label.length >= 2 && label.startsWith('"') && label.endsWith('"')) label = label.slice(1, -1);
  return { id: m[1], role: m[2], label };
}

// 聚焦会让 AX 树变化，旧快照随即 stale，拿着旧 elem id 去点会被拒
// （"Action refused before dispatch; refresh the target before retrying"）。
// 所以要重拍一张快照重新定位 —— 但绝不能盲用「同序号」的元素：
// 只在「role 与 label 完全一致、且全局唯一」时才接受，出现多个同名宁可失败，
// 因为点错控件比点不到危险得多。
function normRole(r) {
  return String(r || "")
    .replace(/^AX/i, "")
    .replace(/[^a-z]/gi, "")
    .toLowerCase();
}

// act 末尾的「轻量快照」：把 axTree 已经读到的 AX 行直接转成可用元素表，
// 不额外调用 peekaboo、不截图、不 OCR。
//
// 排序按「承载数据」优先，而不是按树顺序：窗口最前面十几个节点几乎永远是
// 关闭/最小化/全屏/工具栏这些壳控件，直接截断会把真正要操作的东西挤掉
// （Finder 实测：12 条全是按钮，note.txt/other.txt/zed.txt 一个没进来）。
// 注意分三档，别把 sliders/popupButton 这类**工具栏控件**混进「数据类」：
// Finder 实测过 slider「调整大小图标」排到第一条，把三个文件名全挤下去了。
const CONTENT_ROLES = new Set([
  "textfield", "textarea", "searchfield", "row", "cell", "link", "tab",
  "checkbox", "radiobutton", "menuitem",
]);
const CONTROL_ROLES = new Set([
  "button", "popupbutton", "combobox", "slider", "disclosuretriangle",
  "incrementor", "colorwell", "toggle",
]);
const INTERACTIVE_ROLES = new Set([...CONTENT_ROLES, ...CONTROL_ROLES]);
const roleTier = (role) => {
  const r = normRole(role);
  if (CONTENT_ROLES.has(r)) return 0;
  if (CONTROL_ROLES.has(r)) return 1;
  return 2;
};
function slimElements(lines, cap = ACT_FINAL_ELEMS) {
  const picked = [];
  const seen = new Set();
  for (const l of lines || []) {
    const e = parseElemLine(l);
    if (!e) continue;
    const label = String(e.label || "").trim();
    if (!label || label === "组" || label === "group") continue;
    const key = `${normRole(e.role)}|${label}`;
    if (seen.has(key)) continue; // 同名同角色只留第一个，避免整列重复项吃掉预算
    seen.add(key);
    picked.push({ id: e.id, role: e.role, label: label.slice(0, 40), _t: roleTier(e.role) });
  }
  // 稳定排序：同级内保持树顺序（文件列表的行序对模型是有意义的）
  return picked
    .map((x, i) => ({ x, i }))
    .sort((a, b) => a.x._t - b.x._t || a.i - b.i)
    .slice(0, cap)
    .map(({ x }) => ({ id: x.id, role: x.role, label: x.label }));
}

// 模型传来的 elem id 属于它那次 observe 的快照，未必在本次 act 的 preSigLines 里。
// 直接读那次快照的 uiMap 拿 role/label，比重读一遍窗口更准。
function elemRefFromSnapshot(snapshotId, id) {
  if (!snapshotId) return null;
  try {
    const f = `${process.env.HOME}/.peekaboo/snapshots/${String(snapshotId)}/snapshot.json`;
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    const e = j?.uiMap?.[String(id)];
    if (!e) return null;
    return { id: String(id), role: String(e.role || ""), label: String(e.label ?? e.title ?? e.value ?? "") };
  } catch {
    return null;
  }
}

function relocateElement(win, oldId, refLines, snapshotId) {
  const ref =
    (refLines || []).map(parseElemLine).find((x) => x && x.id === oldId) ||
    elemRefFromSnapshot(snapshotId, oldId);
  if (!ref) return { ok: false, why: "no_reference" };
  const snap = freshSnapshot(win);
  if (process.env.CUA_DEBUG) {
    console.error(`[relocate] oldId=${oldId} ref=${JSON.stringify(ref)} refLines=${(refLines||[]).length} snapLines=${snap.lines.length} sid=${snap.snapshot_id}`);
    console.error(`[relocate] note行=${snap.lines.filter((l) => /note/.test(l)).slice(0,3).join(" ;; ")}`);
  }
  const cands = snap.lines
    .map(parseElemLine)
    .filter((x) => x && normRole(x.role) === normRole(ref.role) && x.label === ref.label);
  if (cands.length === 1) {
    return { ok: true, id: cands[0].id, snapshot_id: snap.snapshot_id, label: ref.label, role: ref.role };
  }
  return { ok: false, why: cands.length ? "ambiguous" : "vanished", count: cands.length, ref, snapshot_id: snap.snapshot_id };
}

// 菜单路径的真实分隔符是「 > 」（实测 peekaboo 4.9：用 / 一定 NotFoundError）。
// 但历史调用方（含我自己）习惯写 文件/保存，所以这里统一归一化，两种写法都吃。
function menuPaths(p) {
  const s = String(p ?? "").trim();
  if (!s) return [];
  const out = [];
  if (s.includes("/") && !s.includes(" > ")) out.push(s.split("/").map((x) => x.trim()).join(" > "));
  out.push(s);
  return out;
}

// 各应用菜单标签不一致（保存 / 存储 / Save），按候选顺序试；不指定 path 时用它兜底。
// 这里绝不能放「存储为… / 另存为… / Save As…」：一旦应用真的响应，会弹出模态保存面板，
// 之后所有键鼠事件都到不了主界面，整个任务就卡在那儿了。另存为只有在调用方
// 显式给 menu_path 时才允许走。
const SAVE_MENU_CANDS = ["文件 > 保存", "文件 > 存储", "File > Save"];

// 带像素的快照（坐标点击专用）：peekaboo 只接受「有像素的 exact-window 快照」派发后台坐标点击，
// tree-only 快照会被判 empty snapshot 直接拒。快照用一次即失效，所以不做缓存（单次 ~0.5s）。
function pixelSnapshot(win) {
  const out = `/tmp/cua-ps-${Date.now()}.jpg`;
  const r = pb(
    ["see", "--window-id", String(win.window_id), "--json", "--format", "jpg", "--max-elements", "1", "-o", out, ...BASE],
    15000,
  );
  try {
    fs.unlinkSync(out);
  } catch {}
  return r.data?.data?.snapshot_id || null;
}

function tryRoutes(routes, judge, budgetMs = ROUTE_BUDGET_MS) {
  const t0 = Date.now();
  const tried = [];
  for (const route of routes) {
    if (tried.length >= MAX_ROUTES) break;
    if (Date.now() - t0 > budgetMs) break;
    let res;
    try {
      res = route.run() || { ok: false, error: "空结果" };
    } catch (e) {
      res = { ok: false, error: String(e?.message || e).slice(0, 160) };
    }
    const verdict = judge ? judge(res, route, tried) : { pass: !!res.ok };
    tried.push({
      route: route.name,
      dispatched_ok: !!res.ok,
      pass: !!verdict.pass,
      ms: res.ms,
      ...(res.error ? { error: String(res.error).slice(0, 160) } : {}),
      ...(res.error_kind ? { error_kind: res.error_kind } : {}),
      ...(res.hint ? { hint: String(res.hint).slice(0, 200) } : {}),
      ...(verdict.why ? { why: verdict.why } : {}),
    });
    if (verdict.pass) {
      return {
        ...res,
        ok: true,
        route_used: route.name,
        fallback_used: tried.length > 1,
        routes_tried: tried,
        ...(verdict.why ? { verified_by: verdict.why } : {}),
      };
    }
    // 不可恢复的失败（如元素在该窗口根本不存在）：继续换路只是白等 10s×N，
    // 早停比「试满四条路」更有价值。是否可恢复由各动作的 judge 决定。
    if (verdict.abort) {
      return {
        ok: false,
        routes_tried: tried,
        fallback_exhausted: true,
        route_aborted: true,
        abort_reason: verdict.why || "unrecoverable",
        ...(tried[tried.length - 1]?.error_kind ? { error_kind: tried[tried.length - 1].error_kind } : {}),
        error: tried[tried.length - 1]?.error || "路线不可恢复，提前终止换路",
      };
    }
  }
  return {
    ok: false,
    routes_tried: tried,
    fallback_exhausted: true,
    error: tried[tried.length - 1]?.error || `所有路线均未成功（试过 ${tried.length} 条）`,
  };
}

const bundleIdCache = new Map();
const automationDenied = new Set();

// 应用表：pid → bundle_id 是跨语言的唯一稳定键。中文 macOS 上 peekaboo 返回的是
// **本地化名字**（TextEdit 显示为「文本编辑」、Finder 显示为「访达」），
// 按英文名匹配必然 miss —— 实测 bundleIdOf("TextEdit") 恒 null，于是沙盒判定
// 拿不到 bundle path → verdict=null → applescript 的 skip 永不触发，
// 每次保存都白烧 4 次 osascript（首存 1147ms / 另存 928ms）。
const appTableCache = { at: 0, apps: [] };
function appTable() {
  if (Date.now() - appTableCache.at < 5000 && appTableCache.apps.length) return appTableCache.apps;
  const r = pb(["app", "list", "--json", ...BASE], 15000);
  const apps = r.data?.data?.apps || r.data?.apps || [];
  if (apps.length) {
    appTableCache.at = Date.now();
    appTableCache.apps = apps;
  }
  return apps;
}

function bundleIdOf(appName) {
  if (!appName) return null;
  if (bundleIdCache.has(appName)) return bundleIdCache.get(appName);
  let bid = null;
  const apps = appTable();
  const low = appName.toLowerCase();
  const hit =
    apps.find((a) => a.name === appName) ||
    apps.find((a) => (a.name || "").toLowerCase() === low) ||
    // 调用方直接给了 bundle id 时也认
    apps.find((a) => String(a.bundle_id || "").toLowerCase() === low) ||
    // 最后一档：英文名 vs 本地化名。中文系统里 TextEdit 叫「文本编辑」，
    // 但 bundle id 尾巴仍然是 .TextEdit / .finder，用它兜住英文调用方。
    apps.find((a) => String(a.bundle_id || "").toLowerCase().endsWith(`.${low}`));
  if (hit?.bundle_id) bid = hit.bundle_id;
  bundleIdCache.set(appName, bid);
  return bid;
}

function bundleIdByPid(pid) {
  const n = Number(pid);
  if (!n) return null;
  const hit = appTable().find((a) => Number(a.pid) === n);
  return hit?.bundle_id || null;
}

// 只读探针：这个文档有没有落盘路径？不含任何写操作，沙盒应用也放行，
// 所以是比「从失败脚本里猜」可靠的硬信号。
function probeDocPath(target) {
  const script = `tell application ${target}
  set d to document 1
  if (path of d) is missing value then
    return "NO_PATH"
  else
    return "HAS_PATH:" & (POSIX path of (path of d))
  end if
end tell`;
  const r = spawnSync("/usr/bin/osascript", ["-e", script], { encoding: "utf8", timeout: 8000 });
  const out = (r.stdout || "").trim();
  const err = (r.stderr || "").trim();
  if (r.status !== 0) return { ok: false, err: err.slice(0, 160), denied: /-10004|-1743/.test(err) };
  if (out.startsWith("HAS_PATH:")) return { ok: true, has_path: true, path: out.slice("HAS_PATH:".length) };
  if (/NO_PATH/.test(out)) return { ok: true, has_path: false, path: null };
  return { ok: false, err: `探针返回意外内容：${out.slice(0, 80)}` };
}

// 该进程所属 .app 是否启用沙盒。沙盒应用（只持 files.user-selected.read-write）
// 的 AppleScript Save-As 会被静默丢弃，四种写法全无效 —— 与其烧 1.6s 试错，
// 不如先判定，直接把活交给保存面板（沙盒应用唯一合法写盘方式）。
const sandboxCache = new Map();
function appSandboxed(pid, appName) {
  const key = appName || String(pid);
  if (sandboxCache.has(key)) return sandboxCache.get(key);
  let res = null;
  try {
    // 取 .app 路径用 lsappinfo（不走 ps：ps 在某些沙箱/受限环境会被直接拒执行，
    // 且 lsappinfo 对 bundle id 更稳）。优先级：pid→bundle_id（跨语言最稳）→
    // bundleIdOf(名字) → 名字本身。纯按名字查在中文系统上必然 miss。
    const bid = bundleIdByPid(pid) || bundleIdOf(appName);
    let appPath = null;
    for (const q of [bid, appName].filter(Boolean)) {
      // lsappinfo 的 -app 只吃 ASN / bundle id，喂应用名只会返回空，
      // 但保留这一档给「名字恰好等于 bundle id」的调用方。
      const out = _lsappinfo(["info", "-only", "bundlepath", "-app", q]);
      const m = /bundle path="([^"]+)"/.exec(out);
      if (m) {
        appPath = m[1];
        break;
      }
    }
    if (appPath) {
      const cs = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", ":-", appPath], { encoding: "utf8", timeout: 8000 });
      const txt = `${cs.stdout || ""}${cs.stderr || ""}`;
      if (/entitlements|app-sandbox/i.test(txt)) res = /app-sandbox/.test(txt);
    }
  } catch {
    res = null;
  }
  sandboxCache.set(key, res);
  return res;
}

// 保存不是 GUI 能力，是应用能力。三条路径逐级降级，唯一可信判据是文件本身。
// 等文件出现预期的变化：命中即返回（通常 100–300ms），超时才返回最后一次采样。
// 用于保存后的验真，替代「无条件 sleep 800ms 再查一次」。
function waitFileChange(before, path, timeoutMs, step = 120) {
  const t0 = Date.now();
  let now = fileSig(path);
  while (!fileChanged(before, now) && Date.now() - t0 < timeoutMs) {
    sleepSync(step);
    now = fileSig(path);
  }
  return now;
}

/* ---------- 保存面板（Save-As sheet）驱动 ----------
 * 背景（2026-11-25 实测）：TextEdit 是沙盒应用，entitlements 只有
 * `com.apple.security.files.user-selected.read-write`。AppleScript 的
 * `save d in POSIX file "/任意/路径"` 属于「没经过系统文件选择器」的写盘，
 * 沙盒直接丢弃：osascript 退出 0、四种写法全部 changed:false、容器里也没有产物。
 * 结论：**沙盒应用只能通过保存面板落盘** —— panel 不是兜底技巧，是唯一合法路线。
 * 面板本身完全可 AX 寻址（saveAsNameTextField / where popup / OKButton /
 * ContentTypesPopup），所以按面板控件驱动，不猜坐标、不用视觉。
 */
const PANEL_TITLE_RE = /^(保存|存储|另存为|save|save as)$/i;
const PANEL_MENU_CANDS = [
  "文件 > 保存为…",
  "文件 > 保存为...",
  "文件 > 存储为…",
  "文件 > 存储为...",
  "文件 > 另存为…",
  "文件 > 另存为...",
  "文件 > 导出…",
  "File > Save As…",
  "File > Save As...",
];
const PLAIN_MENU_CANDS = ["格式 > 制作纯文本", "格式 > 转换为纯文本", "Format > Make Plain Text"];
// 目标扩展名属于「纯文本」时，富文本文档必须先转纯文本再另存：
// 否则 TextEdit 会把请求的 x.txt 悄悄写成 x.txt.rtf（实测，且不弹任何确认框，
// 面板里也只是把「文件格式」显示成多信息文本文稿）。这种「保存成功但文件名不对」
// 比直接失败更坑，因为调用方的 file_contains 断言会读不到自己刚写的东西。
const PLAIN_EXT = new Set([
  "txt", "text", "md", "markdown", "csv", "tsv", "json", "jsonl", "log", "yaml", "yml",
  "xml", "ini", "conf", "cfg", "py", "js", "mjs", "ts", "sh", "zsh", "html", "htm", "css", "sql",
]);

function pidWindows(pid) {
  const r = pb(["window", "list", "--pid", String(pid), "--json", ...BASE], 8000);
  return r.data?.data?.windows || [];
}

// 面板可能是自己打开的，也可能是上一条路线（menu 点了「保存」而文档还没落盘）留下的。
// 后者必须复用，否则会叠第二个 sheet，两个 sheet 都会卡住后续所有按键。
// 覆盖确认框：目标文件已存在时，点「保存」后系统会再弹一层「…已存在。你要替换它吗？」。
// 实测（2026-11-25）：
//   ① 这层 sheet 的窗口标题是**空字符串**，不在 PANEL_TITLE_RE 里，按标题找不到；
//   ② `peekaboo dialog click --button 替换 --pid` 对这种 sheet 不生效（返回 not ok），
//      明明窗口里有 elem_5 button "替换"；
//   ③ 所以直接扫 AX，按按钮文案点（identifier 是 action-button-1/2，不如 label 直观）。
//
// v2.6.0 关键修正（第 9 轮实测）：确认框是挂在**文档窗口**上的 sheet —— AX 里它出现在
// 文档窗口那棵树里（不是独立窗口）。点它必须同时给三样东西：
//   ① 该窗口**自己的** snapshot_id（跨窗口用会报 VALIDATION_ERROR / identity failed）
//   ② --window-id 显式指定（少了它 peekaboo 会回 "final target identity validation
//      failed" = soft，而实际一个事件都没派发 —— 上一版把 soft 当成功，于是
//      confirm_overwrite 报 ok:true、确认框还开着、文件一个字节没变：又是一次假成功）
//   ③ 不要 --foreground（实测最慢 5.9s；正确参数下 570ms 就能点掉，且不抢焦点）
// 无论回执说什么，**唯一判据是「确认框的按钮是否真的从 AX 里消失了」**。
const REPLACE_LABEL_RE = /^(替换|取代|覆盖|Replace|Overwrite)$/i;
const isReplaceBtn = (e) => /button/i.test(String(e.role || "")) && REPLACE_LABEL_RE.test(String(e.label || "").trim());
// 扫「哪个窗口的 AX 里有替换按钮」。sheet 属于 key 窗口，所以先扫 key/在屏的，
// 命中即停 —— TextEdit 开十几个文档时，按原生顺序扫会白读一堆大文档树。
function findReplaceButton(pid) {
  const wins = pidWindows(pid);
  const score = (w) => (w.is_key === true ? 2 : 0) + (w.is_on_screen === true ? 1 : 0);
  const ordered = [...wins].sort((a, b) => score(b) - score(a));
  for (const w of ordered) {
    let t;
    try {
      t = axTree({ window_id: w.window_id }, 80);
    } catch {
      continue;
    }
    const btn = (t.els || []).find(isReplaceBtn);
    if (btn) {
      // 确认框正文里有「“<文件名>”已存在。你要替换它吗？」。把它带出来 ——
      // 这是唯一能证明「这个确认框是关于我要写的那个文件」的证据。
      const msgEl = (t.els || []).find((e) => /已存在|already exists|替换它吗|replace it/i.test(String(e.label || "")));
      return {
        ok: true,
        window: w.window_id,
        snapshot_id: t.snapshot_id,
        el: btn.id,
        label: String(btn.label || "").trim(),
        text: msgEl ? String(msgEl.label || "").trim() : "",
      };
    }
  }
  return { ok: false };
}
// 确认框「还在不在」：应用级一次 see 就够（sheet 在不在都会出现在这棵树里），
// 比逐窗口扫快得多。读不到 AX 时保守返回 true（宁可多试一次前台点）。
function replaceAlertAlive(appName) {
  const r = pb(["see", "--app", String(appName), "--json", "--tree", "--no-screenshot", "--max-elements", "90", ...BASE], 15000);
  const els = r.data?.data?.ui_elements;
  if (!els) return { alive: null, els: [] };
  return { alive: !!els.find(isReplaceBtn), els };
}
function clickReplaceOnce(found, forceForeground) {
  const args = ["click", "--on", String(found.el), "--snapshot", String(found.snapshot_id || "latest"), "--window-id", String(found.window)];
  if (forceForeground) args.push("--foreground");
  const r = pb([...args, "--json", ...BASE], forceForeground ? 25000 : 12000);
  return { ok: r.ok, soft: r.soft, msg: r.refusalMsg || "", ms: r.ms };
}
// 点掉覆盖确认框，并**验证**它真的没了。返回 ok:false 时调用方绝不能当成功。
// expectedBase：只点「正文里点名的就是这个文件」的确认框。
// 为什么必须核对（2026-11-25 实测事故）：上一轮遗留的确认框还挂在屏幕上时，
// 盲点「替换」会把**另一个文档**的内容写进它对应的文件 —— 调试时真的把
// ~/Desktop/cua-lab/r2/旧版-v245.txt 从 43 字节写成了 109 字节。
// 这和「接管别人的保存面板」是同一类事故，代价是直接改坏用户文件。
function clickReplaceButton(pid, appName, expectedBase) {
  const log = [];
  for (let round = 0; round < 2; round++) {
    const found = findReplaceButton(pid);
    if (!found.ok) return { ok: round > 0, already_gone: true, rounds: round, tries: log };
    if (expectedBase && found.text && !found.text.includes(expectedBase)) {
      return {
        ok: false,
        foreign_alert: true,
        expected: expectedBase,
        alert_text: found.text.slice(0, 200),
        tries: log,
      };
    }
    for (const fg of [false, true]) {
      const t0 = Date.now();
      const r = clickReplaceOnce(found, fg);
      // 等按钮真的从 AX 里消失，而不是猜一个毫秒数。这是整条链唯一的成功判据：
      // 回执说成功但按钮还在（v2.5.0 那次假成功）在这里就被挡住。
      // 超时上限沿用原来的量级（后台 250→900ms，前台 500→1500ms，前台更慢但更常成）。
      const waitGone = until(() => replaceAlertAlive(appName).alive === false, {
        timeout: fg ? 1500 : 900,
        interval: 120,
        label: "replace_button_gone",
      });
      const after = waitGone.settled ? { alive: false } : replaceAlertAlive(appName);
      const gone = after.alive === false;
      log.push({
        via: fg ? "ax_foreground" : "ax_window_scoped",
        // 回执与结论分开记：peekaboo 常在 sheet 消失后回「已派发但无法复核」，
        // 所以 receipt_ok=false 但 alert_gone=true 是完全正常的组合，别把它读成失败。
        receipt_ok: r.ok,
        receipt_soft: r.soft || undefined,
        alert_gone: gone,
        ms: Date.now() - t0,
        ...(gone ? {} : { err: (r.msg || (r.ok ? "回执成功但确认框仍在" : "点击未生效")).slice(0, 120) }),
      });
      if (gone) return { ok: true, label: found.label, window: found.window, verified_by: "ax_gone", via: fg ? "ax_foreground" : "ax_window_scoped", tries: log };
    }
  }
  return { ok: false, still_open: true, tries: log };
}

// 面板「活着」的判据是 AX 里还能读到面板控件，而不是「窗口在屏上」。
// 实测两次踩坑：
//   ① 保存成功后那个「保存」窗口对象还会在 window list 里挂一会儿（is_on_screen=false），
//      所以不能一律认；
//   ② 目标应用不在前台 / 在别的 Space 时，**它所有窗口都报 on_screen:false**，
//      只认在屏的就会「点了保存为却永远等不到面板」（实测：面板 1457 明明开着，
//      14 次轮询全判不存在，整条保存链白跑 9.4s 后失败）。
// 幽灵窗口读不到 AX 子树，真面板能读到 saveAsNameTextField / OKButton / CancelButton，
// 用这个区分最准。
const PANEL_CTRL_IDS = new Set(["saveAsNameTextField", "OKButton", "CancelButton", "where popup"]);
function panelAlive(winId) {
  try {
    const t = axTree({ window_id: winId }, 60);
    return (t.els || []).some((e) => PANEL_CTRL_IDS.has(String(e.identifier || "")));
  } catch {
    return false;
  }
}
function findSavePanel(pid) {
  const wins = pidWindows(pid).filter((w) => PANEL_TITLE_RE.test(String(w.window_title || "").trim()));
  if (!wins.length) return null;
  // 在屏的优先（正常情形，省一次 AX 读）
  const onScreen = wins.find((w) => w.is_on_screen !== false);
  if (onScreen && panelAlive(onScreen.window_id)) return onScreen.window_id;
  for (const w of wins) {
    if (w === onScreen) continue;
    if (panelAlive(w.window_id)) return w.window_id;
  }
  return null;
}

// 面板控件一览。identifier 是 NSSavePanel 的稳定标识，比 label 可靠：
// label 在中文/英文系统、不同应用里都会变，identifier 不变。
function panelParts(panelWinId) {
  const t = axTree({ window_id: panelWinId }, 80);
  const els = t.els || [];
  const pick = (id) => els.find((e) => String(e.identifier || "") === id) || null;
  return {
    snapshot_id: t.snapshot_id,
    els,
    name: pick("saveAsNameTextField"),
    where: pick("where popup"),
    ok: pick("OKButton"),
    cancel: pick("CancelButton"),
    format: pick("ContentTypesPopup"),
  };
}
const elVal = (e) => String((e && (e.value ?? e.label)) ?? "").trim();

// 面板里的按键必须走「应用级 + 前台」。sheet 是独立 key window，但 peekaboo 4.9.10
// 的 --window-id 投递要求「聚焦元素能精确映射到窗口」，实测 sheet 上会直接拒绝：
//   Invalid target: The focused element has no exact owning window identifier.
// 所以这里统一 --pid + --foreground（代价是抢焦点，panel 路线本来就抢）。
function pidPress(pid, chord) {
  const r = pb(["press", chord, "--pid", String(pid), "--foreground", "--json", ...BASE], 12000);
  return { ok: r.ok, soft: r.soft, msg: r.refusalMsg || "" };
}
function pidPaste(pid, text) {
  const r = pb(["paste", "--pid", String(pid), "--text", String(text), "--foreground", "--json", ...BASE], 12000);
  // paste 经常回 "Paste hotkey did not return a confirmed outcome"，但文字确实进去了
  // （实测 GoTo 路径框）。所以 unverifiable 不算失败，由随后的字段读回判定。
  return { ok: r.ok, soft: r.soft, msg: r.refusalMsg || "" };
}
function menuClickPid(pid, cands, foreground) {
  const tried = [];
  for (const p of cands) {
    const args = ["menu", "click", "--pid", String(pid), "--path", p];
    if (foreground) args.push("--foreground");
    args.push("--json", ...BASE);
    const r = pb(args, 12000);
    tried.push({ path: p, ok: r.ok });
    if (r.ok) return { ok: true, path: p, tried };
  }
  return { ok: false, tried };
}
// 面板可能因为「文档已有路径」而根本不该出现：这时要能干净取消，
// 否则一个残留的模态 sheet 会让后续所有按键失效（历史上最贵的一类坑）。
// GoTo（⌘⇧G「前往文件夹」）是盖在保存面板上的**另一层 sheet**。
// 实测两个致命细节（2026-11-25 第 9 轮之后）：
//   ① 它的路径框会带着上一次的/当前目录的内容，直接 paste 是**插入**不是替换 ——
//      实测粘出了 `/tmp/a/x.txt/tmp/a/` 这种两条路径拼接的怪物；
//   ② 路径不存在时按 Return 不会关掉它，而是留在原地（还带着错误状态）。
//      这时面板的 CancelButton 收不到任何事件 → cancelPanel 全部落空 →
//      leftover_panel_closed:false，模态层一直挂着吞按键，整条链 25s 后判死。
function findGoToSheet(pid) {
  // sheet 的窗口标题通常是空串，所以空标题优先扫；再按在屏/在前的排。
  // 不逐窗扫全部是因为 TextEdit 开十几个文档时，一次 axTree 就要几百毫秒。
  const wins = pidWindows(pid);
  const score = (w) =>
    (!String(w.window_title || "").trim() ? 4 : 0) + (w.is_key === true ? 2 : 0) + (w.is_on_screen === true ? 1 : 0);
  const ordered = [...wins].sort((a, b) => score(b) - score(a)).slice(0, 8);
  for (const w of ordered) {
    let t;
    try {
      t = axTree({ window_id: w.window_id }, 40);
    } catch {
      continue;
    }
    const els = t.els || [];
    const hit = els.some((e) => {
      const id = String(e.identifier || "");
      return id === "GoToWindow" || id === "PathTextField";
    });
    if (hit) {
      return {
        window: w.window_id,
        snapshot_id: t.snapshot_id,
        field: els.find((e) => String(e.identifier || "") === "PathTextField") || null,
        close: els.find((e) => String(e.identifier || "") === "CloseButton") || null,
      };
    }
  }
  return null;
}

function cancelPanel(pid, panelWinId, appName) {
  // 层序：GoTo 表单 > 覆盖确认框 > 保存面板。必须先收掉上层，否则下层的按钮收不到事件。
  for (let i = 0; i < 2; i++) {
    const g = findGoToSheet(pid);
    if (!g) break;
    // Escape 只关最上面那层（GoTo），不会连带取消面板。
    pidPress(pid, "Escape");
    // 等 GoTo 层真的消失再处理下一层：模态是叠着的，收错顺序会点到下一层上去。
    until(() => !findGoToSheet(pid), { timeout: 900, interval: 120, label: "goto_escape" });
  }
  // 覆盖确认框盖在保存面板上时，点面板的 CancelButton 会被它吃掉（模态叠模态，
  // 事件先落到最上层 sheet）。第 9 轮实测后果：面板关不掉 → leftover_panel_closed:false
  // → 面板一直挂着，把后续所有按键静默吞掉。所以先按「取消」把确认框收掉。
  if (appName) {
    for (let i = 0; i < 2; i++) {
      const found = findReplaceButton(pid);
      if (!found.ok) break;
      const cancelBtn = (() => {
        try {
          const t = axTree({ window_id: found.window }, 80);
          return (t.els || []).find((e) => /button/i.test(String(e.role || "")) && /^(取消|Cancel)$/.test(String(e.label || "").trim()) && String(e.identifier || "").startsWith("action-button"));
        } catch {
          return null;
        }
      })();
      if (!cancelBtn) break;
      pb(["click", "--on", String(cancelBtn.id), "--snapshot", String(found.snapshot_id || "latest"), "--window-id", String(found.window), "--json", ...BASE], 12000);
      // 取消确认框这一下也要等它真消失：按钮还在就继续下一轮，别用回执当证据。
      if (until(() => replaceAlertAlive(appName).alive === false, { timeout: 1000, interval: 150, label: "replace_alert_cancel" }).settled) break;
    }
  }
  // 一次不成就多试几轮。实测（2026-11-25）：面板是「属于某个文档窗口」的 sheet，
  // 当它不属于当前窗口（上一轮留下的）时，直接点 CancelButton 会打空，
  // 面板照旧挂着，随后所有按键都被这个模态框吃掉。
  for (let i = 0; i < 3; i++) {
    const p = panelParts(panelWinId);
    if (p.cancel) {
      const r = pb(["click", "--on", String(p.cancel.id), "--snapshot", String(p.snapshot_id || "latest"), "--window-id", String(panelWinId), "--json", ...BASE], 10000);
      if (!(r.ok || r.soft)) {
        // 被别的窗口压住时后台点会被拒（"occluded ... different window"），
        // 改用 dialog 服务前台点，不依赖坐标命中。
        pb(["dialog", "click", "--button", elVal(p.cancel), "--pid", String(pid), "--foreground", "--json", ...BASE], 8000);
      }
    } else {
      // 把面板顶上来再按 Escape：Escape 只对 key sheet 生效。
      focusWindow({ window_id: panelWinId });
      pidPress(pid, "Escape");
    }
    // 等面板真的消失。原来是「睡 220ms 再看一眼」—— 最多白等 3×220ms，还是分不清
    // 是「关得慢」还是「根本关不掉」。改成轮询后：关掉立刻返回，关不掉给出准确结论。
    if (until(() => findSavePanel(pid) === null, { timeout: 1200, interval: 150, label: "panel_escape" }).settled) {
      return true;
    }
  }
  return findSavePanel(pid) === null;
}

// 面板是「属于某个文档」的模态 sheet：面板里的文件名初值就是它所属文档的名字。
// 复用别的文档留下的面板 = 把那个文档存到我们的路径（内容全错），必须先取消。
// 判据用「去扩展名后相等 / 互相包含」，两边任一为空时不敢判定，按不匹配处理。
function panelMatchesDoc(nameVal, docTitle) {
  const norm = (s) =>
    String(s || "")
      .trim()
      .replace(/^「|」$/g, "")
      .replace(/\.[^.]+$/, "");
  const a = norm(nameVal);
  const b = norm(docTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(b) || b.startsWith(a);
}
// 保存到「差一点的名字」是这个应用最典型的假成功：请求 x.txt 落成 x.txt.rtf / x.rtfd。
// 必须把真实产物名字找出来，别让调用方以为自己在读 x.txt。
function siblingJustCreated(dir, base, excludePath) {
  try {
    const stem = base.replace(/\.[^.]+$/, "");
    const hits = fs
      .readdirSync(dir)
      .filter((n) => !excludePath.endsWith(`/${n}`))
      .filter((n) => n.startsWith(stem) || n.startsWith(base))
      .map((n) => ({ name: n, full: nodePath.join(dir, n), sig: fileSig(nodePath.join(dir, n)) }))
      .filter((x) => x.sig.exists && Date.now() - x.sig.mtime < 30000)
      .sort((a, b) => b.sig.mtime - a.sig.mtime);
    return hits[0] || null;
  } catch {
    return null;
  }
}

function doSave(win, op, ctx) {
  // 模型经常只给 act.watch 而不给 save.path（看三次实测日志都是这样）。
  // 只有一个被监听文件时，它就是这次保存的校验目标；不推断的话，
  // 保存会因为「没有 path」退化到 exit_code_only，等于放弃校验。
  const inferred = !op.path && ctx.watch.size === 1;
  const path = op.path ? String(op.path) : inferred ? [...ctx.watch.keys()][0] : null;
  const appName = op.app_name || win.app || "";
  if (path && !ctx.watch.has(path)) ctx.watch.set(path, fileSig(path));
  // 跳过某条路线后会重新取基线（见下方循环），所以这里不能是 const。
  let before = path ? ctx.watch.get(path) : null;
  const strategy = String(op.strategy || "auto");
  const attempts = [];
  // 文档到底有没有落过盘 —— 这是「该不该走保存面板」的唯一硬判据。
  // 由 applescript runner 的脚本返回值带出来（NO_PATH / HAS_PATH），
  // 拿不到（自动化被拒/应用没有 document 类）就保持 null，交给窗口标题兜底。
  let docHasPath = null;
  // set_value 直写 AX 值时，应用未必立刻把文档标记为已修改；此时 cmd+s 是空操作。
  // 先等一下，让应用把脏标记刷上去，否则保存会「成功但没落盘」。
  sleepSync(op.pre_wait_ms ?? 600);

  // 菜单保存：目标应用不在前台时，peekaboo 无法后台点它的菜单栏（实测 NotFoundError），
  // 所以同一套候选要备两份——后台版与「先聚焦再点」版，后者和 cmd+s 一样会抢焦点。
  // 只试「 > 」形式：实测 peekaboo 的菜单路径不接受「文件/保存」这种写法（永远 NotFound），
  // 以前为每个候选额外生成一份 "/" 变体，等于把 6 个候选白跑成 12 次。
  const menuCands = op.menu_path ? menuPaths(op.menu_path) : SAVE_MENU_CANDS;
  const runMenu = (foreground) => {
    const tried = [];
    // --app 只接受可执行名/模糊匹配，peekaboo 明确禁止用它做变更（success:false 而 exit 0）。
    // 菜单一律走 --pid，否则这条路线永远是白跑。
    const pid = windowPid(win);
    if (!pid) return { ok: false, menu_tried: [], err: "拿不到 PID，菜单变更无法派发（先 observe 一次该窗口）" };
    for (const p of menuCands) {
      const args = ["menu", "click", "--pid", String(pid), "--path", p];
      if (foreground) args.push("--foreground");
      args.push(...BASE);
      const r = pb(args);
      tried.push({ path: p, ok: r.ok });
      if (r.ok) return { ok: true, menu_tried: tried };
    }
    return { ok: false, menu_tried: tried };
  };

  // ── 文档落盘状态探针 ──────────────────────────────────────────────
  // 以前 docHasPath 只能从「带 save 的脚本」的返回值里反推，但保存一旦被沙盒拒，
  // 整个脚本就非 0 退出（实测 -2763 / -10004），返回值拿不到 → docHasPath 永远 null，
  // 面板该不该开只能靠标题猜。改成先跑一个**只读**探针：读 path 是沙盒放行的操作，
  // 不涉及写盘，所以能稳定拿到 has_path + 真实路径，是硬信号。
  const docMemo = { done: false, has_path: null, path: null, sandboxed: null, denied: false, pid: null, bid: null };
  const docState = () => {
    if (docMemo.done) return docMemo;
    docMemo.done = true;
    // 没给 path 时（原地保存）这两个信号都用不上，不值得多付一次 osascript。
    if (!path) return docMemo;
    docMemo.pid = windowPid(win);
    // pid → bundle_id 是跨语言唯一稳定的键（中文系统的应用名是本地化的）。
    docMemo.bid = bundleIdByPid(docMemo.pid) || bundleIdOf(appName);
    // v2.5.0：沙盒判定**不再挂在 pid 上**。原来写成 `if (pid) sandboxed=...`，
    // 只要 windowPid 取不到（windowInfo 走的是 --max-elements 1 的轻量 see，
    // focused_element 经常为空），sandboxed 就恒为 null → 下面的 skip 永不触发，
    // 于是每次保存都白烧 4 次 osascript 试错（实测首存 1147ms、二存 928ms）。
    // appSandboxed 本身只用 bundleid/bundlepath，不依赖 pid，无条件调用即可。
    docMemo.sandboxed = appSandboxed(docMemo.pid, appName);
    const pr = probeDocPath(docMemo.bid ? `id "${docMemo.bid}"` : `"${appName}"`);
    if (pr.ok) {
      docMemo.has_path = pr.has_path;
      docMemo.path = pr.path;
    } else {
      docMemo.denied = !!pr.denied;
    }
    return docMemo;
  };

  const runners = {
    applescript: () => {
      const key = appName || "?";
      if (automationDenied.has(key)) {
        return { name: "applescript", skipped: true, needs_automation_permission: true, err: "该应用已确认自动化被拒，跳过", hint: "系统设置 → 隐私与安全性 → 自动化" };
      }
      // 探针顺带把 bundle id 解出来了：AppleScript 用 `id "com.apple.TextEdit"`
      // 比 `"TextEdit"` 稳（应用名随语言变，bundle id 不变）。
      const bid = docState().bid || bundleIdOf(appName);
      const target = bid ? `id "${bid}"` : `"${appName}"`;
      // 先用只读探针拿「文档有没有落盘路径」这个硬信号（不写盘，沙盒放行）。
      const st = docState();
      if (st.has_path === true) docHasPath = true;
      else if (st.has_path === false) docHasPath = false;
      // 请求路径 vs 文档当前落盘路径：
      //   true  = 同一个文件 → 这是「保存」，该用不带路径的 save d
      //   false = 另一个文件 → 这是「另存为」，必须带路径
      //   null  = 探针拿不到（自动化被拒 / 文档未落盘）
      const samePath = st.path && path ? nodePath.resolve(st.path) === nodePath.resolve(path) : null;
      // 沙盒应用写任意路径必然被静默丢弃（实测四种写法：退出 0 零字节 / -2763）。
      // 只要不是「原地保存」，这一段就没必要跑 —— 直接从候选里跳过，把活交给 panel。
      // 显式 strategy:"applescript" 时不跳：那种调用方就是要看这一步的证据。
      const sandboxBlocksScript = st.sandboxed === true && samePath !== true;
      if (path && sandboxBlocksScript && strategy === "auto") {
        return {
          name: "applescript",
          ok: false,
          skipped: true,
          skip_reason: st.has_path === false ? "sandboxed_save_as_denied" : "sandboxed_save_as_to_new_path_denied",
          app_sandboxed: true,
          doc_path_state: st.has_path === false ? "no_path" : st.has_path === true ? "has_other_path" : "unknown",
          ...(st.path ? { document_path: st.path } : {}),
          note:
            st.has_path === false
              ? "该应用启用沙盒（com.apple.security.app-sandbox + files.user-selected.read-write），文档尚未落盘。AppleScript 指定任意路径的 Save-As 属于「绕过系统文件选择器写盘」，会被静默丢弃（实测 4 种写法全无效），不是语法问题。已跳过，交给 panel 路线（保存面板是沙盒应用唯一合法写盘方式）。"
              : `这是「另存为」：目标路径 ${path} 与文档当前落盘位置不同${st.path ? `（当前 ${st.path}）` : "（探针没读到当前路径，但请求的确实是另一个文件）"}。沙盒应用的带路径 save 会被静默丢弃；而裸 save d 会把内容写回旧文件——那是调用方没要求的副作用（实测会把旧文件 mtime 改掉）。已跳过，交给保存面板。`,
        };
      }
      // 关键修复（2026-11-25 实测）：原来只有 `save document 1`，不带路径。
      // 对「未命名」文档（TextEdit 新建、大部分应用的另存为入口）这条 100% 失败，
      // 于是整条保存被迫走完 menu → foreground → menu_fg → direct：
      // 一次保存实测烧掉 19.6s，而成功的是最后的 direct（应用内缓冲与磁盘不一致）。
      // v2.5.0 再修一层：脚本不再带 if/else 分支。原来只要文档有路径就走 else 的
      // `save d`（原地保存），对「另存到新路径」的请求等于把内容偷偷写回旧文件，
      // 目标文件一个字节没有，返回值却是 exit 0 —— 副作用 + 假成功双杀。
      // 现在按 samePath 决定脚本形态，只有确认同一个文件才用不带路径的 save。
      const escAs = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      // osascript 退出 0 ≠ 文件写成了。实测（2026-11-25）：TextEdit 对
      // `save d in POSIX file "..." as «class utf8»` 返回 0，但目标路径什么也没生成，
      // 文档至今仍是「未命名.rtf」。所以每种写法都必须用文件变化复核，
      // 无效就换下一种，绝不能拿退出码当成功。
      const wrap = (body) => `tell application ${target}
  set d to document 1
  ${body}
  return "DONE"
end tell`;
      const variants = !path
        ? [{ v: "save", s: `tell application ${target} to save document 1` }]
        : samePath === true
          ? [{ v: "save_in_place", s: wrap("save d") }]
          : [
              { v: "save_as_utf8", s: wrap(`save d in POSIX file "${escAs(path)}" as «class utf8»`) },
              { v: "save_as", s: wrap(`save d in POSIX file "${escAs(path)}"`) },
              { v: "save_as_utf8_paren", s: wrap(`save d in (POSIX file "${escAs(path)}") as «class utf8»`) },
              { v: "save_as_rtf", s: wrap(`save d in POSIX file "${escAs(path)}" as «class RTF »`) },
            ];
      let lastErr = "";
      let lastExit = null;
      let earlyBreak = null;
      const tried = [];
      for (const { v, s } of variants) {
        const r = spawnSync("/usr/bin/osascript", ["-e", s], { encoding: "utf8", timeout: 10000 });
        const err = (r.stderr || "").trim();
        const denied = /-10004|-1743/.test(err);
        if (denied) automationDenied.add(appName || "?");
        if (denied) {
          tried.push({ variant: v, exit: r.status, denied: true, err: err.slice(0, 120) });
          lastErr = err;
          lastExit = r.status;
          break; // 权限被拒时换措辞没用
        }
        if (r.status === 0) {
          // 有 path 就必须用文件变化复核；没 path（原地保存）只能信退出码，
          // 但那种情况本来也由外层 waitFileChange 兜底。
          if (!path) {
            return { name: "applescript", ok: true, target, variant: v, variants_tried: [...tried, { variant: v, exit: 0 }] };
          }
          const now = fileSig(path);
          if (fileChanged(before, now)) {
            return {
              name: "applescript",
              ok: true,
              target,
              variant: v,
              changed: true,
              variants_tried: [...tried, { variant: v, exit: 0, changed: true }],
              file: { path, size: now.size, mtime: now.mtime },
            };
          }
          tried.push({ variant: v, exit: 0, changed: false, err: "osascript 退出 0 但目标文件未生成" });
          lastErr = "osascript 退出 0 但目标文件未生成（该写法被应用静默忽略）";
          lastExit = 0;
          continue;
        }
        tried.push({ variant: v, exit: r.status, changed: false, err: err.slice(0, 160) });
        lastErr = err;
        lastExit = r.status;
        // -2763「这个表达式的某部分没有结果返回」= document 1 在 Save-As 语义下拿不到
        // 可写对象。换措辞不会变好（实测四种写法全 -2763，白烧 0.9s），探针又已确认
        // 文档没落盘时直接收手，把活交给 panel。
        if (st.has_path === false && /-2763/.test(err)) {
          earlyBreak = "-2763_no_writable_document_for_save_as";
          break;
        }
      }
      return {
        name: "applescript",
        ok: false,
        target,
        variant: !path ? "save" : samePath === true ? "save_in_place" : "save_as",
        variants_tried: tried,
        exit: lastExit,
        ...(earlyBreak ? { early_break: earlyBreak, saved_ms: 600 } : {}),
        err: lastErr.slice(0, 200),
        ...(/ -10004|-1743/.test(lastErr)
          ? {
              needs_automation_permission: true,
              hint: "系统设置 → 隐私与安全性 → 自动化：允许调用方控制该应用。授权后此路径可后台保存且不抢焦点。",
            }
          : {}),
      };
    },
    menu: () => {
      if (!isFrontmost(win)) {
        return {
          name: "menu",
          ok: false,
          skipped: true,
          skip_reason: "not_frontmost",
          note: "目标应用不在前台，后台菜单点击不会生效（菜单栏属于前台应用），直接跳过省一次 800ms 等待",
        };
      }
      // 未命名文档点「保存」只是把保存面板打开，一个字节都不会写。更糟的是面板是模态
      // sheet：它会堵住后续所有路线，而 menu / menu_fg 会各自再开一个，最后两个面板 +
      // 覆盖确认框叠在一起谁也点不动（第 9 轮实测的连锁失败）。文档还没落盘时直接跳过。
      const st = docState();
      if (path && st.has_path === false) {
        return {
          name: "menu",
          ok: false,
          skipped: true,
          skip_reason: "untitled_opens_panel_only",
          note: "文档还没有落盘路径：菜单「保存」只会弹出保存面板（不写盘），而且模态面板会堵住后续路线。已跳过，交给 panel。",
        };
      }
      const out = runMenu(false);
      return { name: "menu", ...out, note: out.ok ? "" : "unverifiable 不等于失败，看文件是否变化" };
    },
    direct: () => {
      if (op.content == null) return { name: "direct", ok: false, err: "未提供 content 字段" };
      try {
        fs.writeFileSync(path, String(op.content), "utf8");
        return { name: "direct", ok: true, note: "已直接写文件；应用内缓冲区会与磁盘不一致，不要再让该应用保存，否则会覆盖。" };
      } catch (e) {
        return { name: "direct", ok: false, err: String(e?.message || e).slice(0, 160) };
      }
    },
    foreground: () => {
      const f = focusWindow(win);
      // cmd+s 是「菜单快捷键」，必须由应用层处理：窗口级投递（--window-id）会被丢弃，
      // 所以这里必须用 --app 走全局快捷键。多窗口的歧义由前面那次 focusWindow 消除。
      const r = pb(["press", op.keys || "cmd+s", "--app", appName || win.app, "--foreground", ...BASE]);
      return {
        focused_window: f.ok,
        ...(f.maybe_modal_blocked
          ? { maybe_modal_blocked: true, note_modal: "聚焦超时：窗口可能被模态对话框（如「存储为」面板）挡住，前台按键不会命中目标" }
          : {}),
        name: "foreground",
        ok: r.ok,
        focus_stolen: true,
        note: r.ok ? "该路径会把目标应用切到前台" : "未确认焦点身份，但按键可能已派发",
      };
    },
    // 最后一条 GUI 路：cmd+s 被应用吞掉（没绑快捷键 / 有自定义保存逻辑）时，
    // 直接点菜单项常常还能成。代价与 foreground 一样是抢焦点。
    menu_fg: () => {
      // 与 menu 同因：未命名文档的「保存」只会开面板，还把焦点抢走，得不偿失。
      const stFg = docState();
      if (path && stFg.has_path === false) {
        return {
          name: "menu_fg",
          ok: false,
          skipped: true,
          skip_reason: "untitled_opens_panel_only",
          note: "文档还没有落盘路径：菜单「保存」只会弹出保存面板（不写盘）。已跳过。",
        };
      }
      focusWindow(win);
      const out = runMenu(true);
      return { name: "menu_fg", ...out, focus_stolen: true, note: out.ok ? "该路径会把目标应用切到前台" : "菜单候选全部未命中" };
    },
    // 保存面板路线：沙盒应用（TextEdit 及所有只持 files.user-selected 权限的应用）
    // 唯一的合法写盘方式。菜单/快捷键只能把面板打开，路径必须由我们填。
    // 顺序：按需转纯文本 → 打开/复用面板 → ⌘⇧G 填完整路径 → 读回核对 → 点「保存」。
    panel: () => {
      const steps = [];
      if (!path) {
        return { name: "panel", ok: false, skipped: true, skip_reason: "no_path", note: "panel 必须给 save.path，否则不知道该存到哪儿" };
      }
      const pid = windowPid(win);
      if (!pid) return { name: "panel", ok: false, err: "拿不到 PID，面板按键无法派发（先 observe 一次该窗口）" };
      const dir = nodePath.dirname(path);
      const base = nodePath.basename(path);
      const ext = (nodePath.extname(base).replace(/^\./, "") || "").toLowerCase();
      const baseStem = base.replace(/\.[^.]+$/, "");
      const title0 = String(win.title || "").trim();
      const titleLooksUntitled = /^(未命名|无标题|untitled)/i.test(title0);
      // 探针给硬信号（文档的真实落盘路径）。拿不到（TCC 拒了自动化）才退回标题启发式。
      // 判据只有一条：**目标路径是不是文档当前路径**。
      //  是 → 这是「保存」，面板会变成另存副本 → 跳过，交给菜单/⌘S。
      //  否 → 这是「另存到新位置」，面板正是对的路。
      // 以前用「标题带扩展名」当判据，会把「已存为 a.txt 但要求存成 b.txt」误判为
      // 已经存好而跳过面板，结果菜单把内容写回 a.txt，b.txt 始终不存在。
      const st = docState();
      const sameFile = st.path ? nodePath.resolve(st.path) === nodePath.resolve(path) : null;
      const titleMaybeSameFile = !titleLooksUntitled && (title0 === baseStem || title0 === base);
      const alreadyThisFile = sameFile === true || (sameFile === null && titleMaybeSameFile);
      // 已有落盘路径的文档再走「保存为」= 另存一份副本，不是用户要的「保存」。
      // 仅在自动路由时跳过；显式 strategy:"panel" 说明调用方就是要另存，照做。
      if (alreadyThisFile && strategy === "auto") {
        return {
          name: "panel",
          ok: false,
          skipped: true,
          skip_reason: "already_saved_use_plain_save",
          document_path_state: sameFile === true ? "same_file" : "unknown_by_title",
          ...(st.path ? { document_path: st.path } : {}),
          window_title: title0,
          note:
            sameFile === true
              ? "探针确认该文档当前就落在这个路径上：这是「保存」而不是「另存为」，面板只会多开一个副本对话框，交给菜单/⌘S 才对。"
              : "拿不到文档真实路径（自动化被拒），按标题判断它可能已经落盘在目标路径上；走保存面板有变成「另存为副本」的风险，先交给菜单/⌘S。",
        };
      }
      const openPanel = () => {
        // 先把窗口顶到前台再找面板：应用在别的 Space / 被完全遮挡时，window list 里
        // 所有窗口都是 is_on_screen=false，会把已经开着的面板漏掉，于是又去点一次「保存为」。
        focusWindow(win);
        let pw = findSavePanel(pid);
        if (pw) {
          // 复用之前先认领：面板里的文件名初值 = 它所属文档的名字。
          // 不是我们这份文档的面板，接管过去只会把别人的文档存成我们的文件名。
          const foreignName = elVal(panelParts(pw).name);
          if (panelMatchesDoc(foreignName, title0)) {
            steps.push({ step: "reuse_open_panel", ok: true, panel_window: pw, name_at_open: foreignName });
            return pw;
          }
          const closed = cancelPanel(pid, pw, appName);
          steps.push({
            step: "cancel_foreign_panel",
            ok: closed,
            panel_window: pw,
            name_at_open: foreignName,
            document_title: title0,
            note: "这个保存面板属于另一个文档（初值文件名与当前文档不符），接管会导致把别的文档存到本路径；已先取消再重新开。",
          });
          if (!closed) return { error: "有一个不属于当前文档的保存面板关不掉，按键会被它全部吃掉", foreign_panel: pw };
        }
        const cm = menuClickPid(pid, PANEL_MENU_CANDS, true);
        steps.push({ step: "open_save_as", ok: cm.ok, menu_path: cm.path || null });
        if (!cm.ok) return { error: "菜单里找不到「保存为 / 另存为」入口", menu_tried: cm.tried };
        // 等面板真的出现。原来是手写的「14 次 × 150ms」轮询 —— 和 until() 干的是
        // 同一件事，只是没复用，于是它既不在 lint 视野里，也没有统一的超时语义。
        const pwWait = until(() => findSavePanel(pid), { timeout: 2100, interval: 150, label: "save_panel_open" });
        pw = pwWait.value;
        return pw || { error: "点了「保存为」但没等到保存面板出现", waited_ms: pwWait.waited_ms };
      };
      // 先把「不属于本文档的保存面板」清掉。两个理由：
      //   ① 模态 sheet 会吃掉之后所有按键（上一轮的失败会连锁污染这一轮）；
      //   ② 它挡着的时候下面「格式 > 制作纯文本」根本进不来，富文本文档就会
      //      以 x.txt.rtf 落盘（静默改名）—— 实测：残留面板让整次保存判死。
      {
        const prePanel = findSavePanel(pid);
        if (prePanel) {
          const preName = elVal(panelParts(prePanel).name);
          if (!panelMatchesDoc(preName, title0)) {
            const closed = cancelPanel(pid, prePanel, appName);
            steps.push({
              step: "cancel_foreign_panel",
              ok: closed,
              panel_window: prePanel,
              name_at_open: preName,
              document_title: title0,
              note: "面板里的文件名初值与当前文档不符：它属于另一个文档，接管会把那份文档存到本路径。已先取消。",
            });
            if (!closed) return { name: "panel", ok: false, steps, err: "有一个不属于当前文档的保存面板关不掉，后续按键会被它全部吃掉", foreign_panel: prePanel };
          }
        }
      }
      // 富文本 → 纯文本。必须在开面板之前做：面板是模态 sheet，开着时文档命令进不来。
      // 不转的话 TextEdit 会把请求的 x.txt 写成 x.txt.rtf（静默，无任何确认框）。
      // 面板已经开着（上一条 menu 路线留下的）时就不要动文档了，直接接手填面板。
      if (PLAIN_EXT.has(ext) && op.keep_rich_format !== true && !findSavePanel(pid)) {
        const pm = menuClickPid(pid, PLAIN_MENU_CANDS, true);
        steps.push({
          step: "make_plain_text",
          // 找不到这一项**不是失败**：它只在文档确实是富文本时出现，纯文本文档里是隐藏的。
          // v2.4.9 曾把它记成 ok:false + skipped:true，成功路径里留一条 ok:false 很容易
          // 被下游当成「有一步挂了」，这里改成 ok:true + converted/skipped 两个明确字段。
          ok: true,
          converted: pm.ok,
          menu_path: pm.path || null,
          ...(pm.ok ? {} : { skipped: true, note: "菜单里没有「制作纯文本」：文档很可能已经是纯文本（该项只在富文本时出现），不影响保存" }),
        });
        // 无判据：菜单触发的「富文本 → 纯文本」转换没有任何可轮询的 AX 标志，
        // 只能给转换留时间。它失败也不会更糟：下面 panel 路线会自己校验落盘扩展名。
        if (pm.ok) sleepSync(250);
      }

      const pw = openPanel();
      if (!pw || pw.error) return { name: "panel", ok: false, steps, err: pw?.error || "无法打开保存面板", menu_tried: pw?.menu_tried };

      // 面板刚出现时先记一份原始字段，便于判断「GoTo 到底生效了没有」。
      // 注意这是**填之前**的状态：where 常是应用上次用过的目录，不代表目标目录，
      // 真正决定成败的是下面 panel_filled 那一步的读回值。
      const p0 = panelParts(pw);
      const nameBefore = elVal(p0.name);
      steps.push({ step: "panel_opened", ok: true, panel_window: pw, name_at_open: nameBefore, where_at_open: elVal(p0.where) });

      // 文档正文的 AX 文本（部分应用的树里会和面板同处一棵，读面板时顺手就有）。
      // 用途只有一个：确认我们粘的那串路径没有掉进正文里。
      const docTextOf = (els) => {
        const t = (els || []).find((e) => /First Text View/i.test(String(e?.identifier || "")));
        return t ? String(t.value ?? t.label ?? "") : "";
      };
      const docTextBefore = docTextOf(p0.els || []);
      const fill = () => {
        pidPress(pid, "cmd+shift+g");
        // 等 GoTo 层真的出现，而不是猜 450ms。第一次轮询往往就命中（80~200ms 就返回），
        // 真没出现时也能在 1.2s 内给出准话，而不是继续盲按、把路径粘进正文。
        const gotoReady = until(() => findGoToSheet(pid), { timeout: 1200, interval: 150, label: "goto_sheet" });
        // 面板在 GoTo 期间消失（应用崩了/被别的东西关掉）时，后面的 paste 会直接
        // 落进文档正文，并被自动保存 —— 实测把一份 98 字节的文件改成了 167 字节的垃圾。
        // 这类「工具把人文件写坏」比保存失败严重一个量级，所以宁可这轮不填。
        if (!gotoReady.settled && findSavePanel(pid) === null) return { lost_panel: true, els: [] };
        // GoTo 的路径框会预填上一次的/当前目录的内容，直接 paste 是「插入」——
        // 实测粘出过 `/tmp/a/x.txt/tmp/a/` 这种两条路径拼接的结果。
        // 先 ⌘A 全选再粘，才是替换。
        const goto0 = gotoReady.value || findGoToSheet(pid);
        if (goto0) {
          pidPress(pid, "cmd+a");
          // 无法用状态判定：⌘A 只改选区、不改 field 的 value，读回来和按之前一模一样。
          // 这里只能给键盘事件留处理时间（120ms 是本机实测的安全下限）。
          sleepSync(120);
        }
        pidPaste(pid, path);
        // 无判据：确认「粘贴已落地」要再读一次 axTree（数百 ms），比等 300ms 更贵。
        // 真正决定成败的是下面 Return 前那次读回，这里只保证 paste 已进入事件队列。
        sleepSync(300);
        // 按回车之前先读一遍路径框：路径不存在时 Return 不会关掉 GoTo，
        // 而是留在原地带着错误状态，之后所有点击都落到这层 sheet 上。
        const goto1 = findGoToSheet(pid);
        const typed = goto1?.field ? elVal(goto1.field) : "";
        pidPress(pid, "Return");
        // 等 GoTo 层真的收掉。收不掉 = 路径不被接受（目录不存在），这层 sheet 必须清场，
        // 否则它会静默吃掉后面所有按键。正常接受时 300~600ms 内就关，所以 1s 还没关
        // 就已经是「不被接受」了 —— 不能等到 2.5s，那会把失败路径白白拖长 1.8s。
        const gone = until(() => !findGoToSheet(pid), { timeout: 1000, interval: 120, label: "goto_dismissed" });
        const gotoStill = gone.settled ? null : findGoToSheet(pid);
        return { ...panelParts(pw), goto_typed: typed, goto_failed: !!gotoStill, goto_wait_ms: gotoReady.waited_ms + gone.waited_ms };
      };
      let p = fill();
      if (p.lost_panel) {
        return { name: "panel", ok: false, steps, err: "填面板前保存面板已消失（拒绝继续按键，以免路径粘进文档正文）" };
      }
      // GoTo 没接受这个路径（目录不存在 = 最常见）：先把这层 sheet 收掉，
      // 再撤面板，然后如实报错。绝不能带着 GoTo 继续点「保存」——
      // 那会点空，并把一层模态留在屏幕上吞掉后续所有按键。
      if (p.goto_failed) {
        const typedNow = p.goto_typed || "";
        for (let i = 0; i < 2; i++) {
          const g = findGoToSheet(pid);
          if (!g) break;
          pidPress(pid, "Escape");
          until(() => !findGoToSheet(pid), { timeout: 900, interval: 120, label: "goto_cleanup_escape" });
        }
        const closed = cancelPanel(pid, pw, appName);
        steps.push({
          step: "goto_failed",
          ok: false,
          typed: typedNow,
          requested_dir: dir,
          panel_closed: closed,
          note: "「前往文件夹」不接受这个路径（通常是目录不存在）。已收掉 GoTo 与保存面板，没有点「保存」。",
        });
        return {
          name: "panel",
          ok: false,
          steps,
          panel_closed: closed,
          goto_typed: typedNow,
          requested: { dir, base },
          err: `保存面板的「前往文件夹」不接受目录 ${dir}（目录可能不存在）。已清理，未写盘。`,
          hint: "先确认目标目录存在（可以用 mkdir），或者把 path 指到一个已存在的目录下。",
        };
      }
      let nameNow = elVal(p.name);
      let whereNow = elVal(p.where);
      // 粘贴落错地方的自查：名字没变 + 正文里多出了这串路径 = 路径进了文档。
      // 立刻撤销并把这次动作标出来，绝不带着被污染的文档继续点「保存」。
      const leaked = () => {
        if (nameNow !== nameBefore) return false;
        const after = docTextOf(p.els || []);
        return after.length > docTextBefore.length && after.includes(path) && !docTextBefore.includes(path);
      };
      let leakRecovered = null;
      if (leaked()) {
        pidPress(pid, "cmd+z");
        // 无判据：撤销是异步的，而确认它生效要读一次 panelParts（一次 axTree，数百 ms），
        // 比等 400ms 更贵。这里只是给撤销留时间，紧接着的读回才是真判据。
        sleepSync(400);
        const pz = panelParts(pw);
        const afterUndo = docTextOf(pz.els || []);
        leakRecovered = !afterUndo.includes(path);
        steps.push({
          step: "input_leaked_into_document",
          ok: false,
          recovered_by_undo: leakRecovered,
          note: "⌘⇧G 没有打开「前往文件夹」，粘贴的路径落进了文档正文（面板没拿到焦点时会发生）。已按 ⌘Z 撤销。",
        });
        if (!leakRecovered) {
          return {
            name: "panel",
            ok: false,
            steps,
            document_modified_by_tool: true,
            err: "粘贴的路径落进了文档正文且撤销失败：文档内容已被改动，请人工检查后再操作。",
            hint: "应用此刻不是前台时最容易发生；先确认应用在前台、焦点在文档窗口上，再重试保存。",
          };
        }
        p = fill();
        if (p.lost_panel) return { name: "panel", ok: false, steps, err: "撤销后保存面板消失" };
        nameNow = elVal(p.name);
        whereNow = elVal(p.where);
      }
      // GoTo 没吃进去（字段没变）时重试一次：sheet 动画期间按键会被吞，这是实测过的。
      if (p.name && nameNow === nameBefore) {
        p = fill();
        nameNow = elVal(p.name);
        whereNow = elVal(p.where);
        steps.push({ step: "goto_retry", ok: true, name: nameNow, where: whereNow });
      }

      // 读回核对：只比主干（去扩展名）。应用会在保存时自己补扩展名，
      // 所以字段里显示 panel-md 而落盘是 panel-md.md 属于正常。
      const stemOk = nameNow.replace(/\.[^.]+$/, "") === baseStem || nameNow === base;
      const dirOk = !whereNow || dir.endsWith(whereNow) || whereNow === nodePath.basename(dir);
      // 这一步才是「面板真的填对了」的证据，必须进 steps，否则调用方只能看到
      // 填之前的原始字段（where 往往是应用上次用过的目录），无法自证。
      steps.push({
        step: "panel_filled",
        ok: stemOk && dirOk,
        name: nameNow,
        where: whereNow,
        requested: { dir, base },
        stem_ok: stemOk,
        dir_ok: dirOk,
      });
      if (!stemOk || !dirOk) {
        // 主干都不对 = 面板把名字/目录改掉了，硬点「保存」只会存出一个错名字的文件。
        // 先撤掉面板（否则模态 sheet 会卡住后续所有按键），再如实上报。
        const closed = cancelPanel(pid, pw, appName);
        return {
          name: "panel",
          ok: false,
          steps,
          panel_window: pw,
          name_field: nameNow,
          where_popup: whereNow,
          requested: { dir, base },
          format_forced_extension: !stemOk,
          panel_closed: closed,
          err: !stemOk
            ? `保存面板把文件名改成了「${nameNow}」（请求 ${base}）：该应用的文档格式在强制扩展名，且没有「制作纯文本」可用。`
            : `保存面板的「位置」是「${whereNow}」，与目标目录 ${dir} 不一致，GoTo 没生效。`,
        };
      }

      // 点「保存」。按钮 identifier 稳定是 OKButton。
      // 两处实测修正（2026-11-25 第 9 轮）：
      //   ① 必须带 --window-id。少它 peekaboo 会回 "final target identity validation
      //      failed"（soft），而事件根本没落到这个 sheet 上；
      //   ② 「被拒」≠「没发生」。occluded 拒绝回执下保存其实已经执行了（覆盖确认框都弹出来了）。
      //      所以先点一次 → 看结果 → 只有既没变文件、也没弹确认框时才升级前台重点，
      //      避免白烧 7–12s。
      const p2 = panelParts(pw);
      const clickSaveOnce = (foreground) => {
        const p = panelParts(pw);
        if (!p.ok) return { ok: false, missing: true, parts: p };
        const args = ["click", "--on", String(p.ok.id), "--snapshot", String(p.snapshot_id || "latest"), "--window-id", String(pw)];
        if (foreground) args.push("--foreground");
        const r = pb([...args, "--json", ...BASE], foreground ? 20000 : 12000);
        return { ok: r.ok || r.soft, soft: r.soft, refused: r.explicitFail, msg: r.refusalMsg || "", parts: p, ms: r.ms };
      };
      let cr = p2.ok ? clickSaveOnce(false) : { ok: false, missing: true, parts: p2 };
      let escalated = null;
      const clickSaveStep = cr.missing
        ? { step: "click_save", ok: true, via: "Return", note: "面板没有 OKButton，退回回车（派发成功与否由文件变化判定）" }
        : {
            step: "click_save",
            ok: cr.ok,
            // 面板点完就消失，peekaboo 常报「已派发但无法复核」，这一步不能因此判死：
            // 写盘与否由下面的文件变化复核说了算。
            ...(cr.ok ? {} : { dispatched_unverified: cr.soft, err: cr.msg || "点击「保存」未拿到确认回执" }),
            via: "OKButton",
            window_scoped: true,
            element: cr.parts?.ok?.id || p2.ok?.id,
            label: elVal(cr.parts?.ok || p2.ok),
            ms: cr.ms,
          };
      steps.push(clickSaveStep);
      if (cr.missing) pidPress(pid, "Return");

      // 第一段等待：正常写盘 <600ms；覆盖场景下这里会等到确认框。
      // 用 waitFileChange 而不是「12 次 ×150ms」手写轮询：命中即返回，没命中才等满。
      let now = waitFileChange(before, path, 1800, 150);
      // 目标文件已存在时，点「保存」会再弹一层「已存在，要替换它吗？」确认框。
      // 这层 sheet 挂在文档窗口上（不是独立窗口），只能扫 AX 按按钮文案找。
      // 不处理它的后果：文件不变 → 整条保存判失败，还留一个吃按键的模态框。
      // 只在「确实点了保存但文件没变」时才找，成功路径零开销。
      // 返回 true 表示「确实遇到过确认框」（不管点没点掉），用来决定要不要再升级前台。
      const tryConfirmOverwrite = (extra = {}) => {
        if (fileChanged(before, now)) return false;
        const rc = clickReplaceButton(pid, appName, base);
        if (rc.ok) {
          steps.push({
            step: "confirm_overwrite",
            ok: true,
            button: rc.label,
            window: rc.window,
            // 唯一判据：按钮真的从 AX 里消失了（不是回执说成功）
            verified_by: rc.verified_by,
            via: rc.via,
            tries: rc.tries,
            ...extra,
          });
          now = waitFileChange(before, path, 6000, 150);
          return true;
        }
        if (rc.still_open) {
          // 绝不允许「点了但没点掉」被记成成功 —— 第 9 轮就是这里报的假成功。
          steps.push({
            step: "confirm_overwrite",
            ok: false,
            still_open: true,
            tries: rc.tries,
            err: "覆盖确认框没被点掉（按钮仍在 AX 里）：文件没有被替换，不能按成功计。",
            ...extra,
          });
          return true;
        }
        if (rc.foreign_alert) {
          // 屏幕上那个确认框属于另一个文件。绝不点它：点下去是往别人的文件里写东西。
          steps.push({
            step: "confirm_overwrite",
            ok: false,
            skipped: true,
            foreign_alert: true,
            expected: rc.expected,
            alert_text: rc.alert_text,
            err: "屏幕上的覆盖确认框属于另一个文件，已拒绝点击（点它会改坏那个文件）。",
            ...extra,
          });
          return true;
        }
        // 非最终轮不记这条：确认框可能只是还没弹出来（实测首段 1.2s 有时不够），
        // 先记「跳过」再记「成功」会让 steps 自相矛盾，也让调用方以为跳过了。
        if (extra.final) {
          steps.push({
            step: "confirm_overwrite",
            ok: true,
            skipped: true,
            note: "文件没变，但也没找到「替换/Replace」确认框 —— 大概率不是覆盖场景，或应用把覆盖确认做成了别的形式。",
            ...extra,
          });
        }
        return false;
      };
      let sawAlert = tryConfirmOverwrite();
      // 到这儿还什么都没有 → 才值得升级前台重点一次「保存」。
      if (!fileChanged(before, now) && !cr.missing && !sawAlert) {
        focusWindow(win);
        const c2 = clickSaveOnce(true);
        escalated = { first_refusal: String(cr.msg || "未确认").slice(0, 160), ok: c2.ok, ms: c2.ms };
        cr = c2;
        clickSaveStep.ok = c2.ok;
        clickSaveStep.escalated_foreground = escalated;
        now = waitFileChange(before, path, 1800, 150);
        if (!fileChanged(before, now)) sawAlert = tryConfirmOverwrite({ after_foreground_retry: true, final: true });
      }
      // 收尾等面板真的消失再判定（sheet 关闭动画 + AX 缓存刷新有几十到几百毫秒延迟）。
      const panelGone = until(() => findSavePanel(pid) === null, { timeout: 900, interval: 150, label: "panel_close_tail" }).settled;
      const sibling = fileChanged(before, now) ? null : siblingJustCreated(dir, base, path);
      // v2.5.0：文件已经变了就回头把 click_save 上那条「已派发但无法复核」的 err 收掉。
      // 面板点完即消失，peekaboo 拿不到回执属于预期；但成功路径里留一条 err 文案
      // （"final target identity validation failed"）会让人误判成失败——上一轮模型
      // 就专门声明「未凭 click_save 回执判定」。保留 dispatched_unverified 这个事实字段，
      // 只把 err 降级成 note 并标明最终由 file_sig 定案。
      if (fileChanged(before, now)) {
        const cs = steps.find((s) => s.step === "click_save");
        if (cs) {
          if (cs.err) {
            delete cs.err;
            cs.note = "点击已派发（回执本身无法复核，这是 sheet 消失导致的预期现象）；文件已按 file_sig 变化，按成功计。";
          }
          // 归一化：这一步的目的是「把内容交给应用去写」，文件变了就等于达成了。
          // 回执被拒 / 需要升级前台重试都不改变这个事实，留着 ok:false 只会让
          // 调用方在成功路径里看到一条失败（第 9 轮模型就专门为此写了说明）。
          if (cs.ok !== true) {
            cs.receipt_ok = false;
            cs.ok = true;
            cs.resolved_by = "file_sig";
          }
        }
      }
      return {
        name: "panel",
        ok: fileChanged(before, now),
        steps,
        panel_window: pw,
        name_field: nameNow,
        where_popup: whereNow,
        panel_closed: panelGone,
        ...(fileChanged(before, now) ? {} : { file: { path, ...now } }),
        // 最危险的假成功：请求 x.txt、实际落成 x.txt.rtf。必须点名。
        ...(sibling ? { file_created_as: sibling.full, file_created_size: sibling.sig.size } : {}),
      };
    },
  };

  // 路线顺序：给了 content 就把 direct 放进兜底位——GUI 各路全不通时，
  // 「内容确实落盘」比「必须由应用自己保存」更重要（代价是应用内缓冲区与磁盘不一致）。
  const explicit =
    strategy !== "auto" && strategy.includes(",")
      ? strategy.split(",").map((s) => s.trim()).filter(Boolean)
      : null;
  // 路线顺序：applescript 排第一。
  // 曾经为了「绝不抢焦点」把 menu 放第一位，实测是错的：
  //   ① 后台点菜单对多数应用根本不生效（菜单栏属于前台应用），代价是一路试完才降级；
  //   ② 即使生效也要试多个候选，TextEdit 实测从 3.35s 拖到 5.23s；
  //   ③ applescript 不激活窗口，TextEdit 上实测 100ms 就落盘，比菜单快一个数量级。
  // 自动化被拒（-10004/-1743）时 applescript 会立刻失败并拉黑该应用，退到 menu 不亏。
  const order = explicit
    ? explicit
    : strategy === "auto"
      ? [
          "applescript",
          // 面板路线必须排在「菜单」之前，理由有两条：
          //   ① 未命名文档点「保存」本来就会弹出保存面板，menu 只是替我们开个面板、并不写盘；
          //   ② 面板是模态 sheet，一旦开着就没法再执行「格式 > 制作纯文本」，
          //      于是富文本会以 x.txt.rtf 落盘（静默改名）。让 panel 先跑，它能在开面板前把格式转好。
          ...(path ? ["panel"] : []),
          "menu",
          "foreground",
          "menu_fg",
          ...(path && op.content != null ? ["direct"] : []),
        ]
      : [strategy];
  const stealFlags = (name) =>
    name === "foreground" || name === "menu_fg" || name === "panel"
      ? { degraded: true, focus_stolen: true, reason: name === "panel" ? "save_panel_requires_foreground" : "gui_save_requires_foreground" }
      : {};
  for (const name of order) {
    const fn = runners[name];
    if (!fn) continue;
    // 每条路线都要带耗时：模型两次反馈「attempts 里没有 ms，7.5s 不知道花在哪」。
    // 归因不明的慢，等于没法优化。
    const tA = Date.now();
    const att = fn();
    att.ms = Date.now() - tA;
    attempts.push(att);
    // 跳过 ≠ 成功。实测坑（2026-11-25）：panel 因为「文档已有路径」被跳过，
    // 而 TextEdit 的自动保存刚好在这 800ms 里把文件改了，于是这条根本没动的路线
    // 被记成 strategy_used:"panel" —— 纯粹的假归因，会让后面的优化全部找错方向。
    // 处理：跳过就重新取基线（把自动保存造成的改动算作「已经发生过的」），
    // 后面的路线必须自己再改一次文件才算数。
    if (att.skipped) {
      if (path) {
        before = fileSig(path);
        ctx.watch.set(path, before);
      }
      continue;
    }
    if (path) {
      // 轮询而不是干睡：applescript 成功时文件通常 100ms 内就变了，
      // 以前固定等 800ms 是整条保存里最大的一块白等。
      const now = waitFileChange(before, path, op.wait_ms ?? 800);
      if (fileChanged(before, now)) {
        return {
          ok: true,
          strategy_used: name,
          fallback_used: attempts.length > 1,
          routes_tried: attempts.map((a) => a.name),
          attempts,
          // 成功那条路线的细节（panel 的 steps / name_field / panel_closed 等）也摊到顶层，
          // 否则模型只看 strategy_used 就得再去 attempts 里翻——它连续两轮都在找 steps。
          strategy_detail: attempts[attempts.length - 1],
          ...stealFlags(name),
          ...(inferred ? { path_inferred: path, path_from: "watch" } : {}),
          file: { path, changed: true, mtime: now.mtime, size: now.size },
          verified_by: "file_sig",
        };
      }
      continue;
    }
    sleepSync(op.wait_ms ?? 800);
    if (attempts[attempts.length - 1].ok) {
      return {
        ok: true,
        strategy_used: name,
        fallback_used: attempts.length > 1,
        routes_tried: attempts.map((a) => a.name),
        attempts,
        ...stealFlags(name),
        verified_by: "exit_code_only",
        verified: false,
        unverified: true,
        note: "未提供 path 也没有 watch，无法校验是否真落盘；给 save.path 或 act.watch 才能验真。",
      };
    }
  }

  const now = path ? fileSig(path) : null;
  const perm = attempts.find((a) => a.needs_automation_permission);
  const setValueUnsaved = !!ctx.lastSetValue && !op.nudged;
  const directTried = order.includes("direct");
  const panelAtt = attempts.find((a) => a.name === "panel");
  // 收尾必做：整条链跑完后如果还留着一个保存面板，那是个模态 sheet，
  // 会静默吃掉后续所有按键（历史上最贵的一类坑）。能撤就撤，并如实记录。
  let leftoverPanelClosed;
  {
    const pid = windowPid(win);
    if (pid) {
      const lp = findSavePanel(pid);
      if (lp) leftoverPanelClosed = cancelPanel(pid, lp, appName);
    }
  }
  // 覆盖确认框也是模态：只在「这次确实遇到过替换确认、但文件还是没变」时收尾，
  // 且只点「取消」——绝不替用户确认覆盖。别的一概不碰（可能是用户自己开着的对话框）。
  // 必须点它自己的「取消」按钮：`dialog click` 对这种嵌在文档窗口里的 sheet 无效，
  // 而且确认框盖在面板上时先关面板也关不掉（实测 leftover_panel_closed:false）。
  let leftoverAlertDismissed;
  if (attempts.some((a) => (a.steps || []).some((s) => s.step === "confirm_overwrite" && !s.skipped))) {
    const pid = windowPid(win);
    if (pid) {
      const found = findReplaceButton(pid);
      if (found.ok) {
        const t = (() => {
          try {
            return axTree({ window_id: found.window }, 80);
          } catch {
            return { els: [] };
          }
        })();
        const cancelBtn = (t.els || []).find(
          (e) => /button/i.test(String(e.role || "")) && /^(取消|Cancel)$/.test(String(e.label || "").trim()) && String(e.identifier || "").startsWith("action-button"),
        );
        if (cancelBtn) {
          pb(["click", "--on", String(cancelBtn.id), "--snapshot", String(found.snapshot_id || "latest"), "--window-id", String(found.window), "--json", ...BASE], 12000);
          until(() => replaceAlertAlive(appName).alive === false, { timeout: 1000, interval: 150, label: "leftover_alert_cancel" });
        }
        leftoverAlertDismissed = replaceAlertAlive(appName).alive === false;
      } else {
        leftoverAlertDismissed = true;
      }
    }
  }
  // 确认框收掉之后再退一次面板（上一段可能因为确认框挡着而失败）。
  if (leftoverPanelClosed === false) {
    const pid = windowPid(win);
    const lp = pid ? findSavePanel(pid) : null;
    if (lp) leftoverPanelClosed = cancelPanel(pid, lp, appName);
  }
  // 未命名文档的 Save-As 是这条链上最脆的一段：菜单/快捷键都只是把「存储为」面板打开，
  // 面板不会自己填路径；applescript 的 save...in 还有「退出 0 但什么都不写」的情形。
  // 全部失败时必须把可执行的下一条路直接给出来，别让模型去猜。
  const applescriptIgnored = (attempts.find((a) => a.name === "applescript")?.variants_tried || []).some(
    (v) => v.exit === 0 && v.changed === false,
  );
  return {
    ok: false,
    strategy_tried: order,
    fallback_exhausted: true,
    attempts,
    ...(path && !directTried
      ? {
          next_route: {
            op: "save",
            strategy: "direct",
            path,
            content: "…把要写入的完整文本放这里…",
          },
          next_route_hint:
            "GUI 保存路线已全部试过且文件未变。还有一条不依赖应用保存能力的路：strategy:\"direct\" + content 直接写盘（写完不要让该应用再保存，否则会用旧缓冲覆盖）。",
        }
      : {}),
    ...(applescriptIgnored
      ? {
          applescript_no_effect: true,
          note_applescript:
            "applescript 的 Save-As 被应用静默忽略（osascript 退出 0 但目标文件未生成，已逐种写法复核）。未命名文档请直接用 strategy:\"direct\" + content，或先用菜单「存储为」把文档落成有路径的文件，再走普通 save。",
        }
      : {}),
    ...(setValueUnsaved
      ? {
          likely_cause: "set_value_not_marked_dirty",
          fix_hint:
            "上一次用的是 set_value（直写 AX value），它不会让应用把文档标记为已修改，因此 cmd+s 是空操作。两种解法：①set_value 加 mark_dirty:true（写完后自动按一次方向键触发真实编辑）；②改用 press cmd+a + paste 走真实键盘路径。",
        }
      : {}),
    ...(perm ? { needs_automation_permission: true, permission_hint: perm.hint } : {}),
    ...(panelAtt && panelAtt.format_forced_extension
      ? {
          panel_forced_extension: true,
          note_panel: `保存面板把文件名改成了「${panelAtt.name_field}」，说明该应用的文档格式在强制扩展名，且没有可用的「制作纯文本」菜单。两条路：①先手动把文档转成纯文本（TextEdit：格式 > 制作纯文本）再存；②用 strategy:"direct" + content 直接写盘。`,
        }
      : {}),
    ...(path ? { file: { path, changed: false, mtime: now.mtime, size: now.size } } : {}),
    ...(leftoverPanelClosed !== undefined ? { leftover_panel_closed: leftoverPanelClosed } : {}),
    ...(leftoverAlertDismissed ? { leftover_alert_dismissed: true } : {}),
    reason: path
      ? `保存路线 ${order.join(" → ")} 全部试过，文件未变化。可能原因：①该应用不支持后台保存（沙盒应用必须走保存面板，AppleScript 指定路径会被静默丢弃，退出码仍是 0）；②同应用开了多个窗口，前台按键作用到了别的窗口（已聚焦仍未命中）；③set_value 后应用未及时标脏，可加大 pre_wait_ms 重试。${directTried ? "direct 也已尝试并失败（检查路径权限）。" : "兜底：strategy:\"direct\" + content 直写文件。"}`
      : "未提供 path 且策略未返回成功。",
  };
}

const MUTATING_OPS = new Set([
  "click", "double_click", "right_click", "triple_click", "click_text",
  "paste", "press", "key", "type", "scroll", "drag", "menu", "set_value", "save",
]);

// 高危动作 5 级安全分类标准（参考 google-gemini/computer-use-preview 安全确认规范）：
//   1. captcha_antibot        — 硬拦截（hard_block）：即便 allow_risky:true 也不放行，必须交由用户手动完成
//   2. financial_payment      — 涉钱/支付/下单/转账：需用户确认 + allow_risky:true
//   3. irreversible_destructive — 删除/清空/格式化/卸载/注销：需用户确认 + allow_risky:true
//   4. external_communication — 对外发送/发布/提交/群发：需用户确认 + allow_risky:true
//   5. auth_credentials       — 登录/密码/授权/2FA：需用户确认 + allow_risky:true
const RISK_RULES = [
  {
    category: "captcha_antibot",
    level: "hard_block",
    allow_override: false,
    re: /(验证码|人机验证|滑块验证|安全验证|点选验证|图形验证|captcha|recaptcha|hcaptcha|turnstile|verify you are human|i am not a robot)/i,
  },
  {
    category: "financial_payment",
    level: "confirm",
    allow_override: true,
    re: /(付款|支付|立即购买|确认下单|下单|转账|充值|订阅|扣款|结账|pay now|purchase|checkout|transfer|billing|subscribe)/i,
  },
  {
    category: "irreversible_destructive",
    level: "confirm",
    allow_override: true,
    re: /(永久删除|删除|清空|格式化|抹掉|卸载|注销|销毁|移除|清零|恢复出厂|移到废纸篓|移至废纸篓|废纸篓|delete|erase|format|uninstall|destroy|wipe|purge|empty trash|move to trash)/i,
  },
  {
    category: "external_communication",
    level: "confirm",
    allow_override: true,
    re: /(群发|发送|发布|提交|邮寄|转发|send|publish|submit|broadcast)/i,
  },
  {
    category: "auth_credentials",
    level: "confirm",
    allow_override: true,
    re: /(登录|登入|授权|密码|双重认证|二次验证|允许访问|sign in|log in|login|password|2fa|otp|authorize|grant access)/i,
  },
];

function labelMap(sigLines) {
  const map = {};
  for (const l of sigLines || []) {
    const m = l.match(/^(elem_\d+)\s+\[[^\]]*\]\s*(.*)$/);
    if (!m) continue;
    const q = m[2].match(/"([^"]+)"/);
    if (q) map[m[1]] = q[1];
  }
  return map;
}

function riskOf(op, labels) {
  const cand = [];
  if (op.on && labels[op.on]) cand.push(labels[op.on]);
  if (op.label) cand.push(String(op.label));
  if (op.text) cand.push(String(op.text));
  if (op.path) cand.push(String(op.path));
  if (op.keys) cand.push(Array.isArray(op.keys) ? op.keys.join("+") : String(op.keys));
  // 按严重级别顺序匹配（hard_block 优先于 confirm）
  for (const rule of RISK_RULES) {
    for (const c of cand) {
      const m = c.match(rule.re);
      if (m) {
        return {
          category: rule.category,
          level: rule.level,
          allow_override: rule.allow_override,
          target: c.slice(0, 40),
          hit: m[1],
        };
      }
    }
  }
  return null;
}

function describeOp(op) {
  if (op.on) return `on ${op.on}`;
  if (op.at) return `at ${op.at.x},${op.at.y}`;
  if (op.path) return `menu ${op.path}`;
  if (op.keys) return `key ${Array.isArray(op.keys) ? op.keys.join("+") : op.keys}`;
  if (op.text) return `text ${String(op.text).slice(0, 20)}`;
  return "";
}

function runOps(win, ops, ctx) {
  const log = [];
  let mutated = false;
  let beforeHash = ctx.preSig ? ctx.preSig.hash : axSignature(win).hash;
  ctx.preSig = null;
  ctx.beforeHash = beforeHash;

  const labels = ctx.labels || {};

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] || {};
    const kind = op.op;
    let res;

    if (ctx.deadline && Date.now() > ctx.deadline) {
      log.push({ i, op: kind, skipped: true, reason: "超出本次调用时限 max_ms" });
      return {
        ok: false,
        stopped_at: i,
        log,
        mutated,
        timed_out: true,
        reason: `超出 max_ms 时限，已在第 ${i} 步中止（剩余 ${ops.length - i} 步未执行）`,
      };
    }

    if (MUTATING_OPS.has(kind)) {
      const risk = kind === "save" ? null : riskOf(op, labels);
      if (risk && (!ctx.allowRisky || !risk.allow_override)) {
        log.push({ i, op: kind, blocked: true, risk, target: risk.target });
        const hardBlocked = !risk.allow_override;
        return {
          ok: false,
          blocked: true,
          needs_confirmation: !hardBlocked,
          hard_blocked: hardBlocked,
          risk_category: risk.category,
          risk_level: risk.level,
          stopped_at: i,
          log,
          mutated,
          reason: hardBlocked
            ? `硬拦截人机验证/CAPTCHA 动作「${risk.target}」（分类 ${risk.category}，命中 ${risk.hit}）。严禁自动绕过，请交由用户在界面手动完成。`
            : `拦截高危动作「${risk.target}」（分类 ${risk.category}，命中 ${risk.hit}）。请先向用户确认，无误后以 allow_risky:true 重试同一批 ops。`,
        };
      }
      if (ctx.dryRun) {
        log.push({
          i,
          op: kind,
          dry_run: true,
          would: describeOp(op),
          risk: risk ? { category: risk.category, level: risk.level, target: risk.target, hit: risk.hit } : null,
        });
        continue;
      }
      mutated = true;
    }

    const _fBefore = frontNow();
    switch (kind) {
      case "click":
      case "double_click":
      case "right_click":
      case "triple_click": {
        const o = { ...op };
        if (kind === "double_click") o.double = true;
        if (kind === "right_click") o.right = true;
        if (kind === "triple_click") o.triple = true;
        mutated = true;
        const hashBefore = beforeHash;
        const hasCoord = !!(o.at || typeof o.x === "number");
        // 便宜的预判：元素 id 不在本窗口 AX 树里时，peekaboo 会磨 10s 才报 not found。
        // 先重读一次树（~1s），确认真的没有就立刻返回，别把 20s 时间花在必败的换路上。
        // 只在调用方没自带 snapshot 时做：自带 snapshot 时 id 应按那份快照解析，不能拿别的树否定它。
        if (o.on && !o.snapshot && ctx.preSigLines && !linesHave(ctx.preSigLines, o.on) && !hasCoord) {
          const fsnap = freshSnapshot(win);
          if (fsnap.snapshot_id && !linesHave(fsnap.lines, o.on)) {
            res = {
              ok: false,
              route_aborted: true,
              why: "element_id_not_in_window",
              routes_tried: [],
              error: `元素 ${o.on} 不在该窗口当前 AX 树中（已重读一次确认）。`,
              hint: "先用 observe 重新取元素 id（标注图上的编号），或改用坐标 at:{x,y}（窗口相对坐标）。",
            };
            beforeHash = axSignature(win).hash;
            break;
          }
        }
        const autoVhid = o.hid !== false && hasCoord && (o.hid === true || shouldPreferVhid(win.app));
        const routes = autoVhid
          ? [{ name: "vhid", run: () => doVhidClick(win, o) }]
          : [{ name: "background", run: () => doClick(win, o, false) }];
        // 注意：这里故意没有「换新快照再点同一 elem id」这条路。
        // 实测 elem id 是快照作用域的（同窗口不同 max-elements 都会重新编号），
        // 拿旧 id 去新快照里点，可能解析到完全不同的控件 —— 那是点错，比失败危险得多。
        if (!autoVhid) {
          if (hasCoord) {
            // 元素路线彻底不通（AX 稀疏 / 快照取不到）时退到坐标，仍走后台、不抢焦点
            routes.push({
              name: "coordinate",
              run: () =>
                doClick(win, { ...o, on: undefined, snapshot: undefined, at: o.at || { x: o.x, y: o.y, global: o.global } }, false),
            });
          }
          routes.push({
            name: "foreground",
            run: () => {
              focusWindow(win);
              if (o.on) {
                // 聚焦动作本身会改 AX 树，旧快照立刻 stale。先按 role+label 唯一重新定位，
                // 拿到「新快照 + 新 id」再点；定位不到就如实失败，绝不盲点同序号元素。
                const loc = relocateElement(win, o.on, ctx.preSigLines, o.snapshot);
                if (loc.ok) {
                  const r = doClick(win, { ...o, snapshot: loc.snapshot_id, on: loc.id }, true);
                  return { ...r, element_remapped: { from: o.on, to: loc.id, label: loc.label } };
                }
                if (loc.why === "ambiguous") {
                  return {
                    ok: false,
                    hard: true,
                    error_kind: "element_ambiguous_after_focus",
                    error: `聚焦后窗口里有 ${loc.count} 个同名元素（${loc.ref?.role} "${loc.ref?.label}"），无法安全重新定位。`,
                    hint: "改用坐标点击（at），或重新 observe 后只保留一个候选再操作。",
                  };
                }
              }
              return doClick(win, o, true);
            },
          });
          if (hasCoord && fs.existsSync(VHID_CLICK)) {
            routes.push({ name: "vhid", run: () => doVhidClick(win, o) });
          }
        }
        const base = tryRoutes(
          routes,
          (r, route, prior) => {
            if (r.ok) return { pass: true };
            // 硬失败不享受「AX 变了」豁免：窗口自己在动（光标闪、动画）不算我们点成了
            if (r.hard) {
              // 坐标空间出错时换路毫无意义（四条路会用同一组错坐标），立刻收手并给出修正方法
              if (/point_outside_window|window_origin_unknown|bad_coordinates/.test(r.error_kind || "")) {
                return { pass: false, why: r.error_kind, abort: true };
              }
              const notFound = /element not found|not found|not recognized|找不到|无效/i.test(r.error || "");
              if (notFound && !hasCoord && prior.length >= 1) {
                return { pass: false, why: "element_not_found", abort: true };
              }
              return { pass: false, why: "hard_error" };
            }
            // 「没回执」不等于没生效：AX 变了就算赢，别再多跳一次去抢焦点
            if (axChangedSince(win, hashBefore)) return { pass: true, why: "ax_changed_after_unconfirmed" };
            // 元素点击（非按钮）+ 后台已派发 + 世界没变：不要为此抢焦点。
            // 典型场景是「点一个已经选中的行」——换前台重放同样什么都不会发生，
            // 代价却是把用户当前应用顶掉（实测 act-light 就是被这一步判成「抢焦点」）。
            // 如实返回 ok:true + verified:false，把判断权交给调用方。
            if (o.on && !buttonish && r.soft && prior.length === 0) return { pass: true, why: "soft_no_change" };
            return { pass: false };
          },
          18000,
        );
        // 一次读树同时供给三处用：本 op 的 ax_changed（settle 判证据要用）、
        // soft 分支的复核、以及下一个 op 的基线。以前这三处各读一次树，白花 0.4~1.5s。
        const sigAfter = axSignature(win);
        const hashAfter = sigAfter.hash;
        const axChg = hashAfter !== hashBefore;
        res = base.ok
          ? {
              ...base,
              ax_changed: axChg,
              ...(base.verified_by === "ax_changed_after_unconfirmed"
                ? { recovered: true, note: "动作实际已生效，AX 已变" }
                : {}),
              // 后台点击常拿到「已派发、无回执」（soft）。这种 ok 只是「派发成功」，
              // 不等于界面真的动了。这里补一次客观复核：AX 变了才算 verified；
              // 没变就如实标 unverified，让模型自己决定要不要再观察/换手段。
              ...(base.ok && base.soft && !base.verified_by
                ? axChg
                  ? { verified_by: "ax_changed", verified: true }
                  : {
                      verified: false,
                      unverified: true,
                      verify_hint:
                        "点击已派发，但没有观测到任何 AX 变化。若这一步本来就只改视觉（例如排序箭头、hover），属正常；否则很可能没生效，建议 observe 复核或改用 at 坐标点击（Qt/自绘界面可加 hid:true 走 DriverKit 硬件点击）。",
                    }
                : {}),
              ...(base.route_used === "foreground"
                ? { degraded: true, focus_stolen: true, reason: "background_rejected_no_state_change" }
                : base.route_used === "vhid"
                  ? { degraded: true, focus_stolen: true, reason: "driverkit_hid_click" }
                  : {}),
            }
          : {
              ...base,
              ...(base.route_aborted
                ? {
                    hint:
                      base.abort_reason === "element_not_found" || base.abort_reason === "element_id_not_in_window"
                        ? "该元素 id 不在当前窗口 AX 树中（elem id 是快照作用域的，快照用一次即失效）。先 observe 重新取 id，或改用坐标 at:{x,y}。"
                        : /point_outside_window|window_origin_unknown|bad_coordinates/.test(base.abort_reason || "")
                          ? "坐标空间问题，换路解决不了（四条路会用同一组错坐标），已提前收手。按 error/hint 修正后重试。"
                          : undefined,
                  }
                : {}),
            };
        // 区分「结构变了」和「只是闪了一下」。
        // 实测（WPS Office / Qt）：点「+ 新建」返回 ok:true、AX 哈希也变了、verified:true，
        // 但文档根本没打开 —— 变的只是按钮的按压态。哈希对按压态、hover 都敏感。
        //
        // 但这条不能一刀切：选中一个文件/单元格、点一行列表，本来就只有「选中态」变化，
        // 元素数和标题都不会动。把这类也判弱，模型连"选文件"都做不成（实测会连累 act-light）。
        // 所以只对**按钮类目标**要求结构性结果 —— 按钮的语义就是「干一件事」，只闪不做事就是假成功。
        const roleOf = (id) => {
          const line = (ctx.preSigLines || []).find((l) => l.startsWith(String(id) + " "));
          const m = line && line.match(/^\S+\s+\[([^\]]+)\]/);
          return m ? String(m[1]).toLowerCase() : "";
        };
        const targetRole = o.on ? roleOf(o.on) : "";
        const buttonish = /button|menuitem|menu item|^tab$|link|popup/.test(targetRole);
        // 「变了多少行」比「变没变」有用：按压态/hover 通常只动被点的那一两行，
        // 真实结果（排序、导航、列表刷新）会成片变化。用行级差集当强度计。
        const diffLines = (() => {
          const a = new Set(ctx.preSig?.lines || []);
          const b = new Set(sigAfter.lines || []);
          let n = 0;
          for (const l of b) if (!a.has(l)) n++;
          for (const l of a) if (!b.has(l)) n++;
          return n;
        })();
        let structural =
          axChg &&
          !!ctx.preSig &&
          (sigAfter.count !== ctx.preSig.count ||
            String(sigAfter.title || "") !== String(ctx.preSig.title || "") ||
            diffLines > 2);
        if (axChg && !structural && win.app) {
          // 只有「疑似假成功」时才多付这一次 window list（约 0.2s），正常点击不摊这笔成本。
          if (ctx.preWinCount === undefined) {
            try {
              ctx.preWinCount = listWindows(String(win.app)).filter(isRealAxWindow).length;
            } catch {
              ctx.preWinCount = null;
            }
          }
          if (typeof ctx.preWinCount === "number") {
            try {
              const nNow = listWindows(String(win.app)).filter(isRealAxWindow).length;
              if (nNow !== ctx.preWinCount) structural = true;
            } catch {}
          }
        }
        // AX 稀疏应用（Qt / 自绘 / Electron）：一次「回执成功」的点击可能完全没落地。
        // 这里不改判成败，只把「这个应用不能只看 ok」贴到结果上，让模型自己做取舍 ——
        // 实测 WPS(Qt) 的「+ 新建」就是 AXPress 回 ok、界面毫无反应，模型一路冲到最后才崩。
        if (ctx.profile?.ax_unreliable) {
          res = {
            ...res,
            ax_unreliable: true,
            ...(res.ok && !axChg
              ? {
                  hint:
                    "该应用 AX 稀疏，这次点击回执为成功但界面没有任何可观测变化 —— 很可能没真正触发。" +
                    "先 observe 看画面/元素有没有变；要重试就改用坐标点击 at:{x,y}（窗口相对），别重复点同一个元素 id。",
                }
              : {}),
          };
        }
        // 「按钮点了，哈希变了，但结构没变」= 疑似假成功。不直接改 ok（有些按钮本来只有视觉反馈），
        // 但必须把 verified 打下去并说清原因，否则模型会把「按钮闪了一下」当成「文档开好了」。
        // 非按钮目标（行、单元格、文件名）不走这条：它们的正常结果本来就是「选中态变了」。
        if (res.ok && axChg && !structural && buttonish) {
          res = {
            ...res,
            weak_state: true,
            weak_reason: "visual_only_delta",
            verified: false,
            unverified: true,
            verify_hint:
              "AX 哈希变了，但本窗口元素数量、标题、应用窗口数都没变 —— 多半只是按压态 / hover / 光标刷新。" +
              "这不算成功：先 observe 确认结果确实出现了，再决定下一步。",
          };
        } else if (res.ok && axChg && structural) {
          res = { ...res, structural_change: true };
        }
        beforeHash = hashAfter;
        break;
      }
      case "paste": {
        mutated = true;
        const hashBefore = beforeHash;
        // 默认只投后台，失败就如实报「未生效」。
        // 以前这里无条件 fallback 到前台：focusWindow() + 整段重贴。在文档里没问题，
        // 但在**瞬时态**里是毁灭性的 —— Finder 行内重命名、表格单元格编辑这类状态，
        // 焦点一被抢就会提交/取消，第二段粘贴直接落到列表上变成「键入选择」，
        // 用户看到的是「名字没改成，还多了个选中项」。实测就是这样丢掉整个任务的。
        // 降级会改变焦点，属于有副作用的操作，必须由调用方显式授权。
        const allowFg = pasteRoutePlan(op).includes("foreground");
        const routes = [{ name: "background", run: () => doPaste(win, op, false) }];
        if (allowFg) {
          routes.push({
            name: "foreground",
            run: () => {
              focusWindow(win);
              return doPaste(win, op, true);
            },
          });
        }
        res = tryRoutes(
          routes,
          (r) => {
            if (r.ok) return { pass: true };
            if (r.hard) return { pass: false, why: "hard_error" };
            if (axChangedSince(win, hashBefore)) return { pass: true, why: "ax_changed_after_unconfirmed" };
            return { pass: false };
          },
        );
        if (!res.ok && !allowFg) {
          res = {
            ...res,
            auto_fallback_blocked: "paste_foreground_requires_opt_in",
            hint:
              "后台粘贴没有生效，且没有自动切前台重放（切前台会抢焦点，可能打断行内重命名/单元格编辑等瞬时态）。" +
              "先 observe 确认当前焦点在哪个控件上；确认不会打断编辑态后，再加 allow_foreground:true 重试。" +
              "如果目标是一个「名字/标题」字段，优先用 set_value（直写 AX value，不碰焦点）。",
          };
        }
        const hashAfter = axSignature(win).hash;
        const axChg = hashAfter !== hashBefore;
        if (res.ok && res.soft && !res.verified_by && axChg) {
          res = { ...res, verified_by: "ax_changed", verified: true };
        }
        res = { ...res, ax_changed: axChg };
        if (res.ok && res.route_used === "foreground") {
          res = { ...res, degraded: true, focus_stolen: true, reason: "background_paste_rejected" };
        }
        beforeHash = hashAfter;
        break;
      }
      case "click_text": {
        mutated = true;
        const hashBefore = beforeHash;
        res = doClickText(win, op);
        const sigAfter = axSignature(win);
        const axChg = sigAfter.hash !== hashBefore;
        res = {
          ...res,
          ax_changed: axChg,
          ...(res.ok && !res.verified_by && axChg ? { verified: true, verified_by: "ax_changed" } : {}),
          ...(res.ok ? { degraded: true, focus_stolen: true, reason: "click_text_ocr_hid" } : {}),
        };
        beforeHash = sigAfter.hash;
        break;
      }
      case "press":
      case "key": {
        mutated = true;
        const hashBefore = beforeHash;
        const preferVhidKey = op.hid === true || (op.hid !== false && shouldPreferVhid(win.app) && fs.existsSync("/tmp/vhid-ctl.sock"));
        const proutes = preferVhidKey
          ? [
              { name: "vhid", run: () => doVhidPress(win, op) },
              { name: "foreground", run: () => doPress(win, op, true) },
            ]
          : [
              { name: "background", run: () => doPress(win, op, false) },
              { name: "foreground", run: () => doPress(win, op, true) },
              ...(fs.existsSync("/tmp/vhid-ctl.sock") ? [{ name: "vhid", run: () => doVhidPress(win, op) }] : []),
            ];
        res = tryRoutes(
          proutes,
          (r) => {
            if (r.ok) return { pass: true };
            if (r.hard) return { pass: false, why: "hard_error" };
            if (axChangedSince(win, hashBefore)) return { pass: true, why: "ax_changed_after_unconfirmed" };
            return { pass: false };
          },
        );
        const hashAfter = axSignature(win).hash;
        const axChg = hashAfter !== hashBefore;
        if (res.ok && (res.soft || res.route_used === "vhid") && !res.verified_by && axChg) {
          res = { ...res, verified_by: "ax_changed", verified: true };
        }
        res = { ...res, ax_changed: axChg };
        if (res.ok && (res.route_used === "foreground" || res.route_used === "vhid")) {
          res = { ...res, degraded: true, focus_stolen: true, reason: res.route_used === "vhid" ? "driverkit_hid_key" : "background_press_rejected" };
        }
        beforeHash = hashAfter;
        break;
      }
      case "set_value": {
        // 路线 1：直接写 AX value —— 不走键盘、不占剪贴板、不抢焦点，后台填表最稳
        // 路线 2/3：聚焦该字段 → 全选 → 粘贴（先后台，再前台）。直写被应用忽略时靠它兜底
        const val = String(op.value ?? "");
        const allowPaste = op.fallback_paste !== false;
        const clickTarget = () =>
          op.on
            ? doClick(win, { on: op.on, snapshot: op.snapshot || undefined }, false)
            : { ok: true, note: "无 on，假定已聚焦" };
        const setByValue = () => {
          const args = ["set-value", "--value", val];
          if (op.snapshot) {
            // snapshot 已绑定 app + window，不能与 --window-id 同时出现
            args.push("--snapshot", String(op.snapshot));
          } else {
            args.push("--window-id", String(win.window_id));
          }
          if (op.on) args.push("--on", String(op.on));
          args.push(...BASE);
          const r = pb(args);
          const out = r.ok ? { ok: true, ms: r.ms } : { ok: false, error: r.raw.slice(0, 200) };
          // 关键：直写 AX value 不会让应用推进 changeCount，文档不算「已修改」，
          // 之后 cmd+s 就是空操作（文件永远不变）。按一次方向键走真实编辑路径把它标脏。
          if (out.ok && op.mark_dirty) {
            // 顺序很重要：先试「带 window-id 的后台投递」。peekaboo 4.9 的 press 只要拿到
            // 该窗口的新鲜 receipt（focused element 仍钉在这个窗口上）就允许后台派发，不激活应用。
            // 后台确实推不动编辑计数时才退前台，并且如实打上 focus_stolen，
            // 不能再像旧版那样「悄悄 focusWindow 却报 degraded:false」。
            const nk = String(op.nudge_key || "right");
            const bg = pb(["press", nk, "--window-id", String(win.window_id), ...BASE], 10000);
            if (bg.ok || bg.dispatched) {
              return { ...out, marked_dirty: true, nudge_key: nk, nudge_route: "background" };
            }
            focusWindow(win);
            const nd = pb(["press", nk, "--app", String(win.app || ""), "--foreground", ...BASE], 10000);
            const done = !!nd.ok || !!nd.dispatched;
            return {
              ...out,
              marked_dirty: done,
              nudge_key: nk,
              nudge_route: "foreground",
              ...(done
                ? { focus_stolen: true, degraded: true, reason: "mark_dirty 只能靠前台方向键推进编辑计数" }
                : {}),
              nudge_err: bg.raw.slice(0, 160),
            };
          }
          return out;
        };
        const routes = [{ name: "set_value", run: setByValue }];
        if (allowPaste) {
          routes.push({
            name: "paste_bg",
            run: () => {
              clickTarget();
              doPress(win, { keys: op.select_all_keys || "cmd+a" }, false);
              return doPaste(win, { text: val, restore_delay_ms: 120 }, false);
            },
          });
          routes.push({
            name: "paste_fg",
            run: () => {
              focusWindow(win);
              if (op.on) doClick(win, { on: op.on, snapshot: op.snapshot || undefined }, true);
              doPress(win, { keys: op.select_all_keys || "cmd+a" }, true);
              return doPaste(win, { text: val, restore_delay_ms: 120 }, true);
            },
          });
        }
        res = tryRoutes(routes, (r) => ({ pass: !!r.ok }), 18000);
        if (res.ok && res.route_used === "paste_fg") {
          res = { ...res, degraded: true, focus_stolen: true, reason: "set_value_ignored_fell_back_to_foreground_paste" };
        }
        // 只有真的走了「直写 AX」这条路，才需要提醒后续 save 有「未标脏」风险
        ctx.lastSetValue = res.ok && res.route_used === "set_value";
        break;
      }
      case "type": {
        // type 走字符注入，后台能力弱，失败时不重试前台（避免抢焦点），由断言兜底
        mutated = true;
        const args = ["type", String(op.text ?? ""), "--window-id", String(win.window_id), ...BASE];
        const r = pb(args);
        res = r.ok ? { ok: true } : { ok: false, degraded: true, error: r.raw.slice(0, 160) };
        break;
      }
      case "scroll": {
        mutated = true;
        const mk = (foreground) => () => {
          const args = ["scroll", "--direction", String(op.direction || "down"), "--amount", String(op.amount ?? 5)];
          if (op.on) args.push("--on", String(op.on));
          else if (op.at) {
            const p = toRelPoint(win, op.at, "scroll");
            if (!p.ok) return { ok: false, hard: true, error: p.error, hint: p.hint, error_kind: p.error_kind };
            args.push(`--at=${p.at}`);
            let snap = op.snapshot || null;
            if (!snap && !foreground) snap = pixelSnapshot(win);
            if (snap) args.push("--snapshot", snap);
          }
          args.push("--window-id", String(win.window_id));
          if (foreground) {
            focusWindow(win);
            args.push("--foreground");
          }
          args.push(...BASE);
          const r = pb(args);
          return { ok: r.ok, ms: r.ms, error: r.ok ? undefined : r.raw.slice(0, 140) };
        };
        // 后台滚轮在部分 WebKit/画布面板上会被丢掉，失败就退到物理指针（标记 degraded）。
        // 但实测坐标滚动不支持 --foreground（peekaboo 直接拒绝），只有窗口级/元素级才值得退前台。
        const preferVhidScroll = op.hid === true || (op.hid !== false && (!!op.at || shouldPreferVhid(win.app)) && fs.existsSync("/tmp/vhid-ctl.sock"));
        const sroutes = preferVhidScroll
          ? [{ name: "vhid", run: () => doVhidScroll(win, op) }, { name: "background", run: mk(false) }]
          : [{ name: "background", run: mk(false) }];
        if (!preferVhidScroll && !op.at) sroutes.push({ name: "foreground", run: mk(true) });
        if (!preferVhidScroll && fs.existsSync("/tmp/vhid-ctl.sock")) sroutes.push({ name: "vhid", run: () => doVhidScroll(win, op) });
        res = tryRoutes(sroutes, (r) => ({ pass: !!r.ok }), 12000);
        if (!res.ok && op.at) {
          res = {
            ...res,
            hint: "该目标不支持坐标滚动（peekaboo: no supported route for the observed target），且坐标滚动不能用 --foreground。改用 on 指定可滚动元素，或启动 vhid-server 走硬件滚轮。",
          };
        }
        if (res.ok && (res.route_used === "foreground" || res.route_used === "vhid")) {
          res = { ...res, degraded: true, focus_stolen: true, reason: res.route_used === "vhid" ? "driverkit_hid_scroll" : "background_scroll_rejected" };
        }
        break;
      }
      case "drag": {
        mutated = true;
        const mk = (foreground) => () => {
          const args = ["drag", "--window-id", String(win.window_id)];
          if (op.from && op.to) {
            const a = toRelPoint(win, op.from, "drag.from");
            if (!a.ok) return { ok: false, hard: true, error: a.error, hint: a.hint, error_kind: a.error_kind };
            const b2 = toRelPoint(win, op.to, "drag.to");
            if (!b2.ok) return { ok: false, hard: true, error: b2.error, hint: b2.hint, error_kind: b2.error_kind };
            args.push(`--from=${a.at}`, `--to=${b2.at}`);
          }
          if (op.duration) args.push("--duration", String(op.duration));
          if (foreground) {
            focusWindow(win);
            args.push("--foreground");
          }
          args.push(...BASE);
          const r = pb(args);
          return { ok: r.ok, ms: r.ms, error: r.ok ? undefined : r.raw.slice(0, 140) };
        };
        const preferVhidDrag = op.hid === true || (op.hid !== false && fs.existsSync("/tmp/vhid-ctl.sock"));
        const droutes = preferVhidDrag
          ? [{ name: "vhid", run: () => doVhidDrag(win, op) }, { name: "background", run: mk(false) }, { name: "foreground", run: mk(true) }]
          : [{ name: "background", run: mk(false) }, { name: "foreground", run: mk(true) }];
        res = tryRoutes(droutes, (r) => ({ pass: !!r.ok }), 15000);
        if (res.ok && (res.route_used === "foreground" || res.route_used === "vhid")) {
          res = { ...res, degraded: true, focus_stolen: true, reason: res.route_used === "vhid" ? "driverkit_hid_drag" : "background_drag_rejected" };
        }
        break;
      }
      case "menu": {
        mutated = true;
        const menuApp = String(op.app || win.app);
        // 菜单栏是前台应用的资源：目标不在前台时这条路线几乎必然「派发成功、没有效果」。
        // 仍然试一次（极少数应用会响应），但把这条事实写进结果，模型才不会反复重试。
        const appWasFrontmost = isFrontmost(win);
        // 菜单必须用 --pid：--app 是可执行名/模糊匹配，peekaboo 拒绝对它做变更
        // （exit 0 + success:false）。这条以前被 pb 误判成成功，制造了假成功。
        const pid = windowPid(win);
        if (!pid) {
          res = {
            ok: false,
            hard: true,
            error_kind: "pid_unavailable",
            error: `拿不到「${menuApp}」的 PID，菜单变更必须用 --pid 派发。`,
            hint: "先 observe 一次该窗口（会顺带取到 pid），或确认应用仍在运行。",
          };
          break;
        }
        // 中文/英文、保存/存储 各应用叫法不一：不指定 path 时按候选标签依次试
        const cands = op.path
          ? menuPaths(op.path)
          : SAVE_MENU_CANDS.flatMap((p) => [p, p.replace(/ > /g, "/")]);
        const settle = Number(op.settle_ms) || 420;

        // 证据分级（踩过的坑都在这里）：
        // 1) watch 文件/目录变了 —— 硬证据，最可信（目录 mtime 也会变）；
        // 2) AX 签名变了 —— 弱证据。界面自己刷新（视图切换、tooltip）也会变，
        //    曾据此把「没建出文件夹」报成 ax_changed。所以先空跑两次采样，
        //    若它在没人动的情况下自己就变，就不许拿它当证据；
        // 3) 都没有 —— 只能算「已派发、未证实」，绝不能报成功。
        const watchSig = () => [...(ctx.watch?.entries() || [])];
        const fileMoved = (base) => base.some(([f, sig]) => fileChanged(sig, fileSig(f)));
        const axStable = () => {
          const a = axSignature(win).hash;
          // 无判据：目的是「连续两次采样一致」，间隔本身就是判据，不能也不该轮询。
          sleepSync(200);
          return a === axSignature(win).hash;
        };
        const dispatch = (path, fg) => {
          if (fg) focusWindow(win);
          return pb(["menu", "click", "--pid", String(pid), "--path", path, ...BASE], 15000);
        };
        const attempt = (path, fg) => {
          const w0 = watchSig();
          const quiet = axStable();
          const h0 = quiet ? axSignature(win).hash : null;
          // 菜单最常见的正常结果就是「多了一个窗口」（新建文档 / 新建窗口 / 新建访达窗口）。
          // 只盯当前窗口的 AX 和 watch 文件时，这种情况会被判成「派发成功、没有证据」→ ok:false，
          // 实测让测试和模型都以为「菜单新建没用」，然后反复执行，窗口越堆越多。
          const menuWin0 = (() => {
            try {
              return listWindows(menuApp).filter(isRealAxWindow).length;
            } catch {
              return null;
            }
          })();
          const r = dispatch(path, fg);
          if (!r.ok) {
            return { ok: false, soft: true, ms: r.ms, error: r.refusalMsg || r.raw.slice(0, 160), ...(r.refused ? { error_kind: "mutation_refused" } : {}) };
          }
          // 轮询文件变化：多数情况 100ms 内就返回，比固定等满 settle 更快；
          // 文件不动时才去比 AX 哈希 —— 那条要读一次树（几百毫秒），不能塞进轮询。
          const fileFx = until(() => fileMoved(w0), { timeout: settle, interval: 100, label: "menu_effect_file" });
          if (fileFx.settled) return { ok: true, verified_by: "file_changed", ms: r.ms };
          // 窗口数变多 = 结构性结果，比 AX 哈希可靠（不会把 hover 当成功）。
          if (typeof menuWin0 === "number") {
            const grew = until(
              () => {
                try {
                  return listWindows(menuApp).filter(isRealAxWindow).length > menuWin0;
                } catch {
                  return false;
                }
              },
              { timeout: Math.max(settle, 1200), interval: 150, label: "menu_effect_window" },
            );
            if (grew.settled) return { ok: true, verified_by: "window_opened", ms: r.ms };
          }
          if (h0 && axSignature(win).hash !== h0) return { ok: true, verified_by: "ax_changed", ms: r.ms };
          return { ok: true, verified: false, ms: r.ms };
        };

        const tried = [];
        let done = null;
        for (const path of cands) {
          const a = attempt(path, false);
          tried.push({ path, fg: false, ...a });
          if (a.verified_by) { done = { ...a, path, fg: false }; break; }
          if (!a.ok) continue; // 被拒：换下一个候选路径
          // 派发了但没证据：只有在调用方明确 foreground:true 时才退前台重试一次。
          // 不退的默认理由：后台其实已经生效、只是没有证据时，前台再点一次会
          // 把同一个菜单动作执行两遍（新建两个文件夹、保存两次），比「没做」更糟。
          if (op.foreground !== true) { done = { ...a, path, fg: false }; break; }
          const b = attempt(path, true);
          tried.push({ path, fg: true, ...b });
          if (b.verified_by) { done = { ...b, path, fg: true }; break; }
          done = { ...(b.ok ? b : a), path, fg: b.ok };
          break;
        }
        res = done
          ? {
              ok: !!done.ok,
              ms: done.ms,
              routes_tried: tried,
              route_used: `menu${done.fg ? ":fg" : ""}:${done.path}`,
              app_was_frontmost: appWasFrontmost,
              ...(done.verified_by
                ? { verified_by: done.verified_by, verified: true }
                : {
                    verified: false,
                    unverified: true,
                    hint:
                      "菜单已派发，但界面与监听文件都没有可确认的变化 —— 极可能没生效（菜单栏操作通常要求目标应用在前台）。" +
                      "两个可选做法：① 给 watch 指向会被改动的文件/目录，用客观证据确认；② 同一条 op 加 foreground:true 允许退前台重试（会抢焦点，返回会标 degraded/focus_stolen）。",
                  }),
            }
          : {
              ok: false,
              routes_tried: tried,
              error_kind: "menu_refused",
              app_was_frontmost: appWasFrontmost,
              error: tried.find((t) => t.error)?.error || "所有候选菜单路径都被拒绝",
              hint: "确认菜单路径拼写与层级（分隔符是「 > 」，注意系统语言是中文还是英文），再重试。",
            };
        break;
      }
      case "save": {
        res = doSave(win, op, ctx);
        break;
      }
      case "sleep": {
        const wantMs = op.ms ?? 300;
        const waitMs = ctx.deadline ? Math.max(0, Math.min(wantMs, ctx.deadline - Date.now())) : wantMs;
        // 调用方显式要求等待（按 max_ms 截断），无判据
        sleepSync(waitMs);
        res = { ok: true };
        break;
      }
      case "assert": {
        const c = evalCond(op.cond, win, ctx);
        if (!c.pass && ctx.dryRun) {
          // 预演模式下后置断言必然不成立，只记录不中止
          res = { ok: true, pass: false, detail: c.detail, note: "dry_run：该断言针对尚未执行的动作" };
          break;
        }
        if (!c.pass && op.required === false) {
          // 非致命断言：只记录，不中止。用于「顺手查一下，不成立也继续」的场景。
          res = { ok: true, pass: false, detail: c.detail, warning: `断言不成立(required=false，未中止): ${op.cond}` };
          break;
        }
        if (!c.pass) {
          log.push({ i, op: kind, cond: op.cond, pass: false, detail: c.detail });
          return { ok: false, stopped_at: i, log, mutated, reason: `断言失败: ${op.cond}` };
        }
        res = { ok: true, pass: true, detail: c.detail };
        break;
      }
      case "wait_for": {
        if (ctx.dryRun) {
          const c0 = evalCond(op.cond, win, ctx);
          res = { ok: true, pass: c0.pass, detail: c0.detail, note: "dry_run：未等待" };
          break;
        }
        const timeout = op.timeout_ms ?? 5000;
        const t0 = Date.now();
        let c = evalCond(op.cond, win, ctx);
        if (!c.pass) {
          // 让谓词把整个判定结果带出来：settled 时直接复用它，只在超时后再补读一次，
          // 取最新的 detail 告诉模型到底缺什么。
          const w = until(
            () => {
              const r = evalCond(op.cond, win, ctx);
              return r.pass ? r : null;
            },
            { timeout, interval: 250, label: op.cond },
          );
          c = w.settled ? { ...w.value, pass: true } : evalCond(op.cond, win, ctx);
        }
        res = { ok: c.pass, waited_ms: Date.now() - t0, detail: c.detail };
        if (!c.pass && op.required !== false) {
          log.push({ i, op: kind, cond: op.cond, pass: false, detail: c.detail });
          return { ok: false, stopped_at: i, log, reason: `等待超时: ${op.cond}` };
        }
        break;
      }
      case "retry": {
        const n = op.n ?? 2;
        const outerBefore = ctx.beforeHash;
        let last = null;
        let tries = 0;
        let innerMutated = false;
        let innerDegraded = false;
        for (let k = 0; k < n; k++) {
          tries++;
          last = runOps(win, op.ops || op.actions || [], ctx);
          if (last.mutated) innerMutated = true;
          if (last.degraded) innerDegraded = true;
          if (last.ok) break;
          // 安全阀命中必须立即上抛，绝不能在 retry 里重试一次「删除/支付/发送」。
          // 早前版本把 blocked 吞成「动作失败」，等于给了模型绕过确认的借口。
          if (last.blocked) {
            ctx.beforeHash = outerBefore;
            if (innerMutated) mutated = true;
            return {
              ...last,
              blocked: true,
              needs_confirmation: true,
              stopped_at: i,
              retry_aborted: true,
              log: [...log, { i, op: kind, blocked: true, attempts: tries, inner: last.log }],
            };
          }
          const wantBackoff = op.backoff_ms ?? 500;
          const backoffMs = ctx.deadline ? Math.max(0, Math.min(wantBackoff, ctx.deadline - Date.now())) : wantBackoff;
          // 重试退避等待（按 max_ms 截断），无判据
          sleepSync(backoffMs);
        }
        ctx.beforeHash = outerBefore;
        if (innerMutated) mutated = true;
        if (innerDegraded) ctx.degraded = true;
        res = {
          ok: !!last?.ok,
          attempts: tries,
          ...(last?.ok ? {} : { inner_reason: last?.reason || "内层动作失败" }),
          inner_log: last?.log || [],
        };
        break;
      }
      default:
        res = { ok: false, error: `未知 op: ${kind}` };
        log.push({ i, op: kind, ...res });
        return { ok: false, stopped_at: i, log, reason: res.error };
    }

    // 焦点探针：动作做完立刻再测一次前台。谁被顶上来是客观事实，不靠路线名字猜。
    const _fAfter = frontNow();
    if (_fBefore && _fAfter && _fBefore.asn !== _fAfter.asn) {
      const tAsn = ctx.targetAsn ?? (ctx.targetAsn = appAsnOf(String(op.app || win.app)));
      const stolen = !!tAsn && _fAfter.asn === tAsn;
      res = {
        ...res,
        front_before: _fBefore.name,
        front_after: _fAfter.name,
        focus_moved: true,
        ...(stolen
          ? { focus_stolen: true, degraded: true, focus_reason: `「${kind}」把目标应用顶到了前台` }
          : { focus_moved_external: true }),
      };
    }
    res = settle(res, { sideEffect: !NO_SIDE_EFFECT_OPS.has(kind) });
    log.push({ i, op: kind, ...res });
    if (res.degraded) ctx.degraded = true;
    if (!res.ok && op.required !== false && kind !== "assert") {
      // degraded 与降级证据必须一起带出去，避免丢失焦点变化或降级原因。
      return {
        ok: false,
        stopped_at: i,
        log,
        mutated,
        degraded: !!ctx.degraded,
        ...(res.ok_downgraded
          ? { ok_downgraded: true, downgrade_reason: res.downgrade_reason, evidence: res.evidence, hint: res.hint }
          : {}),
        reason: res.downgrade_reason || res.error || "动作失败",
      };
    }
    if (op.delay_ms) sleepSync(op.delay_ms);
  }
  return { ok: true, log, degraded: !!ctx.degraded, mutated, ax_changed: ctx.beforeHash !== beforeHash };
}

/* ---------- MCP ---------- */
const TOOLS = [
  {
    name: "observe",
    description:
      "按窗口离屏观察（目标窗口被其他窗口遮挡也能看见）：返回标注截图（image content + image.path 本地路径）+ 可交互元素列表（role/label/bounds/elem id）+ snapshot_id + 坐标空间自证（at_expects/window_origin/window_size/factor_x/factor_y）。看图估坐标的换算：at = 图内像素 × factor（裁剪时再加 roi 偏移）。注意：部分客户端（如 Antigravity）会把图像落盘成文件、模型只看到文件链接而不是像素；这种情况下请以 elements 的 label/bounds 为准，或在宿主支持时按 image.path 自行读取。",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "应用名或 bundle id，如 WeChat / WPS Office" },
        window_id: { type: "number", description: "直接指定窗口 ID（优先于 app）" },
        annotate: { type: "boolean", description: "生成带元素编号的标注图（默认 true）" },
        ocr: { type: "boolean", description: "叠加本地 Vision OCR（默认 true，稀疏 AX 应用必需）" },
        max_elements: { type: "number", description: "回给模型的元素条数上限（默认 40）。这只是返回条数，不影响底层 AX 抓取完整度；元素多时按需调大。" },
        roi: { type: "string", description: "窗口内裁剪 x,y,w,h。默认按「窗口相对坐标」解释（0,0 = 窗口左上角）；给它全局坐标时加 roi_global:true。" },
        roi_global: { type: "boolean", description: "roi 前两个数按全局屏幕坐标解释，服务端换算成窗口相对坐标再裁剪（副屏在主屏左侧/上方时全局坐标为负）。" },
        inline_image: { type: "boolean", description: "是否随结果返回 base64 图像（默认 true）。设为 false 只回 image.path 不传图，适合只需要元素与坐标、或客户端会把图落盘的情形。" },
        omniparser: { type: "boolean", description: "是否叠加本地 OmniParser v2 (YOLOv9-E) 视觉图标检测（默认 false）。适合纯图标/无 AX 的 Qt/Electron/自绘界面，返回 vision_elements（含可直接用于点击的窗口相对坐标 at）。" },
        max_vision_elements: { type: "number", description: "omniparser:true 时返回的最大视觉图标条数（默认 40）。" },
        fast_ocr: { type: "boolean", description: "是否叠加纯 Swift Apple Vision 极速中英文 OCR（默认 false）。返回带精确窗口相对坐标 at 的 ocr_elements，零 Python 依赖。" },
        max_ocr_elements: { type: "number", description: "fast_ocr:true 时返回的最大文字条数（默认 80）。" },
      },
    },
  },
  {
    name: "act",
    description:
      "在目标窗口上执行一串动作并自动校验。**判成败看 verified，不看 ok**：ok 只表示已派发，verified 才表示有独立证据（evidence：L3_durable=文件变化，L2_state=结构性 AX 变化/控件消失/新窗口，L2_weak_visual=只看到按压态/视觉变化（不算成功），L1_dispatched=仅派发无变化，L1_weak/L1_soft_only/L0_dirty_scene/L0_blocked_dialog 会降级 ok:false）。verified:false 或 batch_effect:\"no_observed_change\" 时先 observe 复核，不要继续叠加动作。**返回里的 app_profile 是应用画像**：ax:\"sparse\" / ax_unreliable:true 表示该应用（Qt/自绘/Electron 常见）的 AXPress 可能回成功但界面不动，应改用坐标点击 at 并用画面/文本复核。**paste 默认只走后台，不自动切前台**（切前台会抢焦点，打断行内重命名/单元格编辑等瞬时态）；确实需要时加 allow_foreground:true。默认后台投递不抢焦点；失败自动换路（click：后台元素→坐标→前台→DriverKit硬件鼠标vhid；press：后台→前台；set_value：直写 AX→聚焦全选粘贴；menu：按 PID 派发并校验 watch/AX，默认不自动退前台以防重复执行；save：applescript→menu→panel→cmd+s→direct，唯一判据为文件 mtime/size 变化，沙盒应用另存新路径自动跳过 applescript 走 panel 并处理纯文本转换、面板归属、覆盖确认框与清场）。走到前台会标 degraded/focus_stolen。坐标 at:{x,y} 默认窗口相对（0,0=窗口左上角），全局屏幕坐标加 global:true。elem_* 为快照作用域，变更后即失效；返回值 final 默认自带 snapshot_id + ≤12 个精简元素，可直接填进下一次 act 的 snapshot 省去 observe；需要画面或 bounds 时传 observe_after:true（inline_image:false 可仅返路径不传 base64）。",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string" },
        window_id: { type: "number" },
        snapshot: { type: "string", description: "observe 返回的 snapshot_id，元素点击必须带" },
        observe_after: { type: "boolean", description: "动作执行后是否再跑一次完整 observe（截图+OCR，约 +0.8s 并附图像）。默认 false：只读一次 AX 树给出 final.{title,snapshot_id,elements(≤12),ax_nodes,ax_changed}；该 snapshot_id 可直接给下一次 act 复用。" },
        inline_image: { type: "boolean", description: "仅对 observe_after:true 生效：是否把截图作为 base64 图像返回（默认 true）。设为 false 时只留 final.image.path。" },
        ops: {
          type: "array",
          items: { type: "object" },
          description:
            "有序动作列表。每项必须带 op 字段，其余字段名精确匹配（拼错会被静默忽略，不会报错）：" +
            "click/double_click/right_click/triple_click:{on?|at?{x,y},global?,snapshot?,hid?}（hid:true 强制走 DriverKit 虚拟硬件鼠标，专治 Qt/WPS/Electron 点击无响应）；" +
            "click_text:{text,exact?,index?,double?,right?,hid?}（一步完成：单窗抓图→Apple Vision OCR 找字→硬件点击→像素 Diff 校验，省去先 observe 再 act 的往返）；" +
            "set_value:{on,value,mark_dirty?,fallback_paste?,nudge_key?}；" +
            "press:{keys,hid?}（如 \"return\"、\"cmd+s\"；hid:true 走 DriverKit 硬件键盘）；type:{text}；paste:{text,allow_foreground?}（默认只后台，写瞬时态字段时别开）；" +
            "scroll:{direction?,amount?,on?|at?}；drag:{from,to,global?}（from/to 为 {x,y}）；" +
            "menu:{path?,foreground?,settle_ms?}；" +
            "save:{path?,strategy?,content?,keys?,menu_path?,pre_wait_ms?}；" +
            "sleep:{ms}；" +
            "assert/wait_for:{cond}（字符串函数式写法：file_changed(\"/tmp/a.txt\")、element_exists(\"保存\")、text_contains(\"已完成\")、title_matches(/(未命名|Untitled)/)、file_contains(\"/p\",\"片段\")、element_absent(\"下载\")）；" +
            "retry:{n?,ops?}。微调：click 同时给 on 和 at 时元素路线失败会退坐标；" +
            "set_value 给 fallback_paste:false 可禁用「聚焦+全选+粘贴」兜底；" +
            "set_value 支持 mark_dirty:true（写完按一次方向键让改动进入真实编辑流程，否则后续 cmd+s 不落盘）；" +
            "save 支持 strategy:\"direct\"+content 直写文件、strategy:\"panel\"（强制走保存面板，唯一的沙盒应用合法路线），或 strategy:\"applescript,menu,panel,foreground,direct\" 自定义换路顺序；" +
            "save 的 keep_rich_format:true 可阻止 panel 路线自动「制作纯文本」（默认会在目标扩展名是 txt/md/csv 等纯文本时先转，否则 TextEdit 会把 x.txt 写成 x.txt.rtf）。",
        },
        watch: {
          type: "array",
          items: { type: "string" },
          description: "要监听落盘结果的文件路径。执行前记录基线，结果里返回 before/now/changed。",
        },
        max_ms: {
          type: "number",
          description: "本次调用的总时限（毫秒）。超时则在步间中止并返回 timed_out，避免一次调用卡死。",
        },
        dry_run: {
          type: "boolean",
          description: "只解析与风险校验，不真正执行。用于提交前预演。",
        },
        allow_risky: {
          type: "boolean",
          description: "放行删除/支付/发送/提交等不可逆动作。默认 false，命中即拦截并返回 needs_confirmation。",
        },
        restore_focus: {
          type: "boolean",
          description: "借用即还模式：动作前记录用户当前前台应用与物理光标位置，整批 ops 结束后自动切回原应用并归还鼠标位置（默认 false）。",
        },
      },
      required: ["ops"],
    },
  },
  {
    name: "windows",
    description:
      "列出某应用的窗口。返回 count（真实可交互窗口数，为 0 不等于应用没运行）与 windows 数组；每个条目带 window_id、title、ax_window、subrole、on_screen、is_key、bounds。ax_window=false 的是「应用级占位条目」（peekaboo 匹配不到 AX 窗口，通常标题为空），它的 id 不能用于 observe/act。真窗口排在最前。",
    inputSchema: {
      type: "object",
      properties: { app: { type: "string", description: "应用名或 bundle id，如 TextEdit / com.apple.TextEdit" } },
      required: ["app"],
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function textResult(obj, imgPath) {
  const compact = JSON.stringify(obj);
  const content = [{ type: "text", text: compact }];
  const img = imgPath ? imageContent(imgPath) : null;
  if (img) content.push(img);
  return { content };
}

// 保存路由的前置判断「这个应用是不是沙盒应用」以前是黑盒：判错只会表现为
// 「本来该 skip 的 applescript 白跑了 4 次 osascript」，从返回值看不出来。
// 留一个只读自查口：
//   node server-v2.mjs --selftest
// 证据分级的单元测试。跑的是本文件里同一份 settle/settleBatch —— 不复制逻辑，
// 否则测试和实现各改各的，又会变成「绿得毫无意义」。
if (process.argv.includes("--selftest")) {
  const T = [];
  const eq = (label, got, want) =>
    T.push({ label, pass: JSON.stringify(got) === JSON.stringify(want), got, want });
  const s = (o, opt) => settle(o, opt);

  // L3/L2：有独立证据 → 认
  eq("file_sig → verified", (({ ok, verified, evidence }) => [ok, verified, evidence])(s({ ok: true, verified_by: "file_sig" })), [true, true, "L3_durable"]);
  eq("ax_gone → verified", (({ ok, verified, evidence }) => [ok, verified, evidence])(s({ ok: true, verified_by: "ax_gone" })), [true, true, "L2_state"]);
  eq("ax_changed:true → L2_state", (({ ok, verified, evidence, verified_by }) => [ok, verified, evidence, verified_by])(s({ ok: true, ax_changed: true })), [true, true, "L2_state", "ax_changed"]);

  // L0：现场脏 = 事实失败，哪怕 ok 写着 true
  eq("panel leftover → 降级", (({ ok, verified, evidence }) => [ok, verified, evidence])(s({ ok: true, panel_closed: false })), [false, false, "L0_dirty_scene"]);
  eq("leftover_panel_closed → 降级", s({ ok: true, leftover_panel_closed: false }).ok, false);
  eq("blocking_dialog → 降级", s({ ok: true, blocking_dialog: { detected: true } }).ok, false);

  // L1：只有退出码 / 软派发 → 降级，但保留 dispatched 让模型知道别重发
  const w = s({ ok: true, verified_by: "exit_code_only", unverified: true });
  eq("exit_code_only → 降级", [w.ok, w.dispatched, w.verified], [false, true, false]);
  const so = s({ ok: true, soft: true });
  eq("soft 无变化 → 降级", [so.ok, so.evidence], [false, "L1_soft_only"]);

  // 派发确认但无证据：不动 ok（避免把正常点击判死），但必须 verified:false
  const dsp = s({ ok: true, ax_changed: false });
  eq("派发确认未观测到变化", [dsp.ok, dsp.verified, dsp.evidence, dsp.observed_change], [true, false, "L1_dispatched", false]);

  // 只读 / 预演不要求证据
  eq("readonly 放行", (({ ok, verified, evidence }) => [ok, verified, evidence])(s({ ok: true }, { sideEffect: false })), [true, true, "readonly"]);
  eq("dry_run 放行", s({ ok: true, dry_run: true }).verified, true);

  // 失败原样返回，不许被包装成别的东西
  eq("失败不动", (({ ok, error }) => [ok, error])(s({ ok: false, error: "x" })), [false, "x"]);

  // 批次聚合：log 里最强证据定级
  eq("batch 取 L3", (({ verified, evidence }) => [verified, evidence])(settleBatch({ ok: true, log: [{ i: 0, op: "save", verified_by: "file_sig" }] })), [true, "L3_durable"]);
  const nc = settleBatch({ ok: true, log: [{ i: 0, op: "click", ok: true, ax_changed: false }] });
  eq("batch 世界没动", [nc.batch_effect, nc.verified], ["no_observed_change", false]);
  const softBatch = settleBatch({ ok: true, log: [{ i: 1, op: "click", ok: true, soft: true }] });
  eq("batch 点名软派发步", [softBatch.soft_steps, softBatch.verified], [[1], false]);

  // 视觉抖动 ≠ 结果。WPS(Qt)「+ 新建」实测：ok:true、ax_changed:true、文档没开。
  // 这条是 v2.8.0 的核心修正 —— ax_changed 单独不再足以判 verified。
  const wk = s({ ok: true, ax_changed: true, weak_state: true });
  eq("weak_state → 不算成功", [wk.ok, wk.verified, wk.evidence], [true, false, "L2_weak_visual"]);
  const wkBatch = settleBatch({ ok: true, log: [{ i: 0, op: "click", ok: true, ax_changed: true, weak_state: true }] });
  eq("weak 批 → 世界没动", [wkBatch.verified, wkBatch.batch_effect], [false, "no_observed_change"]);

  // paste 的默认换路计划：没有显式授权就不许切前台（瞬时态会被打掉）。
  eq("paste 默认不切前台", pasteRoutePlan({ text: "x" }), ["background"]);
  eq("paste 显式授权才换路", pasteRoutePlan({ text: "x", allow_foreground: true }), ["background", "foreground"]);

  // 应用画像：只用来分型（该走元素还是走坐标），不参与成败判定。
  // 判错的代价不对称 —— 把正常应用误判 sparse 会让模型放弃可靠路线，
  // 所以这里钉住「什么才算 sparse」。
  const mkSig = (n, { label = n, actionable = n, role = "button" } = {}) => ({
    els: Array.from({ length: n }, (_, i) => ({
      id: `elem_${i}`,
      role,
      label: i < label ? `控件${i}` : "",
      is_actionable: i < actionable,
    })),
    snapshot_id: "ps1_x",
    lines: [],
  });
  const richP = axProfile({ app: "probe-rich" }, mkSig(60, { label: 50, actionable: 30 }));
  eq("正常应用 → rich", [richP.ax, richP.ax_unreliable], ["rich", undefined]);
  const menuOnlyP = axProfile({ app: "probe-menu-only" }, mkSig(25, { label: 25, actionable: 20, role: "menuitem" }));
  eq("只挂菜单栏 → sparse", [menuOnlyP.ax, menuOnlyP.ax_unreliable], ["sparse", true]);
  const emptyP = axProfile({ app: "probe-empty" }, mkSig(0));
  eq("读不出节点 → sparse", [emptyP.ax, emptyP.ax_unreliable], ["sparse", true]);
  const qtP = axProfile({ app: "probe-qt" }, mkSig(18, { label: 6, actionable: 0 }));
  eq("Qt 式稀疏 → sparse", [qtP.ax, qtP.ax_unreliable], ["sparse", true]);
  const midP = axProfile({ app: "probe-mid" }, mkSig(40, { label: 20, actionable: 5 }));
  eq("中等密度不误杀", midP.ax, "rich");

  // 5 级安全分类测试（financial / destructive / external_comm / auth / captcha hard_block）
  const rPay = riskOf({ op: "click", label: "立即购买 ¥99" }, {});
  eq("安全分类 financial_payment", [rPay?.category, rPay?.level, rPay?.allow_override], ["financial_payment", "confirm", true]);
  const rDel = riskOf({ op: "click", label: "永久删除文件" }, {});
  eq("安全分类 irreversible_destructive", [rDel?.category, rDel?.level, rDel?.allow_override], ["irreversible_destructive", "confirm", true]);
  const rSend = riskOf({ op: "click", on: "elem_1" }, { elem_1: "发送邮件" });
  eq("安全分类 external_communication", [rSend?.category, rSend?.level], ["external_communication", "confirm"]);
  const rAuth = riskOf({ op: "click", label: "Sign in with Google" }, {});
  eq("安全分类 auth_credentials", [rAuth?.category, rAuth?.level], ["auth_credentials", "confirm"]);
  const rCap = riskOf({ op: "click", label: "完成人机验证 reCAPTCHA" }, {});
  eq("安全分类 captcha_antibot 硬拦截", [rCap?.category, rCap?.level, rCap?.allow_override], ["captcha_antibot", "hard_block", false]);
  const rClickTextCap = riskOf({ op: "click_text", text: "I am not a robot reCAPTCHA" }, {});
  eq("click_text 覆盖 captcha_antibot 硬拦截", [rClickTextCap?.category, rClickTextCap?.level, rClickTextCap?.allow_override], ["captcha_antibot", "hard_block", false]);
  const rClickTextPay = riskOf({ op: "click_text", text: "立即购买" }, {});
  eq("click_text 覆盖 financial_payment", [rClickTextPay?.category, rClickTextPay?.level], ["financial_payment", "confirm"]);
  const rTrash = riskOf({ op: "menu", path: "文件 > 移到废纸篓" }, {});
  eq("安全分类 irreversible_destructive 覆盖废纸篓", [rTrash?.category, rTrash?.level], ["irreversible_destructive", "confirm"]);
  eq("普通按钮不误拦", riskOf({ op: "click", label: "新建文档" }, {}), null);

  const fails = T.filter((x) => !x.pass);
  for (const t of T) {
    console.log(`${t.pass ? "✅" : "❌"} ${t.label}${t.pass ? "" : `  got=${JSON.stringify(t.got)} want=${JSON.stringify(t.want)}`}`);
  }
  console.log(`\n${T.length - fails.length}/${T.length} 通过`);
  process.exit(fails.length ? 1 : 0);
}

//   node server-v2.mjs --diag-sandbox <应用名>
if (process.argv.includes("--diag-sandbox")) {
  const appName = process.argv[process.argv.indexOf("--diag-sandbox") + 1] || "";
  if (!appName || appName.startsWith("--")) {
    console.error("用法: node server-v2.mjs --diag-sandbox <应用名>");
    process.exit(2);
  }
  const bid = bundleIdOf(appName);
  let appPath = null;
  const lsTried = [];
  for (const q of [bid, appName].filter(Boolean)) {
    const out = _lsappinfo(["info", "-only", "bundlepath", "-app", q]);
    const m = /bundle path="([^"]+)"/.exec(out);
    lsTried.push({ query: q, hit: m ? m[1] : null });
    if (m) { appPath = m[1]; break; }
  }
  let ents = "";
  if (appPath) {
    const cs = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", ":-", appPath], { encoding: "utf8", timeout: 8000 });
    ents = `${cs.stdout || ""}${cs.stderr || ""}`;
  }
  const verdict = appSandboxed(null, appName);
  console.log(
    JSON.stringify(
      {
        app: appName,
        bundle_id: bid,
        bundle_path: appPath,
        lsappinfo_queries: lsTried,
        has_app_sandbox_entitlement: /app-sandbox/.test(ents),
        user_selected_rw: /files\.user-selected\.read-write/.test(ents),
        verdict,
        // 中文系统上 peekaboo 返回本地化名字（TextEdit→文本编辑），按英文名必 miss。
        // 名字查不到时把候选列出来，别让人以为「这个应用不存在」。
        ...(bid ? {} : { known_apps: appTable().map((a) => `${a.name}=${a.bundle_id}`) }),
        note: "verdict=true 时，save 到任意新路径只能走 panel（带路径的 AppleScript save 会被静默丢弃）。",
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

// 文档漂移是这类项目最常见的翻车点：代码里的 schema 描述改了，喂给客户端的
// 快照 JSON 还是旧的，模型照着旧文档调用（"当前版本不返回图像"就是这么来的）。
// 所以快照不手写，一律由 TOOLS 生成：
//   node server-v2.mjs --dump-schemas [输出目录]
// 改完 schema 跑一次即可，永远不会再对不上。
if (process.argv.includes("--dump-schemas")) {
  const i = process.argv.indexOf("--dump-schemas");
  const maybeDir = process.argv[i + 1];
  const outDir = maybeDir && !maybeDir.startsWith("--") ? maybeDir : `${process.env.HOME}/.gemini/antigravity/mcp/cua-turbo`;
  fs.mkdirSync(outDir, { recursive: true });
  for (const t of TOOLS) {
    fs.writeFileSync(`${outDir}/${t.name}.json`, JSON.stringify({ name: t.name, description: t.description, parameters: t.inputSchema }));
  }
  console.log(`已写入 ${TOOLS.length} 个 schema 快照 → ${outDir}`);
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const s = line.trim();
  if (!s) return;
  let req;
  try {
    req = JSON.parse(s);
  } catch {
    return;
  }
  const { id, method, params } = req;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "cua-turbo", version: "2.8.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name === "windows") {
        const wins = listWindows(String(args.app));
        // 真窗口排前面；占位条目照样列出但明确标记，避免模型挑到一个「看起来正常」的空标题 id。
        const enriched = wins
          .map((w) => {
            const real = isRealAxWindow(w);
            return {
              window_id: w.window_id,
              title: (w.window_title || "").slice(0, 40),
              ax_window: real,
              ...(w.subrole ? { subrole: String(w.subrole) } : {}),
              on_screen: !!w.is_on_screen,
              ...(w.is_key ? { is_key: true } : {}),
              ...(w.is_frontmost ? { is_frontmost: true } : {}),
              bounds: w.bounds,
              ...(real
                ? {}
                : {
                    warning:
                      "占位条目：不是真实交互窗口，它的 id 不能用于 observe/act（元素操作会拿不到 snapshot）。",
                  }),
            };
          })
          // 排序：真窗口优先 → key 窗口优先 → **新窗口优先**（id 递减）。
          // 以前按 id 升序再截 12 条：文档开多了以后，刚建出来的新窗口排在 20 名开外，
          // 直接被截掉 —— 测试和模型都以为「没建出窗口」，然后反复新建，越堆越多。
          .sort(
            (a, b) =>
              Number(b.ax_window) - Number(a.ax_window) ||
              Number(!!b.is_key) - Number(!!a.is_key) ||
              b.window_id - a.window_id,
          );
        const realCount = enriched.filter((x) => x.ax_window).length;
        const shown = enriched.slice(0, 15);
        send({
          jsonrpc: "2.0",
          id,
          result: textResult({
            count: realCount,
            windows: shown,
            ...(enriched.length > shown.length
              ? {
                  windows_truncated: true,
                  windows_total: enriched.length,
                  windows_note: `窗口共 ${enriched.length} 个，只列了前 ${shown.length} 个（真窗口/新窗口在前）。要定位特定窗口请先关掉多余的，或直接用 window_id 操作。`,
                }
              : {}),
            ...(enriched.length !== realCount
              ? {
                  non_window_entries: enriched.length - realCount,
                  // 实测（第 10 轮）：模型把 windows 数组长度直接当成「真实窗口数」，
                  // 报出「共 9 个真实窗口」，而当时真窗口只有 1 个。数组里混着应用级占位条目，
                  // 光靠每条自己的 ax_window:false 挡不住这种整体误读 —— 必须在顶层说清。
                  count_note: `count=${realCount} 才是真实可交互窗口数；windows 数组共 ${enriched.length} 条，其中 ${enriched.length - realCount} 条是应用级占位条目（ax_window:false），它们不能用于 observe/act。不要把数组长度当窗口数。`,
                }
              : {}),
            ...(realCount === 0
              ? {
                  hint:
                    "该应用当前没有可交互窗口（count 为 0，不等于应用没运行）：文档可能已关闭、最小化在 Dock，或位于其他 Space。先让应用打开一个文档窗口再重试；最小化的真窗口 on_screen 也是 false，但 ax_window 会是 true。",
                }
              : {}),
          }),
        });
        return;
      }
      if (name === "observe") {
        const o = observe(args);
        if (o.error) {
          // 早前这里只把 o.error 一个字符串发出去，把 error_kind / hint /
          // suggested_window_ids 全丢了 —— 模型收到的是一句无从下手的原话。
          // 失败信息本身要能指导下一步，所以整包结构化返回。
          const { image_path, ...rest } = o;
          send({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: JSON.stringify(rest) }] },
          });
          return;
        }
        const { image_path, ...meta } = o;
        // 动手之前先给「这个应用的 AX 能不能信」的结论。首次访问某应用会多读一次树
        // （约 0.5s，之后 10 分钟内命中缓存）；对 Qt/自绘应用，这一次读换的是
        // 「别拿元素点击硬刚」的判断，比盲目试错便宜得多。
        let prof = null;
        try {
          prof = axProfile(resolveWindow({ app: args.app, window_id: args.window_id }));
        } catch {}
        // inline_image:false → 不传 base64，只留 meta.image.path（省一次十几 KB 的传输）。
        send({
          jsonrpc: "2.0",
          id,
          result: textResult(prof ? { ...meta, app_profile: prof } : meta, args.inline_image === false ? null : image_path),
        });
        return;
      }
      if (name === "act") {
        const tCall = Date.now();
        const win = resolveWindow({ app: args.app, window_id: args.window_id });
        const ops = Array.isArray(args.ops) ? args.ops : [];
        if (args.snapshot) ops.forEach((o) => (o.snapshot = o.snapshot || args.snapshot));
        // 只读一次 AX 树：labels 与 beforeHash 复用同一份签名（原先各读一次，白花 0.3~1s）
        const preSig = axSignature(win);
        const prepLabels = labelMap(preSig.lines);
        const preDialog = detectDialog(preSig);

        // snapshot_id 为空 = 这个 id 拿不到可复用的 AX 快照（应用级占位条目/窗口已失效）。
        // 此时往下跑一整批动作只会全部 hard_error，还解释不出原因，白花时间。
        if (!preSig.snapshot_id) {
          const allW = listWindows(String(args.app || win.app || ""));
          const meta = allW.find((x) => Number(x.window_id) === Number(win.window_id));
          if (meta && !isRealAxWindow(meta)) {
            send({ jsonrpc: "2.0", id, result: textResult(notARealWindowError(args.app || win.app, win.window_id)) });
            return;
          }
        }

        // 模态面板挡着时，任何键鼠事件都到不了主界面，硬跑只会白等 20s 并留下更乱的现场。
        // 唯一例外：这批 ops 的第一步就是点对话框上的按钮（用户/模型明确要处理它）。
        if (preDialog) {
          const first = ops[0] || {};
          const firstLabel = first.on && prepLabels ? prepLabels[first.on] : "";
          const dialogBtns = new Set(preDialog.buttons.map((x) => x.replace(/…$/, "")));
          const targetsDialog =
            (first.op === "click" || first.op === "press") &&
            (dialogBtns.has(String(firstLabel || "").replace(/…$/, "")) ||
              dialogBtns.has(String(first.label || "").replace(/…$/, "")));
          if (!targetsDialog) {
            send({
              jsonrpc: "2.0",
              id,
              result: textResult({
                ok: false,
                blocked: true,
                blocking_dialog: preDialog,
                needs_confirmation: true,
                window_id: win.window_id,
                elapsed_ms: Date.now() - tCall,
                reason: `目标窗口被模态面板挡住（按钮：${preDialog.typical_buttons.join(" / ")}），本批 ops 未执行。键鼠事件会全部落到对话框上。先处理它：用 act 点其中一个按钮（如 click on 对应元素 id），或把「内容真正写进文件」改用 save 的 strategy:"direct"。`,
                hint: "若这些 ops 本来就是要点对话框，把该 click 放到 ops 第一位即可放行。",
              }),
            });
            return;
          }
        }

        const ctx = {
          beforeHash: null,
          preSig,
          // 应用画像：复用 preSig 这份树，不额外读 AX。
          // 用途是「动手前先知道这个应用的 AX 能不能信」，不是判成败。
          profile: axProfile(win, preSig),
          // 保留一份调用开始时的 AX 行：预判「元素 id 是否真的存在」要用它，
          // 而 preSig 在 runOps 里会被置空（beforeHash 已取走）。
          preSigLines: preSig.lines,
          degraded: false,
          dryRun: !!args.dry_run,
          allowRisky: !!args.allow_risky,
          labels: prepLabels,
          watch: new Map(),
          deadline: args.max_ms ? tCall + Number(args.max_ms) : null,
        };
        // 关注的文件：显式 watch + 每个 save op 的 path，都在执行前记录基线
        for (const w of Array.isArray(args.watch) ? args.watch : []) {
          if (typeof w === "string") ctx.watch.set(w, fileSig(w));
        }
        for (const o of ops) {
          if (o && o.op === "save" && o.path) ctx.watch.set(String(o.path), fileSig(o.path));
        }
        const _userFrontBefore = args.restore_focus === true ? frontNow() : null;
        const _userPosBefore =
          args.restore_focus === true && fs.existsSync("/tmp/vhid-ctl.sock")
            ? (() => {
                const pr = runVhidCmd(["pos"]);
                const m = pr.ok && String(pr.out || "").match(/^OK\s+(-?\d+)\s+(-?\d+)/);
                return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
              })()
            : null;
        let res = runOps(win, ops, ctx);
        let restoredUser = null;
        if (args.restore_focus === true) {
          const curFront = frontNow();
          if (_userFrontBefore?.name && (!curFront || curFront.asn !== _userFrontBefore.asn)) {
            spawnSync("/usr/bin/osascript", ["-e", `tell application "${_userFrontBefore.name.replace(/"/g, '\\"')}" to activate`], {
              encoding: "utf8",
              timeout: 3000,
            });
          }
          if (_userPosBefore) {
            runVhidCmd(["move", String(_userPosBefore.x), String(_userPosBefore.y)]);
          }
          restoredUser = { app: _userFrontBefore?.name || null, cursor: _userPosBefore };
        }
        // 失败归因：原本只会回「动作失败」，但真实原因常常是应用弹了个模态框把事件全挡住了。
        if (!res.ok && !res.blocked) {
          const postDialog = preDialog || detectDialog(axSignature(win));
          if (postDialog) {
            res = {
              ...res,
              blocking_dialog: postDialog,
              reason: `动作未生效：目标窗口有模态面板挡着（按钮：${postDialog.typical_buttons.join(" / ")}）。键鼠事件到不了主界面——先点掉它再重试。`,
            };
          }
        }
        // 动作后复核的成本分两档：
        //   observe_after:true → 完整 observe（截图 + OCR + 标注，约 0.8–1s，附图像）
        //   默认              → 只读一次 AX 树（约 0.2s），给 title / snapshot_id / 元素短表 / ax_changed
        // 以前无条件跑完整 observe，但结果里只用了 title 和元素个数，图像又被客户端丢掉，
        // 等于每一步动作都白付一次截图 + OCR。
        // 现在默认档把 snapshot_id 和精简元素一起带回去：axSignature 内部本来就跑了一次
        // `see --tree`，快照已经生成，只回个数量等于把它扔掉，逼模型下一步再 observe 一遍。
        let finalObs = null;
        let finalLight = null;
        if (res.mutated && !args.dry_run) {
          if (args.observe_after === true) {
            finalObs = observe({ window_id: win.window_id, annotate: true, ocr: true, max_elements: 25 });
          } else {
            const sig = axSignature(win);
            finalLight = {
              title: sig.title ?? windowInfo(win.window_id)?.title ?? null,
              // snapshot_id 可直接喂给下一次 act 的 snapshot（elem id 属于它），
              // 省掉「先 observe 再 act」的一次往返。再动一次就失效，失效后重新 observe。
              snapshot_id: sig.snapshot_id,
              ax_nodes: sig.count,
              ax_changed: sig.hash !== preSig.hash,
              elements: slimElements(sig.lines),
              elements_total: sig.count,
            };
          }
        }
        // 完整 observe 的结果原样回传（去掉 image_path，图片单独作为 image content 附带）。
        // 以前只留 { title, elements: 数量 }，把 bounds、坐标空间、snapshot_id 全丢了 ——
        // 那等于跑了一次 observe 又把结果扔掉。
        const finalOut = finalObs
          ? (({ image_path: _ip, ...rest }) => ({ ...rest, full: true }))(finalObs)
          : finalLight;
        // 出口处统一结算：ok 由证据推导，不再由各分支手写。
        // 文件签名只在这里读一次，喂给 settleBatch 判定「世界有没有动」。
        const watchFiles = ctx.watch.size
          ? Object.fromEntries(
              [...ctx.watch.entries()].map(([k, before]) => {
                const now = fileSig(k);
                return [k, { before, now, changed: fileChanged(before, now) }];
              }),
            )
          : undefined;
        const anyFileChanged = !!watchFiles && Object.values(watchFiles).some((f) => f.changed);
        res = settleBatch(res, { fileChanged: anyFileChanged, dryRun: ctx.dryRun });
        send({
          jsonrpc: "2.0",
          id,
          result: textResult(
            {
              ...res,
              ...(preDialog && res.ok && !res.blocking_dialog
                ? { dialog_warning: `执行前窗口已有模态面板（${preDialog.typical_buttons.join(" / ")}），动作可能没有落到主界面` }
                : {}),
              window_id: win.window_id,
              elapsed_ms: Date.now() - tCall,
              route_switches: (res.log || []).filter((x) => x && (x.fallback_used || x.route_switched)).length,
              files: watchFiles,
              // 应用画像：告诉模型这台应用的 AX 到底可不可信。
              // 有它，「AXPress 回 ok 但界面没动」才有解释；没有它，模型只能反复重试。
              ...(ctx.profile ? { app_profile: ctx.profile } : {}),
              ...(restoredUser ? { restored_user: restoredUser } : {}),
              final: finalOut,
            },
            args.inline_image === false ? null : finalObs?.image_path,
          ),
        });
        return;
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `未知工具: ${name}` } });
    } catch (err) {
      const msg = String(err?.message || err);
      // 结构化错误：模型要能分清「窗口没了」「参数错」「权限缺」，才能选对自愈动作。
      const kind =
        /已不存在|不可访问/.test(msg) ? "window_gone"
        : /未找到|not found/i.test(msg) ? "window_not_found"
        : /必须提供/.test(msg) ? "bad_arguments"
        : /permission|授权|TCC|-10004|-1743/i.test(msg) ? "permission_denied"
        : "unknown";
      const hint =
        kind === "window_gone" ? "先调 windows 拿新的 window_id"
        : kind === "window_not_found" ? "确认应用在运行且有窗口；最小化不影响"
        : kind === "permission_denied" ? "去 系统设置 → 隐私与安全性 检查屏幕录制/辅助功能/自动化"
        : "";
      send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ ok: false, error_kind: kind, error: msg, hint }) }],
        },
      });
    }
    return;
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
});
