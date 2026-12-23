import React, { useState } from "react";
import { useI18n } from "../i18n";

export type NotificationChannel = "sms" | "whatsapp" | "none";
export type NotificationLocale = "en" | "yo" | "ha" | "ig";

export interface NotificationPreferenceValue {
  channel: NotificationChannel;
  locale: NotificationLocale;
  quietHoursEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
}

export interface NotificationPreferencesProps {
  title?: string;
  initialValue?: NotificationPreferenceValue;
  onSave: (value: NotificationPreferenceValue) => void;
}

const DEFAULT_VALUE: NotificationPreferenceValue = {
  channel: "sms",
  locale: "en",
  quietHoursEnabled: false,
  quietStartHour: 22,
  quietEndHour: 6,
};

export const NotificationPreferences: React.FC<NotificationPreferencesProps> = ({
  title,
  initialValue = DEFAULT_VALUE,
  onSave,
}) => {
  const { t } = useI18n();
  const resolvedTitle = title ?? t("notifPrefs.title");
  const [channel, setChannel] = useState<NotificationChannel>(initialValue.channel);
  const [locale, setLocale] = useState<NotificationLocale>(initialValue.locale);
  const [quietHoursEnabled, setQuietHoursEnabled] = useState<boolean>(initialValue.quietHoursEnabled);
  const [quietStartHour, setQuietStartHour] = useState<number>(initialValue.quietStartHour);
  const [quietEndHour, setQuietEndHour] = useState<number>(initialValue.quietEndHour);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave({
      channel,
      locale,
      quietHoursEnabled,
      quietStartHour,
      quietEndHour,
    });
  };

  return (
    <form onSubmit={handleSubmit} aria-label={resolvedTitle}>
      <h3>{resolvedTitle}</h3>
      <div>
        <label htmlFor="notif-channel">{t("notifPrefs.channelLabel")}</label>
        <select
          id="notif-channel"
          value={channel}
          onChange={(e) => setChannel(e.target.value as NotificationChannel)}
        >
          <option value="sms">{t("notifPrefs.channel.sms")}</option>
          <option value="whatsapp">{t("notifPrefs.channel.whatsapp")}</option>
          <option value="none">{t("notifPrefs.channel.none")}</option>
        </select>
      </div>

      <div>
        <label htmlFor="notif-locale">{t("notifPrefs.localeLabel")}</label>
        <select
          id="notif-locale"
          value={locale}
          onChange={(e) => setLocale(e.target.value as NotificationLocale)}
        >
          <option value="en">{t("notifPrefs.locale.en")}</option>
          <option value="yo">{t("notifPrefs.locale.yo")}</option>
          <option value="ha">{t("notifPrefs.locale.ha")}</option>
          <option value="ig">{t("notifPrefs.locale.ig")}</option>
        </select>
      </div>

      <div>
        <label>
          <input
            type="checkbox"
            checked={quietHoursEnabled}
            onChange={(e) => setQuietHoursEnabled(e.target.checked)}
          />
          {" "}
          {t("notifPrefs.quietHoursEnable")}
        </label>
      </div>

      {quietHoursEnabled && (
        <div>
          <label htmlFor="notif-quiet-start">{t("notifPrefs.quietStartLabel")}</label>
          <input
            id="notif-quiet-start"
            type="number"
            min={0}
            max={23}
            value={quietStartHour}
            onChange={(e) => setQuietStartHour(Number(e.target.value))}
          />

          <label htmlFor="notif-quiet-end">{t("notifPrefs.quietEndLabel")}</label>
          <input
            id="notif-quiet-end"
            type="number"
            min={0}
            max={23}
            value={quietEndHour}
            onChange={(e) => setQuietEndHour(Number(e.target.value))}
          />
        </div>
      )}

      <button type="submit">{t("notifPrefs.save")}</button>
    </form>
  );
};
