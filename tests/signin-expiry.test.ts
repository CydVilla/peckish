/** Sign-in expiry: warn when it helps, stay quiet when it would cry wolf. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expiryWarning } from "../src/signin.js";
import { buildSessionContext } from "../src/agent.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-dd-cli.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const workdir = mkdtempSync(join(tmpdir(), "peckish-expiry-"));
process.on("exit", () => rmSync(workdir, { recursive: true, force: true }));
chmodSync(FAKE, 0o755);

const HOUR = 3_600_000;
const now = Date.parse("2026-12-21T12:00:00Z");
const token = (hours: number, extra = {}) => ({
  source: "env",
  expires_at: new Date(now + hours * HOUR).toISOString(),
  ...extra,
});

test("a token that can't renew is flagged inside its last day", () => {
  assert.equal(expiryWarning(token(25), now), null);
  assert.match(expiryWarning(token(23.5), now)!, /about 23 hours/);
  assert.match(expiryWarning(token(1.5), now)!, /90 minutes/);
  assert.match(expiryWarning(token(1 / 60), now)!, /1 minute /);
  assert.match(expiryWarning(token(-1), now)!, /has expired/);
});

test("the fix named matches where the sign-in lives", () => {
  assert.match(expiryWarning(token(2), now)!, /export-token.*restart Peckish/);
  assert.match(expiryWarning(token(2, { source: "keychain" }), now)!, /dd-cli login/);
});

test("a self-renewing or unreadable sign-in raises nothing", () => {
  assert.equal(expiryWarning(token(2, { source: "keychain", has_refresh_token: true }), now), null);
  assert.equal(expiryWarning(token(-50, { source: "keychain", has_refresh_token: true }), now), null);
  assert.equal(expiryWarning({ source: "env", expires_at: "unknown", expired: "unknown" }, now), null);
  assert.equal(expiryWarning({}, now), null);
});

test("the terminal and web prompt carry the warning only when there is one", () => {
  const base = { defaultAddressLine: null, timezone: "UTC" };
  assert.match(buildSessionContext({ ...base, signinWarning: "expires soon" }), /Sign-in warning.*expires soon/);
  assert.doesNotMatch(buildSessionContext(base), /Sign-in warning/);
});

/** Ask a real MCP server process for its session context. */
function sessionContext(env: Record<string, string>): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/mcp.ts"], {
      cwd: ROOT,
      env: { ...process.env, HOME: workdir, DD_CLI_PATH: FAKE, FAKE_DD_CLI_VERSION: "0.2.6", ...env },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => (child.kill(), reject(new Error("no reply"))), 20_000);
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      for (const line of out.split("\n").slice(0, -1)) {
        const msg = JSON.parse(line);
        if (msg.id !== 2) continue;
        clearTimeout(timer);
        child.kill();
        resolve(JSON.parse(msg.result.content[0].text));
      }
    });
    const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "get_session_context", arguments: { intent: "Help the user order" } } });
  });
}

test("the MCP server reports a healthy, an expiring and a rejected sign-in", async () => {
  const soon = JSON.stringify({ source: "env", expires_at: new Date(Date.now() + 5.5 * HOUR).toISOString() });
  const [healthy, expiring, old, rejected] = await Promise.all([
    sessionContext({}),
    sessionContext({ FAKE_DD_CLI_AUTH: soon }),
    sessionContext({ FAKE_DD_CLI_AUTH: soon, FAKE_DD_CLI_VERSION: "0.2.5" }),
    sessionContext({ FAKE_DD_CLI_REJECT_AUTH: "1" }),
  ]);
  assert.ok(!("signin_warning" in healthy) && !("signin_required" in healthy));
  assert.equal(healthy.default_address.label, "Home");
  assert.match(expiring.signin_warning, /about 5 hours/);
  assert.ok(!("signin_warning" in old), "0.2.5 has no auth status to ask");
  assert.match(rejected.signin_required, /missing or expired/);
  assert.match(rejected.default_address, /until the user signs in/);
});
