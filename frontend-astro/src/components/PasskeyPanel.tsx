import { useEffect, useState } from "react";
import { addPasskey, type PasskeyRequest, type PasskeySummary } from "../lib/admin-passkey";

const day = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" });

export default function PasskeyPanel({ request }: { request: PasskeyRequest }) {
  const [items, setItems] = useState<PasskeySummary[]>([]);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const load = async () =>
    setItems((await request<{ items: PasskeySummary[] }>("/api/admin/issuer/passkeys")).items);

  async function run(task: () => Promise<string>) {
    setBusy(true);
    setMessage("");
    try {
      setMessage(await task());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "發生問題，請稍後再試。");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void run(async () => {
      await load();
      return "";
    });
  }, []);

  return (
    <details className="mt-5 text-sm">
      <summary className="cursor-pointer font-black text-purple">
        Passkey 管理（{items.length} 把）
      </summary>
      <ul className="mt-3 grid gap-3">
        {items.map((item) => (
          <li key={item.id}>
            <p className="font-bold">{item.label}</p>
            <p className="text-ink/55">
              {day(item.createdAt)} 註冊
              {item.lastUsedAt ? `，${day(item.lastUsedAt)} 用過` : "，還沒用過"}
            </p>
            {items.length > 1 && (
              <button
                className="underline disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  if (!window.confirm(`確定要移除「${item.label}」嗎？`)) return;
                  void run(async () => {
                    await request(`/api/admin/issuer/passkeys/${encodeURIComponent(item.id)}`, {
                      method: "DELETE",
                    });
                    await load();
                    return "已移除。";
                  });
                }}
              >
                移除
              </button>
            )}
          </li>
        ))}
      </ul>
      <input
        aria-label="新 Passkey 的名稱"
        className="mt-4 w-full rounded-2xl border-2 border-purple/20 bg-white px-3 py-2"
        maxLength={40}
        placeholder="名稱，例如 YubiKey"
        value={label}
        onChange={(event) => setLabel(event.target.value)}
      />
      <button
        className="mt-2 w-full rounded-2xl border-2 border-purple/25 px-3 py-2 font-black text-purple disabled:opacity-50"
        disabled={busy || !label.trim()}
        onClick={() =>
          void run(async () => {
            await addPasskey(request, label);
            setLabel("");
            await load();
            return "已新增。";
          })
        }
      >
        新增 Passkey
      </button>
      {message && (
        <p className="mt-3 font-bold" role="status">
          {message}
        </p>
      )}
    </details>
  );
}
