const DB_NAME = "harvestlock-warehouse-redemption-queue";
const DB_VERSION = 1;
const STORE_NAME = "pending-redemptions";

export interface QueuedRedemption {
  id: number;
  supplierId: string;
  code: string;
  goodsDescription: string;
  deviceId: string;
  queuedAt: number;
}

export class OfflineRedemptionError extends TypeError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OfflineRedemptionError";
  }
}

export function isOfflineRedemptionError(err: unknown): boolean {
  return err instanceof OfflineRedemptionError;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
      store.createIndex("supplier-code", ["supplierId", "code"], { unique: false });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function enqueueRedemption(
  supplierId: string,
  code: string,
  goodsDescription: string,
  deviceId: string,
): Promise<number> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const existing = store.index("supplier-code").getKey([supplierId, code.trim().toUpperCase()]);
      existing.onsuccess = () => {
        if (existing.result !== undefined) {
          resolve(existing.result as number);
          return;
        }
        const req = store.add({
          supplierId,
          code: code.trim().toUpperCase(),
          goodsDescription,
          deviceId,
          queuedAt: Date.now(),
        });
        req.onsuccess = () => resolve(req.result as number);
        req.onerror = () => reject(req.error);
      };
      existing.onerror = () => reject(existing.error);
    });
  } finally {
    db.close();
  }
}

export async function listQueuedRedemptions(): Promise<QueuedRedemption[]> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(req.result as QueuedRedemption[]);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function removeQueuedRedemption(id: number): Promise<void> {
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
