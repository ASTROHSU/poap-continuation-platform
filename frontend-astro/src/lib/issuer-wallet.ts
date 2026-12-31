import {
  concat,
  createPublicClient,
  encodeFunctionData,
  fallback,
  http,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { base } from "viem/chains";

export {
  ISSUER_CONTRACT,
  ISSUER_CHAIN,
  issuerAbi,
  issuancePlan,
  findIssuance,
  verifyIssuanceReceipt,
} from "./issuer-issuance.ts";
export type { IssuanceEvent, IssuancePlan } from "./issuer-issuance.ts";
import {
  BATCH_IMPLEMENTATION,
  BATCH_VERSION,
  eventMissing,
  findIssuance,
  ISSUER_CONTRACT,
  ISSUER_CHAIN,
  issuerAbi,
  issuanceCalldata,
  issuancePlan,
  type IssuanceEvent,
  type IssuancePlan,
} from "./issuer-issuance.ts";

export const issuerPublicClient = () =>
  createPublicClient({
    chain: base,
    transport: fallback(
      ["https://base-rpc.publicnode.com", "https://mainnet.base.org"].map((url) =>
        http(url, { timeout: 10_000, retryCount: 0 }),
      ),
      { retryCount: 1 },
    ),
  });
export type IssuerPublicClient = ReturnType<typeof issuerPublicClient>;

export interface WalletProvider {
  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}
export interface WalletChoice {
  id: string;
  name: string;
  provider: WalletProvider;
}

/** Provider discovery never asks for accounts or permissions. Names are plain text only. */
export function discoverWallets(target: Window, onChoice: (choice: WalletChoice) => void) {
  const seen = new Set<WalletProvider>();
  function add(provider: unknown, id: string, name: string) {
    if (
      !provider ||
      typeof provider !== "object" ||
      !("request" in provider) ||
      typeof provider.request !== "function" ||
      seen.has(provider as WalletProvider)
    )
      return;
    seen.add(provider as WalletProvider);
    onChoice({ id, name: name.slice(0, 80), provider: provider as WalletProvider });
  }
  const announce = (event: Event) => {
    const detail: unknown = (event as CustomEvent).detail;
    if (!detail || typeof detail !== "object" || !("info" in detail) || !("provider" in detail))
      return;
    const info = detail.info;
    if (
      !info ||
      typeof info !== "object" ||
      !("uuid" in info) ||
      !("name" in info) ||
      typeof info.uuid !== "string" ||
      typeof info.name !== "string"
    )
      return;
    add(detail.provider, info.uuid, info.name);
  };
  target.addEventListener("eip6963:announceProvider", announce);
  target.dispatchEvent(new Event("eip6963:requestProvider"));
  const injected = (
    target as Window & {
      ethereum?: WalletProvider & {
        providers?: WalletProvider[];
        isRabby?: boolean;
        isTrust?: boolean;
      };
    }
  ).ethereum;
  for (const [index, provider] of (injected?.providers ?? (injected ? [injected] : [])).entries()) {
    const flags = provider as WalletProvider & { isRabby?: boolean; isTrust?: boolean };
    add(
      provider,
      `injected-${index}`,
      flags.isRabby ? "Rabby" : flags.isTrust ? "Trust Wallet" : `瀏覽器錢包 ${index + 1}`,
    );
  }
  return () => target.removeEventListener("eip6963:announceProvider", announce);
}

export const contractOwner = async (client: Pick<IssuerPublicClient, "readContract">) =>
  (
    await client.readContract({ address: ISSUER_CONTRACT, abi: issuerAbi, functionName: "owner" })
  ).toLowerCase() as Address;

/** The wallet's current account on Base, or an error saying what to change in the wallet. */
export async function walletAccount(provider: WalletProvider, connect = false) {
  const accounts = await provider.request({
    method: connect ? "eth_requestAccounts" : "eth_accounts",
  });
  const chain = await provider.request({ method: "eth_chainId" });
  if (chain !== "0x2105") throw new Error("請在錢包切換到 Base 網路，再試一次。");
  if (!Array.isArray(accounts) || !/^0x[0-9a-fA-F]{40}$/.test(String(accounts[0])))
    throw new Error("錢包沒有提供帳戶，請重新連接。");
  return String(accounts[0]).toLowerCase() as Address;
}

export async function requireOwnerWallet(
  provider: WalletProvider,
  owner: Address,
  connect = false,
) {
  const account = await walletAccount(provider, connect);
  if (account !== owner)
    throw new Error(
      `這個錢包（${shortAddress(account)}）不能發行。請改用有發行權限的錢包：${shortAddress(owner)}`,
    );
  return account;
}

export const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

export async function reviewIssuance(
  client: IssuerPublicClient,
  event: IssuanceEvent,
  loadMetadata: typeof fetch = fetch,
) {
  const plan = issuancePlan(event);
  if (!plan) throw new Error("這個活動還沒有分配 Token 編號。");
  // The private admin hostname proxies the same media; use its same-origin
  // route so metadata verification does not depend on cross-origin CORS.
  const response = await loadMetadata(new URL(plan.metadataUri).pathname, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("無法讀取正式 metadata，請稍後重新核對。");
  const metadata = await response.json();
  if (
    metadata.name !== event.title ||
    new URL(metadata.image, "https://poap.blocktrend.today").href !==
      new URL(event.imageUrl, "https://poap.blocktrend.today").href
  ) {
    throw new Error("正式 metadata 與活動名稱或圖片不符，請先儲存並重新載入活動。");
  }
  try {
    const config = await client.readContract({
      address: ISSUER_CONTRACT,
      abi: issuerAbi,
      functionName: "eventConfig",
      args: [BigInt(plan.tokenId)],
    });
    if (config[0] !== BigInt(plan.maxSupply) || config[2] !== plan.metadataUri) {
      throw new Error("Token 已被其他活動使用或 metadata 不符，禁止發行。");
    }
    return { plan, issued: true, active: config[1] };
  } catch (error) {
    if (!eventMissing(error)) throw error;
  }
  return { plan, issued: false, active: false };
}

export interface IssuanceJournal {
  phase: "wallet" | "pending" | "uncertain";
  hash?: Hash;
}
export const journalKey = (plan: IssuancePlan) =>
  `issuer:${ISSUER_CHAIN}:${ISSUER_CONTRACT}:${plan.slug}`;
export function loadJournal(
  storage: Pick<Storage, "getItem">,
  plan: IssuancePlan,
): IssuanceJournal | null {
  const raw = storage.getItem(journalKey(plan));
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (
      ["wallet", "pending", "uncertain"].includes(value.phase) &&
      (value.hash === undefined || /^0x[0-9a-fA-F]{64}$/.test(value.hash))
    )
      return value;
  } catch {
    /* Invalid storage must also fail closed. */
  }
  return { phase: "uncertain" };
}

const FACTORY = "0x4e59b44847b379578588920ca78fbf26c0b4956c" as const;

async function send(provider: WalletProvider, from: Address, to: Address, data: Hex) {
  const hash = await provider.request({
    method: "eth_sendTransaction",
    params: [{ from, to, chainId: "0x2105", value: "0x0", data }],
  });
  if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash))
    throw new Error("錢包沒有回傳交易編號，請到錢包查看這筆交易有沒有送出。");
  return hash as Hash;
}

/** Polls the chain. Read errors only mean "not yet": public nodes fail now and then. */
export async function until<T>(
  check: () => Promise<T | null | false | undefined>,
  options: { signal?: AbortSignal; timeout?: number; interval?: number } = {},
): Promise<T> {
  const deadline = Date.now() + (options.timeout ?? 120_000);
  for (;;) {
    if (options.signal?.aborted) throw new Error("已停止等待。");
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline)
      throw new Error("等了一段時間還沒看到交易上鏈。如果錢包顯示已完成，重新整理頁面就會接著做。");
    await new Promise((resolve) => setTimeout(resolve, options.interval ?? 2_000));
  }
}

/**
 * Sends a request to the wallet but finishes on whichever comes first: the wallet's answer or
 * the result showing up on chain. Phone wallets often sign and broadcast, then never deliver
 * the answer back to this page.
 */
async function sendAndWatch<T>(request: Promise<T>, onChain: () => Promise<T | null | false>) {
  const watching = new AbortController();
  const seen = until(onChain, { signal: watching.signal, timeout: 15 * 60_000 });
  seen.catch(() => {});
  try {
    return await Promise.race([request, seen]);
  } finally {
    watching.abort();
  }
}

/** Waits for a transaction plus one more block, which the server also requires. */
export async function confirmed(client: IssuerPublicClient, hash: Hash) {
  const receipt = await until(() => client.getTransactionReceipt({ hash }));
  await until(async () => (await client.getBlockNumber()) > receipt.blockNumber);
  return receipt.status === "success";
}

/** Whether issuing these events needs the one-time contract upgrade first. */
export async function needsBatchUpgrade(client: IssuerPublicClient, eventCount: number) {
  if (eventCount < 2) return false;
  const version = await client.readContract({
    address: ISSUER_CONTRACT,
    abi: issuerAbi,
    functionName: "implementationVersion",
  });
  return version < BATCH_VERSION;
}

const implementationReady = async (client: IssuerPublicClient) =>
  ((await client.getCode({ address: BATCH_IMPLEMENTATION })) ?? "0x") !== "0x";

export type IssuanceStep = { signature: number; of: number } | "preparing" | "checking";

/**
 * Issues every given event with one owner transaction. Called only by a deliberate user click,
 * inside a cross-tab Web Lock. The first batch ever also puts the new implementation on chain,
 * which takes one extra signature; sending that twice is harmless because it is content-addressed.
 */
export async function issueWithOwnerWallet(input: {
  provider: WalletProvider;
  client: IssuerPublicClient;
  events: IssuanceEvent[];
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  isCurrent: () => boolean;
  loadMetadata?: typeof fetch;
  onStep?: (step: IssuanceStep) => void;
}) {
  const { provider, client, events, storage, isCurrent, onStep } = input;
  onStep?.("checking");
  const plans = events.map((event) => {
    const plan = issuancePlan(event);
    if (!plan) throw new Error(`「${event.title}」還沒有分配 Token 編號。`);
    if (loadJournal(storage, plan))
      throw new Error(`「${event.title}」已有待確認的交易，請先查核，不要重送。`);
    return plan;
  });
  if ((await client.getChainId()) !== ISSUER_CHAIN) throw new Error("唯讀節點網路不符，已停止。");
  const owner = await contractOwner(client);
  await requireOwnerWallet(provider, owner);
  const reviews = await Promise.all(
    events.map((event) => reviewIssuance(client, event, input.loadMetadata)),
  );
  const issued = reviews.findIndex((review) => review.issued);
  if (issued >= 0) throw new Error(`「${events[issued]?.title}」已發行，不能重複發行。`);

  const upgrade = await needsBatchUpgrade(client, events.length);
  const deploy = upgrade && !(await implementationReady(client));
  const signatures = deploy ? 2 : 1;
  const current = () => {
    if (!isCurrent()) throw new Error("錢包或網路已變更，請再試一次。");
  };
  if (deploy) {
    const { batchImplementationCode } = await import("./issuer-batch-implementation.ts");
    current();
    onStep?.({ signature: 1, of: signatures });
    await sendAndWatch<unknown>(
      send(provider, owner, FACTORY, concat([zeroHash, batchImplementationCode])),
      () => implementationReady(client),
    );
    onStep?.("preparing");
    await until(() => implementationReady(client));
  }

  const data = issuanceCalldata(plans, upgrade);
  // Runs the exact transaction against the chain; any problem stops here, before signing.
  await client.call({ account: owner, to: ISSUER_CONTRACT, data });
  await requireOwnerWallet(provider, owner);
  current();
  const record = (journal: IssuanceJournal | null) => {
    for (const plan of plans) {
      if (journal) storage.setItem(journalKey(plan), JSON.stringify(journal));
      else storage.removeItem(journalKey(plan));
    }
  };
  record({ phase: "wallet" });
  onStep?.({ signature: signatures, of: signatures });
  try {
    const hash = await sendAndWatch(send(provider, owner, ISSUER_CONTRACT, data), () =>
      // Just sent, so it can only be in the newest blocks.
      findIssuance(client, plans[0]!, 1n),
    );
    record({ phase: "pending", hash });
    return hash;
  } catch (error) {
    record((error as { code?: number })?.code === 4001 ? null : { phase: "uncertain" });
    throw error;
  }
}

/** Slugs already created on chain. Lets any browser finish what another one started. */
export async function issuedOnChain(client: IssuerPublicClient, events: IssuanceEvent[]) {
  const found = await Promise.all(
    events.map(async (event) => {
      const plan = issuancePlan(event);
      if (!plan) return false;
      try {
        const [, , uri] = await client.readContract({
          address: ISSUER_CONTRACT,
          abi: issuerAbi,
          functionName: "eventConfig",
          args: [BigInt(plan.tokenId)],
        });
        return uri === plan.metadataUri;
      } catch (error) {
        if (eventMissing(error)) return false;
        throw error;
      }
    }),
  );
  return new Set(events.filter((_, index) => found[index]).map((event) => event.slug));
}

export async function ownership(client: IssuerPublicClient) {
  const [owner, pending] = await Promise.all([
    contractOwner(client),
    client.readContract({
      address: ISSUER_CONTRACT,
      abi: issuerAbi,
      functionName: "pendingOwner",
    }),
  ]);
  return { owner, pending: /^0x0+$/.test(pending) ? null : (pending.toLowerCase() as Address) };
}

/**
 * Hands the contract to another wallet in two transactions: the current owner nominates, then
 * the new wallet accepts. Nothing changes until the second one, so a wrong or unusable address
 * can never lock the contract.
 */
export async function handOver(
  provider: WalletProvider,
  client: IssuerPublicClient,
  step: { nominate: Address } | "accept",
) {
  const account = await walletAccount(provider);
  const { owner, pending } = await ownership(client);
  if (step === "accept") {
    if (account !== pending) throw new Error("目前連接的不是被指定接手的錢包。");
  } else {
    if (account !== owner) throw new Error(`請改連接目前有權限的錢包：${shortAddress(owner)}`);
    if (step.nominate === owner) throw new Error("這個錢包已經有發行權限。");
  }
  const data =
    step === "accept"
      ? encodeFunctionData({ abi: issuerAbi, functionName: "acceptOwnership" })
      : encodeFunctionData({
          abi: issuerAbi,
          functionName: "transferOwnership",
          args: [step.nominate],
        });
  await client.call({ account, to: ISSUER_CONTRACT, data });
  const complete = async () => {
    const now = await ownership(client);
    return step === "accept" ? now.owner === account : now.pending === step.nominate;
  };
  await sendAndWatch<unknown>(send(provider, account, ISSUER_CONTRACT, data), complete);
  await until(complete);
}
