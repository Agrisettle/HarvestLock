import type { SmsEventKey, SmsLocale } from "./sms/templates.js";

export type NotificationChannel = "sms" | "whatsapp" | "none";

export interface QuietHours {
  /** 0-23 inclusive, in recipient/cooperative local hour */
  startHour: number;
  /** 0-23 inclusive, in recipient/cooperative local hour */
  endHour: number;
  /** Optional UTC offset in minutes (default 60 for WAT / Nigeria) */
  utcOffsetMinutes?: number;
}

export interface RecipientNotificationPreference {
  recipientId: string;
  channel?: NotificationChannel;
  locale?: SmsLocale;
  quietHours?: QuietHours | null;
}

export interface CooperativeNotificationDefaults {
  cooperativeId: string;
  channel?: NotificationChannel;
  locale?: SmsLocale;
  quietHours?: QuietHours | null;
}

export interface ResolvedNotificationPreference {
  channel: NotificationChannel;
  locale: SmsLocale;
  quietHours: QuietHours | null;
  suppressedByQuietHours: boolean;
}

/**
 * Critical alerts (payouts and disputes) override quiet hours so
 * time-sensitive financial and dispute events are never delayed.
 */
const CRITICAL_EVENTS: ReadonlySet<SmsEventKey> = new Set<SmsEventKey>([
  "advance_released",
  "settlement_complete",
  "dispute_flagged",
  "dispute_resolved",
]);

export function isCriticalNotificationEvent(eventKey: SmsEventKey): boolean {
  return CRITICAL_EVENTS.has(eventKey);
}

/**
 * Checks whether `now` falls inside `quietHours` in the configured UTC offset.
 * Supports both same-day (e.g. 13..15) and overnight (e.g. 22..06) windows.
 * A window where startHour === endHour is treated as disabled (never quiet).
 */
export function isWithinQuietHours(quietHours: QuietHours | null | undefined, now: Date = new Date()): boolean {
  if (!quietHours) return false;
  const { startHour, endHour, utcOffsetMinutes = 60 } = quietHours;
  if (startHour === endHour) return false;

  const localMs = now.getTime() + utcOffsetMinutes * 60_000;
  const localHour = new Date(localMs).getUTCHours();

  if (startHour < endHour) {
    return localHour >= startHour && localHour < endHour;
  }
  // Overnight window, e.g. 22:00 -> 06:00
  return localHour >= startHour || localHour < endHour;
}

/**
 * Resolves effective notification preferences for a recipient:
 * recipient preference > cooperative lead defaults > system defaults.
 */
export function resolveNotificationPreference(params: {
  recipient?: RecipientNotificationPreference | null;
  cooperativeDefaults?: CooperativeNotificationDefaults | null;
  systemLocale?: SmsLocale;
  eventKey: SmsEventKey;
  now?: Date;
}): ResolvedNotificationPreference {
  const { recipient, cooperativeDefaults, systemLocale = "en", eventKey, now = new Date() } = params;

  const channel: NotificationChannel =
    recipient?.channel ?? cooperativeDefaults?.channel ?? "sms";

  const locale: SmsLocale =
    recipient?.locale ?? cooperativeDefaults?.locale ?? systemLocale;

  const quietHours: QuietHours | null =
    recipient?.quietHours !== undefined
      ? recipient.quietHours
      : (cooperativeDefaults?.quietHours ?? null);

  const critical = isCriticalNotificationEvent(eventKey);
  const inQuietHours = isWithinQuietHours(quietHours, now);
  const suppressedByQuietHours = !critical && inQuietHours;

  return {
    channel,
    locale,
    quietHours,
    suppressedByQuietHours,
  };
}
