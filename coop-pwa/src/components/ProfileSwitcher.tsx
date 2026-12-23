import { useEffect, useState } from "react";
import {
  createProfile,
  listProfiles,
  lockProfiles,
  switchProfile,
  getActiveProfile,
  type CooperativeProfile,
  type CooperativeProfileRole,
} from "../sharedProfiles";
import { useI18n } from "../i18n";

export function ProfileSwitcher() {
  const { t } = useI18n();
  const [profiles, setProfiles] = useState<CooperativeProfile[]>([]);
  const [active, setActive] = useState(getActiveProfile());
  const [selected, setSelected] = useState("");
  const [pin, setPin] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<CooperativeProfileRole>("officer");
  const [error, setError] = useState("");

  useEffect(() => { void listProfiles().then(setProfiles).catch(() => setProfiles([])); }, []);

  async function unlock() {
    setError("");
    try {
      const profile = await switchProfile(selected, pin);
      setActive(profile);
      setProfiles(await listProfiles());
      setPin("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not unlock profile");
    }
  }

  async function addProfile() {
    setError("");
    try {
      const profile = await createProfile({ id: `profile-${Date.now()}`, name, pin, role });
      setActive(profile);
      setProfiles(await listProfiles());
      setName("");
      setPin("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create profile");
    }
  }

  return (
    <section aria-label={t("profiles.region")}>
      <h2>{t("profiles.heading")}</h2>
      {active && <p>{t("profiles.active", { name: active.name, role: active.role })}</p>}
      {profiles.length > 0 && (
        <>
          <label htmlFor="profile-select">{t("profiles.profile")}</label>
          <select id="profile-select" value={selected} onChange={(e) => setSelected(e.target.value)}>
            <option value="">{t("profiles.choose")}</option>
            {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </select>
          <label htmlFor="profile-pin">{t("profiles.pin")}</label>
          <input id="profile-pin" type="password" inputMode="numeric" value={pin} onChange={(e) => setPin(e.target.value)} />
          <button type="button" onClick={() => void unlock()}>{t("profiles.unlock")}</button>
          {active && <button type="button" onClick={() => { lockProfiles(); setActive(null); }}>{t("profiles.lock")}</button>}
        </>
      )}
      <details>
        <summary>{t("profiles.add")}</summary>
        <label htmlFor="profile-name">{t("profiles.name")}</label>
        <input id="profile-name" value={name} onChange={(e) => setName(e.target.value)} />
        <label htmlFor="profile-role">{t("profiles.role")}</label>
        <select id="profile-role" value={role} onChange={(e) => setRole(e.target.value as CooperativeProfileRole)}>
          <option value="lead">{t("profiles.roleLead")}</option>
          <option value="co_signer">{t("profiles.roleCoSigner")}</option>
          <option value="warehouse">{t("profiles.roleWarehouse")}</option>
          <option value="officer">{t("profiles.roleOfficer")}</option>
        </select>
        <label htmlFor="new-profile-pin">{t("profiles.pin")}</label>
        <input id="new-profile-pin" type="password" inputMode="numeric" value={pin} onChange={(e) => setPin(e.target.value)} />
        <button type="button" onClick={() => void addProfile()}>{t("profiles.create")}</button>
      </details>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
