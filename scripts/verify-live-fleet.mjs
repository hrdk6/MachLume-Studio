// End-to-end check of the fleet write path on a deployed site, through the real UI:
// share (twice, to exercise the idempotency key), confirm the aggregate count rose, delete with the
// token kept in the browser, confirm it fell back. Uses the real evidence profile and runs from
// docs/evidence, and removes what it adds.
// Usage: node scripts/verify-live-fleet.mjs --url https://roofline-lab.vercel.app
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";

const i = process.argv.indexOf("--url");
const url = i > 0 ? process.argv[i + 1] : "https://roofline-lab.vercel.app";
const ev = JSON.parse(readFileSync(new URL("../docs/evidence/verify-arc130t-chrome155.json", import.meta.url), "utf8"));
const state = {
  v: 1,
  profiles: [ev.profile],
  activeProfileId: ev.profile.id,
  runs: ev.runs,
  settings: { theme: "system", ramGB: null, benchReps: 7, benchBudgetS: 45 },
  submissions: [],
  inFlightRun: null,
};
const total = async () => (await (await fetch(`${url}/api/fleet`)).json()).summary.total;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) process.exitCode = 1;
};

const before = await total();
const browser = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await browser.newContext();
await ctx.addInitScript((s) => {
  if (!localStorage.getItem("machlume-studio:v1")) localStorage.setItem("machlume-studio:v1", JSON.stringify(s));
}, state);
await ctx.addInitScript(() => localStorage.setItem("machlume-studio:intro", "seen"));
const page = await ctx.newPage();
const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.goto(`${url}/#/fleet`);

await page.getByRole("button", { name: "Share anonymously" }).click();
await page.getByText(/Shared\. The delete token/).waitFor({ timeout: 20_000 });
const subs = await page.evaluate(() => JSON.parse(localStorage.getItem("machlume-studio:v1")).submissions);
check(subs.length === 1 && subs[0].deleteToken.length > 20, "share stored an id and a delete token in this browser only");
check((await total()) === before + 1, `aggregate total rose from ${before} to ${before + 1}`);

await page.getByRole("button", { name: "Share anonymously" }).click();
await page.getByText(/already received earlier/).waitFor({ timeout: 20_000 });
check((await total()) === before + 1, "sharing the same payload again stored nothing new (idempotency key)");

const wrong = await fetch(`${url}/api/submissions?id=${subs[0].id}`, { method: "DELETE", headers: { Authorization: "Bearer wrong-token-wrong-token-wrong-token" } });
check(wrong.status === 404, `delete with a wrong token is refused (${wrong.status})`);

await page.getByRole("button", { name: "Delete" }).click();
await page.getByText("Deleted from the fleet.").waitFor({ timeout: 20_000 });
check((await total()) === before, `after delete the total is back to ${before}`);
check(errors.length === 0, `no console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
await browser.close();
