import { useEffect, useRef, useState } from "react";
import type { Hash } from "viem";
import {
  confirmed,
  contractOwner,
  findIssuance,
  issuancePlan,
  issuerPublicClient,
  issueWithOwnerWallet,
  journalKey,
  loadJournal,
  needsBatchUpgrade,
  requireOwnerWallet,
  shortAddress,
  type IssuanceEvent,
  type IssuancePlan,
  type IssuanceStep,
  type WalletChoice,
} from "../lib/issuer-wallet";
import { ConnectedWallet, PairingQr, useSignerWallet, walletError } from "./SignerWallet";
import ClaimShare from "./ClaimShare";

type Issued = { slug: string; title: string; claimUrl: string };

/** Issues all selected drafts with one signature, then opens their claim links. */
export default function IssuePanel({
  events,
  pending,
  owner,
  onSynchronize,
  onBusy,
}: {
  /** Drafts selected for issuing. */
  events: IssuanceEvent[];
  /** Drafts already on chain, or already sent to a wallet, that the platform has not recorded. */
  pending: IssuanceEvent[];
  owner: string;
  onSynchronize: (slug: string, hash: string) => Promise<{ claimUrl: string }>;
  onBusy: (busy: boolean) => void;
}) {
  const signer = useSignerWallet("signer");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [firstTime, setFirstTime] = useState(false);
  const [issued, setIssued] = useState<Issued[]>([]);
  const [unknown, setUnknown] = useState<IssuanceEvent[]>([]);
  const resumed = useRef(false);

  useEffect(() => {
    let active = true;
    needsBatchUpgrade(issuerPublicClient(), events.length).then(
      (value) => active && setFirstTime(value),
      () => {},
    );
    return () => {
      active = false;
    };
  }, [events.length, issued.length]);

  // A closed tab or a dropped phone connection must not strand a signed transaction.
  useEffect(() => {
    if (resumed.current || !pending.length) return;
    resumed.current = true;
    void run(() => recover(pending));
  }, [pending]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      await action();
      setMessage("");
    } catch (failure) {
      setMessage("");
      setError(walletError(failure));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  async function finish(targets: IssuanceEvent[], hash: Hash) {
    setMessage("已送出，正在等 Base 確認…");
    if (!(await confirmed(issuerPublicClient(), hash))) {
      for (const event of targets) localStorage.removeItem(journalKey(issuancePlan(event)!));
      throw new Error("交易在鏈上失敗，沒有發行任何活動。可以再試一次。");
    }
    for (const [index, event] of targets.entries()) {
      setMessage(`正在產生領取連結（${index + 1}／${targets.length}）：${event.title}`);
      const { claimUrl } = await onSynchronize(event.slug, hash);
      localStorage.removeItem(journalKey(issuancePlan(event)!));
      setIssued((current) => [...current, { slug: event.slug, title: event.title, claimUrl }]);
    }
  }

  async function recover(targets: IssuanceEvent[]) {
    setMessage("正在查核上次送出的交易…");
    setUnknown([]);
    const missing: IssuanceEvent[] = [];
    const byHash = new Map<Hash, IssuanceEvent[]>();
    for (const event of targets) {
      const plan = issuancePlan(event)!;
      const hash = loadJournal(localStorage, plan)?.hash ?? (await locate(plan));
      if (hash) byHash.set(hash, [...(byHash.get(hash) ?? []), event]);
      else missing.push(event);
    }
    for (const [hash, group] of byHash) await finish(group, hash);
    setUnknown(missing);
  }

  // Public nodes sometimes lag and miss a log that exists; asking again settles it.
  async function locate(plan: IssuancePlan) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await findIssuance(issuerPublicClient(), plan);
      } catch (failure) {
        if (attempt === 4) throw failure;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  }

  function release(targets: IssuanceEvent[]) {
    for (const event of targets) localStorage.removeItem(journalKey(issuancePlan(event)!));
    // Reloading rebuilds the lists from storage and the server.
    window.location.reload();
  }

  async function issue(choice?: WalletChoice) {
    resumed.current = true;
    await run(async () => {
      if (!navigator.locks) throw new Error("請更新瀏覽器後再試。");
      const targets = events.map((event) => ({ ...event }));
      await navigator.locks.request("issuer-issue", { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error("另一個分頁正在發行，請先完成那一頁。");
        setMessage("正在連接錢包…");
        const wallet =
          signer.wallet ??
          (choice ? await signer.use(choice) : await signer.connectMobile()).wallet;
        const client = issuerPublicClient();
        await requireOwnerWallet(wallet.provider, await contractOwner(client));
        const epoch = signer.epoch.current;
        const hash = await issueWithOwnerWallet({
          provider: wallet.provider,
          client,
          events: targets,
          storage: localStorage,
          isCurrent: () => signer.epoch.current === epoch,
          onStep: (step) => setMessage(describe(step, targets.length)),
        });
        await finish(targets, hash);
      });
    });
  }

  if (!events.length && !issued.length && !pending.length && !busy) return null;
  return (
    <section className="soft-card mb-8 rounded-[2rem] p-6 sm:p-8" aria-label="發行活動">
      {events.length > 0 && (
        <>
          <h2 className="text-2xl font-black">{events.length} 個草稿還沒發行</h2>
          <p className="mt-2 text-sm leading-6 text-ink/65">
            一次簽名就全部發行，並產生各自的領取連結。不想一起發行的，在下面的方塊取消勾選。
          </p>
          {firstTime && (
            <p className="mt-2 text-sm leading-6 text-ink/65">
              這是第一次批次發行，合約要先升級，所以錢包會請你確認兩次。之後每次都只要一次。
            </p>
          )}
          <button
            type="button"
            className="btn-primary mt-5"
            disabled={busy}
            onClick={() => void issue()}
          >
            {busy ? "處理中…" : `簽名發行 ${events.length} 個活動`}
          </button>
          {!signer.wallet &&
            signer.installed.map((choice) => (
              <button
                key={choice.id}
                type="button"
                className="btn-secondary ml-3 mt-5"
                disabled={busy}
                onClick={() => void issue(choice)}
              >
                改用這個瀏覽器的 {choice.name}
              </button>
            ))}
          {owner && !signer.account && (
            <p className="mt-3 text-sm text-ink/65">
              需要用 <span title={owner}>{shortAddress(owner)}</span> 這個錢包簽名。
            </p>
          )}
        </>
      )}
      <ConnectedWallet
        account={signer.account}
        disabled={busy}
        onDisconnect={() => void signer.disconnect()}
      />
      <PairingQr qr={signer.qr} onCancel={() => void signer.disconnect()} />
      {message && !signer.qr && (
        <p role="status" className="mt-5 rounded-2xl bg-mist p-4 font-bold">
          {message}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="mt-5 break-words rounded-2xl bg-pink-50 p-4 text-sm font-bold text-pink-800"
        >
          {error}
        </p>
      )}
      {!busy && !unknown.length && pending.length > 0 && (
        <button
          type="button"
          className="btn-secondary mt-4"
          onClick={() => void run(() => recover(pending))}
        >
          查核上次送出的交易
        </button>
      )}
      {unknown.length > 0 && (
        <div className="mt-5 rounded-2xl bg-mist p-4 text-sm leading-6">
          <p>
            上次送到錢包的請求沒有上鏈：{unknown.map((event) => event.title).join("、")}
            。如果錢包裡也沒有等待中的交易，就可以重新發行。
          </p>
          <button type="button" className="btn-secondary mt-3" onClick={() => release(unknown)}>
            錢包裡沒有，重新發行
          </button>
        </div>
      )}
      {issued.length > 0 && (
        <div className="mt-6 space-y-6">
          <h2 className="text-2xl font-black">已發行 {issued.length} 個活動</h2>
          {issued.map((item) => (
            <div key={item.slug} className="border-t border-ink/10 pt-5">
              <h3 className="font-black">{item.title}</h3>
              <ClaimShare slug={item.slug} claimUrl={item.claimUrl} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function describe(step: IssuanceStep, count: number) {
  if (step === "checking") return "正在核對活動資料…";
  if (step === "preparing") return "第一筆已送出，正在等 Base 確認…";
  const order = step.of > 1 ? `第 ${step.signature}／${step.of} 次：` : "";
  return step.of > 1 && step.signature === 1
    ? `${order}請在錢包確認，放上新版合約。`
    : `${order}請在錢包確認，發行 ${count} 個活動。`;
}
