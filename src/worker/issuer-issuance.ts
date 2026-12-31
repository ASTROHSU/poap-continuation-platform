import { createPublicClient, fallback, http, type Hash } from "viem";
import { base } from "viem/chains";
import {
  findIssuance,
  issuancePlan,
  issuerAbi,
  MAX_SUPPLY_LIMIT,
  ISSUER_CONTRACT,
  verifyIssuanceReceipt,
  type IssuanceEvent,
} from "../../frontend-astro/src/lib/issuer-issuance";
import { encryptEmail, decryptEmail, randomToken, sha256Hex } from "./email-auth";
import { loadIssuerEvent, type IssuerAdminIdentity } from "./issuer-admin";
import { baseMainnetHistoryRpcUrl, baseMainnetLiveRpcUrls } from "./rpc-config";
import type { Bindings } from "./types";
import { ApiError } from "./validation";

type IssuanceEnv = Pick<
  Bindings,
  | "LIVE_DB"
  | "ARCHIVE_BUCKET"
  | "BASE_MAINNET_RPC_URL"
  | "BASE_MAINNET_FALLBACK_RPC_URL"
  | "BASE_MAINNET_INDEXER_RPC_URL"
  | "EMAIL_DATA_KEY"
>;
interface IssuanceRow {
  event_id: string;
  transaction_hash: Hash;
  block_number: number;
  claim_code_ciphertext: string;
  claim_code_iv: string;
  access_code_hash: string;
}
// Public nodes rate-limit Cloudflare's shared addresses. With a single node, an issuance that
// succeeded on chain could fail to synchronize, so every configured node is tried in turn.
export const clientFor = (
  env: Omit<IssuanceEnv, "LIVE_DB" | "ARCHIVE_BUCKET" | "EMAIL_DATA_KEY">,
) =>
  createPublicClient({
    chain: base,
    transport: fallback(
      [...new Set([...baseMainnetLiveRpcUrls(env), baseMainnetHistoryRpcUrl(env)])].map((url) =>
        http(url, { timeout: 10_000, retryCount: 0 }),
      ),
      { retryCount: 1 },
    ),
  });

export async function synchronizeIssuerIssuance(
  env: IssuanceEnv,
  identity: IssuerAdminIdentity,
  slug: string,
  hashInput?: unknown,
  client = clientFor(env),
) {
  const current = await loadIssuerEvent(env, slug);
  if (!current) throw new ApiError(404, "找不到活動。", "issuer_event_not_found");
  const plan = issuancePlan(current);
  if (!plan || plan.tokenId === 10 || current.claimMode !== "shared")
    throw new ApiError(409, "此活動不在本次發行同步範圍。", "issuer_sync_unsupported");
  const existing = await env.LIVE_DB.prepare(
    "SELECT * FROM live_event_issuances WHERE event_id = ?",
  )
    .bind(current.eventId)
    .first<IssuanceRow>();
  if (existing) {
    if (
      hashInput &&
      (typeof hashInput !== "string" || hashInput.toLowerCase() !== existing.transaction_hash)
    )
      throw new ApiError(409, "已有不同的發行回執，請重新載入。", "issuer_sync_conflict");
    return result(existing);
  }
  const hash = hashInput;
  if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash))
    throw new ApiError(400, "請提供發行交易 hash。", "issuer_sync_hash_required");
  const verified = await verifyIssuanceReceipt(client, plan, hash as Hash);
  const [config, metadataObject] = await Promise.all([
    client.readContract({
      address: ISSUER_CONTRACT,
      abi: issuerAbi,
      functionName: "eventConfig",
      args: [BigInt(plan.tokenId)],
    }),
    env.ARCHIVE_BUCKET.get(`live/events/${slug}/metadata.json`),
  ]);
  const metadata = await metadataObject?.json<{ name: string; image: string }>();
  if (
    config[0] !== BigInt(plan.maxSupply) ||
    !config[1] ||
    config[2] !== plan.metadataUri ||
    metadata?.name !== current.title ||
    !metadata.image ||
    new URL(metadata.image, "https://poap.blocktrend.today").href !==
      new URL(current.imageUrl, "https://poap.blocktrend.today").href
  )
    throw new ApiError(409, "鏈上設定或正式 metadata 不符，已停止同步。", "issuer_sync_mismatch");
  if (current.status !== "draft")
    throw new ApiError(
      409,
      "僅能同步尚未發布的活動，不會自動重開已關閉活動。",
      "issuer_sync_status",
    );
  const pool = await env.LIVE_DB.prepare(
    "SELECT COUNT(*) AS count FROM live_claim_codes WHERE event_id = ?",
  )
    .bind(current.eventId)
    .first<{ count: number }>();
  if (pool?.count)
    throw new ApiError(409, "活動已有領取資格，請先核對既有設定。", "issuer_sync_existing_pool");
  const code = randomToken();
  const encrypted = await encryptEmail(code, env.EMAIL_DATA_KEY);
  const accessHash = await sha256Hex(code);
  const slotHashes = await slotHashRange(code, 1, plan.maxSupply);
  const now = new Date().toISOString();
  // First writer owns the credential. All pool inserts and publication are conditional
  // on that same credential and event version; D1 rolls the entire batch back on failure.
  const statements = [
    env.LIVE_DB.prepare(
      `INSERT OR IGNORE INTO live_event_issuances
    (event_id,transaction_hash,block_number,claim_code_ciphertext,claim_code_iv,access_code_hash,verified_by_address,verified_at)
    SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_events WHERE event_id=? AND updated_at=? AND status='draft')
    AND NOT EXISTS (SELECT 1 FROM live_claim_codes WHERE event_id=?)`,
    ).bind(
      current.eventId,
      hash.toLowerCase(),
      Number(verified.blockNumber),
      encrypted.ciphertext,
      encrypted.iv,
      accessHash,
      identity.address,
      now,
      current.eventId,
      current.updatedAt,
      current.eventId,
    ),
  ];
  statements.push(...slotInserts(env, slotHashes, current.eventId, accessHash));
  statements.push(
    env.LIVE_DB.prepare(
      `UPDATE live_events SET contract_address=?,token_id=?,contract_start_block=?,status='published',updated_at=?
    WHERE event_id=? AND updated_at=? AND status='draft'
    AND EXISTS (SELECT 1 FROM live_event_issuances WHERE event_id=? AND access_code_hash=?)
    AND (SELECT COUNT(*) FROM live_claim_codes WHERE event_id=? AND access_code_hash=?)=?`,
    ).bind(
      ISSUER_CONTRACT,
      String(plan.tokenId),
      Number(verified.blockNumber),
      now,
      current.eventId,
      current.updatedAt,
      current.eventId,
      accessHash,
      current.eventId,
      accessHash,
      plan.maxSupply,
    ),
  );
  await env.LIVE_DB.batch(statements);
  const recorded = await env.LIVE_DB.prepare(
    "SELECT * FROM live_event_issuances WHERE event_id = ?",
  )
    .bind(current.eventId)
    .first<IssuanceRow>();
  if (!recorded) throw new ApiError(409, "活動版本已變更，請重新同步。", "issuer_sync_conflict");
  return result(recorded);

  async function result(row: IssuanceRow) {
    const event = await loadIssuerEvent(env, slug);
    if (
      !event ||
      event.contractAddress !== ISSUER_CONTRACT ||
      event.tokenId !== String(plan!.tokenId)
    )
      throw new ApiError(409, "平台發行設定尚未完成，請重新同步。", "issuer_sync_incomplete");
    const claimCode = await decryptEmail(
      row.claim_code_ciphertext,
      row.claim_code_iv,
      env.EMAIL_DATA_KEY,
    );
    return {
      event,
      transactionHash: row.transaction_hash,
      blockNumber: row.block_number,
      claimUrl: `https://poap.blocktrend.today/claim/${slug}?code=${encodeURIComponent(claimCode)}`,
    };
  }
}

/**
 * Completes events that exist on chain but are still drafts here, so issuing never depends on
 * the admin page staying open or a phone wallet answering it. Runs every minute; without
 * issuable drafts it makes no node requests.
 */
export async function recoverIssuerIssuances(env: IssuanceEnv, client = clientFor(env)) {
  const { results: drafts } = await env.LIVE_DB.prepare(
    `SELECT slug, title, image_url imageUrl, chain_id chainId, max_supply maxSupply,
      token_id tokenId, contract_address contractAddress
    FROM live_events WHERE status='draft' AND claim_mode='shared'`,
  ).all<IssuanceEvent>();
  let synchronized = 0;
  for (const draft of drafts) {
    try {
      const plan = issuancePlan(draft);
      const hash = plan && (await findIssuance(client, plan));
      if (!hash) continue;
      await synchronizeIssuerIssuance(env, recoveryIdentity, draft.slug, hash, client);
      synchronized++;
    } catch (error) {
      console.error("Owner issuance recovery will retry", {
        slug: draft.slug,
        reason: error instanceof ApiError ? error.code : (error as Error).message.slice(0, 200),
      });
    }
  }
  return { synchronized };
}

// Recorded as the verifier when no signed-in admin triggered the synchronization.
const recoveryIdentity: IssuerAdminIdentity = { email: "", address: ISSUER_CONTRACT };

// 90 slot hashes + 2 bindings stay below D1's 100 bound-parameter limit per statement;
// a batch counts as one query against the per-invocation limit.
const SLOTS_PER_STATEMENT = 90;

function slotHashRange(code: string, from: number, to: number) {
  return Promise.all(
    Array.from({ length: Math.max(0, to - from + 1) }, (_, i) =>
      sha256Hex(`${code}:slot:${from + i}`),
    ),
  );
}

function slotInserts(env: IssuanceEnv, slotHashes: string[], eventId: string, accessHash: string) {
  const statements = [];
  for (let i = 0; i < slotHashes.length; i += SLOTS_PER_STATEMENT) {
    const slots = slotHashes.slice(i, i + SLOTS_PER_STATEMENT);
    statements.push(
      env.LIVE_DB.prepare(
        `WITH slots(code_hash) AS (VALUES ${slots.map(() => "(?)").join(",")})
      INSERT OR IGNORE INTO live_claim_codes (code_hash,event_id,access_code_hash)
      SELECT slots.code_hash, ?, ? FROM slots
      WHERE EXISTS (SELECT 1 FROM live_event_issuances WHERE event_id=? AND access_code_hash=?)`,
      ).bind(...slots, eventId, accessHash, eventId, accessHash),
    );
  }
  return statements;
}

/**
 * After the owner raises an event's on-chain max supply (V4 `increaseMaxSupply`), add the
 * matching shared-claim slots and record the new cap. Reads the cap from chain; never trusts
 * client input. Idempotent: a second call with no further on-chain change writes nothing.
 * The shared claim link stays the same.
 */
export async function synchronizeIssuerSupply(
  env: IssuanceEnv,
  _identity: IssuerAdminIdentity,
  slug: string,
  client = clientFor(env),
) {
  const current = await loadIssuerEvent(env, slug);
  if (!current) throw new ApiError(404, "找不到活動。", "issuer_event_not_found");
  if (current.status === "draft" || current.claimMode !== "shared" || !current.tokenId)
    throw new ApiError(
      409,
      "只有已發行的共用領取活動可以同步份數上限。",
      "issuer_supply_unsupported",
    );
  if (current.contractAddress?.toLowerCase() !== ISSUER_CONTRACT)
    throw new ApiError(409, "活動合約不符，已停止同步。", "issuer_supply_mismatch");
  const issuance = await env.LIVE_DB.prepare(
    "SELECT * FROM live_event_issuances WHERE event_id = ?",
  )
    .bind(current.eventId)
    .first<IssuanceRow>();
  if (!issuance) throw new ApiError(409, "找不到發行紀錄。", "issuer_supply_unsupported");
  const config = await client.readContract({
    address: ISSUER_CONTRACT,
    abi: issuerAbi,
    functionName: "eventConfig",
    args: [BigInt(current.tokenId)],
  });
  const onChain = config[0];
  if (onChain > BigInt(MAX_SUPPLY_LIMIT))
    throw new ApiError(409, "鏈上份數超過平台上限，已停止同步。", "issuer_supply_mismatch");
  const target = Number(onChain);
  const pool = await env.LIVE_DB.prepare(
    "SELECT COUNT(*) AS count FROM live_claim_codes WHERE event_id = ? AND access_code_hash = ?",
  )
    .bind(current.eventId, issuance.access_code_hash)
    .first<{ count: number }>();
  const have = pool?.count ?? 0;
  if (target < current.maxSupply)
    throw new ApiError(409, "鏈上份數低於平台紀錄，已停止同步。", "issuer_supply_mismatch");
  if (target === current.maxSupply && have >= current.maxSupply)
    return { event: current, maxSupply: current.maxSupply, added: 0 };
  const code = await decryptEmail(
    issuance.claim_code_ciphertext,
    issuance.claim_code_iv,
    env.EMAIL_DATA_KEY,
  );
  if ((await sha256Hex(code)) !== issuance.access_code_hash)
    throw new ApiError(409, "領取資格驗證失敗，已停止同步。", "issuer_supply_mismatch");
  const slotHashes = await slotHashRange(code, have + 1, target);
  const now = new Date().toISOString();
  await env.LIVE_DB.batch([
    ...slotInserts(env, slotHashes, current.eventId, issuance.access_code_hash),
    env.LIVE_DB.prepare(
      `UPDATE live_events SET max_supply=?, updated_at=?
      WHERE event_id=? AND max_supply<=?
      AND (SELECT COUNT(*) FROM live_claim_codes WHERE event_id=? AND access_code_hash=?)=?`,
    ).bind(
      target,
      now,
      current.eventId,
      target,
      current.eventId,
      issuance.access_code_hash,
      target,
    ),
  ]);
  const event = await loadIssuerEvent(env, slug);
  if (!event || event.maxSupply !== target)
    throw new ApiError(409, "份數同步未完成，請重新同步。", "issuer_supply_incomplete");
  return { event, maxSupply: target, added: slotHashes.length };
}
