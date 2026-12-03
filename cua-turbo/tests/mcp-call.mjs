#!/usr/bin/env node
// 通用单次调用：node tests/mcp-call.mjs <tool> '<json-args>'
// 例: node tests/mcp-call.mjs act '{"window_id":16734,"ops":[{"op":"click","at":{"x":10,"y":10}}]}'
import { spawn } from "node:child_process";
import path from "node:path";

const SERVER = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const tool = process.argv[2];
const args = process.argv[3] ? JSON.parse(process.argv[3]) : {};

const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "pipe"] });
let buf = ""; const pending = new Map(); let id = 1;
child.stdout.on("data", (d) => {
  buf += d.toString(); let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
child.stderr.on("data", (d) => { const s = d.toString().trim(); if (s) console.error("[stderr]", s.slice(0, 200)); });
const rpc = (method, params, t = 60000) => new Promise((res) => {
  const n = id++; pending.set(n, res);
  setTimeout(() => res({ timeout: true }), t);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
});

const t0 = Date.now();
await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "call", version: "1" } });
const m = await rpc("tools/call", { name: tool, arguments: args });
const txt = m?.result?.content?.find?.((c) => c.type === "text")?.text;
let out = txt;
try { out = JSON.stringify(JSON.parse(txt), null, 2); } catch {}
console.log(`── ${tool} (${Date.now() - t0}ms) ──`);
console.log(out);
child.kill(); process.exit(0);
