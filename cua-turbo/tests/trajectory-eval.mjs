#!/usr/bin/env node
// trajectory-eval.mjs 单元测试：验证轨迹解析与回归对比逻辑
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeTrajectory, diffTrajectories } from "../tools/trajectory-eval.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cua-traj-test-"));

function makeTrajectory(name, turns) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "session.json"),
    JSON.stringify({ schema_version: 1, cursor: { present: true, sample_count: 10 }, video: { present: false } }),
  );
  turns.forEach((t, idx) => {
    const td = path.join(dir, `turn-${String(idx + 1).padStart(5, "0")}`);
    fs.mkdirSync(td, { recursive: true });
    fs.writeFileSync(
      path.join(td, "action.json"),
      JSON.stringify({
        tool: t.tool,
        result_error: !!t.err,
        result_summary: t.summary || "ok",
        t_start_ms_from_session_start: idx * 1000,
        t_ms_from_session_start: idx * 1000 + (t.ms ?? 200),
      }),
    );
    fs.writeFileSync(
      path.join(td, "evidence.json"),
      JSON.stringify({
        schema: "cua-turn-evidence/v1",
        before: { state: { nodes_visited: 100, truncated: false, walk_elapsed_ms: 40 } },
        after: { state: { nodes_visited: 105, truncated: !!t.trunc, walk_elapsed_ms: 45 } },
      }),
    );
  });
  return dir;
}

try {
  const baseDir = makeTrajectory("base", [
    { tool: "click", ms: 200, summary: "Clicked 7" },
    { tool: "click", ms: 300, summary: "Clicked =" },
  ]);
  const candDir = makeTrajectory("cand", [
    { tool: "click", ms: 210, summary: "Clicked 7" },
    { tool: "click", ms: 290, err: true, summary: "not_visible", trunc: true },
  ]);

  const base = analyzeTrajectory(baseDir);
  assert.equal(base.summary.total_turns, 2);
  assert.equal(base.summary.succeeded, 2);
  assert.equal(base.summary.failed, 0);
  assert.equal(base.summary.avg_action_ms, 250);
  assert.equal(base.turns[0].node_delta, 5);

  const cand = analyzeTrajectory(candDir);
  assert.equal(cand.summary.failed, 1);
  assert.equal(cand.summary.truncated_turns, 1);
  assert.equal(cand.failures.length, 1);

  const diff = diffTrajectories(base, cand);
  assert.equal(diff.has_regression, true);
  assert.equal(diff.failed_delta, 1);
  assert.equal(diff.step_diffs[0].kind, "regression");

  const sameDiff = diffTrajectories(base, base);
  assert.equal(sameDiff.has_regression, false);

  console.log("✅ trajectory-eval 单元测试全部通过 (4/4)");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
