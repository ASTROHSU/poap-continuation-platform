import { useEffect, useMemo, useRef, useState } from "react";
import {
  loginWithMagicEmail,
  logoutMagicEmailSession,
  resumeMagicEmailSession,
} from "../lib/magic-wallet";
import { addPasskey, loginWithPasskey } from "../lib/admin-passkey";
import { getAppConfig } from "../lib/live-api";
import { issuedOnChain, issuerPublicClient, loadJournal, ownership } from "../lib/issuer-wallet";
import ChangeSigner from "./ChangeSigner";
import ClaimShare from "./ClaimShare";
import EventGrid, { eventState } from "./EventGrid";
import IssuePanel from "./IssuePanel";
import PasskeyPanel from "./PasskeyPanel";
import { DEFAULT_MAX_SUPPLY, issuancePlan } from "../lib/issuer-issuance";

type Status = "draft" | "published" | "closed";

interface ManagedEvent {
  eventId: string;
  slug: string;
  title: string;
  issuer: string;
  description: string;
  imageUrl: string;
  eventUrl: string | null;
  startsAt: string;
  claimOpensAt: string;
  claimClosesAt: string;
  chainId: number;
  contractAddress: string | null;
  tokenId: string | null;
  maxSupply: number;
  claimMode: "unique" | "shared";
  status: Status;
  updatedAt: string;
  eventType: string;
  location: string;
  collaborators: string[];
}

interface ArtworkInput {
  name: string;
  type: string;
  dataUrl: string;
}

interface SavedResult {
  title: string;
  revisionId: string;
}

// A passkey session lives in an HttpOnly cookie, so only the Magic fallback carries a token.
interface AdminSession {
  email: string;
  didToken?: string;
}

const blankMessage = { text: "", error: false };

export default function IssuerAdmin({ createMode = false }: { createMode?: boolean }) {
  const selectionEpoch = useRef(0);
  const createLock = useRef(false);
  const requestId = useRef("");
  const [createdSlug, setCreatedSlug] = useState("");
  const [draft, setDraft] = useState({
    slug: "",
    title: "",
    issuer: "",
    description: "",
    eventUrl: "",
    startsAt: "",
    claimOpensAt: "",
    claimClosesAt: "",
    maxSupply: String(DEFAULT_MAX_SUPPLY),
    claimMode: "shared",
  });
  const [publishableKey, setPublishableKey] = useState("");
  const [emailTemplateName, setEmailTemplateName] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [ready, setReady] = useState(false);
  const [emailLogin, setEmailLogin] = useState(false);
  const [passkeyOnly, setPasskeyOnly] = useState(true);
  const [recovery, setRecovery] = useState("");
  const [session, setSession] = useState<AdminSession | null>(null);
  const [events, setEvents] = useState<ManagedEvent[]>([]);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [onChain, setOnChain] = useState<ReadonlySet<string>>(new Set());
  const [issuing, setIssuing] = useState(false);
  const [signer, setSigner] = useState<{ owner: string; pending: string | null }>({
    owner: "",
    pending: null,
  });
  const [claimUrl, setClaimUrl] = useState("");
  const [event, setEvent] = useState<ManagedEvent | null>(null);
  const [artwork, setArtwork] = useState<ArtworkInput | null>(null);
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(blankMessage);
  const [gasReport, setGasReport] = useState<{
    summary: string;
    csv: string;
    warning: string;
  } | null>(null);
  const [savedResult, setSavedResult] = useState<SavedResult | null>(null);

  const { issuable, pending } = useMemo(() => {
    const drafts = events.filter(isIssuable);
    const waiting = drafts.filter(
      (item) => onChain.has(item.slug) || loadJournal(localStorage, issuancePlan(item)!),
    );
    return { issuable: drafts.filter((item) => !waiting.includes(item)), pending: waiting };
    // `issuing` flips when wallet requests start and end, which is when journals change.
  }, [events, issuing, onChain]);
  const toIssue = useMemo(
    () => issuable.filter((item) => !excluded.has(item.slug)),
    [issuable, excluded],
  );

  // The open event lives in the URL, so the browser's back button returns to the list.
  useEffect(() => {
    if (!session || createMode) return;
    void loadSigner();
    const open = () =>
      void chooseEvent(new URLSearchParams(window.location.hash.slice(1)).get("event") ?? "");
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, [session?.email]);

  async function loadSigner() {
    try {
      const client = issuerPublicClient();
      const [current, issued] = await Promise.all([
        ownership(client),
        issuedOnChain(client, events.filter(isIssuable)),
      ]);
      setSigner(current);
      setOnChain(issued);
    } catch {
      // Informational only; issuing reads the owner again and reports its own errors.
    }
  }

  useEffect(() => {
    void (async () => {
      try {
        const code = new URLSearchParams(window.location.hash.slice(1)).get("recovery");
        if (code) {
          setRecovery(code);
          window.history.replaceState(null, "", window.location.pathname);
        }
        const current = await requestJson<{ email: string | null; passkeyOnly: boolean }>(
          "/api/admin/issuer/session",
        );
        setPasskeyOnly(current.passkeyOnly);
        if (current.email) {
          await loadList({ email: current.email });
          setSession({ email: current.email });
          return;
        }
        if (current.passkeyOnly) return;
        const config = await getAppConfig();
        const key = config.embeddedWallet.publishableKey || "";
        setPublishableKey(key);
        setEmailTemplateName(config.embeddedWallet.emailTemplateName);
        if (!key) return;
        const restored = await resumeMagicEmailSession(key);
        if (!restored) return;
        await verifyAdmin(restored);
        setSession(restored);
        setEmail(restored.email);
        await loadList(restored);
      } catch (error) {
        setMessage({ text: readable(error), error: true });
      } finally {
        setReady(true);
      }
    })();
  }, []);

  async function signInWithPasskey() {
    await run(async () => {
      const next = await loginWithPasskey(requestJson);
      await loadList(next);
      setSession(next);
    });
  }

  async function recoverPasskey() {
    await run(async () => {
      const code = recovery;
      setRecovery("");
      await addPasskey(requestJson, "重設後的 Passkey", code);
      setMessage({ text: "新的 Passkey 已註冊，現在可以用它登入。", error: false });
    });
  }

  async function signIn() {
    await run(async () => {
      if (!publishableKey) throw new Error("Magic 管理者登入尚未啟用。");
      const next = await loginWithMagicEmail(publishableKey, email, emailTemplateName);
      await verifyAdmin(next);
      setSession(next);
      setEmail(next.email);
      await loadList(next);
    });
  }

  async function showGasReport() {
    if (!session) return;
    await run(async () => {
      const active = await freshSession(session);
      const data = await adminRequest<{
        notificationsConfigured: boolean;
        items: Array<{ summary: string | null; csv: string | null; lastErrorAt: number | null }>;
      }>("/api/admin/issuer/gas", active);
      const item = data.items[0];
      setGasReport({
        summary: item?.summary || "正在建立首次使用報表，請稍後重新整理。",
        csv: item?.csv || "",
        warning: item?.lastErrorAt
          ? "最近一次檢查未完成，下方是最後成功的報表。"
          : !data.notificationsConfigured
            ? "Telegram 收件設定尚未完成，目前不會發送提醒。"
            : "",
      });
    });
  }

  function downloadGasReport() {
    if (!gasReport?.csv) return;
    const url = URL.createObjectURL(new Blob([gasReport.csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "gas-usage.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function signOut() {
    await run(async () => {
      if (session?.didToken) await logoutMagicEmailSession(publishableKey);
      else await requestJson("/api/admin/issuer/session", { method: "DELETE" });
      setSession(null);
      setGasReport(null);
      setEvents([]);
      setEvent(null);
      setSavedResult(null);
      setMessage(blankMessage);
    });
  }

  async function chooseEvent(slug: string) {
    const epoch = ++selectionEpoch.current;
    setEvent(null);
    setClaimUrl("");
    setSavedResult(null);
    setArtwork(null);
    setPreview("");
    setMessage(blankMessage);
    if (!slug || !session) return;
    window.scrollTo({ top: 0 });
    try {
      const active = await freshSession(session);
      const response = await adminRequest<{ event: ManagedEvent }>(
        `/api/admin/issuer/events/${encodeURIComponent(slug)}`,
        active,
      );
      if (selectionEpoch.current !== epoch) return;
      setEvent(response.event);
      setPreview(response.event.imageUrl);
      if (response.event.status === "draft" || response.event.claimMode !== "shared") return;
      // Events issued outside this admin have no stored claim link; show the page without one.
      const issued = await synchronizeIssuance(slug).catch(() => null);
      if (issued && selectionEpoch.current === epoch) setClaimUrl(issued.claimUrl);
    } catch (error) {
      if (selectionEpoch.current === epoch) setMessage({ text: readable(error), error: true });
    }
  }

  async function synchronizeSupply(slug: string) {
    if (!session) throw new Error("請先登入管理後台。");
    const active = await freshSession(session);
    const result = await adminRequest<{ event: ManagedEvent; maxSupply: number; added: number }>(
      `/api/admin/issuer/events/${encodeURIComponent(slug)}/supply`,
      active,
      { method: "POST", body: "{}" },
    );
    setEvents((items) => items.map((item) => (item.slug === slug ? result.event : item)));
    setEvent((current) =>
      current?.slug === slug
        ? { ...current, maxSupply: result.event.maxSupply, updatedAt: result.event.updatedAt }
        : current,
    );
    setMessage({
      text: result.added
        ? `份數上限已更新為 ${result.maxSupply} 份，領取連結不變。`
        : `份數上限已是最新（${result.maxSupply} 份）。`,
      error: false,
    });
  }

  async function synchronizeIssuance(slug: string, transactionHash?: string) {
    if (!session) throw new Error("請先登入管理後台。");
    const active = await freshSession(session);
    const result = await adminRequest<{
      event: ManagedEvent;
      claimUrl: string;
      transactionHash: string;
    }>(`/api/admin/issuer/events/${encodeURIComponent(slug)}/issuance`, active, {
      method: "POST",
      body: JSON.stringify({ transactionHash }),
    });
    setEvents((items) => items.map((item) => (item.slug === slug ? result.event : item)));
    // Preserve edits if the user was typing while verification completed.
    setEvent((current) =>
      current?.slug === slug
        ? {
            ...current,
            status: result.event.status,
            tokenId: result.event.tokenId,
            contractAddress: result.event.contractAddress,
            updatedAt: result.event.updatedAt,
          }
        : current,
    );
    return {
      claimUrl: result.claimUrl,
      transactionHash: result.transactionHash,
      status: result.event.status,
    };
  }

  async function createDraft() {
    if (!session || createLock.current || createdSlug) return;
    createLock.current = true;
    if (!requestId.current) requestId.current = crypto.randomUUID();
    await run(async () => {
      if (!artwork) throw new Error("請上傳活動圖片。");
      const active = await freshSession(session);
      const response = await adminRequest<{ event: ManagedEvent }>(
        "/api/admin/issuer/events",
        active,
        {
          method: "POST",
          body: JSON.stringify({
            ...draft,
            requestId: requestId.current,
            artwork,
            maxSupply: Number(draft.maxSupply),
            startsAt: new Date(draft.startsAt).toISOString(),
            claimOpensAt: new Date(draft.claimOpensAt).toISOString(),
            claimClosesAt: new Date(draft.claimClosesAt).toISOString(),
          }),
        },
      );
      setCreatedSlug(response.event.slug);
      setMessage({ text: "草稿已儲存。尚未發行 NFT，也尚未開放領取。", error: false });
    });
    createLock.current = false;
  }

  async function save() {
    if (!event || !session) return;
    await run(async () => {
      const active = await freshSession(session);
      const response = await adminRequest<{ event: ManagedEvent; revisionId: string }>(
        `/api/admin/issuer/events/${encodeURIComponent(event.slug)}`,
        active,
        {
          method: "PUT",
          body: JSON.stringify({
            slug: event.slug,
            expectedUpdatedAt: event.updatedAt,
            title: event.title,
            issuer: event.issuer,
            description: event.description,
            eventUrl: event.eventUrl,
            startsAt: event.startsAt,
            claimOpensAt: event.claimOpensAt,
            claimClosesAt: event.claimClosesAt,
            eventType: event.eventType,
            location: event.location,
            collaborators: event.collaborators,
            artwork,
          }),
        },
      );
      setEvent(response.event);
      setPreview(response.event.imageUrl);
      setArtwork(null);
      await loadList(active);
      setSavedResult({ title: response.event.title, revisionId: response.revisionId });
      setMessage(blankMessage);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  function returnToList() {
    window.location.hash = "";
  }

  async function transition(status: "published" | "closed") {
    if (!event || !session) return;
    const action = status === "closed" ? "關閉活動並停止領取" : "重新開放領取";
    if (!window.confirm(`確定要${action}「${event.title}」嗎？`)) return;
    await run(async () => {
      const active = await freshSession(session);
      const response = await adminRequest<{ event: ManagedEvent; revisionId: string }>(
        `/api/admin/issuer/events/${encodeURIComponent(event.slug)}/status`,
        active,
        {
          method: "POST",
          body: JSON.stringify({ status, expectedUpdatedAt: event.updatedAt }),
        },
      );
      setEvent(response.event);
      await loadList(active);
      setMessage({ text: status === "closed" ? "活動已關閉。" : "活動已重新開放。", error: false });
    });
  }

  function patch<K extends keyof ManagedEvent>(key: K, value: ManagedEvent[K]) {
    setEvent((current) => (current ? { ...current, [key]: value } : current));
  }

  async function pickArtwork(file: File | undefined) {
    if (!file) {
      setArtwork(null);
      setPreview("");
      return;
    }
    setArtwork(null);
    setPreview("");
    if (file.size > 3 * 1024 * 1024) {
      setMessage({ text: "Artwork 不可超過 3 MiB。", error: true });
      return;
    }
    const dataUrl = await readDataUrl(file);
    setArtwork({ name: file.name, type: file.type, dataUrl });
    setPreview(dataUrl);
  }

  async function loadList(active: AdminSession) {
    const response = await adminRequest<{ items: ManagedEvent[] }>(
      "/api/admin/issuer/events",
      active,
    );
    setEvents(response.items);
  }

  async function freshSession(active: AdminSession) {
    if (!active.didToken) return active;
    const refreshed = await resumeMagicEmailSession(publishableKey);
    if (!refreshed || refreshed.email !== active.email) {
      throw new Error("管理者登入已逾時，請重新登入。");
    }
    setSession(refreshed);
    return refreshed;
  }

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage(blankMessage);
    try {
      await task();
    } catch (error) {
      setMessage({ text: readable(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  if (!session) {
    return (
      <section className="soft-card mx-auto max-w-xl rounded-[2rem] p-7 sm:p-10">
        <h1 className="font-display text-4xl font-black sm:text-5xl">活動管理者登入</h1>
        {recovery ? (
          <button
            className="btn-primary mt-8 w-full justify-center"
            disabled={busy || !ready}
            onClick={() => void recoverPasskey()}
          >
            註冊新的 Passkey
          </button>
        ) : (
          <button
            className="btn-primary mt-8 w-full justify-center"
            disabled={busy || !ready}
            onClick={() => void signInWithPasskey()}
          >
            {busy ? "正在驗證…" : "用 Passkey 登入"}
          </button>
        )}
        {ready && !passkeyOnly && !emailLogin && (
          <button
            className="mt-5 w-full text-sm font-bold text-ink/55 underline underline-offset-4"
            onClick={() => setEmailLogin(true)}
          >
            改用 Email 驗證碼
          </button>
        )}
        {emailLogin && (
          <>
            <label className="mt-8 block text-sm font-black" htmlFor="issuer-admin-email">
              Email
            </label>
            <input
              id="issuer-admin-email"
              className="mt-2 w-full rounded-2xl border-2 border-purple/20 bg-white px-4 py-4 outline-none focus:border-purple"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(input) => setEmail(input.target.value)}
              onKeyDown={(key) => key.key === "Enter" && void signIn()}
              placeholder="name@example.com"
            />
            <button
              className="btn-primary mt-5 w-full justify-center"
              disabled={busy || !email.trim()}
              onClick={() => void signIn()}
            >
              {busy ? "正在驗證…" : "寄送驗證碼"}
            </button>
          </>
        )}
        {message.text && (
          <p
            className={`mt-5 rounded-2xl p-4 text-sm font-bold ${message.error ? "bg-pink-50 text-pink-800" : "bg-mint/30"}`}
          >
            {message.text}
          </p>
        )}
      </section>
    );
  }

  if (createMode) {
    const patchDraft = (key: keyof typeof draft, value: string) =>
      setDraft((current) => ({ ...current, [key]: value }));
    return (
      <section className="mx-auto max-w-3xl">
        <a href="/" className="font-bold text-purple underline">
          ← 返回活動管理
        </a>
        <div className="soft-card mt-6 rounded-[2rem] p-6 md:p-10">
          <h1 className="text-3xl font-black">新增活動草稿</h1>
          <p className="mt-3 text-ink/60">
            先儲存活動資料與圖片。草稿不會發行 NFT、產生領取資格或自動開放領取。
          </p>
          {createdSlug ? (
            <div className="mt-6" role="status">
              <p className="font-bold">草稿已儲存：{draft.title}</p>
              <p className="mt-2">活動代號：{createdSlug}</p>
              <a className="btn-primary mt-5" href="/">
                返回管理並查看草稿
              </a>
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void createDraft();
              }}
            >
              <fieldset disabled={busy} className="disabled:opacity-60">
                <Field label="活動代號（英文小寫、數字與連字號；建立後不可修改）">
                  <input
                    required
                    minLength={3}
                    maxLength={80}
                    pattern="[a-z0-9][a-z0-9-]{1,78}[a-z0-9]"
                    value={draft.slug}
                    onChange={(e) => patchDraft("slug", e.target.value)}
                  />
                </Field>
                <Field label="活動名稱">
                  <input
                    required
                    maxLength={160}
                    value={draft.title}
                    onChange={(e) => patchDraft("title", e.target.value)}
                  />
                </Field>
                <Field label="發行單位">
                  <input
                    required
                    maxLength={160}
                    value={draft.issuer}
                    onChange={(e) => patchDraft("issuer", e.target.value)}
                  />
                </Field>
                <Field label="活動說明">
                  <textarea
                    required
                    maxLength={1000}
                    rows={4}
                    value={draft.description}
                    onChange={(e) => patchDraft("description", e.target.value)}
                  />
                </Field>
                <Field label="活動網址（選填，HTTPS）">
                  <input
                    type="url"
                    value={draft.eventUrl}
                    onChange={(e) => patchDraft("eventUrl", e.target.value)}
                  />
                </Field>
                <p className="mt-5 text-sm text-ink/60">
                  以下時間使用此裝置的時區：{Intl.DateTimeFormat().resolvedOptions().timeZone}
                </p>
                <Field label="活動開始時間">
                  <input
                    required
                    type="datetime-local"
                    value={draft.startsAt}
                    onChange={(e) => patchDraft("startsAt", e.target.value)}
                  />
                </Field>
                <Field label="預定開放領取時間">
                  <input
                    required
                    type="datetime-local"
                    value={draft.claimOpensAt}
                    onChange={(e) => patchDraft("claimOpensAt", e.target.value)}
                  />
                </Field>
                <Field label="預定結束領取時間">
                  <input
                    required
                    type="datetime-local"
                    value={draft.claimClosesAt}
                    onChange={(e) => patchDraft("claimClosesAt", e.target.value)}
                  />
                </Field>
                <Field label="預定發行上限">
                  <input
                    required
                    type="number"
                    min={1}
                    max={1000000}
                    step={1}
                    value={draft.maxSupply}
                    onChange={(e) => patchDraft("maxSupply", e.target.value)}
                  />
                </Field>
                <Field label="預定領取模式">
                  <select
                    className="rounded-2xl border-2 border-purple/20 p-3"
                    value={draft.claimMode}
                    onChange={(e) => patchDraft("claimMode", e.target.value)}
                  >
                    <option value="shared">共用 QR</option>
                    <option value="unique">每人獨立連結</option>
                  </select>
                </Field>
                <Field label="活動圖片（PNG、JPEG、WebP、GIF，最大 3 MiB）">
                  <input
                    required
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    onChange={(e) => {
                      void pickArtwork(e.target.files?.[0]);
                    }}
                  />
                </Field>
                {preview && (
                  <img
                    className="mt-5 h-48 w-48 rounded-2xl object-contain"
                    src={preview}
                    alt="活動圖片預覽"
                  />
                )}
                <button className="btn-primary mt-8" type="submit" disabled={busy}>
                  {busy ? "儲存中…" : "儲存草稿"}
                </button>
              </fieldset>
            </form>
          )}
          {message.text && (
            <p className="mt-5 font-bold" role={message.error ? "alert" : "status"}>
              {message.text}
            </p>
          )}
        </div>
      </section>
    );
  }

  const detail = Boolean(event) || Boolean(savedResult);
  return (
    <div>
      {/* Hidden rather than removed, so an open wallet connection survives looking at an event. */}
      <div className={detail ? "hidden" : ""}>
        <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <h1 className="text-4xl font-black">活動</h1>
          <div className="flex flex-wrap gap-3">
            <button className="btn-secondary" disabled={busy} onClick={() => void showGasReport()}>
              Gas 報表
            </button>
            <a className="btn-primary" href="/issuer/">
              新增活動
            </a>
          </div>
        </div>
        {gasReport && (
          <div className="soft-card mb-8 rounded-[2rem] p-6" aria-live="polite">
            <div className="flex items-start justify-between gap-4">
              <h2 className="text-xl font-black">Gas 餘額與使用報表</h2>
              <button className="text-sm font-bold underline" onClick={() => setGasReport(null)}>
                收起
              </button>
            </div>
            {gasReport.warning && <p className="mt-3 font-bold text-leaf">{gasReport.warning}</p>}
            <p className="mt-4 whitespace-pre-wrap break-words text-sm leading-7">
              {gasReport.summary}
            </p>
            {gasReport.csv && (
              <button className="btn-secondary mt-4" onClick={downloadGasReport}>
                下載活動與日期明細 CSV
              </button>
            )}
          </div>
        )}
        <IssuePanel
          events={toIssue}
          pending={pending}
          owner={signer.owner}
          onSynchronize={synchronizeIssuance}
          onBusy={setIssuing}
        />
        <EventGrid
          events={events}
          issuable={new Set(issuable.map((item) => item.slug))}
          excluded={excluded}
          disabled={issuing}
          onToggle={(slug) =>
            setExcluded((current) => {
              const next = new Set(current);
              if (!next.delete(slug)) next.add(slug);
              return next;
            })
          }
        />
        <div className="mt-12 space-y-5 border-t border-ink/10 pt-6">
          <ChangeSigner owner={signer.owner} pendingOwner={signer.pending} onChanged={loadSigner} />
          <PasskeyPanel
            request={async (path, init) => adminRequest(path, await freshSession(session), init)}
          />
          <p className="text-sm text-ink/65">
            {session.email}
            <button className="ml-3 font-bold underline" onClick={() => void signOut()}>
              登出
            </button>
          </p>
        </div>
      </div>

      <section>
        {detail && (
          <a href="#" className="mb-6 inline-block font-bold text-leaf underline">
            ← 所有活動
          </a>
        )}
        {savedResult ? (
          <div
            className="soft-card rounded-[2rem] px-7 py-12 text-center sm:px-14 sm:py-16"
            role="status"
            aria-live="polite"
          >
            <div className="mx-auto grid size-20 place-items-center rounded-full border-4 border-purple bg-mint text-4xl font-black text-purple shadow-[8px_8px_0_rgba(124,114,226,.18)]">
              ✓
            </div>
            <span className="eyebrow mt-8 inline-block">修改完成</span>
            <h1 className="mt-5 font-display text-4xl font-black sm:text-5xl">正式資料已更新</h1>
            <p className="mx-auto mt-4 max-w-xl text-lg leading-8 text-ink/58">
              「{savedResult.title}」已成功儲存，公開活動資料與 metadata 均已更新。
            </p>
            <p className="mt-3 text-xs font-bold tracking-wide text-ink/35">
              版本 {savedResult.revisionId}
            </p>
            <button
              className="btn-primary mx-auto mt-9 w-full max-w-sm justify-center"
              disabled={busy}
              onClick={returnToList}
            >
              完成
            </button>
          </div>
        ) : (
          event && (
            <div className="space-y-6">
              <div className="soft-card rounded-[2rem] p-6 sm:p-9">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <h1 className="text-3xl font-black sm:text-4xl">{event.title}</h1>
                    <p className="mt-2 text-sm text-ink/45">
                      {event.slug} · Token #{event.tokenId || "尚未建立"}
                    </p>
                  </div>
                  <span
                    className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-black ${eventState(event).tone}`}
                  >
                    {eventState(event).label}
                  </span>
                </div>
                {claimUrl && <ClaimShare slug={event.slug} claimUrl={claimUrl} />}
                {event.status === "draft" && (
                  <p className="mt-4 text-ink/65">
                    {isIssuable(event)
                      ? "回到「所有活動」，就能和其他草稿一起簽名發行。"
                      : "這個活動還沒有分配 Token 編號，暫時不能發行。"}
                  </p>
                )}
              </div>

              <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
                <form
                  className="soft-card rounded-[2rem] p-6 sm:p-9"
                  onSubmit={(submit) => {
                    submit.preventDefault();
                    void save();
                  }}
                >
                  <Field label="活動名稱">
                    <input value={event.title} onChange={(i) => patch("title", i.target.value)} />
                  </Field>
                  <Field label="發行單位">
                    <input value={event.issuer} onChange={(i) => patch("issuer", i.target.value)} />
                  </Field>
                  <Field label="紀念說明">
                    <textarea
                      rows={5}
                      value={event.description}
                      onChange={(i) => patch("description", i.target.value)}
                    />
                  </Field>
                  <div className="grid gap-5 sm:grid-cols-2">
                    <Field label="活動開始">
                      <input
                        type="datetime-local"
                        value={dateTimeLocal(event.startsAt)}
                        onChange={(i) => patch("startsAt", new Date(i.target.value).toISOString())}
                      />
                    </Field>
                    <Field label="開放領取">
                      <input
                        type="datetime-local"
                        value={dateTimeLocal(event.claimOpensAt)}
                        onChange={(i) =>
                          patch("claimOpensAt", new Date(i.target.value).toISOString())
                        }
                      />
                    </Field>
                  </div>
                  <Field label="結束領取">
                    <input
                      type="datetime-local"
                      value={dateTimeLocal(event.claimClosesAt)}
                      onChange={(i) =>
                        patch("claimClosesAt", new Date(i.target.value).toISOString())
                      }
                    />
                  </Field>
                  <div className="grid gap-5 sm:grid-cols-2">
                    <Field label="活動形式">
                      <input
                        value={event.eventType}
                        onChange={(i) => patch("eventType", i.target.value)}
                      />
                    </Field>
                    <Field label="地點">
                      <input
                        value={event.location}
                        onChange={(i) => patch("location", i.target.value)}
                      />
                    </Field>
                  </div>
                  <Field label="合作單位">
                    <input
                      value={event.collaborators.join("、")}
                      onChange={(i) =>
                        patch(
                          "collaborators",
                          i.target.value
                            .split(/[、,，]/)
                            .map((part) => part.trim())
                            .filter(Boolean),
                        )
                      }
                    />
                  </Field>
                  <Field label="活動網址">
                    <input
                      type="url"
                      value={event.eventUrl || ""}
                      onChange={(i) => patch("eventUrl", i.target.value || null)}
                      placeholder="https://"
                    />
                  </Field>
                  <Field label="更換 Artwork">
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      onChange={(i) => void pickArtwork(i.target.files?.[0])}
                    />
                    <small>不更換可留白；支援 PNG、JPEG、WebP、GIF，最大 3 MiB。</small>
                  </Field>
                  <button
                    className="btn-primary mt-8 w-full justify-center"
                    disabled={busy}
                    type="submit"
                  >
                    {busy ? "正在儲存…" : "儲存修改並更新正式資料"}
                  </button>
                </form>

                <aside className="space-y-6">
                  <div className="soft-card rounded-[2rem] p-6 text-center">
                    <img
                      className="mx-auto aspect-square w-full rounded-full border-4 border-purple/20 object-cover"
                      src={preview || event.imageUrl}
                      alt="Artwork 預覽"
                    />
                    <h2 className="mt-5 font-display text-2xl font-black">{event.title}</h2>
                    <p className="mt-2 text-sm text-ink/50">{event.issuer}</p>
                  </div>
                  <div className="soft-card rounded-[2rem] p-6">
                    <p className="text-sm font-black">不可變的鏈上欄位</p>
                    <dl className="mt-4 min-w-0 space-y-3 text-sm text-ink/58">
                      <div>
                        <dt className="font-bold text-ink">網路</dt>
                        <dd>Base · {event.chainId}</dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="font-bold text-ink">合約</dt>
                        <dd
                          className="truncate whitespace-nowrap font-mono text-xs"
                          title={event.contractAddress || "尚未建立"}
                        >
                          {event.contractAddress || "尚未建立"}
                        </dd>
                      </div>
                      <div>
                        <dt className="font-bold text-ink">Token</dt>
                        <dd>
                          #{event.tokenId || "—"} · {event.maxSupply} 份
                        </dd>
                      </div>
                    </dl>
                    <ReleaseStages event={event} />
                    {claimUrl && (
                      <button
                        className="mt-6 text-sm font-bold underline disabled:opacity-50"
                        disabled={busy}
                        onClick={() => void run(() => synchronizeSupply(event.slug))}
                      >
                        同步鏈上份數上限
                      </button>
                    )}
                    {event.status === "published" && (
                      <button
                        className="mt-6 w-full rounded-2xl border-2 border-pink-400 bg-pink-50 px-4 py-3 font-black text-pink-800"
                        disabled={busy}
                        onClick={() => void transition("closed")}
                      >
                        關閉並停止領取
                      </button>
                    )}
                    {event.status === "closed" && isOnChain(event) && (
                      <button
                        className="mt-6 w-full rounded-2xl border-2 border-leaf bg-mint px-4 py-3 font-black"
                        disabled={busy}
                        onClick={() => void transition("published")}
                      >
                        重新開放領取
                      </button>
                    )}
                  </div>
                </aside>
              </div>
            </div>
          )
        )}
        {message.text && (
          <p
            className={`mt-6 rounded-2xl p-4 text-sm font-bold ${message.error ? "bg-pink-50 text-pink-800" : "bg-mint/30"}`}
          >
            {message.text}
          </p>
        )}
      </section>
    </div>
  );
}

function isIssuable(event: ManagedEvent): boolean {
  if (event.status !== "draft" || event.claimMode !== "shared") return false;
  try {
    return issuancePlan(event) !== null;
  } catch {
    return false;
  }
}

function isOnChain(event: Pick<ManagedEvent, "contractAddress" | "tokenId">): boolean {
  return Boolean(event.contractAddress) && event.tokenId !== null && event.tokenId !== "";
}

/**
 * Release runs in fixed stages; each one unlocks only after the previous one is done:
 * 1. draft saved → 2. owner wallet issues on chain → 3. issuance sync creates claim
 * entitlements and opens claiming. Claim controls appear only at stage 3.
 */
function ReleaseStages({ event }: { event: ManagedEvent }) {
  const onChain = isOnChain(event);
  const live = event.status === "published" && onChain;
  const stages = [
    { label: "建立草稿", detail: "活動資料與圖片已儲存", done: true },
    {
      label: "本人錢包鏈上發行",
      detail: onChain
        ? `Token #${event.tokenId} 已建立`
        : isIssuable(event)
          ? "在「所有活動」頁簽名"
          : "此活動尚未指派發行 Token，需先由維護者設定",
      done: onChain,
    },
    {
      label: "同步領取資格並開放領取",
      detail: live
        ? "領取連結已產生"
        : event.status === "closed"
          ? "已關閉，停止領取"
          : "鏈上發行確認後自動同步",
      done: live || (onChain && event.status === "closed"),
    },
  ];
  const current = stages.findIndex((stage) => !stage.done);
  return (
    <div className="mt-6 border-t border-purple/15 pt-5">
      <p className="text-sm font-black">發行進度</p>
      <ol className="mt-3 space-y-3 text-sm">
        {stages.map((stage, index) => {
          const locked = current !== -1 && index > current;
          return (
            <li
              key={stage.label}
              className={`flex gap-3 ${locked ? "text-ink/35" : "text-ink"}`}
              aria-current={index === current ? "step" : undefined}
            >
              <span
                className={`grid size-6 shrink-0 place-items-center rounded-full border-2 text-xs font-black ${
                  stage.done
                    ? "border-leaf bg-mint"
                    : index === current
                      ? "border-purple text-purple"
                      : "border-ink/20"
                }`}
              >
                {stage.done ? "✓" : locked ? "🔒" : index + 1}
              </span>
              <span>
                <span className="block font-bold">{stage.label}</span>
                <span className="block text-xs text-ink/50">{stage.detail}</span>
              </span>
            </li>
          );
        })}
      </ol>
      {!onChain && (
        <p className="mt-4 rounded-2xl bg-purple/5 p-3 text-xs leading-6 text-ink/60">
          尚未部署合約與 Token，目前無法領取，也不能開放或關閉領取。
        </p>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="mt-5 grid gap-2 text-sm font-black [&_input]:min-h-12 [&_input]:rounded-2xl [&_input]:border-2 [&_input]:border-purple/20 [&_input]:bg-white [&_input]:px-4 [&_input]:py-3 [&_textarea]:rounded-2xl [&_textarea]:border-2 [&_textarea]:border-purple/20 [&_textarea]:bg-white [&_textarea]:px-4 [&_textarea]:py-3 [&_small]:font-normal [&_small]:text-ink/45">
      <span>{label}</span>
      {children}
    </label>
  );
}

async function verifyAdmin(session: AdminSession) {
  await requestJson("/api/admin/issuer/session", {
    method: "POST",
    body: JSON.stringify({ didToken: session.didToken, email: session.email }),
  });
}

async function adminRequest<T>(
  path: string,
  session: AdminSession,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (session.didToken) {
    headers.set("Authorization", `Bearer ${session.didToken}`);
    headers.set("X-Issuer-Email", session.email);
  }
  return requestJson<T>(path, { ...init, headers });
}

async function requestJson<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body) headers.set("Content-Type", "application/json");
  const response = await fetch(path, {
    ...init,
    headers,
    credentials: "same-origin",
    cache: "no-store",
  });
  const body = (await response.json().catch(() => null)) as { error?: unknown } | T | null;
  if (!response.ok) {
    const error = body as { error?: unknown } | null;
    throw new Error(
      typeof error?.error === "string" ? error.error : `請求失敗（${response.status}）`,
    );
  }
  return body as T;
}

function dateTimeLocal(value: string): string {
  const date = new Date(value);
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("無法讀取 Artwork。"));
    reader.readAsDataURL(file);
  });
}

function readable(error: unknown): string {
  return error instanceof Error ? error.message : "發生未預期的問題，請稍後再試。";
}
