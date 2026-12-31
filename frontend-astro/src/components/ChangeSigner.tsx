import { useEffect, useState } from "react";
import { formatEther, type Address } from "viem";
import {
  handOver,
  issuerPublicClient,
  ownership,
  requireOwnerWallet,
  shortAddress,
} from "../lib/issuer-wallet";
import { ConnectedWallet, PairingQr, useSignerWallet, walletError } from "./SignerWallet";

/** Moves the right to issue to another wallet, e.g. a Tangem card. Both wallets sign once. */
export default function ChangeSigner({
  owner,
  pendingOwner,
  onChanged,
}: {
  owner: string;
  pendingOwner: string | null;
  onChanged: () => Promise<void>;
}) {
  const next = useSignerWallet("next-signer");
  const current = useSignerWallet("signer");
  const [balance, setBalance] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [open, setOpen] = useState(false);
  const nominated = !!pendingOwner && (!next.account || next.account === pendingOwner);

  // A half-finished change must be visible without hunting for it.
  useEffect(() => {
    if (pendingOwner) setOpen(true);
  }, [pendingOwner]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(walletError(failure));
    } finally {
      setBusy(false);
      setMessage("");
    }
  }

  const connectNext = () =>
    run(async () => {
      setMessage("正在連接新錢包…");
      const { account } = await next.connectMobile();
      setBalance(await issuerPublicClient().getBalance({ address: account }));
    });

  const confirmed = async (hash: `0x${string}`) => {
    setMessage("已送出，正在等 Base 確認…");
    const receipt = await issuerPublicClient().waitForTransactionReceipt({
      hash,
      confirmations: 2,
      timeout: 120_000,
    });
    if (receipt.status !== "success") throw new Error("交易在鏈上失敗，權限沒有變更。");
  };

  const nominate = () =>
    run(async () => {
      const target = next.account as Address;
      const client = issuerPublicClient();
      setMessage("正在連接目前的錢包…");
      const wallet = current.wallet ?? (await current.connectMobile()).wallet;
      await requireOwnerWallet(wallet.provider, (await ownership(client)).owner);
      setMessage(`請在目前的錢包確認，把權限交給 ${shortAddress(target)}。`);
      await confirmed(await handOver(wallet.provider, client, { nominate: target }));
      await current.disconnect();
      await onChanged();
    });

  const accept = () =>
    run(async () => {
      setMessage("正在連接新錢包…");
      const wallet = next.wallet ?? (await next.connectMobile()).wallet;
      setMessage("請在新錢包確認接手。Tangem 會請你碰一下卡片。");
      await confirmed(await handOver(wallet.provider, issuerPublicClient(), "accept"));
      // Issuing keeps its own connection; the next issue scans the new wallet once.
      await next.disconnect();
      setDone(true);
      await onChanged();
    });

  return (
    <details
      className="text-sm"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-black text-leaf">
        簽名錢包{owner && `（${shortAddress(owner)}）`}
      </summary>
      <div className="mt-3 max-w-xl leading-6">
        {done ? (
          <p role="status" className="font-bold">
            已換成新錢包，之後發行都用它簽名。
          </p>
        ) : (
          <>
            <p>
              可以換成別的錢包，例如
              Tangem。新舊錢包各確認一次，新錢包接手之前，權限都還在原本的錢包。
            </p>
            {nominated ? (
              <p className="mt-3">
                已指定由 <strong title={pendingOwner!}>{shortAddress(pendingOwner!)}</strong>{" "}
                接手，還差新錢包確認。
              </p>
            ) : (
              next.account && (
                <p className="mt-3">
                  新錢包：<strong className="break-all">{next.account}</strong>
                </p>
              )
            )}
            {next.account && balance === 0n && (
              <p className="mt-2 font-bold text-pink-800">
                這個錢包在 Base 上沒有 ETH，付不了手續費。請先轉一點 Base 上的 ETH 進去（0.001
                就很夠），再繼續。
              </p>
            )}
            {next.account && balance !== null && balance > 0n && (
              <p className="mt-2">Base 上有 {Number(formatEther(balance)).toFixed(5)} ETH。</p>
            )}
            <button
              type="button"
              className="btn-secondary mt-4"
              disabled={busy}
              onClick={() =>
                void (nominated ? accept() : next.account ? nominate() : connectNext())
              }
            >
              {nominated
                ? "用新錢包確認接手"
                : next.account
                  ? "用目前的錢包交出權限"
                  : "連接新錢包"}
            </button>
            <ConnectedWallet
              account={next.account}
              disabled={busy}
              onDisconnect={() => void next.disconnect()}
            />
          </>
        )}
        <PairingQr qr={next.qr} onCancel={() => void next.disconnect()} />
        <PairingQr qr={current.qr} onCancel={() => void current.disconnect()} />
        {message && !next.qr && !current.qr && (
          <p role="status" className="mt-4 rounded-2xl bg-mist p-4 font-bold">
            {message}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-4 break-words rounded-2xl bg-pink-50 p-4 text-pink-800">
            {error}
          </p>
        )}
      </div>
    </details>
  );
}
