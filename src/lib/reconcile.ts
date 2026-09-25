// The fields of a Resend List Events entry that reconciliation needs.
export interface ResendEventSummary {
  id: string;
  created_at: string;
}

export interface EventPage {
  data: ResendEventSummary[];
  has_more: boolean;
}

export interface ReconcileDeps {
  listEvents: (after?: string) => Promise<EventPage>;
  findExisting: (ids: string[]) => Promise<Set<string>>;
  replay: (id: string) => Promise<void>;
}

export interface ReconcileOptions {
  now?: Date;
  // Events this fresh may still be mid-retry, and List Events lags delivery by seconds.
  graceMs?: number;
  // How far back to look. Resend's retries span ~28h, so the default covers a weekend outage.
  lookbackMs?: number;
}

export async function reconcile(
  deps: ReconcileDeps,
  {
    now = new Date(),
    graceMs = 10 * 60_000,
    lookbackMs = 3 * 24 * 60 * 60_000,
  }: ReconcileOptions = {},
) {
  const newest = now.getTime() - graceMs;
  const oldest = now.getTime() - lookbackMs;
  let after: string | undefined;
  let checked = 0;
  const replayed: string[] = [];
  const failed: string[] = [];

  while (true) {
    const page = await deps.listEvents(after);
    const times = page.data.map((e) => Date.parse(e.created_at));
    const ids = page.data
      .filter((_, i) => times[i] <= newest && times[i] >= oldest)
      .map((e) => e.id);
    const existing = ids.length
      ? await deps.findExisting(ids)
      : new Set<string>();
    checked += ids.length;

    for (const id of ids) {
      if (existing.has(id)) {
        continue;
      }
      // One bad event must not block the older ones behind it; the next run retries it.
      try {
        await deps.replay(id);
        replayed.push(id);
      } catch (err) {
        console.error(`Replay of ${id} failed:`, err);
        failed.push(id);
      }
    }

    // List Events is newest first, so anything past the window means we're done.
    const reachedEnd = times.some((t) => t < oldest);
    if (!page.has_more || !page.data.length || reachedEnd) {
      return { checked, replayed, failed };
    }
    after = page.data.at(-1)?.id;
  }
}
