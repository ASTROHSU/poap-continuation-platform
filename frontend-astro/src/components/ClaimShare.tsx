import { useEffect, useState } from "react";

export default function ClaimShare({ slug, claimUrl }: { slug: string; claimUrl: string }) {
  const [qr, setQr] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    void import("qrcode")
      .then((qrcode) => qrcode.toDataURL(claimUrl, { width: 768, margin: 4 }))
      .then(
        (image) => active && setQr(image),
        () => {},
      );
    return () => {
      active = false;
    };
  }, [claimUrl]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(claimUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard can be blocked; the read-only field stays selectable for manual copy.
    }
  }

  return (
    <div className="mt-4 flex flex-col gap-5 sm:flex-row sm:items-center">
      {qr && (
        <img
          src={qr}
          width="144"
          height="144"
          alt="領取 QR Code"
          className="rounded-2xl bg-white"
        />
      )}
      <div className="min-w-0 flex-1">
        <input
          readOnly
          value={claimUrl}
          aria-label="領取連結"
          data-claim-url={slug}
          className="w-full rounded-xl border-2 border-poap/20 bg-white px-3 py-2 font-mono text-xs"
          onFocus={(event) => event.currentTarget.select()}
        />
        <div className="mt-3 flex flex-wrap gap-3">
          <button type="button" className="btn-secondary" onClick={() => void copy()}>
            {copied ? "已複製" : "複製領取連結"}
          </button>
          {qr && (
            <a className="btn-secondary" href={qr} download={`${slug}-claim-qr.png`}>
              下載 QR Code
            </a>
          )}
        </div>
        <p className="mt-3 text-sm text-ink/65">拿到連結的人都能領，請只給參加者。</p>
      </div>
    </div>
  );
}
