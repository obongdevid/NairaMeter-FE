"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useSocket } from "./socket";
import type {
  AdminUser,
  BillingPatch,
  BillingSettings,
  FeedItem,
  TransactionType,
} from "./types";

const PAGE_SIZE = 30;
// Safety cap for a dashboard left open for days; far above one page of history.
const FEED_LIMIT = 500;

interface TxPage {
  items: RecentTx[];
  nextCursor: string | null;
}

const toFeedItem = (t: RecentTx): FeedItem => ({
  id: t.id,
  kind: t.type,
  userId: t.user.id,
  name: t.user.name,
  amountKobo: t.amountKobo,
  balanceAfterKobo: t.balanceAfterKobo,
  at: t.createdAt,
});

interface RecentTx {
  id: string;
  type: TransactionType;
  amountKobo: number;
  balanceAfterKobo: number;
  createdAt: string;
  user: { id: string; name: string };
}

/** Live admin state: customers, presence, billing config and the activity feed. */
export function useAdmin(adminId: string) {
  const { socket, connectedAt } = useSocket();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [collectedKobo, setCollectedKobo] = useState(0);
  // All-time total from the ledger; unlike collectedKobo it survives reloads.
  const [totalCollectedKobo, setTotalCollectedKobo] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Event handlers need names for events that only carry a userId.
  const usersRef = useRef<AdminUser[]>([]);
  useEffect(() => {
    usersRef.current = users;
  }, [users]);

  // Load on mount, and again after every reconnect to catch anything missed.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api<BillingSettings>("/admin/billing", { userId: adminId }),
      api<AdminUser[]>("/admin/users", { userId: adminId }),
      api<TxPage>(`/admin/transactions?limit=${PAGE_SIZE}`, { userId: adminId }),
      api<{ totalCollectedKobo: number }>("/admin/stats", { userId: adminId }),
    ])
      .then(([s, u, tx, stats]) => {
        if (cancelled) return;
        setSettings(s);
        setTotalCollectedKobo(stats.totalCollectedKobo);
        setUsers(u);
        setFeed(tx.items.map(toFeedItem));
        setNextCursor(tx.nextCursor);
        setError(null);
      })
      .catch((e: Error) => !cancelled && setError(e.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [adminId, connectedAt]);

  useEffect(() => {
    if (!socket) return;

    const patchUser = (id: string, patch: Partial<AdminUser>) =>
      setUsers((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
    const pushFeed = (item: FeedItem) =>
      setFeed((prev) => [item, ...prev].slice(0, FEED_LIMIT));

    const onOnline = (d: { userId: string; balanceKobo: number }) =>
      patchUser(d.userId, { online: true, balanceKobo: d.balanceKobo });
    const onOffline = (d: { userId: string }) => patchUser(d.userId, { online: false });

    const onDebit = (d: {
      userId: string;
      name: string;
      amountKobo: number;
      balanceAfterKobo: number;
      at: string;
    }) => {
      patchUser(d.userId, { balanceKobo: d.balanceAfterKobo, lastDebitAt: d.at });
      setCollectedKobo((c) => c + d.amountKobo);
      setTotalCollectedKobo((c) => c + d.amountKobo);
      pushFeed({
        id: `debit-${d.userId}-${d.at}`,
        kind: "DEBIT",
        userId: d.userId,
        name: d.name,
        amountKobo: d.amountKobo,
        balanceAfterKobo: d.balanceAfterKobo,
        at: d.at,
      });
    };

    const onTopup = (d: {
      userId: string;
      amountKobo: number;
      balanceAfterKobo: number;
      at: string;
    }) => {
      patchUser(d.userId, { balanceKobo: d.balanceAfterKobo });
      pushFeed({
        id: `topup-${d.userId}-${d.at}`,
        kind: "TOPUP",
        userId: d.userId,
        name: usersRef.current.find((u) => u.id === d.userId)?.name ?? "A customer",
        amountKobo: d.amountKobo,
        balanceAfterKobo: d.balanceAfterKobo,
        at: d.at,
      });
    };

    const onConfig = (c: BillingSettings) => setSettings(c);

    socket.on("presence:online", onOnline);
    socket.on("presence:offline", onOffline);
    socket.on("debit:created", onDebit);
    socket.on("topup:created", onTopup);
    socket.on("billing:config", onConfig);
    return () => {
      socket.off("presence:online", onOnline);
      socket.off("presence:offline", onOffline);
      socket.off("debit:created", onDebit);
      socket.off("topup:created", onTopup);
      socket.off("billing:config", onConfig);
    };
  }, [socket]);

  // The cursor is the DB id of the oldest loaded row, kept separately from the
  // feed because live items use synthetic ids and are never part of a page.
  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api<TxPage>(
        `/admin/transactions?limit=${PAGE_SIZE}&cursor=${encodeURIComponent(nextCursor)}`,
        { userId: adminId },
      );
      setFeed((prev) => [
        ...prev,
        ...page.items.map(toFeedItem).filter((i) => !prev.some((p) => p.id === i.id)),
      ]);
      setNextCursor(page.nextCursor);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, adminId]);

  const updateSettings = useCallback(
    async (patch: BillingPatch) => {
      const updated = await api<BillingSettings>("/admin/billing", {
        method: "PATCH",
        userId: adminId,
        body: patch,
      });
      setSettings(updated);
    },
    [adminId],
  );

  return {
    users,
    settings,
    feed,
    hasMoreFeed: nextCursor !== null,
    loadingMore,
    loadMore,
    collectedKobo,
    totalCollectedKobo,
    loading,
    error,
    updateSettings,
  };
}
