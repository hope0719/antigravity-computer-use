#!/Users/hope/.local/bin/node
import { spawnSync } from "node:child_process";
import readline from "node:readline";

const PEEKABOO = "/opt/homebrew/bin/peekaboo";
const PYTHON = "/opt/homebrew/bin/python3";
const GRID_SCRIPT = "/Users/hope/.gemini/config/cua-turbo/grid_overlay.py";

function runPeekaboo(args, timeoutMs = 15000) {
  const start = Date.now();
  const res = spawnSync(PEEKABOO, args, {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const ms = Date.now() - start;
  const out = `${res.stdout || ""}${res.stderr || ""}`.trim();
  const softUnconfirmed =
    out.includes("did not return a confirmed outcome") ||
    out.includes("Click dispatched but not verified") ||
    out.includes("did not return an accepted outcome");
  const ok = res.status === 0 || softUnconfirmed;
  return { ok, code: res.status, softUnconfirmed, ms, output: out.slice(0, 300) };
}

function captureGrid(opts = {}) {
  const res = spawnSync(PYTHON, [GRID_SCRIPT], {
    input: JSON.stringify(opts),
    encoding: "utf8",
    timeout: 15000,
  });
  if (res.status !== 0) {
    throw new Error(`screenshot_grid failed: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return JSON.parse(res.stdout.trim());
}

function sleepSync(ms) {
  const clamped = Math.max(0, Math.min(10000, Number(ms) || 0));
  if (clamped > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, clamped);
  }
}

function executeStep(step) {
  const op = step.op;
  const base = ["--no-remote"];
  switch (op) {
    case "focus":
      return runPeekaboo(["app", "switch", "--to", String(step.app), ...base]);
    case "click":
    case "double_click":
    case "triple_click":
    case "right_click": {
      const args = [
        "click",
        "--at",
        `${Math.round(step.x)},${Math.round(step.y)}`,
        "--foreground",
        "--input-strategy",
        "synthOnly",
        ...base,
      ];
      if (op === "double_click" || step.double) args.push("--double");
      if (op === "triple_click" || step.triple) args.push("--triple");
      if (op === "right_click" || step.right) args.push("--right");
      if (Array.isArray(step.modifiers) && step.modifiers.length) {
        args.push("--modifiers", step.modifiers.join(","));
      }
      return runPeekaboo(args);
    }
    case "move":
      return runPeekaboo([
        "move",
        "--to",
        `${Math.round(step.x)},${Math.round(step.y)}`,
        "--foreground",
        ...base,
      ]);
    case "drag":
      return runPeekaboo([
        "drag",
        "--from-coords",
        `${Math.round(step.from_x)},${Math.round(step.from_y)}`,
        "--to-coords",
        `${Math.round(step.to_x)},${Math.round(step.to_y)}`,
        "--duration",
        String(step.duration ?? 350),
        "--foreground",
        ...base,
      ]);
    case "paste": {
      const args = [
        "paste",
        "--text",
        String(step.text ?? ""),
        "--foreground",
        "--restore-delay-ms",
        String(step.restore_delay_ms ?? 300),
        ...base,
      ];
      return runPeekaboo(args);
    }
    case "type":
      return runPeekaboo(["type", String(step.text ?? ""), "--foreground", ...base]);
    case "key": {
      const chords = Array.isArray(step.keys) ? step.keys : [String(step.keys ?? step.key ?? "")];
      const results = [];
      for (const ch of chords) {
        if (!ch) continue;
        results.push(runPeekaboo(["press", ch, "--foreground", ...base]));
        if (step.delay_ms) sleepSync(step.delay_ms);
      }
      return {
        ok: results.every((r) => r.ok),
        chords: chords.length,
        ms: results.reduce((s, r) => s + r.ms, 0),
      };
    }
    case "scroll":
      return runPeekaboo([
        "scroll",
        "--direction",
        String(step.direction || "down"),
        "--amount",
        String(step.amount ?? 5),
        "--foreground",
        ...base,
      ]);
    case "menu":
      return runPeekaboo(["menu", "click", "--app", String(step.app), "--path", String(step.path), ...base]);
    case "sleep": {
      const ms = Number(step.ms ?? 300);
      sleepSync(ms);
      return { ok: true, ms };
    }
    default:
      return { ok: false, error: `Unknown op: ${op}` };
  }
}

const TOOLS = [
  {
    name: "desktop_batch",
    description:
      "Execute a sequence of macOS desktop GUI actions in one call (focus, click, double_click, triple_click, right_click, move, drag, paste, type, key, scroll, menu, sleep) without aborting on Qt/WPS unconfirmed-outcome notices. Optionally captures a grid-overlaid logical-coordinate screenshot at the end.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "Ordered list of GUI actions to execute.",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: [
                  "focus",
                  "click",
                  "double_click",
                  "triple_click",
                  "right_click",
                  "move",
                  "drag",
                  "paste",
                  "type",
                  "key",
                  "scroll",
                  "menu",
                  "sleep",
                ],
              },
              app: { type: "string" },
              x: { type: "number" },
              y: { type: "number" },
              from_x: { type: "number" },
              from_y: { type: "number" },
              to_x: { type: "number" },
              to_y: { type: "number" },
              duration: { type: "number" },
              modifiers: { type: "array", items: { type: "string" } },
              text: { type: "string" },
              restore_delay_ms: { type: "number" },
              keys: {
                oneOf: [
                  { type: "string" },
                  { type: "array", items: { type: "string" } },
                ],
              },
              delay_ms: { type: "number" },
              direction: { type: "string", enum: ["up", "down", "left", "right"] },
              amount: { type: "number" },
              path: { type: "string" },
              ms: { type: "number" },
            },
            required: ["op"],
          },
        },
        step_delay_ms: {
          type: "number",
          description: "Default pause between steps in ms (default 150).",
        },
        screenshot_after: {
          type: "boolean",
          description: "Capture a screenshot after all steps complete (default false).",
        },
        grid: {
          type: "boolean",
          description: "Overlay logical pixel coordinate grid on screenshot_after (default true).",
        },
        grid_step: {
          type: "number",
          description: "Major grid spacing in logical px (default 100, or 50 when cropped).",
        },
        crop: {
          type: "object",
          description: "Optional logical coordinate crop {x, y, width, height} for zoomed inspection.",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
        },
      },
      required: ["steps"],
    },
  },
  {
    name: "screenshot_grid",
    description:
      "Capture the macOS screen (or a zoomed logical-coordinate crop region) with an exact logical-pixel coordinate grid overlay (red X vertical lines, blue Y horizontal lines) so GUI click coordinates can be read directly with sub-5px accuracy.",
    inputSchema: {
      type: "object",
      properties: {
        grid: { type: "boolean", description: "Draw coordinate grid overlay (default true)." },
        grid_step: { type: "number", description: "Major grid spacing in logical px (default 100 full, 50 cropped)." },
        crop: {
          type: "object",
          description: "Optional logical coordinate region {x, y, width, height} to crop and zoom.",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
        },
      },
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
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
        serverInfo: { name: "cua-turbo", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "notifications/initialized" || method === "initialized") {
    return;
  }

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    try {
      const name = params?.name;
      const args = params?.arguments || {};
      if (name === "screenshot_grid") {
        const result = captureGrid(args);
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
        });
        return;
      }
      if (name === "desktop_batch") {
        const steps = Array.isArray(args.steps) ? args.steps : [];
        const stepDelay = Number(args.step_delay_ms ?? 150);
        const log = [];
        for (let i = 0; i < steps.length; i++) {
          const r = executeStep(steps[i]);
          log.push({ index: i, op: steps[i].op, ...r });
          if (i < steps.length - 1 && stepDelay > 0 && steps[i].op !== "sleep") {
            sleepSync(stepDelay);
          }
        }
        let screenshot = null;
        if (args.screenshot_after) {
          sleepSync(200);
          screenshot = captureGrid({
            grid: args.grid ?? true,
            ...(args.grid_step ? { grid_step: args.grid_step } : {}),
            ...(args.crop ? { crop: args.crop } : {}),
          });
        }
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ completed: log.length, log, screenshot }, null, 2),
              },
            ],
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: String(err?.message || err) }],
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, result: {} });
  }
});
