import { describe, expect, it } from 'vitest';
import { type ResendEventSummary, reconcile } from '@/lib/reconcile';

const NOW = new Date('2026-09-25T12:00:00Z');
const HOUR_AGO = '2026-09-25T11:00:00Z';

function fakeResend(pages: ResendEventSummary[][]) {
  const replayed: string[] = [];
  return {
    replayed,
    listEvents: async (after?: string) => {
      const index = after
        ? pages.findIndex((p) => p.at(-1)?.id === after) + 1
        : 0;
      return {
        data: pages[index] ?? [],
        has_more: index < pages.length - 1,
      };
    },
    replay: async (id: string) => {
      replayed.push(id);
    },
  };
}

function fakeDb(stored: string[]) {
  return {
    findExisting: async (ids: string[]) =>
      new Set(ids.filter((id) => stored.includes(id))),
  };
}

describe('reconcile', () => {
  it('replays only events missing from the database', async () => {
    const resend = fakeResend([
      [
        { id: 'msg_a', created_at: HOUR_AGO },
        { id: 'msg_b', created_at: HOUR_AGO },
        { id: 'msg_c', created_at: HOUR_AGO },
      ],
    ]);

    const result = await reconcile(
      { ...resend, ...fakeDb(['msg_a', 'msg_c']) },
      { now: NOW },
    );

    expect(resend.replayed).toEqual(['msg_b']);
    expect(result).toEqual({ checked: 3, replayed: ['msg_b'], failed: [] });
  });

  it('leaves events younger than the grace window alone', async () => {
    const resend = fakeResend([
      [
        { id: 'msg_new', created_at: '2026-09-25T11:55:00Z' },
        { id: 'msg_old', created_at: '2026-09-25T11:45:00Z' },
      ],
    ]);

    await reconcile(
      { ...resend, ...fakeDb([]) },
      { now: NOW, graceMs: 10 * 60_000 },
    );

    expect(resend.replayed).toEqual(['msg_old']);
  });

  it('follows pagination until there are no more events', async () => {
    const resend = fakeResend([
      [{ id: 'msg_1', created_at: HOUR_AGO }],
      [{ id: 'msg_2', created_at: HOUR_AGO }],
      [{ id: 'msg_3', created_at: HOUR_AGO }],
    ]);

    await reconcile({ ...resend, ...fakeDb(['msg_2']) }, { now: NOW });

    expect(resend.replayed).toEqual(['msg_1', 'msg_3']);
  });

  it('keeps going when a replay fails and reports the failure', async () => {
    const resend = fakeResend([
      [
        { id: 'msg_ok_1', created_at: HOUR_AGO },
        { id: 'msg_broken', created_at: HOUR_AGO },
      ],
      [{ id: 'msg_ok_2', created_at: HOUR_AGO }],
    ]);
    const replay = async (id: string) => {
      if (id === 'msg_broken') {
        throw new Error('Resend POST replay failed: 404');
      }
      await resend.replay(id);
    };

    const result = await reconcile(
      { ...resend, replay, ...fakeDb([]) },
      { now: NOW },
    );

    expect(resend.replayed).toEqual(['msg_ok_1', 'msg_ok_2']);
    expect(result.failed).toEqual(['msg_broken']);
  });

  it('stops paging once events are older than the lookback window', async () => {
    const resend = fakeResend([
      [{ id: 'msg_recent', created_at: HOUR_AGO }],
      [{ id: 'msg_ancient', created_at: '2026-09-01T00:00:00Z' }],
      [{ id: 'msg_older', created_at: '2026-08-01T00:00:00Z' }],
    ]);
    const pagesRead: (string | undefined)[] = [];
    const listEvents = (after?: string) => {
      pagesRead.push(after);
      return resend.listEvents(after);
    };

    await reconcile(
      { ...resend, listEvents, ...fakeDb([]) },
      { now: NOW, lookbackMs: 3 * 24 * 60 * 60_000 },
    );

    expect(resend.replayed).toEqual(['msg_recent']);
    expect(pagesRead).toEqual([undefined, 'msg_recent']);
  });
});
