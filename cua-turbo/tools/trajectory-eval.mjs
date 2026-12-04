#!/usr/bin/env node
// cua-driver 轨迹分析与回归对比工具（trajectory-eval.mjs）
//
// 用法：
//   node cua-turbo/tools/trajectory-eval.mjs <recording_dir> [--json]
//   node cua-turbo/tools/trajectory-eval.mjs --diff <baseline_dir> <candidate_dir> [--json]
//
// 解析 `cua-driver` 的 `start_recording` / `stop_recording` 产出的轨迹目录：
//   - session.json
//   - turn-NNNNN/action.json
//   - turn-NNNNN/evidence.json
//   - turn-NNNNN/before_state.json & after_state.json
// 汇总每一步耗时、报错、AX 树节点变化、截断警告与截图完整度，并支持两次录制的回归对比。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function analyzeTrajectory(dir) {
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir)) {
    throw new Error(`轨迹目录不存在: ${absDir}`);
  }

  const session = readJsonSafe(path.join(absDir, "session.json")) || {};
  const entries = fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^turn-\d+$/.test(d.name))
    .map((d) => d.name)
    .sort();

  const turns = entries.map((name) => {
    const tDir = path.join(absDir, name);
    const action = readJsonSafe(path.join(tDir, "action.json")) || {};
    const evidence = readJsonSafe(path.join(tDir, "evidence.json")) || {};

    const startMs = typeof action.t_start_ms_from_session_start === "number" ? action.t_start_ms_from_session_start : null;
    const endMs = typeof action.t_ms_from_session_start === "number" ? action.t_ms_from_session_start : null;
    const durationMs = startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : null;

    const beforeNodes = evidence?.before?.state?.nodes_visited ?? null;
    const afterNodes = evidence?.after?.state?.nodes_visited ?? null;
    const nodeDelta = beforeNodes !== null && afterNodes !== null ? afterNodes - beforeNodes : null;
    const truncated = Boolean(evidence?.before?.state?.truncated || evidence?.after?.state?.truncated);

    return {
      turn: name,
      tool: action.tool || "unknown",
      ok: !action.result_error,
      result_summary: action.result_summary || "",
      duration_ms: durationMs,
      timestamp: action.timestamp || null,
      redacted: Boolean(action.redacted),
      truncated,
      nodes_before: beforeNodes,
      nodes_after: afterNodes,
      node_delta: nodeDelta,
      walk_before_ms: evidence?.before?.state?.walk_elapsed_ms ?? null,
      walk_after_ms: evidence?.after?.state?.walk_elapsed_ms ?? null,
      artifacts: {
        before_png: fs.existsSync(path.join(tDir, "before.png")),
        after_png: fs.existsSync(path.join(tDir, "after.png")),
        click_png: fs.existsSync(path.join(tDir, "click.png")),
      },
    };
  });

  const errorTurns = turns.filter((t) => !t.ok);
  const truncatedTurns = turns.filter((t) => t.truncated);
  const durations = turns.map((t) => t.duration_ms).filter((v) => typeof v === "number");
  const totalActionMs = durations.reduce((a, b) => a + b, 0);
  const avgActionMs = durations.length ? Math.round(totalActionMs / durations.length) : 0;
  const maxActionMs = durations.length ? Math.max(...durations) : 0;

  return {
    dir: absDir,
    schema_version: session.schema_version ?? null,
    video_present: Boolean(session?.video?.present),
    cursor_samples: session?.cursor?.sample_count ?? 0,
    summary: {
      total_turns: turns.length,
      succeeded: turns.length - errorTurns.length,
      failed: errorTurns.length,
      success_rate: turns.length ? Number((((turns.length - errorTurns.length) / turns.length) * 100).toFixed(1)) : 100,
      truncated_turns: truncatedTurns.length,
      total_action_ms: totalActionMs,
      avg_action_ms: avgActionMs,
      max_action_ms: maxActionMs,
    },
    failures: errorTurns.map((t) => ({
      turn: t.turn,
      tool: t.tool,
      duration_ms: t.duration_ms,
      result_summary: t.result_summary,
    })),
    turns,
  };
}

export function diffTrajectories(baseReport, candReport) {
  const maxLen = Math.max(baseReport.turns.length, candReport.turns.length);
  const stepDiffs = [];
  for (let i = 0; i < maxLen; i++) {
    const a = baseReport.turns[i];
    const b = candReport.turns[i];
    if (!a || !b) {
      stepDiffs.push({
        index: i + 1,
        kind: !a ? "added_turn" : "removed_turn",
        baseline: a ? `${a.tool} (${a.ok ? "ok" : "err"})` : null,
        candidate: b ? `${b.tool} (${b.ok ? "ok" : "err"})` : null,
      });
      continue;
    }
    const statusChanged = a.ok !== b.ok;
    const toolChanged = a.tool !== b.tool;
    const deltaMs = typeof a.duration_ms === "number" && typeof b.duration_ms === "number" ? b.duration_ms - a.duration_ms : null;
    if (statusChanged || toolChanged || (deltaMs !== null && Math.abs(deltaMs) >= 300)) {
      stepDiffs.push({
        index: i + 1,
        turn: b.turn,
        kind: statusChanged ? (b.ok ? "fixed" : "regression") : toolChanged ? "tool_changed" : "latency_shift",
        tool_baseline: a.tool,
        tool_candidate: b.tool,
        ok_baseline: a.ok,
        ok_candidate: b.ok,
        duration_delta_ms: deltaMs,
      });
    }
  }

  return {
    baseline_dir: baseReport.dir,
    candidate_dir: candReport.dir,
    turns_delta: candReport.summary.total_turns - baseReport.summary.total_turns,
    failed_delta: candReport.summary.failed - baseReport.summary.failed,
    avg_action_ms_delta: candReport.summary.avg_action_ms - baseReport.summary.avg_action_ms,
    has_regression:
      candReport.summary.failed > baseReport.summary.failed ||
      stepDiffs.some((d) => d.kind === "regression"),
    step_diffs: stepDiffs,
  };
}

function formatReport(report) {
  const s = report.summary;
  const lines = [
    `📊 Trajectory Report: ${report.dir}`,
    `   Turns: ${s.total_turns} (✅ ${s.succeeded} / ❌ ${s.failed}, 成功率 ${s.success_rate}%)`,
    `   Latency: total ${s.total_action_ms}ms | avg ${s.avg_action_ms}ms | max ${s.max_action_ms}ms`,
    `   Signals: truncated=${s.truncated_turns} | video=${report.video_present} | cursor_samples=${report.cursor_samples}`,
    "",
  ];
  for (const t of report.turns) {
    const icon = t.ok ? "✅" : "❌";
    const dur = t.duration_ms !== null ? `${t.duration_ms}ms` : "-";
    const nd = t.node_delta !== null ? `Δax=${t.node_delta >= 0 ? "+" : ""}${t.node_delta}` : "Δax=-";
    const flags = [t.truncated ? "TRUNC" : "", t.redacted ? "REDACTED" : "", t.artifacts.click_png ? "click.png" : ""]
      .filter(Boolean)
      .join(",");
    lines.push(
      `  ${icon} ${t.turn}  ${t.tool.padEnd(18)} ${dur.padStart(6)}  ${nd.padEnd(9)} ${flags ? `[${flags}] ` : ""}${t.result_summary.slice(0, 80)}`,
    );
  }
  return lines.join("\n");
}

function formatDiff(diff) {
  const lines = [
    `🔍 Trajectory Diff`,
    `   Baseline : ${diff.baseline_dir}`,
    `   Candidate: ${diff.candidate_dir}`,
    `   Delta    : turns=${diff.turns_delta >= 0 ? "+" : ""}${diff.turns_delta}, failed=${diff.failed_delta >= 0 ? "+" : ""}${diff.failed_delta}, avg_ms=${diff.avg_action_ms_delta >= 0 ? "+" : ""}${diff.avg_action_ms_delta}ms`,
    `   Verdict  : ${diff.has_regression ? "❌ REGRESSION DETECTED" : "✅ NO REGRESSION"}`,
  ];
  if (diff.step_diffs.length) {
    lines.push("");
    for (const d of diff.step_diffs) {
      lines.push(`  - #${d.index} [${d.kind}] ${JSON.stringify(d)}`);
    }
  }
  return lines.join("\n");
}

const isMain = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const clean = args.filter((a) => a !== "--json");

  if (clean[0] === "--diff" && clean[1] && clean[2]) {
    const a = analyzeTrajectory(clean[1]);
    const b = analyzeTrajectory(clean[2]);
    const d = diffTrajectories(a, b);
    console.log(asJson ? JSON.stringify(d, null, 2) : formatDiff(d));
    process.exit(d.has_regression ? 1 : 0);
  } else if (clean[0] && !clean[0].startsWith("-")) {
    const r = analyzeTrajectory(clean[0]);
    console.log(asJson ? JSON.stringify(r, null, 2) : formatReport(r));
    process.exit(0);
  } else {
    console.error("用法:");
    console.error("  node cua-turbo/tools/trajectory-eval.mjs <recording_dir> [--json]");
    console.error("  node cua-turbo/tools/trajectory-eval.mjs --diff <baseline_dir> <candidate_dir> [--json]");
    process.exit(2);
  }
}
