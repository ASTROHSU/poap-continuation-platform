import { useState } from "react";

interface Totals {
  units: number;
  wallets: number;
  feeWei: string;
  averageWei: string | null;
}

/** The fields of the worker's GasReport (src/worker/gas-monitor.ts) this panel reads. */
export interface GasReport {
  at: string;
  relayer: string;
  balanceWei: string;
  balanceAt?: string;
  level: "healthy" | "low" | "critical";
  lowWei: string;
  estimatedMints: number | null;
  pendingJobs: number;
  failedJobs: number;
  missingReceipts: number;
  incompleteFees: number;
  indexerLagBlocks: number | null;
  periods: { days30: Totals; all: Totals };
  breakdown: Array<{ date: string; event: string; slug: string; units: number }>;
  twdPerEth: number | null;
}

export interface GasState {
  report: GasReport | null;
  csv: string;
  lastErrorAt: number | null;
  notificationsConfigured: boolean;
}

const HEADLINE = {
  healthy: { text: "餘額足夠，現在不用補", tone: "bg-mint", bar: "bg-poap" },
  low: { text: "餘額偏低，該補了", tone: "bg-gold text-white", bar: "bg-gold" },
  critical: { text: "快用完了，請馬上補", tone: "bg-red-700 text-white", bar: "bg-red-700" },
};

const eth = (wei: string) => Number(wei) / 1e18;

export function money(wei: string, twdPerEth: number | null) {
  const value = eth(wei);
  if (!twdPerEth) return `${value.toFixed(6)} ETH`;
  const twd = value * twdPerEth;
  return `NT$${twd.toFixed(twd >= 100 ? 0 : twd >= 1 ? 1 : 2)}`;
}

const time = (value: string) =>
  new Date(value).toLocaleString("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

/** One row per event, the most recently issued first. Dates that are not known yet sort last. */
export function byEvent(breakdown: GasReport["breakdown"]) {
  const events = new Map<string, { event: string; units: number; last: string }>();
  for (const row of breakdown) {
    const date = /^\d{4}-/.test(row.date) ? row.date : "";
    const seen = events.get(row.slug);
    if (!seen) events.set(row.slug, { event: row.event, units: row.units, last: date });
    else {
      seen.units += row.units;
      if (date > seen.last) seen.last = date;
    }
  }
  return [...events]
    .map(([slug, row]) => ({ slug, ...row }))
    .sort((a, b) => b.last.localeCompare(a.last));
}

export default function GasPanel({ state, onClose }: { state: GasState; onClose: () => void }) {
  const { report } = state;
  const [copied, setCopied] = useState(false);
  const [showAll, setShowAll] = useState(false);

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(report!.relayer);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard can be blocked; the address stays selectable for manual copy.
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([state.csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "gas-usage.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const frame = (children: React.ReactNode) => (
    <section
      className="soft-card mb-8 rounded-[2rem] p-6 sm:p-9"
      aria-label="Gas 手續費"
      aria-live="polite"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-2xl font-black">Gas 手續費</h2>
          <p className="mt-1 text-sm text-ink/65">
            每發出一份憑證，平台都會代付一筆 Base 網路的手續費。
          </p>
        </div>
        <button className="shrink-0 font-bold underline" onClick={onClose}>
          收起
        </button>
      </div>
      {children}
    </section>
  );

  if (!report) return frame(<p className="mt-6">第一份報表還在建立，請幾分鐘後再打開。</p>);

  const { twdPerEth, periods } = report;
  const status = HEADLINE[report.level];
  // The worker warns at the fixed floor or at 100 more issues, whichever is higher.
  const perMint = report.estimatedMints ? eth(report.balanceWei) / report.estimatedMints : 0;
  const low = Math.max(eth(report.lowWei), perMint * 100);
  const scale = Math.max(eth(report.balanceWei), low) * 1.1;
  const percent = (value: number) => `${Math.min(100, (value / scale) * 100)}%`;
  const events = byEvent(report.breakdown);
  const shown = showAll ? events : events.slice(0, 5);

  return frame(
    <>
      {state.lastErrorAt && (
        <p className="mt-5 rounded-2xl bg-blush p-4 font-bold">
          最近一次更新沒有成功，以下是 {time(report.at)} 的資料。
        </p>
      )}

      <div className="mt-7">
        <span className={`inline-block rounded-full px-4 py-1.5 font-black ${status.tone}`}>
          {status.text}
        </span>
        <p className="mt-4 text-3xl font-black leading-tight sm:text-4xl">
          {report.estimatedMints === null
            ? `還有 ${money(report.balanceWei, twdPerEth)}`
            : `大約還能發 ${report.estimatedMints.toLocaleString()} 份`}
        </p>
        <div className="relative mt-6 h-4 rounded-full bg-mist" aria-hidden="true">
          <div
            className={`h-full rounded-full ${status.bar}`}
            style={{ width: percent(eth(report.balanceWei)) }}
          />
          <div className="absolute -inset-y-1.5 w-0.5 bg-ink" style={{ left: percent(low) }} />
        </div>
        <p className="mt-4 leading-7">
          錢包裡有 <strong>{money(report.balanceWei, twdPerEth)}</strong>，低於{" "}
          {money(String(low * 1e18), twdPerEth)}（黑線）就該補。
          {!state.notificationsConfigured && "目前不會自動通知，要自己回來看。"}
        </p>
        <p className="mt-1 text-sm text-ink/65">
          餘額查詢時間：{time(report.balanceAt ?? report.at)}
          。剛補款的話，到帳後重按一次「Gas 手續費」就會更新。
        </p>
      </div>

      {(report.pendingJobs > 0 || report.failedJobs > 0) && (
        <p className="mt-5 leading-7">
          {report.pendingJobs > 0 && `有 ${report.pendingJobs} 份正在發送。`}
          {report.failedJobs > 0 && `到目前為止，有 ${report.failedJobs} 次發送失敗。`}
        </p>
      )}

      <h3 className="mt-9 text-lg font-black">花了多少</h3>
      <table className="mt-3 w-full text-left">
        <thead className="text-sm text-ink/65">
          <tr>
            <th className="py-2 font-medium">期間</th>
            <th className="py-2 text-right font-medium">發出</th>
            <th className="py-2 text-right font-medium">領取錢包</th>
            <th className="py-2 text-right font-medium">手續費</th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {(
            [
              ["近 30 天", periods.days30],
              ["全部", periods.all],
            ] as const
          ).map(([label, total]) => (
            <tr key={label} className="border-t border-ink/10">
              <th className="py-3 font-bold">{label}</th>
              <td className="py-3 text-right">{total.units.toLocaleString()} 份</td>
              <td className="py-3 text-right">{total.wallets.toLocaleString()} 個</td>
              <td className="py-3 text-right font-bold">{money(total.feeWei, twdPerEth)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {periods.all.averageWei && (
        <p className="mt-3 text-sm text-ink/65">
          平均發一份約 {money(periods.all.averageWei, twdPerEth)}
          {twdPerEth ? "，台幣按最新匯價估算。" : "。"}
        </p>
      )}

      {events.length > 0 && (
        <>
          <h3 className="mt-9 text-lg font-black">發給哪些活動</h3>
          <ul className="mt-3">
            {shown.map((row) => (
              <li
                key={row.slug}
                className="flex items-baseline justify-between gap-4 border-t border-ink/10 py-3"
              >
                <span className="min-w-0">
                  <span className="font-bold">{row.event}</span>
                  {row.last && (
                    <span className="block text-sm text-ink/65">
                      最近一次 {row.last.replaceAll("-", "/")}
                    </span>
                  )}
                </span>
                <span className="shrink-0 tabular-nums">{row.units.toLocaleString()} 份</span>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
            {events.length > 5 && (
              <button
                className="font-bold text-leaf underline"
                onClick={() => setShowAll(!showAll)}
              >
                {showAll ? "只看最近 5 個" : `看全部 ${events.length} 個活動`}
              </button>
            )}
            {state.csv && (
              <button className="font-bold text-leaf underline" onClick={download}>
                下載每日明細（CSV）
              </button>
            )}
          </div>
        </>
      )}

      <div className="mt-9 rounded-2xl bg-mist p-5">
        <h3 className="text-lg font-black">要補的時候</h3>
        <p className="mt-1 leading-7">用 Base 網路，把 ETH 轉到這個地址。其他網路會收不到。</p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <code className="min-w-0 break-all rounded-xl bg-white px-3 py-2 text-sm">
            {report.relayer}
          </code>
          <button className="btn-secondary" onClick={() => void copyAddress()}>
            {copied ? "已複製" : "複製地址"}
          </button>
        </div>
      </div>

      <details className="mt-6 text-sm text-ink/65">
        <summary className="cursor-pointer font-bold">技術資訊</summary>
        <ul className="mt-3 space-y-1 leading-6">
          <li>發行與手續費統計時間：{time(report.at)}（約每 15 分鐘更新）</li>
          <li>餘額：{eth(report.balanceWei).toFixed(8)} ETH</li>
          <li>
            鏈上同步進度：
            {report.indexerLagBlocks === null
              ? "未知"
              : report.indexerLagBlocks === 0
                ? "已是最新"
                : `落後 ${report.indexerLagBlocks.toLocaleString()} 個區塊，新發出的可能還沒算進來`}
          </li>
          <li>還沒查到手續費的交易：{report.missingReceipts + report.incompleteFees} 筆</li>
          <li>手續費只算這個錢包付的發行交易，不含其他轉帳。</li>
          <li>
            <a
              className="font-bold underline"
              href={`https://basescan.org/address/${report.relayer}`}
              target="_blank"
              rel="noreferrer"
            >
              在 BaseScan 查看這個錢包
            </a>
          </li>
        </ul>
      </details>
    </>,
  );
}
