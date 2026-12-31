import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import {
  clientFor,
  synchronizeIssuerIssuance,
  synchronizeIssuerSupply,
  recoverIssuerIssuances,
} from "../src/worker/issuer-issuance";
import {
  issuancePlan,
  issuerAbi,
  issuanceCalldata,
  ISSUER_CONTRACT,
} from "../frontend-astro/src/lib/issuer-issuance";

const ISSUER_OWNER = "0xb3492740f78c046b5bd6c6d4c188623bcecc36ac";
const bindings = env as any;
const slug = "platform-operations-okx-bybit-2026-11";
const event = {
  slug,
  title: "平台操作課：OKX、Bybit",
  imageUrl: `/media/live/events/${slug}/artwork.png`,
  chainId: 8453,
  maxSupply: 200,
  tokenId: null,
  contractAddress: null,
};
const plan = issuancePlan(event)!;
const hash = `0x${"a".repeat(64)}` as const;
const identity = { address: ISSUER_OWNER, email: "admin@example.test" };
function client() {
  return {
    getChainId: vi.fn(async () => 8453),
    getBlockNumber: vi.fn(async () => 101n),
    getTransaction: vi.fn(async () => ({
      to: ISSUER_CONTRACT,
      from: ISSUER_OWNER,
      value: 0n,
      input: plan.data,
    })),
    getTransactionReceipt: vi.fn(async () => ({
      to: ISSUER_CONTRACT,
      from: ISSUER_OWNER,
      status: "success",
      blockNumber: 100n,
      logs: [
        {
          address: ISSUER_CONTRACT,
          topics: encodeEventTopics({
            abi: issuerAbi,
            eventName: "EventConfigured",
            args: { tokenId: 11n },
          }),
          data: encodeAbiParameters(
            [{ type: "uint256" }, { type: "string" }],
            [200n, plan.metadataUri],
          ),
        },
      ],
    })),
    readContract: vi.fn(async ({ functionName }: { functionName: string }) =>
      functionName === "owner" ? ISSUER_OWNER : [200n, true, plan.metadataUri],
    ),
  } as any;
}
beforeAll(async () => applyD1Migrations(bindings.LIVE_DB, bindings.TEST_LIVE_MIGRATIONS));
beforeEach(async () => {
  await bindings.LIVE_DB.batch([
    bindings.LIVE_DB.prepare("DELETE FROM live_claim_codes"),
    bindings.LIVE_DB.prepare("DELETE FROM live_event_issuances"),
    bindings.LIVE_DB.prepare("DELETE FROM live_events"),
    bindings.LIVE_DB.prepare(
      `INSERT INTO live_events (event_id,slug,title,image_url,starts_at,claim_opens_at,claim_closes_at,chain_id,max_supply,claim_mode,status) VALUES ('event-issuance',?,?,?,'2026-11-15T12:30:00Z','2026-11-07T16:00:00Z','2026-11-22T16:00:00Z',8453,200,'shared','draft')`,
    ).bind(slug, event.title, event.imageUrl),
  ]);
  await bindings.ARCHIVE_BUCKET.put(
    `live/events/${slug}/metadata.json`,
    JSON.stringify({ name: event.title, image: event.imageUrl }),
  );
});
describe("verified issuer synchronization", () => {
  it("atomically publishes exact coordinates and 200 shared slots, preserving dates; replay returns the same credential", async () => {
    const first = await synchronizeIssuerIssuance(bindings, identity, slug, hash, client());
    expect(first.event).toMatchObject({
      status: "published",
      tokenId: "11",
      contractAddress: ISSUER_CONTRACT,
      claimOpensAt: "2026-11-07T16:00:00Z",
      claimClosesAt: "2026-11-22T16:00:00Z",
    });
    expect(new URL(first.claimUrl).searchParams.get("code")).toBeTruthy();
    const secondClient = client();
    const second = await synchronizeIssuerIssuance(bindings, identity, slug, hash, secondClient);
    expect(second.claimUrl).toBe(first.claimUrl);
    expect(secondClient.getTransactionReceipt).not.toHaveBeenCalled();
    expect(
      await bindings.LIVE_DB.prepare(
        "SELECT COUNT(*) count,COUNT(DISTINCT access_code_hash) pools FROM live_claim_codes",
      ).first(),
    ).toEqual({ count: 200, pools: 1 });
    expect(
      await bindings.LIVE_DB.prepare("SELECT contract_start_block FROM live_events").first(),
    ).toEqual({ contract_start_block: 100 });
    const stored = await bindings.LIVE_DB.prepare("SELECT * FROM live_event_issuances").first();
    expect(JSON.stringify(stored)).not.toContain(new URL(first.claimUrl).searchParams.get("code"));
  });
  it("concurrent synchronization cannot create a second credential or extra slots", async () => {
    const results = await Promise.all(
      [1, 2].map(() => synchronizeIssuerIssuance(bindings, identity, slug, hash, client())),
    );
    expect(results[0].claimUrl).toBe(results[1].claimUrl);
    expect(
      await bindings.LIVE_DB.prepare("SELECT COUNT(*) count FROM live_claim_codes").first(),
    ).toEqual({ count: 200 });
  });
  it("rejects forged calldata, failed receipts, insufficient confirmations, wrong metadata and inactive configuration without writes", async () => {
    const cases = [
      (c: any) =>
        c.getTransaction.mockResolvedValue({
          to: ISSUER_CONTRACT,
          from: ISSUER_OWNER,
          value: 0n,
          input: "0x",
        }),
      (c: any) => c.getTransactionReceipt.mockResolvedValue({ status: "reverted" }),
      (c: any) => c.getBlockNumber.mockResolvedValue(100n),
      (c: any) =>
        c.readContract.mockImplementation(async ({ functionName }: any) =>
          functionName === "owner" ? ISSUER_OWNER : [200n, false, plan.metadataUri],
        ),
    ];
    for (const change of cases) {
      const c = client();
      change(c);
      await expect(synchronizeIssuerIssuance(bindings, identity, slug, hash, c)).rejects.toThrow();
    }
    await bindings.ARCHIVE_BUCKET.put(
      `live/events/${slug}/metadata.json`,
      JSON.stringify({ name: "Other", image: event.imageUrl }),
    );
    await expect(
      synchronizeIssuerIssuance(bindings, identity, slug, hash, client()),
    ).rejects.toMatchObject({ code: "issuer_sync_mismatch" });
    expect(
      await bindings.LIVE_DB.prepare("SELECT status,contract_address FROM live_events").first(),
    ).toEqual({ status: "draft", contract_address: null });
    expect(
      await bindings.LIVE_DB.prepare("SELECT COUNT(*) count FROM live_claim_codes").first(),
    ).toEqual({ count: 0 });
  });
  it("rolls back the receipt, credential and pool together if publication fails", async () => {
    await bindings.LIVE_DB.prepare(
      `CREATE TRIGGER reject_publication BEFORE UPDATE OF status ON live_events WHEN NEW.status='published' BEGIN SELECT RAISE(ABORT,'test publication failed'); END`,
    ).run();
    await expect(
      synchronizeIssuerIssuance(bindings, identity, slug, hash, client()),
    ).rejects.toThrow();
    expect(
      await bindings.LIVE_DB.prepare("SELECT COUNT(*) count FROM live_event_issuances").first(),
    ).toEqual({ count: 0 });
    expect(
      await bindings.LIVE_DB.prepare("SELECT COUNT(*) count FROM live_claim_codes").first(),
    ).toEqual({ count: 0 });
    await bindings.LIVE_DB.prepare("DROP TRIGGER reject_publication").run();
  });
  it("does not reopen closed events or overwrite existing entitlements", async () => {
    await bindings.LIVE_DB.prepare("UPDATE live_events SET status='closed'").run();
    await expect(
      synchronizeIssuerIssuance(bindings, identity, slug, hash, client()),
    ).rejects.toMatchObject({ code: "issuer_sync_status" });
    expect(await recoverIssuerIssuances(bindings, client())).toEqual({ synchronized: 0 });
    await bindings.LIVE_DB.prepare("UPDATE live_events SET status='draft'").run();
    await bindings.LIVE_DB.prepare(
      "INSERT INTO live_claim_codes (code_hash,event_id,access_code_hash) VALUES (?,'event-issuance',?)",
    )
      .bind("b".repeat(64), "c".repeat(64))
      .run();
    await expect(
      synchronizeIssuerIssuance(bindings, identity, slug, hash, client()),
    ).rejects.toMatchObject({ code: "issuer_sync_existing_pool" });
  });
});

describe("recovery without the admin page", () => {
  it("publishes drafts that exist on chain and leaves the rest alone", async () => {
    const c = client();
    c.getContractEvents = vi.fn(async () => [{ transactionHash: hash }]);
    expect(await recoverIssuerIssuances(bindings, c)).toEqual({ synchronized: 1 });
    expect(await bindings.LIVE_DB.prepare("SELECT status FROM live_events").first()).toEqual({
      status: "published",
    });
    // Nothing left to do, so the node is not asked again.
    c.readContract.mockClear();
    expect(await recoverIssuerIssuances(bindings, c)).toEqual({ synchronized: 0 });
    expect(c.readContract).not.toHaveBeenCalled();
  });

  it("does nothing for a draft that was never issued", async () => {
    const c = client();
    c.readContract.mockRejectedValue(
      Object.assign(new Error("reverted"), { cause: { data: { errorName: "EventDoesNotExist" } } }),
    );
    expect(await recoverIssuerIssuances(bindings, c)).toEqual({ synchronized: 0 });
    expect(await bindings.LIVE_DB.prepare("SELECT status FROM live_events").first()).toEqual({
      status: "draft",
    });
  });
});

describe("on-chain max supply synchronization", () => {
  const chainSupply = (max: bigint) =>
    ({
      readContract: vi.fn(async ({ functionName }: { functionName: string }) =>
        functionName === "owner" ? ISSUER_OWNER : [max, true, plan.metadataUri],
      ),
    }) as any;
  const counts = async () => ({
    slots: (await bindings.LIVE_DB.prepare("SELECT COUNT(*) c FROM live_claim_codes").first()).c,
    pools: (
      await bindings.LIVE_DB.prepare(
        "SELECT COUNT(DISTINCT access_code_hash) c FROM live_claim_codes",
      ).first()
    ).c,
    max: (await bindings.LIVE_DB.prepare("SELECT max_supply m FROM live_events").first()).m,
  });

  it("refuses drafts and leaves them untouched", async () => {
    await expect(
      synchronizeIssuerSupply(bindings, identity, slug, chainSupply(3000n)),
    ).rejects.toMatchObject({ code: "issuer_supply_unsupported" });
    expect(await counts()).toEqual({ slots: 0, pools: 0, max: 200 });
  });

  it("adds slots up to the raised on-chain cap, keeps the claim link, and is idempotent", async () => {
    const issued = await synchronizeIssuerIssuance(bindings, identity, slug, hash, client());
    expect(await counts()).toEqual({ slots: 200, pools: 1, max: 200 });

    const unchanged = await synchronizeIssuerSupply(bindings, identity, slug, chainSupply(200n));
    expect(unchanged).toMatchObject({ maxSupply: 200, added: 0 });

    const raised = await synchronizeIssuerSupply(bindings, identity, slug, chainSupply(3000n));
    expect(raised).toMatchObject({ maxSupply: 3000, added: 2800 });
    expect(raised.event.maxSupply).toBe(3000);
    expect(await counts()).toEqual({ slots: 3000, pools: 1, max: 3000 });

    const again = await synchronizeIssuerSupply(bindings, identity, slug, chainSupply(3000n));
    expect(again).toMatchObject({ maxSupply: 3000, added: 0 });
    expect(await counts()).toEqual({ slots: 3000, pools: 1, max: 3000 });

    // The original 200 slot hashes are unchanged and the shared link still resolves.
    const replay = await synchronizeIssuerIssuance(bindings, identity, slug, hash, client());
    expect(replay.claimUrl).toBe(issued.claimUrl);
  });

  it("rejects a lower on-chain cap without writes", async () => {
    await synchronizeIssuerIssuance(bindings, identity, slug, hash, client());
    await expect(
      synchronizeIssuerSupply(bindings, identity, slug, chainSupply(100n)),
    ).rejects.toMatchObject({ code: "issuer_supply_mismatch" });
    expect(await counts()).toEqual({ slots: 200, pools: 1, max: 200 });
  });

  it("publishes a new event with its own cap (3000) in one atomic batch", async () => {
    await bindings.LIVE_DB.prepare("UPDATE live_events SET max_supply=3000").run();
    const big = issuancePlan({ ...event, maxSupply: 3000 })!;
    expect(big.maxSupply).toBe(3000);
    const c = client();
    c.getTransaction.mockResolvedValue({
      to: ISSUER_CONTRACT,
      from: ISSUER_OWNER,
      value: 0n,
      input: big.data,
    });
    c.getTransactionReceipt.mockResolvedValue({
      to: ISSUER_CONTRACT,
      from: ISSUER_OWNER,
      status: "success",
      blockNumber: 100n,
      logs: [
        {
          address: ISSUER_CONTRACT,
          topics: encodeEventTopics({
            abi: issuerAbi,
            eventName: "EventConfigured",
            args: { tokenId: 11n },
          }),
          data: encodeAbiParameters(
            [{ type: "uint256" }, { type: "string" }],
            [3000n, big.metadataUri],
          ),
        },
      ],
    });
    c.readContract.mockImplementation(async ({ functionName }: { functionName: string }) =>
      functionName === "owner" ? ISSUER_OWNER : [3000n, true, big.metadataUri],
    );
    const result = await synchronizeIssuerIssuance(bindings, identity, slug, hash, c);
    expect(result.event.status).toBe("published");
    expect(await counts()).toEqual({ slots: 3000, pools: 1, max: 3000 });
  });

  it("publishes every event of one batch transaction, signed by whichever wallet owns the contract", async () => {
    const second = { ...event, slug: "december-book-club-2026", title: "12 月線上讀書會" };
    const secondPlan = issuancePlan(second)!;
    await bindings.LIVE_DB.prepare(
      `INSERT INTO live_events (event_id,slug,title,image_url,starts_at,claim_opens_at,claim_closes_at,chain_id,max_supply,claim_mode,status) VALUES ('event-second',?,?,?,'2026-12-06T12:30:00Z','2026-12-05T16:00:00Z','2026-12-22T16:00:00Z',8453,200,'shared','draft')`,
    )
      .bind(second.slug, second.title, second.imageUrl)
      .run();
    await bindings.ARCHIVE_BUCKET.put(
      `live/events/${second.slug}/metadata.json`,
      JSON.stringify({ name: second.title, image: second.imageUrl }),
    );
    const plans = [plan, secondPlan];
    const c = client();
    const from = `0x${"12".repeat(20)}`;
    c.getTransaction.mockResolvedValue({
      to: ISSUER_CONTRACT,
      from,
      value: 0n,
      input: issuanceCalldata(plans),
    });
    c.getTransactionReceipt.mockResolvedValue({
      to: ISSUER_CONTRACT,
      from,
      status: "success",
      blockNumber: 100n,
      logs: plans.map((item) => ({
        address: ISSUER_CONTRACT,
        topics: encodeEventTopics({
          abi: issuerAbi,
          eventName: "EventConfigured",
          args: { tokenId: BigInt(item.tokenId) },
        }),
        data: encodeAbiParameters(
          [{ type: "uint256" }, { type: "string" }],
          [200n, item.metadataUri],
        ),
      })),
    });
    c.readContract.mockImplementation(async ({ args }: { args: [bigint] }) => [
      200n,
      true,
      plans.find((item) => BigInt(item.tokenId) === args[0])!.metadataUri,
    ]);
    const results = await Promise.all(
      [slug, second.slug].map((item) =>
        synchronizeIssuerIssuance(bindings, identity, item, hash, c),
      ),
    );
    expect(results.map((result) => result.event.tokenId)).toEqual(["11", "12"]);
    expect(new Set(results.map((result) => result.claimUrl)).size).toBe(2);
    expect(await counts()).toMatchObject({ slots: 400, pools: 2 });
  });
});

it("falls through rate-limited nodes, which would otherwise strand an issued event as a draft", async () => {
  const asked: string[] = [];
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(new URL(url).hostname);
    return url.includes("third.test")
      ? Response.json({ jsonrpc: "2.0", id: 1, result: "0x2105" })
      : Response.json(
          { jsonrpc: "2.0", id: 1, error: { code: -32005, message: "Rate limit exceeded" } },
          { status: 429 },
        );
  });
  try {
    const nodes = {
      BASE_MAINNET_RPC_URL: "https://first.test",
      BASE_MAINNET_FALLBACK_RPC_URL: "https://second.test",
      BASE_MAINNET_INDEXER_RPC_URL: "https://third.test",
    };
    expect(await clientFor(nodes).getChainId()).toBe(8453);
    expect(asked).toEqual(["first.test", "second.test", "third.test"]);
  } finally {
    fetchMock.mockRestore();
  }
});
