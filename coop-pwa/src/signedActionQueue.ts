/**
 * Generalises offlineQueue.ts's claim-only queue to every signed coop
 * action (#560): accepting terms, recording allocations, signing
 * proposals, flagging disputes. Claims keep their own dedicated queue in
 * offlineQueue.ts unchanged (storing the *intent*, not a signed
 * transaction, for the reasons documented there); the actions this
 * module covers are already signed by the time they're queued, because
 * the cooperative's wallet has to be present to produce the signature in
 * the first place — there's no "intent" form of a signature. What *can*
 * still be queued safely is the signed XDR plus enough metadata to know
 * whether it's gone stale.
 *
 * A signed XDR goes stale the same way api/src/stellar/tx.ts's
 * buildInvokeTransaction documents for claims: a 60-second
 * `.setTimeout(60)` on every built transaction, and a source-account
 * sequence number that any other transaction can move in the meantime.
 * Queuing the signed envelope (not just the intent) is still correct
 * here because, unlike a claim, resubmitting one of these actions is not
 * a same-shape retry — the caller must rebuild and re-sign from scratch
 * once stale, which needs the wallet again anyway. isStale exists so a
 * stale item is flagged and rebuilt/reported, and is never submitted as
 * though it were still fresh.
 */

export type SignedActionKind = "acceptTerms" | "recordAllocation" | "signProposal" | "flagDispute";

export type SignedActionStatus = "queued" | "sending" | "sent" | "failed" | "expired";

/** Matches api/src/stellar/tx.ts's buildInvokeTransaction timeout exactly. */
export const XDR_STALE_AFTER_MS = 60_000;

export interface QueuedSignedAction {
  id: number;
  kind: SignedActionKind;
  contractId: string;
  signedXdr: string;
  /** When the XDR was built (not signed) — the clock the 60s timeout runs from. */
  builtAt: number;
  queuedAt: number;
  status: SignedActionStatus;
  lastError?: string;
  /** Wallet address this item was queued under; used to clear on sign-out (#508). */
  identity?: string;
}

let offlineIdentity: string | null = null;

/** Set by the session layer so queued signed actions are tagged with the signed-in wallet. */
export function setOfflineIdentity(identity: string | null): void {
  offlineIdentity = identity;
}

const DB_NAME = "harvestlock-coop-signed-actions";
const DB_VERSION = 1;
const STORE_NAME = "queued-actions";
const ACTION_INDEX = "kind-contract";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const store = db.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
      store.createIndex(ACTION_INDEX, ["kind", "contractId"], { unique: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** True once builtAt is far enough in the past that the transaction's 60s timeout has certainly elapsed. */
export function isStale(action: Pick<QueuedSignedAction, "builtAt">, now = Date.now()): boolean {
  return now - action.builtAt > XDR_STALE_AFTER_MS;
}

/**
 * Queues a signed action, same single-item-per-(kind, contractId)
 * dedup as offlineQueue.ts's claims: tapping the same action twice while
 * offline returns the existing item's id and replaces its XDR, rather
 * than piling up duplicates.
 */
export async function enqueueSignedAction(
  kind: SignedActionKind,
  contractId: string,
  signedXdr: string,
  builtAt: number = Date.now(),
): Promise<number> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const store = db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME);
      const existing = store.index(ACTION_INDEX).getKey([kind, contractId]);
      existing.onsuccess = () => {
        const record: Omit<QueuedSignedAction, "id"> = {
          kind,
          contractId,
          signedXdr,
          builtAt,
          queuedAt: Date.now(),
          status: "queued",
          ...(offlineIdentity ? { identity: offlineIdentity } : {}),
        };
        if (existing.result !== undefined) {
          const putReq = store.put({ ...record, id: existing.result });
          putReq.onsuccess = () => resolve(existing.result as number);
          putReq.onerror = () => reject(putReq.error);
          return;
        }
        const addReq = store.add(record);
        addReq.onsuccess = () => resolve(addReq.result as number);
        addReq.onerror = () => reject(addReq.error);
      };
      existing.onerror = () => reject(existing.error);
    });
  } finally {
    db.close();
  }
}

export async function listQueuedSignedActions(): Promise<QueuedSignedAction[]> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(req.result as QueuedSignedAction[]);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function updateAction(id: number, patch: Partial<QueuedSignedAction>): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const store = db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const current = getReq.result as QueuedSignedAction | undefined;
        if (!current) {
          resolve();
          return;
        }
        const putReq = store.put({ ...current, ...patch });
        putReq.onsuccess = () => resolve();
        putReq.onerror = () => reject(putReq.error);
      };
      getReq.onerror = () => reject(getReq.error);
    });
  } finally {
    db.close();
  }
}

export async function markSignedActionFailed(id: number, error: string): Promise<void> {
  await updateAction(id, { status: "failed", lastError: error });
}

/** Marks a stale item expired instead of submitting it — the UI then prompts the user to rebuild and re-sign. */
export async function markSignedActionExpired(id: number): Promise<void> {
  await updateAction(id, { status: "expired" });
}

export async function markSignedActionSending(id: number): Promise<void> {
  await updateAction(id, { status: "sending" });
}

/** Clears queued signed actions tied to an identity on sign-out (#508). No identity clears all. */
export async function clearQueuedSignedActionsForIdentity(identity?: string | null): Promise<number> {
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
        const item = cursor.value as QueuedSignedAction;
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

export async function removeQueuedSignedAction(id: number): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const req = db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME).delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Drains the queue: expires anything stale without submitting it, and
 * submits everything else via `submit`. `submit` throwing an offline
 * error (per `isOfflineError`) leaves the item queued for next time;
 * any other rejection marks it failed with the error message, still
 * visible to the user rather than silently dropped.
 */
export async function processSignedActionQueue(
  submit: (action: QueuedSignedAction) => Promise<void>,
  isOfflineError: (err: unknown) => boolean,
): Promise<void> {
  const actions = await listQueuedSignedActions();
  for (const action of actions) {
    if (action.status === "sending") continue;
    if (isStale(action)) {
      await markSignedActionExpired(action.id);
      continue;
    }
    await markSignedActionSending(action.id);
    try {
      await submit(action);
      await removeQueuedSignedAction(action.id);
    } catch (err) {
      if (isOfflineError(err)) {
        await updateAction(action.id, { status: "queued" });
        continue;
      }
      await markSignedActionFailed(action.id, err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * Background Sync API where supported (periodic retry even if the app
 * is closed, per #560's scope); a visibilitychange/online listener
 * everywhere else, since Background Sync isn't available on Safari/iOS
 * and some desktop browsers. Both paths end up calling `onSync`, so a
 * caller only has to provide the one callback.
 */
export function registerQueueSync(onSync: () => void): () => void {
  let cancelled = false;

  const trySync = () => {
    if (!cancelled) onSync();
  };

  if ("serviceWorker" in navigator && "SyncManager" in window) {
    void navigator.serviceWorker.ready
      .then((registration) => (registration as ServiceWorkerRegistration & { sync?: { register: (tag: string) => Promise<void> } }).sync?.register("harvestlock-signed-action-sync"))
      .catch(() => {
        // Background Sync registration failing (e.g. permission denied)
        // still leaves the resume/online listeners below as the fallback.
      });
  }

  const handleVisibility = () => {
    if (document.visibilityState === "visible") trySync();
  };
  document.addEventListener("visibilitychange", handleVisibility);
  window.addEventListener("online", trySync);
  window.addEventListener("focus", trySync);

  return () => {
    cancelled = true;
    document.removeEventListener("visibilitychange", handleVisibility);
    window.removeEventListener("online", trySync);
    window.removeEventListener("focus", trySync);
  };
}
