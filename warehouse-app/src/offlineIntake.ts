import { ApiError, createLot, type Lot, type LotIntakeRequest } from "./api";

/**
 * Offline lot intake queue (#533). Intake records wait in IndexedDB with a
 * client-generated idempotency key. Syncing replays the same key, so a
 * retry after a dropped response never creates a second lot. A 409 from
 * the API is surfaced as a conflict instead of silently dropping the item.
 */

const DB_NAME = "harvestlock-warehouse-intake-queue";
const DB_VERSION = 1;
const STORE_NAME = "pending-lots";

export interface PendingLotIntake {
  idempotencyKey: string;
  payload: LotIntakeRequest;
  queuedAt: number;
  status: "pending" | "conflict";
  conflict?: string;
  /** Wallet address this item was queued under; used to clear on sign-out (#508). */
  identity?: string;
}

let offlineIdentity: string | null = null;

/** Set by the session layer so queued intakes are tagged with the signed-in wallet. */
export function setOfflineIdentity(identity: string | null): void {
  offlineIdentity = identity;
}

export interface SyncResult {
  synced: Lot[];
  conflicts: Array<{ idempotencyKey: string; error: string }>;
  remaining: number;
  offline: boolean;
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `intake-${crypto.randomUUID()}`;
  }
  return `intake-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "idempotencyKey" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function request<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = fn(db.transaction(STORE_NAME, mode).objectStore(STORE_NAME));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Queues one intake. A repeated key keeps the already-queued record. */
export async function enqueueLotIntake(
  payload: LotIntakeRequest,
): Promise<PendingLotIntake> {
  const db = await openDb();
  try {
    const record: PendingLotIntake = {
      idempotencyKey: payload.idempotencyKey,
      payload,
      queuedAt: Date.now(),
      status: "pending",
      ...(offlineIdentity ? { identity: offlineIdentity } : {}),
    };
    const existing = await request<PendingLotIntake | undefined>(db, "readonly", (s) => s.get(payload.idempotencyKey));
    if (existing) return existing;
    await request(db, "readwrite", (s) => s.put(record));
    return record;
  } finally {
    db.close();
  }
}

export async function listPendingIntakes(): Promise<PendingLotIntake[]> {
  const db = await openDb();
  try {
    const all = await request<PendingLotIntake[]>(db, "readonly", (s) => s.getAll());
    return all.sort((a, b) => a.queuedAt - b.queuedAt);
  } finally {
    db.close();
  }
}

/** Clears queued intakes tied to an identity on sign-out (#508). No identity clears all. */
export async function clearPendingIntakesForIdentity(identity?: string | null): Promise<number> {
  const db = await openDb();
  try {
    return await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      let removed = 0;
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const item = cursor.value as PendingLotIntake;
        if (!identity || item.identity === identity) {
          cursor.delete();
          removed += 1;
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function removePendingIntake(idempotencyKey: string): Promise<void> {
  const db = await openDb();
  try {
    await request(db, "readwrite", (s) => s.delete(idempotencyKey));
  } finally {
    db.close();
  }
}

async function markConflict(record: PendingLotIntake, conflict: string): Promise<void> {
  const db = await openDb();
  try {
    await request(db, "readwrite", (s) => s.put({ ...record, status: "conflict", conflict }));
  } finally {
    db.close();
  }
}

export async function clearPendingConflict(idempotencyKey: string): Promise<void> {
  const db = await openDb();
  try {
    const record = await request<PendingLotIntake | undefined>(db, "readonly", (s) => s.get(idempotencyKey));
    if (!record) return;
    await request(db, "readwrite", (s) => s.put({ ...record, status: "pending", conflict: undefined }));
  } finally {
    db.close();
  }
}

/**
 * Syncs every queued intake, oldest first. Successful records are removed,
 * 409 conflicts are kept and reported, and a network failure stops the run
 * so remaining items stay queued for the next attempt.
 */
export async function syncPendingLots(send: (payload: LotIntakeRequest) => Promise<Lot> = createLot): Promise<SyncResult> {
  const queued = await listPendingIntakes();
  const result: SyncResult = { synced: [], conflicts: [], remaining: 0, offline: false };
  for (const record of queued) {
    if (record.status === "conflict") {
      result.conflicts.push({ idempotencyKey: record.idempotencyKey, error: record.conflict ?? "conflict" });
      continue;
    }
    try {
      const lot = await send(record.payload);
      await removePendingIntake(record.idempotencyKey);
      result.synced.push(lot);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const message = err.message;
        await markConflict(record, message);
        result.conflicts.push({ idempotencyKey: record.idempotencyKey, error: message });
        continue;
      }
      // Network/offline failure: keep this and every later item queued.
      if (err instanceof ApiError) {
        const message = err.message;
        await markConflict(record, message);
        result.conflicts.push({ idempotencyKey: record.idempotencyKey, error: message });
        continue;
      }
      result.offline = true;
      break;
    }
  }
  result.remaining = (await listPendingIntakes()).length;
  return result;
}
