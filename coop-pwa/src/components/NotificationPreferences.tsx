import React, { useState } from "react";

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
  title = "Notification Preferences",
  initialValue = DEFAULT_VALUE,
  onSave,
}) => {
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
    <form onSubmit={handleSubmit} aria-label={title}>
      <h3>{title}</h3>
      <div>
        <label htmlFor="notif-channel">Channel</label>
        <select
          id="notif-channel"
          value={channel}
          onChange={(e) => setChannel(e.target.value as NotificationChannel)}
        >
          <option value="sms">SMS</option>
          <option value="whatsapp">WhatsApp</option>
          <option value="none">None</option>
        </select>
      </div>

      <div>
        <label htmlFor="notif-locale">Language</label>
        <select
          id="notif-locale"
          value={locale}
          onChange={(e) => setLocale(e.target.value as NotificationLocale)}
        >
          <option value="en">English</option>
          <option value="yo">Yoruba</option>
          <option value="ha">Hausa</option>
          <option value="ig">Igbo</option>
        </select>
      </div>

      <div>
        <label>
          <input
            type="checkbox"
            checked={quietHoursEnabled}
            onChange={(e) => setQuietHoursEnabled(e.target.checked)}
          />
          Enable quiet hours (critical payout and dispute alerts still deliver)
        </label>
      </div>

      {quietHoursEnabled && (
        <div>
          <label htmlFor="notif-quiet-start">Quiet start hour</label>
          <input
            id="notif-quiet-start"
            type="number"
            min={0}
            max={23}
            value={quietStartHour}
            onChange={(e) => setQuietStartHour(Number(e.target.value))}
          />

          <label htmlFor="notif-quiet-end">Quiet end hour</label>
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

      <button type="submit">Save preferences</button>
    </form>
  );
};
