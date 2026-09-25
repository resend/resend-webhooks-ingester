import { Client } from 'pg';
import { createReconcileHandler } from '@/lib/reconcile-handler';

async function getClient() {
  const connectionString = process.env.POSTGRESQL_URL;

  if (!connectionString) {
    throw new Error('Missing POSTGRESQL_URL environment variable');
  }

  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

async function findExisting(client: Client, svixIds: string[]) {
  const { rows } = await client.query<{ svix_id: string }>(
    `
    SELECT svix_id FROM resend_wh_emails WHERE svix_id = ANY($1)
    UNION SELECT svix_id FROM resend_wh_contacts WHERE svix_id = ANY($1)
    UNION SELECT svix_id FROM resend_wh_domains WHERE svix_id = ANY($1)
  `,
    [svixIds],
  );
  return new Set(rows.map((r) => r.svix_id));
}

async function cleanup(client: Client) {
  await client.end();
}

export const GET = createReconcileHandler({
  getClient,
  findExisting,
  cleanup,
});
