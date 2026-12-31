// Shared owner-issuance protocol used by both the browser and the Worker.
import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  parseAbi,
  type Hash,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
export interface IssuanceLogClient {
  readContract(args: {
    address: Address;
    abi: typeof issuerAbi;
    functionName: "eventConfig";
    args: [bigint];
  }): Promise<readonly [bigint, boolean, string]>;
  getBlockNumber(): Promise<bigint>;
  getContractEvents(args: {
    address: Address;
    abi: typeof issuerAbi;
    eventName: "EventConfigured";
    args: { tokenId: bigint };
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<readonly { transactionHash: Hash }[]>;
}

export interface IssuanceReceiptClient {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getTransactionReceipt(args: {
    hash: Hash;
  }): Promise<Pick<TransactionReceipt, "to" | "from" | "status" | "blockNumber" | "logs">>;
  getTransaction(args: {
    hash: Hash;
  }): Promise<{ to: Address | null; from: Address; input: Hex; value: bigint }>;
}

export const ISSUER_CONTRACT = "0x9375b610859b1a5feea3c7c7c45fc20712f506cb" as const;
export const ISSUER_CHAIN = 8453;
/** Contract version that added `createEvents`. */
export const BATCH_VERSION = 5n;
/**
 * Where AssociationBadgesUpgradeableV5 lands when its creation code goes through the standard
 * CREATE2 factory with a zero salt. The address commits to that exact code, so anything
 * deployed here is the reviewed implementation no matter who deployed it.
 */
export const BATCH_IMPLEMENTATION = "0x69a7866859d1224b3b772047f8a4333d3b9f082c" as const;
export const issuerAbi = parseAbi([
  "function owner() view returns (address)",
  "function eventConfig(uint256 tokenId) view returns (uint128 maxSupply, bool active, string metadataUri)",
  "function pendingOwner() view returns (address)",
  "function implementationVersion() view returns (uint64)",
  "function transferOwnership(address newOwner)",
  "function acceptOwnership()",
  "function upgradeToAndCall(address newImplementation, bytes data) payable",
  "function createEvent(uint256 tokenId, uint128 maxSupply, string metadataUri)",
  "function createEvents(uint256[] tokenIds, uint128[] maxSupplies, string[] metadataUris)",
  "event EventConfigured(uint256 indexed tokenId, uint256 maxSupply, string metadataUri)",
  "function increaseMaxSupply(uint256[] tokenIds, uint128 newMaxSupply)",
  "error EventDoesNotExist(uint256 tokenId)",
]);

const tokenIds: Record<string, number> = {
  "november-book-club-2026": 10,
  "platform-operations-okx-bybit-2026-11": 11,
  "december-book-club-2026": 12,
  "platform-operations-firstrade-etoro-2026-12": 13,
  // 2026 donor credentials (verified unconfigured on chain before assignment).
  "donation-monthly-2026": 14,
  "donation-quarterly-2026": 15,
  "donation-yearly-2026": 16,
  // January 2027 association events (17-21 verified unconfigured on chain before assignment).
  "january-book-club-2027": 17,
  "platform-operations-financial-calculator-2027-01": 18,
  "charity-annual-meeting-2027": 19,
  "abundance-philanthropist-2027": 20,
  "abundance-promoter-2027": 21,
};

export interface IssuanceEvent {
  slug: string;
  title: string;
  imageUrl: string;
  chainId: number;
  maxSupply: number;
  tokenId: string | null;
  contractAddress: string | null;
}

// New events default to a generous cap: unclaimed supply costs nothing, and a cap that is
// too small can only be raised later through a contract call.
export const DEFAULT_MAX_SUPPLY = 3000;
export const MAX_SUPPLY_LIMIT = 1_000_000;
const validMaxSupply = (value: number) =>
  Number.isSafeInteger(value) && value >= 1 && value <= MAX_SUPPLY_LIMIT;

export function issuancePlan(event: IssuanceEvent) {
  const tokenId = tokenIds[event.slug];
  if (!tokenId) return null;
  if (
    event.chainId !== ISSUER_CHAIN ||
    !validMaxSupply(event.maxSupply) ||
    (event.tokenId !== null && event.tokenId !== String(tokenId)) ||
    (event.contractAddress !== null && event.contractAddress.toLowerCase() !== ISSUER_CONTRACT)
  )
    throw new Error("活動的網路、供給量或 Token 設定不符，已停止發行。");
  const metadataUri = `https://poap.blocktrend.today/media/live/events/${event.slug}/metadata.json`;
  return {
    slug: event.slug,
    tokenId,
    maxSupply: event.maxSupply,
    metadataUri,
    data: encodeFunctionData({
      abi: issuerAbi,
      functionName: "createEvent",
      args: [BigInt(tokenId), BigInt(event.maxSupply), metadataUri],
    }),
  };
}

export type IssuancePlan = NonNullable<ReturnType<typeof issuancePlan>>;

/** Calldata for the owner's single transaction: one event, a batch, or upgrade + batch. */
export function issuanceCalldata(plans: IssuancePlan[], upgrade = false): Hex {
  const [first] = plans;
  if (!first) throw new Error("沒有可以發行的活動。");
  if (plans.length === 1 && !upgrade) return first.data;
  const batch = encodeFunctionData({
    abi: issuerAbi,
    functionName: "createEvents",
    args: [
      plans.map((plan) => BigInt(plan.tokenId)),
      plans.map((plan) => BigInt(plan.maxSupply)),
      plans.map((plan) => plan.metadataUri),
    ],
  });
  return upgrade
    ? encodeFunctionData({
        abi: issuerAbi,
        functionName: "upgradeToAndCall",
        args: [BATCH_IMPLEMENTATION, batch],
      })
    : batch;
}

/** Whether this calldata is one of the shapes above and creates exactly this event. */
function createsEvent(input: Hex, plan: IssuancePlan): boolean {
  try {
    let call = decodeFunctionData({ abi: issuerAbi, data: input });
    if (call.functionName === "upgradeToAndCall") {
      if (call.args[0].toLowerCase() !== BATCH_IMPLEMENTATION) return false;
      call = decodeFunctionData({ abi: issuerAbi, data: call.args[1] });
    }
    if (call.functionName === "createEvent") return input.toLowerCase() === plan.data.toLowerCase();
    if (call.functionName !== "createEvents") return false;
    const [tokens, supplies, uris] = call.args;
    const index = tokens.indexOf(BigInt(plan.tokenId));
    return supplies[index] === BigInt(plan.maxSupply) && uris[index] === plan.metadataUri;
  } catch {
    return false;
  }
}

// The contract only creates events for its owner, so a successful transaction with a matching
// EventConfigured log is itself the proof of ownership. The owner is never pinned here because
// it can move to another wallet between issuing and synchronizing.
export async function verifyIssuanceReceipt(
  client: IssuanceReceiptClient,
  plan: IssuancePlan,
  hash: Hash,
) {
  if ((await client.getChainId()) !== ISSUER_CHAIN) throw new Error("唯讀節點網路不符。");
  const [receipt, tx, block] = await Promise.all([
    client.getTransactionReceipt({ hash }),
    client.getTransaction({ hash }),
    client.getBlockNumber(),
  ]);
  if (receipt.status !== "success") throw new Error("交易已失敗，尚未發行；請保留交易連結供查核。");
  if (
    receipt.to?.toLowerCase() !== ISSUER_CONTRACT ||
    tx.to?.toLowerCase() !== ISSUER_CONTRACT ||
    !createsEvent(tx.input, plan) ||
    tx.value !== 0n
  ) {
    throw new Error("交易的合約或完整參數不符，不能認定發行完成。");
  }
  const matched = receipt.logs.some((log) => {
    if (log.address.toLowerCase() !== ISSUER_CONTRACT) return false;
    try {
      const decoded = decodeEventLog({
        abi: issuerAbi,
        eventName: "EventConfigured",
        data: log.data,
        topics: log.topics,
      });
      return (
        decoded.args.tokenId === BigInt(plan.tokenId) &&
        decoded.args.maxSupply === BigInt(plan.maxSupply) &&
        decoded.args.metadataUri === plan.metadataUri
      );
    } catch {
      return false;
    }
  });
  if (!matched) throw new Error("回執沒有相符的 EventConfigured 紀錄，請勿重送。");
  if (block < receipt.blockNumber + 1n)
    throw new Error("交易已上鏈，正等待第二個區塊確認；請稍後再查核，勿重送。");
  return { hash, blockNumber: receipt.blockNumber.toString() };
}

export function eventMissing(error: unknown): boolean {
  const visited = new Set<unknown>();
  for (let current = error; current && typeof current === "object" && !visited.has(current);) {
    visited.add(current);
    const item = current as { data?: { errorName?: string }; cause?: unknown };
    if (item.data?.errorName === "EventDoesNotExist") return true;
    current = item.cause;
  }
  return false;
}

/**
 * For a request whose outcome is unknown (the phone dropped off after signing): the transaction
 * that created this event, or null when the event does not exist on chain.
 */
export async function findIssuance(
  client: IssuanceLogClient,
  plan: IssuancePlan,
  lookback = 300_000n,
) {
  try {
    await client.readContract({
      address: ISSUER_CONTRACT,
      abi: issuerAbi,
      functionName: "eventConfig",
      args: [BigInt(plan.tokenId)],
    });
  } catch (error) {
    if (eventMissing(error)) return null;
    throw error;
  }
  // Every configured node accepts 9,000 blocks (some refuse 10,001), so walk back about a week
  // of 2-second blocks in slices of that size.
  const latest = await client.getBlockNumber();
  const slice = 9_000n;
  for (let to = latest; to > 0n && latest - to < lookback; to -= slice) {
    const [log] = await client.getContractEvents({
      address: ISSUER_CONTRACT,
      abi: issuerAbi,
      eventName: "EventConfigured",
      args: { tokenId: BigInt(plan.tokenId) },
      fromBlock: to > slice ? to - slice + 1n : 0n,
      toBlock: to,
    });
    if (log) return log.transactionHash;
  }
  throw new Error("活動已在鏈上，但找不到交易紀錄，請聯絡維護者。");
}
