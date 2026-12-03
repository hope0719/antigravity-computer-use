#!/usr/bin/env node
// 等待纪律检查（v2.7.0）
//
// 约定：UI 侧不许出现「既没有可观测判据、也没有注释说明」的裸 sleepSync。
// 允许的两种等待只有 until(谓词) 和 waitFileChange()。
//
// 为什么要有这条门禁：十轮里二十多处裸 sleep 全是「猜多久」—— 猜短了状态没到（假失败+重试），
// 猜长了白等（一次 act 三十秒），猜对了也照样慢。三个症状一颗病根。
// 而每次修 bug 的收尾动作都是「再猜一个新的数字」：400、450、700、800……
// 不设门禁，这个约定一定会在下一次改版里烂回去，然后又变成「为什么又是同一个问题」。
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const lines = fs.readFileSync(SRC, "utf8").split("\n");

// 不带注释也豁免：
//   ① 定义本身、until 的轮询实现
//   ② waitFileChange 内部的轮询步长
//   ③ 调用方显式要求的等待（op.delay_ms / op.ms / op.wait_ms / op.backoff_ms / pre_wait_ms）
//      —— 这几类是「用户让我等」，不是「我猜要等多久」，性质不同，不该混进裸等待统计。
const ALLOW = [
  /function sleepSync/,
  /sleepSync\(Math\.min\(interval/,
  /sleepSync\(step\)/,
  /sleepSync\(op\.(delay_ms|ms|backoff_ms|wait_ms|pre_wait_ms)/,
];

const hits = [];
lines.forEach((ln, i) => {
  if (!/sleepSync\s*\(/.test(ln)) return;
  // 注释里提到这个函数名（解释约定本身）不算调用
  if (/^\s*(\/\/|\*|\/\*)/.test(ln)) return;
  if (ALLOW.some((re) => re.test(ln))) return;
  const selfComment = /\/\//.test(ln);
  const above = [1, 2, 3].map((k) => lines[i - k] || "").join("\n");
  const explained = selfComment || /无判据|没有可观测判据|只有这时|留.*时间|无法用状态判定/.test(above);
  hits.push({ line: i + 1, code: ln.trim(), explained });
});

const bare = hits.filter((h) => !h.explained);
console.log(`sleepSync 调用 ${hits.length} 处：已说明 ${hits.length - bare.length}，裸等待 ${bare.length}`);
for (const f of bare) console.log(`  ⚠️  L${f.line}  ${f.code}`);

// 基线：2026-11-26 已清到 0。任何新增的裸等待都必须有判据或写清原因 —— 不许再往回涨。
const LIMIT = 0;
if (bare.length > LIMIT) {
  console.error(
    `\n❌ 裸 sleep 从基线 ${LIMIT} 增到 ${bare.length}：新加的等待必须有判据（until / waitFileChange），` +
      `或者在上一行写清为什么没有判据。`,
  );
  process.exit(1);
}
console.log(`\n✅ 未超出基线（${bare.length}/${LIMIT}）`);
