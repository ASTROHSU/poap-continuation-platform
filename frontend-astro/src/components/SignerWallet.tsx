import { useEffect, useRef, useState } from "react";
import {
  discoverWallets,
  shortAddress,
  walletAccount,
  type WalletChoice,
} from "../lib/issuer-wallet";
import type { MobilePairing } from "../lib/issuer-mobile-wallet";
import { waitForConnection } from "../lib/issuer-connection-wait";

const projectId = import.meta.env.PUBLIC_WALLETCONNECT_PROJECT_ID || "";

/** One wallet connection: a phone wallet over WalletConnect, or one installed in this browser. */
export function useSignerWallet(role: string) {
  const [installed, setInstalled] = useState<WalletChoice[]>([]);
  const [wallet, setWallet] = useState<WalletChoice | null>(null);
  const [account, setAccount] = useState("");
  const [qr, setQr] = useState("");
  const pairing = useRef<MobilePairing | null>(null);
  const abort = useRef<AbortController | null>(null);
  // Bumped whenever the account, network or connection changes, to void work in progress.
  const epoch = useRef(0);

  useEffect(() => {
    const stop = discoverWallets(window, (choice) =>
      setInstalled((current) => [...current, choice]),
    );
    return () => {
      stop();
      epoch.current++;
      abort.current?.abort(new Error("已離開此頁。"));
    };
  }, []);

  useEffect(() => {
    if (!wallet) return;
    const reset = () => {
      epoch.current++;
      setWallet(null);
      setAccount("");
    };
    const events = ["accountsChanged", "chainChanged", "disconnect"];
    for (const event of events) wallet.provider.on?.(event, reset);
    return () => {
      for (const event of events) wallet.provider.removeListener?.(event, reset);
    };
  }, [wallet]);

  async function use(choice: WalletChoice) {
    const address = await walletAccount(choice.provider, true);
    setWallet(choice);
    setAccount(address);
    return { wallet: choice, account: address };
  }

  /** Shows a QR code and resolves once the phone wallet approves the connection. */
  async function connectMobile() {
    const controller = new AbortController();
    abort.current?.abort(new Error("已重新開始連線。"));
    abort.current = controller;
    const deadline = setTimeout(
      () => controller.abort(new Error("無法取得連線 QR Code，請稍後重試。")),
      15_000,
    );
    let connection: MobilePairing | undefined;
    try {
      const [{ createMobilePairing }, qrcode] = await waitForConnection(
        Promise.all([import("../lib/issuer-mobile-wallet"), import("qrcode")]),
        controller.signal,
      );
      const creating = createMobilePairing({
        projectId,
        origin: window.location.origin,
        role,
        // Pairing URIs contain connection keys: render locally; never log, upload or persist them.
        onUri: (uri) =>
          void qrcode.toDataURL(uri, { width: 320, margin: 2 }).then(
            (image) => {
              if (controller.signal.aborted) return;
              clearTimeout(deadline);
              setQr(image);
            },
            () => controller.abort(new Error("無法顯示連線 QR Code，請稍後重試。")),
          ),
      });
      // Initialization may finish after a timeout or cancel; never keep that old attempt.
      void creating.then(
        (late) => (controller.signal.aborted ? late.cancel() : undefined),
        () => {},
      );
      connection = await waitForConnection(creating, controller.signal);
      const choice = await waitForConnection(connection.connect(), controller.signal);
      pairing.current = connection;
      return await use(choice);
    } catch (error) {
      void connection?.cancel().catch(() => {});
      throw error;
    } finally {
      clearTimeout(deadline);
      if (abort.current === controller) setQr("");
    }
  }

  async function disconnect() {
    epoch.current++;
    abort.current?.abort(new Error("已取消連線。"));
    setWallet(null);
    setAccount("");
    setQr("");
    const current = pairing.current;
    pairing.current = null;
    await current?.disconnect().catch(() => {});
  }

  return { installed, wallet, account, qr, epoch, use, connectMobile, disconnect };
}

export function PairingQr({ qr, onCancel }: { qr: string; onCancel: () => void }) {
  if (!qr) return null;
  return (
    <div className="mt-5 flex flex-col items-center gap-3 rounded-2xl bg-white p-5 text-center">
      <img
        src={qr}
        width="280"
        height="280"
        alt="請用手機錢包掃描的連線 QR Code"
        className="max-w-full"
      />
      <p className="max-w-sm text-sm leading-6">
        用手機錢包掃描這個 QR Code。Tangem 按首頁右上角的掃描圖示；Rabby 到「設定 → 掃碼連接」。
      </p>
      <button type="button" className="text-sm font-bold underline" onClick={onCancel}>
        取消
      </button>
    </div>
  );
}

export function ConnectedWallet({
  account,
  disabled,
  onDisconnect,
}: {
  account: string;
  disabled: boolean;
  onDisconnect: () => void;
}) {
  if (!account) return null;
  return (
    <p className="mt-3 text-sm">
      已連接 <span title={account}>{shortAddress(account)}</span>
      <button
        type="button"
        className="ml-3 font-bold underline disabled:opacity-50"
        disabled={disabled}
        onClick={onDisconnect}
      >
        換一個錢包
      </button>
    </p>
  );
}

export function walletError(error: unknown) {
  if ((error as { code?: number })?.code === 4001) return "你在錢包按了取消，沒有送出任何東西。";
  // viem puts the readable reason first and appends request dumps; keep only the reason.
  const short = (error as { shortMessage?: string })?.shortMessage;
  if (short) return short;
  return error instanceof Error ? error.message : "操作沒有完成，請再試一次。";
}
