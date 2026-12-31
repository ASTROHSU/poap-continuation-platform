export interface GridEvent {
  slug: string;
  title: string;
  imageUrl: string;
  startsAt: string;
  claimOpensAt: string;
  claimClosesAt: string;
  status: "draft" | "published" | "closed";
}

const day = (value: string, year = false) =>
  new Date(value).toLocaleDateString("zh-TW", {
    timeZone: "Asia/Taipei",
    ...(year ? { year: "numeric" } : {}),
    month: "numeric",
    day: "numeric",
  });

export function eventState(event: GridEvent, now = Date.now()) {
  if (event.status === "draft") return { label: "草稿，未發行", tone: "bg-gold text-white" };
  if (event.status === "closed") return { label: "已關閉", tone: "bg-ink/10 text-ink/65" };
  if (now < Date.parse(event.claimOpensAt))
    return { label: `${day(event.claimOpensAt)} 開放領取`, tone: "bg-sky" };
  if (now < Date.parse(event.claimClosesAt)) return { label: "領取中", tone: "bg-mint" };
  return { label: "領取已結束", tone: "bg-ink/10 text-ink/65" };
}

/** Every event as a card, newest first. Drafts that can be issued carry a checkbox. */
export default function EventGrid<T extends GridEvent>({
  events,
  issuable,
  excluded,
  disabled,
  onToggle,
}: {
  events: T[];
  issuable: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (slug: string) => void;
}) {
  const sorted = [...events].sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt));
  return (
    <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3 sm:gap-6 lg:grid-cols-4">
      {sorted.map((event) => {
        const state = eventState(event);
        return (
          <li key={event.slug} className="relative">
            <a
              href={`#event=${event.slug}`}
              className="soft-card flex h-full flex-col rounded-3xl p-4 outline-poap hover:border-poap focus-visible:outline-3"
            >
              <img
                src={event.imageUrl}
                alt=""
                loading="lazy"
                className="aspect-square w-full rounded-2xl bg-white object-contain"
              />
              <span className="mt-4 text-sm text-ink/65">{day(event.startsAt, true)}</span>
              <span className="mt-1 font-black leading-6">{event.title}</span>
              <span className="mt-auto pt-3">
                <span
                  className={`inline-block rounded-full px-3 py-1 text-xs font-bold ${state.tone}`}
                >
                  {state.label}
                </span>
              </span>
            </a>
            {issuable.has(event.slug) && (
              <label className="absolute left-2 top-2 grid size-11 cursor-pointer place-items-center rounded-2xl bg-white shadow-sm">
                <input
                  type="checkbox"
                  className="size-5 accent-poap"
                  aria-label={`一起發行：${event.title}`}
                  checked={!excluded.has(event.slug)}
                  disabled={disabled}
                  onChange={() => onToggle(event.slug)}
                />
              </label>
            )}
          </li>
        );
      })}
    </ul>
  );
}
