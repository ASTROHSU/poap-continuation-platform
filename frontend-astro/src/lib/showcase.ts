export interface ShowcaseEvent {
  title: string;
  imageUrl: string;
  startsAt: string;
  issuer: string;
}

const workerOrigin =
  import.meta.env.WORKER_ORIGIN || "https://association-poap-pilot.mingnhsu.workers.dev";

export async function getShowcase(): Promise<{
  next: ShowcaseEvent | null;
  recent: ShowcaseEvent[];
}> {
  try {
    const response = await fetch(new URL("/api/live/events", workerOrigin), {
      signal: AbortSignal.timeout(4_000),
    });
    if (response.ok) return await response.json();
    console.error("Homepage events unavailable:", response.status);
  } catch (error) {
    console.error("Homepage events unavailable:", error);
  }
  return { next: null, recent: [] };
}

export const thumbnail = (imageUrl: string) =>
  import.meta.env.PROD && imageUrl.startsWith("/media/live/events/")
    ? `/_vercel/image?url=${encodeURIComponent(imageUrl)}&w=640&q=75`
    : imageUrl;

export const taipeiDate = (value: string) =>
  new Intl.DateTimeFormat("zh-TW", { dateStyle: "long", timeZone: "Asia/Taipei" }).format(
    new Date(value),
  );
