#!/usr/bin/env node
// Prints a 15-minute, single-use link for registering a new passkey when all others are lost.
// Requires wrangler access to the production Cloudflare account; that access is the authority.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

const email = process.argv[2]?.trim().toLowerCase() ?? "";
if (!/^[^\s@']+@[^\s@']+\.[^\s@']+$/.test(email) || process.argv[3] !== "--confirm-remote") {
  console.error("Usage: npm run admin:recovery -- <admin email> --confirm-remote");
  process.exit(1);
}
const code = randomBytes(32).toString("base64url");
const id = createHash("sha256").update(code).digest("hex");
const now = Math.floor(Date.now() / 1000);
const sql = `INSERT INTO issuer_admin_passkey_challenges (challenge_id, challenge, kind, authorized_email, expires_at, created_at) VALUES ('${id}', 'recovery', 'registration', '${email}', ${now + 900}, ${now})`;
const args = ["--no-install", "wrangler", "d1", "execute", "LIVE_DB", "--remote"];
const result = spawnSync("npx", [...args, "--config", "wrangler.pilot.jsonc", "--command", sql], {
  stdio: ["ignore", "ignore", "inherit"],
});
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`https://admin.poap.blocktrend.today/#recovery=${code}`);
console.log("15 分鐘內有效，只能用一次。這個 Email 必須在管理者名單內。");
