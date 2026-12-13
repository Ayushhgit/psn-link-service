import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { loadConfig } from "../config.js";
import { buildContainer } from "../container.js";
import { createLogger } from "../log.js";

/**
 * Manage PSN service accounts without putting the npsso in shell history.
 *   npm run sa:add -- "main bot"               (prompts for npsso)
 *   npm run sa:add -- "main bot" --clipboard   (reads npsso, or the whole ssocookie JSON, from the clipboard, then clears it)
 *   npm run sa:rotate -- <id> [--clipboard]
 *   npm run sa:list
 * When the API runs on PGlite, stop it first (PGlite is single-process).
 */
const args = process.argv.slice(2);
const fromClipboard = args.includes("--clipboard");
const [cmd, arg] = args.filter((a) => a !== "--clipboard");
const cfg = loadConfig();
const c = await buildContainer(cfg, createLogger("warn"));

/** Accept the bare token or the raw {"npsso":"...","expires_in":...} JSON. */
const extract = (v: string) => v.trim().replace(/^.*"npsso"\s*:\s*"([^"]+)".*$/s, "$1");

function clipboard(op: "read" | "clear"): string {
  if (process.platform === "win32")
    return execFileSync("powershell", ["-NoProfile", "-Command", op === "read" ? "Get-Clipboard -Raw" : "Set-Clipboard -Value ' '"], { encoding: "utf8" });
  if (process.platform === "darwin") return op === "read" ? execFileSync("pbpaste", { encoding: "utf8" }) : (execFileSync("pbcopy", { input: "" }), "");
  return op === "read" ? execFileSync("xclip", ["-o", "-selection", "clipboard"], { encoding: "utf8" }) : (execFileSync("xclip", ["-selection", "clipboard"], { input: "" }), "");
}

async function readNpsso(): Promise<string> {
  if (fromClipboard) return extract(clipboard("read"));
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const ch of process.stdin) chunks.push(ch as Buffer);
    return extract(Buffer.concat(chunks).toString("utf8"));
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const v = await rl.question("Paste npsso (from https://ca.account.sony.com/api/v1/ssocookie): ");
  rl.close();
  return extract(v);
}

const done = () => {
  if (fromClipboard) {
    try {
      clipboard("clear");
      console.log("Clipboard cleared.");
    } catch {}
  }
};

try {
  if (cmd === "add") {
    const id = await c.pool.addAccount(arg ?? "service account", await readNpsso());
    console.log(`Added and verified service account ${id}`);
    done();
  } else if (cmd === "rotate") {
    if (!arg) throw new Error("usage: sa:rotate -- <id>");
    await c.pool.rotateNpsso(arg, await readNpsso());
    console.log(`Rotated npsso for ${arg}`);
    done();
  } else if (cmd === "list") {
    console.table((await c.pool.status()).accounts);
  } else {
    console.error("usage: service-account add [label] | rotate <id> | list");
    process.exitCode = 2;
  }
} catch (e) {
  console.error("Failed:", (e as Error).message);
  process.exitCode = 1;
} finally {
  await c.db.close();
}
