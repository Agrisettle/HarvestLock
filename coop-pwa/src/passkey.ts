const sponsor = import.meta.env.VITE_PASSKEY_SPONSOR as string | undefined;
const storageKey = "harvestlock.passkey.testnet";
export function savedAddress() {
  try {
    const entry = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (typeof entry?.credentialId === "string" && /^C[A-Z2-7]{55}$/.test(entry.address)) return String(entry.address);
  } catch { /* Storage is optional for the wallet fallback. */ }
  return null;
}
export async function available() {
  return Boolean(sponsor && window.isSecureContext && window.PublicKeyCredential &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
    await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
}
async function post(path: string, body: unknown) {
  const url = new URL(path, sponsor);
  if (url.protocol !== "https:" && url.hostname !== "localhost") throw new Error("Sponsor requires HTTPS");
  const response = await fetch(url, {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify(body), credentials:"include",
  });
  if (!response.ok) throw new Error("Passkey sponsor unavailable. Try connecting a wallet.");
  return response.json();
}
export async function provision() {
  const {options, challengeId} = await post("/register/options", {network:"testnet"});
  const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
  publicKey.authenticatorSelection = {authenticatorAttachment:"platform",userVerification:"required",residentKey:"required"};
  const credential = await navigator.credentials.create({publicKey});
  if (!(credential instanceof PublicKeyCredential)) throw new Error("Registration cancelled");
  const {address,network,funded,transactionHash} = await post("/register/deploy",{
    challengeId, credential:credential.toJSON(), network:"testnet",
  });
  if (network !== "testnet" || funded !== true || !/^C[A-Z2-7]{55}$/.test(address) ||
      !/^[a-f0-9]{64}$/.test(transactionHash)) throw new Error("Sponsor did not confirm a funded testnet account");
  localStorage.setItem(storageKey, JSON.stringify({credentialId:credential.id,address}));
  return String(address);
}
