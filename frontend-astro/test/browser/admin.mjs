// End-to-end check of the admin page against a local fork of Base mainnet. Nothing real is signed.
//   (contracts)      npx hardhat node --fork https://base-rpc.publicnode.com --chain-id 8453 --chain-type op
//   (frontend-astro) npx vite --config test/browser/vite.config.mjs
//   (frontend-astro) node --experimental-strip-types test/browser/admin.mjs <events.json> <screenshot dir>
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { chromium } from "@playwright/test";
import { createPublicClient, http, parseEther, toHex } from "viem";
import { base } from "viem/chains";
import {
  ISSUER_CONTRACT,
  issuancePlan,
  issuerAbi,
  verifyIssuanceReceipt,
} from "../../src/lib/issuer-issuance.ts";

const [eventsFile, shots] = process.argv.slice(2);
const cache = process.env.MEDIA_CACHE ?? mkdtempSync(`${tmpdir()}/titsia-media-`);
const FORK = "http://127.0.0.1:8545";
const events = JSON.parse(readFileSync(eventsFile, "utf8"));
const client = createPublicClient({ chain: base, transport: http(FORK) });
const read = (functionName, args) =>
  client.readContract({ address: ISSUER_CONTRACT, abi: issuerAbi, functionName, args });
const rpc = async (method, params = []) => {
  const response = await fetch(FORK, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
};
const gasPrice = 2n * (await createPublicClient({ chain: base, transport: http() }).getGasPrice());
const oldOwner = (await read("owner")).toLowerCase();
const card = `0x${"7a".repeat(20)}`;
// Drafts whose transaction already went through elsewhere must synchronize without a signature.
const drafts = [];
const stranded = [];
for (const event of events.filter((item) => item.status === "draft")) {
  const exists = await read("eventConfig", [BigInt(issuancePlan(event).tokenId)]).then(
    () => true,
    () => false,
  );
  (exists ? stranded : drafts).push(event);
}
const sent = [];

// Stands in for the phone: approves connections at once and "signs" on the fork.
const mobile = `
export const MOBILE_WALLET = "mobile-walletconnect";
export async function createMobilePairing({ role, onUri }) {
  const provider = {
    on() {}, removeListener() {},
    async request({ method, params }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [await window.testAccount(role)];
      if (method === "eth_chainId") return "0x2105";
      const result = await window.testSend(params[0]);
      if (result.code) throw Object.assign(new Error("rejected"), result);
      // Real phones often broadcast without ever answering, so this one never does.
      return new Promise(() => {});
    },
  };
  return {
    async connect() {
      onUri("wc:" + "a".repeat(64) + "@2?relay-protocol=irn&symKey=" + "b".repeat(64));
      await window.testScan(role);
      return { id: MOBILE_WALLET, name: "手機錢包", provider };
    },
    async cancel() {}, async disconnect() {},
  };
}`;

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let signerAccount = oldOwner;
  let cancelNext = false;
  await page.exposeFunction("testAccount", (role) => (role === "signer" ? signerAccount : card));
  await page.exposeFunction("testScan", async (role) => {
    await page.getByRole("img", { name: "請用手機錢包掃描的連線 QR Code" }).waitFor();
    if (shots && role === "signer") await page.screenshot({ path: `${shots}/qr.png` });
  });
  await page.exposeFunction("testSend", async (tx) => {
    if (cancelNext) {
      cancelNext = false;
      return { code: 4001 };
    }
    await rpc("hardhat_impersonateAccount", [tx.from]);
    const gas = await rpc("eth_estimateGas", [tx]);
    // The fork's own suggestion is far above Base's real price.
    const hash = await rpc("eth_sendTransaction", [{ ...tx, gas, gasPrice: toHex(gasPrice) }]);
    await rpc("hardhat_mine", ["0x3"]);
    sent.push({ from: tx.from, to: tx.to, gas: Number(gas) });
    return hash;
  });
  await page.route("**/src/lib/issuer-mobile-wallet.ts*", (route) =>
    route.fulfill({ contentType: "application/javascript", body: mobile }),
  );
  // Every node the page may ask, including fallbacks, must answer from the fork.
  await page.route(/^https:\/\/(base-rpc\.publicnode\.com|mainnet\.base\.org)/, async (route) => {
    const response = await fetch(FORK, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: route.request().postData(),
    });
    await route.fulfill({ contentType: "application/json", body: await response.text() });
  });
  // Real artwork and metadata, as the page checks them before issuing.
  await page.route("**/media/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = `${cache}/${path.replaceAll("/", "_")}`;
    if (!existsSync(file)) {
      const response = await fetch(`https://poap.blocktrend.today${path}`);
      assert.ok(response.ok, path);
      writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    }
    await route.fulfill({ path: file });
  });
  await page.route("**/api/admin/issuer/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/admin/issuer/", "");
    const json = (body, status = 200) => route.fulfill({ status, json: body });
    if (path === "session") return json({ email: "admin@example.test", passkeyOnly: true });
    if (path === "events") return json({ items: events });
    if (path === "passkeys") return json({ items: [] });
    const [, slug, action] = path.split("/");
    const event = events.find((item) => item.slug === slug);
    if (action !== "issuance") return json({ event });
    const { transactionHash } = JSON.parse(route.request().postData());
    if (transactionHash) {
      try {
        await verifyIssuanceReceipt(client, issuancePlan(event), transactionHash);
      } catch (error) {
        return json({ error: error.message }, 409);
      }
      Object.assign(event, {
        status: "published",
        tokenId: String(issuancePlan(event).tokenId),
        contractAddress: ISSUER_CONTRACT,
      });
    } else if (event.status === "draft") return json({ error: "請提供發行交易 hash。" }, 400);
    return json({
      event,
      transactionHash: transactionHash ?? `0x${"0".repeat(64)}`,
      claimUrl: `https://poap.blocktrend.today/claim/${slug}?code=test-only`,
    });
  });

  await page.goto("http://127.0.0.1:4317/");
  if (stranded.length)
    await page.getByText(`已發行 ${stranded.length} 個活動`).waitFor({ timeout: 60_000 });
  assert.ok(stranded.every((event) => event.status === "published"));
  assert.equal(sent.length, 0);
  const button = page.getByRole("button", { name: `簽名發行 ${drafts.length} 個活動` });
  await button.waitFor();
  assert.equal(await page.locator("ul > li > a").count(), events.length);
  const dates = await page
    .locator("ul > li > a")
    .evaluateAll((cards) => cards.map((card) => card.hash.slice(7)));
  const starts = dates.map((slug) => Date.parse(events.find((e) => e.slug === slug).startsAt));
  assert.deepEqual(
    starts,
    [...starts].sort((a, b) => b - a),
    "newest first",
  );
  if (shots) {
    await page.waitForFunction(() =>
      [...document.images].slice(0, 5).every((image) => image.naturalWidth > 0),
    );
    await page.screenshot({ path: `${shots}/home.png`, fullPage: true });
  }

  // Hand the contract to a card wallet: one signature from each side.
  await rpc("hardhat_setBalance", [card, toHex(parseEther("0.001"))]);
  await page.getByText("簽名錢包（").click();
  await page.getByRole("button", { name: "連接新錢包" }).click();
  await page.getByText("Base 上有 0.00100 ETH").waitFor();
  if (shots) await page.screenshot({ path: `${shots}/signer.png`, fullPage: true });
  await page.getByRole("button", { name: "用目前的錢包交出權限" }).click();
  await page.getByRole("button", { name: "用新錢包確認接手" }).click();
  await page.getByText("已換成新錢包").waitFor();
  assert.equal((await read("owner")).toLowerCase(), card);
  signerAccount = oldOwner;
  await button.click();
  await page.getByRole("alert").filter({ hasText: "不能發行" }).waitFor();
  await page.getByRole("button", { name: "換一個錢包" }).last().click();
  signerAccount = card;

  // Cancelling keeps everything retryable; then the first batch deploys, upgrades and issues.
  await page.getByText("合約要先升級").waitFor();
  cancelNext = true;
  await button.click();
  await page.getByRole("alert").filter({ hasText: "取消" }).waitFor();
  const before = sent.length;
  await button.click();
  await page
    .getByText(`已發行 ${drafts.length + stranded.length} 個活動`)
    .waitFor({ timeout: 60_000 });
  await page
    .getByText("請只給參加者")
    .nth(drafts.length + stranded.length - 1)
    .waitFor({ timeout: 60_000 });
  assert.equal(sent.length - before, 2);
  assert.equal(await read("implementationVersion"), 5n);
  for (const draft of drafts) {
    const plan = issuancePlan(draft);
    assert.deepEqual(
      [...(await read("eventConfig", [BigInt(plan.tokenId)]))],
      [BigInt(plan.maxSupply), true, plan.metadataUri],
    );
  }
  for (const id of [1n, 10n, 16n]) assert.equal((await read("eventConfig", [id]))[1], true);
  if (shots) await page.screenshot({ path: `${shots}/issued.png`, fullPage: true });

  await page.locator("ul > li > a").first().click();
  await page.getByLabel("領取連結").last().waitFor();
  if (shots) await page.screenshot({ path: `${shots}/event.png`, fullPage: true });
  await page.goBack();
  await page.getByRole("heading", { name: "活動", exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "no sideways scroll on a phone",
  );
  if (shots) await page.screenshot({ path: `${shots}/phone.png` });
  assert.deepEqual(errors, []);
  console.log("pass", sent, { gasPrice });
} catch (error) {
  const page = browser.contexts()[0]?.pages()[0];
  console.error(await page?.locator("section[aria-label=發行活動]").innerText());
  if (shots) await page?.screenshot({ path: `${shots}/failure.png`, fullPage: true });
  throw error;
} finally {
  await browser.close();
}
