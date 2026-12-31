import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, getCreate2Address, zeroHash } from "viem";
import { BATCH_IMPLEMENTATION, issuanceCalldata } from "../src/lib/issuer-issuance.ts";
import { batchImplementationCode } from "../src/lib/issuer-batch-implementation.ts";
import {
  discoverWallets,
  findIssuance,
  handOver,
  issuancePlan,
  issuerAbi,
  ISSUER_CONTRACT,
  issueWithOwnerWallet,
  journalKey,
  loadJournal,
  requireOwnerWallet,
  reviewIssuance,
  verifyIssuanceReceipt,
} from "../src/lib/issuer-wallet.ts";

const ISSUER_OWNER = "0xb3492740f78c046b5bd6c6d4c188623bcecc36ac";
const NEXT_OWNER = `0x${"12".repeat(20)}`;
const FACTORY = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
const event = {
  slug: "platform-operations-okx-bybit-2026-11",
  title: "11 月平台操作課",
  imageUrl: "/media/live/events/platform-operations-okx-bybit-2026-11/artwork.png",
  maxSupply: 200,
  chainId: 8453,
  tokenId: null,
  contractAddress: null,
};
const plan = issuancePlan(event);
const hash = `0x${"ab".repeat(32)}`;
const missing = () =>
  Object.assign(new Error("reverted"), { cause: { data: { errorName: "EventDoesNotExist" } } });
const metadata = async (url) => {
  assert.equal(url, new URL(plan.metadataUri).pathname);
  return Response.json({
    name: event.title,
    image: `https://poap.blocktrend.today${event.imageUrl}`,
  });
};
function storage() {
  const map = new Map();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
}
function client(overrides = {}) {
  return {
    getChainId: async () => 8453,
    readContract: async (args) => {
      if (args.functionName === "owner") return ISSUER_OWNER;
      if (args.functionName === "implementationVersion") return 5n;
      throw missing();
    },
    call: async () => ({}),
    getCode: async () => "0x60",
    ...overrides,
  };
}
function wallet(overrides = {}) {
  const calls = [];
  return {
    calls,
    request: async (args) => {
      calls.push(args);
      if (overrides[args.method]) return overrides[args.method](args);
      if (["eth_accounts", "eth_requestAccounts"].includes(args.method)) return [ISSUER_OWNER];
      if (args.method === "eth_chainId") return "0x2105";
      if (args.method === "eth_sendTransaction") return hash;
      throw Error("Unexpected wallet method");
    },
  };
}
const sent = (provider) => provider.calls.filter((c) => c.method === "eth_sendTransaction");
const input = (provider, store, overrides = {}) => ({
  provider,
  client: client(),
  events: [event],
  storage: store,
  isCurrent: () => true,
  loadMetadata: metadata,
  ...overrides,
});

test("fixed plans bind unique tokens and do not assign other activities", () => {
  for (const [slug, id] of [
    ["november-book-club-2026", 10],
    [event.slug, 11],
    ["december-book-club-2026", 12],
    ["platform-operations-firstrade-etoro-2026-12", 13],
    ["donation-monthly-2026", 14],
    ["donation-quarterly-2026", 15],
    ["donation-yearly-2026", 16],
    ["january-book-club-2027", 17],
    ["platform-operations-financial-calculator-2027-01", 18],
    ["charity-annual-meeting-2027", 19],
    ["abundance-philanthropist-2027", 20],
    ["abundance-promoter-2027", 21],
  ]) {
    assert.equal(issuancePlan({ ...event, slug }).tokenId, id);
  }
  assert.equal(issuancePlan({ ...event, slug: "other" }), null);
  for (const maxSupply of [201, 3000]) {
    const plan = issuancePlan({ ...event, maxSupply });
    assert.equal(plan.maxSupply, maxSupply);
    assert.ok(plan.data.toLowerCase().includes(maxSupply.toString(16).padStart(64, "0")));
  }
  for (const change of [
    { maxSupply: 0 },
    { maxSupply: 1.5 },
    { maxSupply: 1_000_001 },
    { chainId: 1 },
    { tokenId: "10" },
    { contractAddress: ISSUER_OWNER },
  ]) {
    assert.throws(() => issuancePlan({ ...event, ...change }));
  }
});

test("provider discovery is explicit, deduplicated and never requests accounts", () => {
  const target = new EventTarget(),
    provider = wallet(),
    choices = [];
  target.ethereum = provider;
  const stop = discoverWallets(target, (choice) => choices.push(choice));
  const announce = new Event("eip6963:announceProvider");
  announce.detail = { info: { uuid: "rabby", name: "Rabby" }, provider };
  target.dispatchEvent(announce);
  assert.equal(choices.length, 1);
  assert.equal(provider.calls.length, 0);
  stop();
});

test("read-only wallet checks never request permissions; connect is deliberate", async () => {
  const provider = wallet();
  await requireOwnerWallet(provider, ISSUER_OWNER);
  assert.equal(provider.calls[0].method, "eth_accounts");
  await requireOwnerWallet(provider, ISSUER_OWNER, true);
  assert.equal(provider.calls[2].method, "eth_requestAccounts");
  await assert.rejects(
    requireOwnerWallet(wallet({ eth_chainId: () => "0x1" }), ISSUER_OWNER),
    /Base/,
  );
  await assert.rejects(
    requireOwnerWallet(wallet({ eth_accounts: () => [ISSUER_CONTRACT] }), ISSUER_OWNER),
    /不能發行/,
  );
});

test("review fails closed on unreadable RPC or metadata mismatch", async () => {
  await assert.rejects(
    reviewIssuance(
      client({
        readContract: async () => {
          throw Error("offline");
        },
      }),
      event,
      metadata,
    ),
    /offline/,
  );
  await assert.rejects(
    reviewIssuance(client(), event, async () =>
      Response.json({ name: "wrong", image: event.imageUrl }),
    ),
    /metadata/,
  );
  await assert.rejects(
    issueWithOwnerWallet(
      input(wallet(), storage(), { client: client({ getChainId: async () => 1 }) }),
    ),
    /網路/,
  );
});

test("already-issued matching token, including token10, is never sent again", async () => {
  const provider = wallet(),
    c = client({
      readContract: async (args) =>
        args.functionName === "owner" ? ISSUER_OWNER : [200n, true, plan.metadataUri],
    });
  assert.equal((await reviewIssuance(c, event, metadata)).issued, true);
  await assert.rejects(issueWithOwnerWallet(input(provider, storage(), { client: c })), /已發行/);
  assert.equal(sent(provider).length, 0);
  const nov = {
    ...event,
    slug: "november-book-club-2026",
    tokenId: "10",
    contractAddress: ISSUER_CONTRACT,
  };
  const p = issuancePlan(nov);
  const c10 = client({
    readContract: async (args) =>
      args.functionName === "owner" ? ISSUER_OWNER : [200n, true, p.metadataUri],
  });
  const m10 = async () => Response.json({ name: nov.title, image: nov.imageUrl });
  await assert.rejects(
    issueWithOwnerWallet(
      input(provider, storage(), { client: c10, events: [nov], loadMetadata: m10 }),
    ),
    /已發行/,
  );
  assert.equal(sent(provider).length, 0);
});

test("existing token with other metadata blocks issuance", async () => {
  const c = client({
    readContract: async (args) =>
      args.functionName === "owner" ? ISSUER_OWNER : [200n, true, "https://wrong.test/"],
  });
  await assert.rejects(reviewIssuance(c, event, metadata), /其他活動/);
});

test("send only after fresh simulation, with exact zero-value parameters and no server", async () => {
  const provider = wallet(),
    store = storage();
  assert.equal(await issueWithOwnerWallet(input(provider, store)), hash);
  assert.equal(loadJournal(store, plan).hash, hash);
  const sends = provider.calls.filter((c) => c.method === "eth_sendTransaction");
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].params, [
    { from: ISSUER_OWNER, to: ISSUER_CONTRACT, chainId: "0x2105", value: "0x0", data: plan.data },
  ]);
  await assert.rejects(issueWithOwnerWallet(input(provider, store)), /不要重送/);
});

test("simulation failure and wallet/account context changes never send", async () => {
  for (const overrides of [
    {
      client: client({
        call: async () => {
          throw Error("revert");
        },
      }),
    },
    { isCurrent: () => false },
  ]) {
    const provider = wallet();
    await assert.rejects(issueWithOwnerWallet(input(provider, storage(), overrides)));
    assert.equal(
      provider.calls.some((c) => c.method === "eth_sendTransaction"),
      false,
    );
  }
});

test("user cancellation can retry; uncertain errors and reload journals prohibit retry", async () => {
  const store = storage(),
    rejected = wallet({
      eth_sendTransaction: () => {
        throw Object.assign(Error("cancel"), { code: 4001 });
      },
    });
  await assert.rejects(issueWithOwnerWallet(input(rejected, store)));
  assert.equal(loadJournal(store, plan), null);
  const unknown = wallet({
    eth_sendTransaction: () => {
      throw Error("transport lost");
    },
  });
  await assert.rejects(issueWithOwnerWallet(input(unknown, store)));
  assert.equal(loadJournal(store, plan).phase, "uncertain");
  await assert.rejects(issueWithOwnerWallet(input(wallet(), store)), /不要重送/);
  store.setItem(journalKey(plan), "malformed");
  assert.equal(loadJournal(store, plan).phase, "uncertain");
});

test("pending wallet request writes journal before send so second request cannot duplicate", async () => {
  const store = storage();
  let release, entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const provider = wallet({
    eth_sendTransaction: () => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const first = issueWithOwnerWallet(input(provider, store));
  await started;
  await assert.rejects(issueWithOwnerWallet(input(provider, store)), /不要重送/);
  release(hash);
  await first;
  assert.equal(provider.calls.filter((c) => c.method === "eth_sendTransaction").length, 1);
});

function receiptClient(change = {}) {
  const log = {
    address: ISSUER_CONTRACT,
    topics: encodeEventTopics({
      abi: issuerAbi,
      eventName: "EventConfigured",
      args: { tokenId: 11n },
    }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "string" }], [200n, plan.metadataUri]),
  };
  return client({
    getTransactionReceipt: async () => ({
      status: "success",
      to: ISSUER_CONTRACT,
      from: ISSUER_OWNER,
      blockNumber: 50n,
      logs: [log],
      ...change,
    }),
    getTransaction: async () => ({
      to: ISSUER_CONTRACT,
      from: ISSUER_OWNER,
      input: plan.data,
      value: 0n,
    }),
    getBlockNumber: async () => 51n,
  });
}
test("receipt must prove success, exact sender, target, calldata and matching event", async () => {
  assert.deepEqual(await verifyIssuanceReceipt(receiptClient(), plan, hash), {
    hash,
    blockNumber: "50",
  });
  for (const change of [{ status: "reverted" }, { to: ISSUER_OWNER }, { logs: [] }]) {
    await assert.rejects(verifyIssuanceReceipt(receiptClient(change), plan, hash));
  }
  const c = receiptClient();
  c.getTransaction = async () => ({
    to: ISSUER_CONTRACT,
    from: ISSUER_OWNER,
    input: "0x",
    value: 0n,
  });
  await assert.rejects(verifyIssuanceReceipt(c, plan, hash), /參數不符/);
});
test("unconfirmed or missing receipt never causes another transaction", async () => {
  const c = receiptClient();
  c.getBlockNumber = async () => 50n;
  await assert.rejects(verifyIssuanceReceipt(c, plan, hash), /勿重送/);
  c.getTransactionReceipt = async () => {
    throw Error("not found");
  };
  await assert.rejects(verifyIssuanceReceipt(c, plan, hash), /not found/);
});

// Batches: three 3000-supply drafts, each with its own metadata.
const drafts = [
  "january-book-club-2027",
  "charity-annual-meeting-2027",
  "abundance-promoter-2027",
].map((slug) => ({ ...event, slug, title: slug, maxSupply: 3000 }));
const draftMetadata = async (url) => {
  const slug = url.split("/")[4];
  return Response.json({ name: slug, image: event.imageUrl });
};
const draftPlans = drafts.map(issuancePlan);

test("a batch is one owner transaction creating every event", async () => {
  const provider = wallet(),
    store = storage();
  await issueWithOwnerWallet(
    input(provider, store, { events: drafts, loadMetadata: draftMetadata }),
  );
  assert.equal(sent(provider).length, 1);
  assert.equal(sent(provider)[0].params[0].data, issuanceCalldata(draftPlans));
  assert.equal(sent(provider)[0].params[0].to, ISSUER_CONTRACT);
  for (const plan of draftPlans) assert.equal(loadJournal(store, plan).hash, hash);
});

test("one bad event or a cancelled signature leaves the whole batch unsent and retryable", async () => {
  const provider = wallet(),
    store = storage();
  const wrong = async (url) =>
    url.includes("promoter") ? Response.json({ name: "x", image: "/x" }) : draftMetadata(url);
  await assert.rejects(
    issueWithOwnerWallet(input(provider, store, { events: drafts, loadMetadata: wrong })),
    /metadata/,
  );
  assert.equal(sent(provider).length, 0);
  const cancelling = wallet({
    eth_sendTransaction: () => {
      throw Object.assign(Error("cancel"), { code: 4001 });
    },
  });
  await assert.rejects(
    issueWithOwnerWallet(input(cancelling, store, { events: drafts, loadMetadata: draftMetadata })),
  );
  for (const plan of draftPlans) assert.equal(loadJournal(store, plan), null);
});

test("the first batch puts the reviewed implementation on chain, then upgrades and issues", async () => {
  assert.equal(
    getCreate2Address({
      from: FACTORY,
      salt: zeroHash,
      bytecode: batchImplementationCode,
    }).toLowerCase(),
    BATCH_IMPLEMENTATION,
  );
  let deployed = false;
  const provider = wallet({
    eth_sendTransaction: ({ params }) => {
      if (params[0].to === FACTORY) deployed = true;
      return hash;
    },
  });
  const old = client({
    readContract: async (args) => {
      if (args.functionName === "owner") return ISSUER_OWNER;
      if (args.functionName === "implementationVersion") return 4n;
      throw missing();
    },
    getCode: async () => (deployed ? "0x60" : undefined),
  });
  const steps = [];
  const run = () =>
    issueWithOwnerWallet(
      input(provider, storage(), {
        client: old,
        events: drafts,
        loadMetadata: draftMetadata,
        onStep: (step) => steps.push(step),
      }),
    );
  await run();
  const [first, second] = sent(provider).map((call) => call.params[0]);
  assert.equal(first.to, FACTORY);
  assert.equal(first.data, zeroHash + batchImplementationCode.slice(2));
  assert.equal(second.to, ISSUER_CONTRACT);
  assert.equal(second.data, issuanceCalldata(draftPlans, true));
  assert.deepEqual(steps.at(-1), { signature: 2, of: 2 });
  // Already on chain: only the upgrade is left to sign.
  await run();
  assert.equal(sent(provider).length, 3);
});

test("a receipt proves each event of a batch or upgrade, and nothing it does not contain", async () => {
  const receiptFor = (data) => ({
    getChainId: async () => 8453,
    getBlockNumber: async () => 60n,
    getTransaction: async () => ({
      to: ISSUER_CONTRACT,
      from: NEXT_OWNER,
      input: data,
      value: 0n,
    }),
    getTransactionReceipt: async () => ({
      status: "success",
      to: ISSUER_CONTRACT,
      from: NEXT_OWNER,
      blockNumber: 50n,
      logs: draftPlans.map((plan) => ({
        address: ISSUER_CONTRACT,
        topics: encodeEventTopics({
          abi: issuerAbi,
          eventName: "EventConfigured",
          args: { tokenId: BigInt(plan.tokenId) },
        }),
        data: encodeAbiParameters(
          [{ type: "uint256" }, { type: "string" }],
          [3000n, plan.metadataUri],
        ),
      })),
    }),
  });
  for (const upgrade of [false, true])
    for (const plan of draftPlans)
      assert.equal(
        (await verifyIssuanceReceipt(receiptFor(issuanceCalldata(draftPlans, upgrade)), plan, hash))
          .blockNumber,
        "50",
      );
  const missingLast = issuanceCalldata(draftPlans.slice(0, 2));
  await assert.rejects(
    verifyIssuanceReceipt(receiptFor(missingLast), draftPlans[2], hash),
    /參數不符/,
  );
  const otherImplementation = issuanceCalldata(draftPlans, true).replace(
    BATCH_IMPLEMENTATION.slice(2),
    NEXT_OWNER.slice(2),
  );
  await assert.rejects(
    verifyIssuanceReceipt(receiptFor(otherImplementation), draftPlans[0], hash),
    /參數不符/,
  );
});

test("issuing completes from the chain when the phone signs but never answers", async () => {
  let signed = false;
  const provider = wallet({
    eth_sendTransaction: () => {
      signed = true;
      return new Promise(() => {});
    },
  });
  const chain = client({
    readContract: async (args) => {
      if (args.functionName === "owner") return ISSUER_OWNER;
      if (!signed) throw missing();
      return [200n, true, plan.metadataUri];
    },
    getBlockNumber: async () => 100n,
    getContractEvents: async () => [{ transactionHash: hash }],
  });
  const store = storage();
  assert.equal(await issueWithOwnerWallet(input(provider, store, { client: chain })), hash);
  assert.equal(loadJournal(store, plan).hash, hash);
});

test("an unknown outcome is resolved from the chain", async () => {
  assert.equal(await findIssuance(client(), plan), null);
  const issued = client({
    readContract: async () => [200n, true, plan.metadataUri],
    getBlockNumber: async () => 1_000_000n,
    getContractEvents: async ({ fromBlock }) =>
      fromBlock < 985_000n ? [{ transactionHash: hash }] : [],
  });
  assert.equal(await findIssuance(issued, plan), hash);
});

test("hand-over needs the current owner to nominate and the nominee to accept", async () => {
  // `sent` applies the wallet's transaction, as the chain would.
  const state = (pending, settled) => {
    let sent = false;
    return Object.assign(
      client({
        readContract: async (args) => {
          const now = sent ? settled : { owner: ISSUER_OWNER, pending };
          return args.functionName === "owner" ? now.owner : now.pending;
        },
      }),
      { settle: () => (sent = true) },
    );
  };
  const none = `0x${"0".repeat(40)}`;
  const next = (over) => wallet({ eth_accounts: () => [NEXT_OWNER], ...over });
  // Neither wallet ever answers: the page must notice the result on chain by itself.
  const silent = (chain) => ({
    eth_sendTransaction: () => {
      chain.settle();
      return new Promise(() => {});
    },
  });
  const nominating = state(none, { owner: ISSUER_OWNER, pending: NEXT_OWNER });
  const owner = wallet(silent(nominating));
  await handOver(owner, nominating, { nominate: NEXT_OWNER });
  assert.ok(sent(owner)[0].params[0].data.endsWith(NEXT_OWNER.slice(2)));
  const acceptance = state(NEXT_OWNER, { owner: NEXT_OWNER, pending: none });
  const accepting = next(silent(acceptance));
  await handOver(accepting, acceptance, "accept");
  assert.equal(sent(accepting)[0].params[0].from, NEXT_OWNER);
  for (const attempt of [
    () => handOver(next(), state(none), { nominate: NEXT_OWNER }),
    () => handOver(wallet(), state(none), { nominate: ISSUER_OWNER }),
    () => handOver(next(), state(none), "accept"),
    () => handOver(wallet(), state(NEXT_OWNER), "accept"),
  ])
    await assert.rejects(attempt);
});
