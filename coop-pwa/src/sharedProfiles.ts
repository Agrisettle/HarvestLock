export type CooperativeProfileRole = "lead" | "co_signer" | "warehouse" | "officer";

export interface CooperativeProfile {
  id: string;
  name: string;
  role: CooperativeProfileRole;
  publicKey: JsonWebKey;
  createdAt: number;
}

interface StoredProfile extends CooperativeProfile {
  pinSalt: number[];
  pinVerifier: number[];
}

const DB_NAME = "harvestlock-cooperative-profiles";
const DB_VERSION = 1;
const PROFILE_STORE = "profiles";
const KEY_STORE = "profile-keys";
let activeProfile: CooperativeProfile | null = null;
let activePrivateKey: CryptoKey | null = null;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PROFILE_STORE)) db.createObjectStore(PROFILE_STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(KEY_STORE)) db.createObjectStore(KEY_STORE, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function deriveVerifier(pin: string, salt: Uint8Array): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt.buffer as ArrayBuffer, iterations: 210_000, hash: "SHA-256" },
    material,
    256,
  );
  return new Uint8Array(bits);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let unequal = 0;
  for (let i = 0; i < a.length; i++) unequal |= a[i]! ^ b[i]!;
  return unequal === 0;
}

export async function listProfiles(): Promise<CooperativeProfile[]> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(PROFILE_STORE, "readonly").objectStore(PROFILE_STORE).getAll();
      req.onsuccess = () => {
        const rows = req.result as StoredProfile[];
        resolve(rows.map(({ pinSalt: _salt, pinVerifier: _verifier, ...profile }) => profile));
      };
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function createProfile(opts: {
  id: string;
  name: string;
  pin: string;
  role: CooperativeProfileRole;
}): Promise<CooperativeProfile> {
  if (!opts.id.trim() || !opts.name.trim()) throw new Error("Profile id and name are required");
  if (!/^\d{4,8}$/.test(opts.pin)) throw new Error("PIN must contain 4 to 8 digits");
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const publicKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const verifier = await deriveVerifier(opts.pin, salt);
  const profile: StoredProfile = {
    id: opts.id,
    name: opts.name,
    role: opts.role,
    publicKey,
    createdAt: Date.now(),
    pinSalt: [...salt],
    pinVerifier: [...verifier],
  };
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([PROFILE_STORE, KEY_STORE], "readwrite");
      tx.objectStore(PROFILE_STORE).put(profile);
      tx.objectStore(KEY_STORE).put({ id: opts.id, privateKey: pair.privateKey });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  activeProfile = { id: profile.id, name: profile.name, role: profile.role, publicKey, createdAt: profile.createdAt };
  activePrivateKey = pair.privateKey;
  return activeProfile;
}

export async function unlockProfile(id: string, pin: string): Promise<CooperativeProfile> {
  const db = await openDb();
  try {
    const stored = await new Promise<StoredProfile>((resolve, reject) => {
      const req = db.transaction(PROFILE_STORE, "readonly").objectStore(PROFILE_STORE).get(id);
      req.onsuccess = () => req.result ? resolve(req.result as StoredProfile) : reject(new Error("Profile not found"));
      req.onerror = () => reject(req.error);
    });
    const verifier = await deriveVerifier(pin, new Uint8Array(stored.pinSalt));
    if (!constantTimeEqual(verifier, new Uint8Array(stored.pinVerifier))) {
      lockProfiles();
      throw new Error("Incorrect PIN");
    }
    const keyRecord = await new Promise<{ privateKey: CryptoKey }>((resolve, reject) => {
      const req = db.transaction(KEY_STORE, "readonly").objectStore(KEY_STORE).get(id);
      req.onsuccess = () => req.result ? resolve(req.result) : reject(new Error("Profile key not found"));
      req.onerror = () => reject(req.error);
    });
    activeProfile = {
      id: stored.id,
      name: stored.name,
      role: stored.role,
      publicKey: stored.publicKey,
      createdAt: stored.createdAt,
    };
    activePrivateKey = keyRecord.privateKey;
    return activeProfile;
  } finally {
    db.close();
  }
}

export function switchProfile(id: string, pin: string): Promise<CooperativeProfile> {
  lockProfiles();
  return unlockProfile(id, pin);
}

export function lockProfiles(): void {
  activeProfile = null;
  activePrivateKey = null;
}

export function getActiveProfile(): CooperativeProfile | null {
  return activeProfile;
}

export function getActiveProfileKey(): CryptoKey | null {
  return activePrivateKey;
}

export function profileCanPerform(profile: CooperativeProfile | null, action: string): boolean {
  if (!profile) return false;
  if (profile.role === "officer" && action === "flag_dispute") return false;
  return true;
}

export function canProfilePerform(action: string): boolean {
  return profileCanPerform(activeProfile, action);
}

export const createCooperativeProfile = createProfile;
export const unlockCooperativeProfile = unlockProfile;
export const switchCooperativeProfile = switchProfile;
export const getUnlockedProfile = getActiveProfile;

export function installProfileAutoLock(inactivityMs = 5 * 60_000): () => void {
  let timer: number | undefined;
  const touch = () => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(lockProfiles, inactivityMs);
  };
  for (const event of ["pointerdown", "keydown", "touchstart"]) window.addEventListener(event, touch, { passive: true });
  touch();
  return () => {
    if (timer !== undefined) window.clearTimeout(timer);
    for (const event of ["pointerdown", "keydown", "touchstart"]) window.removeEventListener(event, touch);
  };
}
