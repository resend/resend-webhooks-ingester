import { NextResponse } from 'next/server';
import { type EventPage, reconcile } from '@/lib/reconcile';

export interface ReconcileHandlers<TClient> {
  getClient: () => TClient | Promise<TClient>;
  findExisting: (client: TClient, svixIds: string[]) => Promise<Set<string>>;
  cleanup?: (client: TClient) => Promise<void>;
}

// Resend allows 10 requests per second per team; stay just under it.
const MIN_INTERVAL_MS = 110;
const REQUEST_TIMEOUT_MS = 10_000;

function createResendWebhookApi(
  baseUrl: string,
  apiKey: string,
  webhookId: string,
) {
  let lastCall = 0;

  async function call(method: string, path: string) {
    const wait = lastCall + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) {
      await new Promise((r) => setTimeout(r, wait));
    }
    lastCall = Date.now();

    const res = await fetch(`${baseUrl}/webhooks/${webhookId}${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Resend ${method} ${path || '/'} failed: ${res.status}`);
    }
    return res.json();
  }

  return {
    // Resend doesn't deliver to a disabled webhook, so replays would be lost.
    isEnabled: async () =>
      ((await call('GET', '')) as { status: string }).status === 'enabled',
    listEvents: (after?: string) =>
      call(
        'GET',
        `/events?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`,
      ) as Promise<EventPage>,
    replay: async (eventId: string) => {
      await call('POST', `/events/${encodeURIComponent(eventId)}/replay`);
    },
  };
}

export function createReconcileHandler<TClient>(
  handlers: ReconcileHandlers<TClient>,
) {
  return async function GET(request: Request) {
    const { CRON_SECRET, RESEND_API_KEY, RESEND_WEBHOOK_ID, RESEND_API_URL } =
      process.env;

    // Reconcile is opt-in: deployments that never set it up see no route.
    if (!RESEND_WEBHOOK_ID) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }

    if (!CRON_SECRET || !RESEND_API_KEY) {
      console.error(
        'Reconcile needs CRON_SECRET and RESEND_API_KEY alongside RESEND_WEBHOOK_ID',
      );
      return NextResponse.json(
        { error: 'Server misconfiguration' },
        { status: 500 },
      );
    }

    if (request.headers.get('authorization') !== `Bearer ${CRON_SECRET}`) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let client: TClient | null = null;

    try {
      const resend = createResendWebhookApi(
        RESEND_API_URL || 'https://api.resend.com',
        RESEND_API_KEY,
        RESEND_WEBHOOK_ID,
      );

      if (!(await resend.isEnabled())) {
        console.error('Reconcile skipped: the Resend webhook is disabled');
        return NextResponse.json(
          { error: 'Webhook is disabled; re-enable it in Resend, then rerun' },
          { status: 409 },
        );
      }

      const db = await handlers.getClient();
      client = db;

      // ponytail: runs inline; a very large backlog at 10 req/s can outlast the
      // platform's function timeout. The next run picks up where replays left off.
      const result = await reconcile({
        listEvents: resend.listEvents,
        replay: resend.replay,
        findExisting: (ids) => handlers.findExisting(db, ids),
      });

      return NextResponse.json(
        {
          checked: result.checked,
          replayed: result.replayed.length,
          failed: result.failed.length,
        },
        { status: 200 },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error('Reconcile failed:', message);
      return NextResponse.json({ error: 'Reconcile failed' }, { status: 500 });
    } finally {
      if (client && handlers.cleanup) {
        await handlers.cleanup(client).catch(console.error);
      }
    }
  };
}
