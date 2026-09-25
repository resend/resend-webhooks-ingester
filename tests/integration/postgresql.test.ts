import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgreSQLTestClient } from '../helpers/db-clients';
import { createEmailSentEvent } from '../helpers/fixtures';
import { generateSvixId, signPayload } from '../helpers/svix';
import { createConnectorTests } from '../helpers/test-factory';
import { TEST_CONFIG } from '../setup';

createConnectorTests('postgresql', () => new PostgreSQLTestClient());

// Lives in this file, not its own, so it can't race the connector tests' truncates.
describe('postgresql reconcile', () => {
  const reconcileUrl = `${TEST_CONFIG.appBaseUrl}/postgresql/reconcile`;
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  const eventIds = Array.from({ length: 50 }, () => generateSvixId());

  // Stands in for api.resend.com: lists the events and, on replay, delivers
  // the signed webhook to the ingester the way Resend would.
  let fakeResend: Server;
  let db: PostgreSQLTestClient;
  let webhookStatus = 'enabled';

  beforeAll(async () => {
    fakeResend = createServer(async (req, res) => {
      const url = new URL(req.url ?? '', 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/webhooks/wh_test') {
        res.end(JSON.stringify({ object: 'webhook', status: webhookStatus }));
        return;
      }

      if (req.method === 'GET' && url.pathname.endsWith('/events')) {
        const data = eventIds.map((id) => ({
          id,
          type: 'email.sent',
          status: 'failed',
          created_at: twoHoursAgo,
        }));
        res.end(JSON.stringify({ object: 'list', has_more: false, data }));
        return;
      }

      const replay = url.pathname.match(/\/events\/(msg_\w+)\/replay$/);
      if (req.method === 'POST' && replay) {
        const signed = signPayload(
          TEST_CONFIG.webhookSecret,
          createEmailSentEvent(),
          replay[1],
        );
        await fetch(`${TEST_CONFIG.appBaseUrl}/postgresql`, {
          method: 'POST',
          headers: signed.headers,
          body: signed.body,
        });
        res.end(JSON.stringify({ object: 'webhook_event', id: replay[1] }));
        return;
      }

      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) =>
      fakeResend.listen(Number(new URL(TEST_CONFIG.resendApiUrl).port), r),
    );

    db = new PostgreSQLTestClient();
    await db.connect();
  });

  afterAll(async () => {
    await db.close();
    await new Promise((r) => fakeResend.close(r));
  });

  beforeEach(async () => {
    webhookStatus = 'enabled';
    await db.truncate('resend_wh_emails');
  });

  const storedCount = async () => {
    const counts = await Promise.all(
      eventIds.map((id) => db.countBySvixId('resend_wh_emails', id)),
    );
    return counts.reduce((a, b) => a + b, 0);
  };

  const runReconcile = () =>
    fetch(reconcileUrl, {
      headers: { Authorization: `Bearer ${TEST_CONFIG.cronSecret}` },
    });

  it('rejects requests without the cron secret', async () => {
    const response = await fetch(reconcileUrl);
    expect(response.status).toBe(401);
  });

  it('recovers every missed event, and a second run replays nothing', async () => {
    const first = await runReconcile();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      checked: 50,
      replayed: 50,
      failed: 0,
    });
    expect(await storedCount()).toBe(50);

    const second = await runReconcile();
    expect(await second.json()).toEqual({
      checked: 50,
      replayed: 0,
      failed: 0,
    });
    expect(await storedCount()).toBe(50);
  });

  it('refuses to run while the webhook is disabled', async () => {
    webhookStatus = 'disabled';

    const response = await runReconcile();

    expect(response.status).toBe(409);
    expect(await storedCount()).toBe(0);
  });
});
