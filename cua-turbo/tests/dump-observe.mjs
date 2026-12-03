#!/usr/bin/env node
// 一次性观测转储：node tests/dump-observe.mjs <window_id>
import { spawn } from "node:child_process";
import path from "node:path";

const SERVER = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const wid = Number(process.argv[2]);
const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "ignore"] });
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
const rpc = (method, params) => new Promise((res) => { const n = id++; pending.set(n, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });

await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "dump", version: "1" } });
const m = await rpc("tools/call", { name: "observe", arguments: { window_id: wid } });
const t = m?.result?.content?.find?.((c) => c.type === "text")?.text;
const o = JSON.parse(t);
console.log("顶层键:", Object.keys(o).join(", "));
console.log("image:", JSON.stringify(o.image));
console.log("coordinate_space:", JSON.stringify(o.coordinate_space));
console.log("elements[0..2]:", JSON.stringify((o.elements || []).slice(0, 3)));
console.log("warnings:", JSON.stringify(o.warnings || o.warning));
child.kill(); process.exit(0);
