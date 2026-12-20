/**
 * SMS copy, one table per locale. These strings are the reviewed copy
 * from docs/sms-templates.md (English baseline) and its Yoruba, Hausa and
 * Igbo translations -- copied verbatim, not paraphrased.
 * test/notifications.test.ts parses those markdown tables and fails if
 * this file and the docs ever drift apart, so the docs stay the place
 * translators and maintainers edit.
 */

import { IntlMessageFormat } from "intl-messageformat";

export const SMS_EVENT_KEYS = [
  "advance_released",
  "checkpoint_marked",
  "delivery_confirmed",
  "dispute_flagged",
  "dispute_resolved",
  "settlement_complete",
  "allocation_recorded",
] as const;

export type SmsEventKey = (typeof SMS_EVENT_KEYS)[number];

export const SMS_LOCALES = ["en", "yo", "ha", "ig"] as const;
export type SmsLocale = (typeof SMS_LOCALES)[number];

/** Which docs file each locale's copy comes from -- used by the drift test. */
export const TEMPLATE_SOURCE_FILES: Record<SmsLocale, string> = {
  en: "docs/sms-templates.md",
  yo: "docs/sms-templates.yoruba.md",
  ha: "docs/sms-templates.hausa.md",
  ig: "docs/sms-templates.igbo.md",
};

export const SMS_TEMPLATES: Record<SmsLocale, Record<SmsEventKey, string>> = {
  en: {
    advance_released: "HarvestLock: Your advance has been released. Contact your cooperative to collect it.",
    checkpoint_marked: "HarvestLock: Warehouse checkpoint confirmed. Your next advance stage is now open.",
    delivery_confirmed: "HarvestLock: Delivery confirmed for {quantity} units. Settlement is being prepared.",
    dispute_flagged: "HarvestLock: A dispute has been flagged. Actions are paused until it is resolved.",
    dispute_resolved: "HarvestLock: The dispute has been resolved. Normal processing has resumed.",
    settlement_complete: "HarvestLock: Settlement is complete. Funds have been sent to your cooperative.",
    allocation_recorded: "HarvestLock: Your share is {sharePercent}% of this delivery. Dial {ussdCode}, enter PIN {pin} to verify.",
  },
  yo: {
    advance_released: "HarvestLock: A ti san owó ìṣáájú rẹ. Kàn sí ẹgbẹ́ alájọṣepọ̀ rẹ láti gbà á.",
    checkpoint_marked: "HarvestLock: A ti fọwọ́ sí àyẹ̀wò ilé ìpamọ́ ọjà. Ìpele owó ìṣáájú rẹ tó kàn ti ṣí.",
    delivery_confirmed: "HarvestLock: A ti fọwọ́ sí ìfijíṣẹ́ ẹyọ {quantity}. A ń ṣètò ìsanwó ìkẹyìn.",
    dispute_flagged: "HarvestLock: A ti gbé àríyànjiyàn dìde. Gbogbo ìgbésẹ̀ dúró títí a ó fi yanjú rẹ̀.",
    dispute_resolved: "HarvestLock: A ti yanjú àríyànjiyàn náà. Iṣẹ́ ti padà bọ̀ sípò.",
    settlement_complete: "HarvestLock: Ìsanwó ìkẹyìn ti parí. A ti fi owó ránṣẹ́ sí ẹgbẹ́ alájọṣepọ̀ rẹ.",
    allocation_recorded: "HarvestLock: Ìpín rẹ jẹ́ {sharePercent}% nínú ìfijiṣẹ́ yìí. Pe {ussdCode}, tẹ PIN {pin} láti fẹsẹ̀ rẹ̀ múlẹ̀.",
  },
  ha: {
    advance_released: "HarvestLock: An saki kuɗin gabanku. Ku tuntuɓi ƙungiyarku ta haɗin gwiwa don karɓa.",
    checkpoint_marked: "HarvestLock: An tabbatar da binciken rumbun ajiya. Mataki na gaba na kuɗin gabanku ya buɗe.",
    delivery_confirmed: "HarvestLock: An tabbatar da isar da kaya guda {quantity}. Ana shirya biyan ƙarshe.",
    dispute_flagged: "HarvestLock: An tayar da takaddama. An dakatar da ayyuka har sai an warware ta.",
    dispute_resolved: "HarvestLock: An warware takaddamar. Ayyuka sun ci gaba kamar yadda aka saba.",
    settlement_complete: "HarvestLock: An kammala biyan ƙarshe. An tura kuɗin zuwa ƙungiyarku ta haɗin gwiwa.",
    allocation_recorded: "HarvestLock: Rabonka shine {sharePercent}% na wannan isarwa. Kira {ussdCode}, shigar da PIN {pin} don tabbatarwa.",
  },
  ig: {
    advance_released: "HarvestLock: Ewepụtala ego nkwado gị. Kpọtụrụ otu gị ka i nweta ya.",
    checkpoint_marked: "HarvestLock: Ekwenyere ebe nlele ụlọ nkwakọba. Ogbo ego ọzọ gị megheela.",
    delivery_confirmed: "HarvestLock: Ekwenyere nnyefe ngwaahịa {quantity}. A na-akwado nkwụghachi.",
    dispute_flagged: "HarvestLock: Ewelitela esemokwu. A kwụsịtụrụ omume niile ruo mgbe edozi ya.",
    dispute_resolved: "HarvestLock: Edoziela esemokwu ahụ. Usoro nkịtị amalitela ọzọ.",
    settlement_complete: "HarvestLock: Emechara nkwụghachi ụgwọ. Ezigara ego na otu gị.",
    allocation_recorded: "HarvestLock: Òkè gị bụ {sharePercent}% nke nnyefe a. Kpọọ {ussdCode}, tinye PIN {pin} iji kwenye ya.",
  },
};

export function isSmsLocale(value: unknown): value is SmsLocale {
  return typeof value === "string" && (SMS_LOCALES as readonly string[]).includes(value);
}

export const MAX_SMS_SEGMENTS = 2;

const GSM7_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\x1BÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);
const GSM7_EXTENDED = new Set("^{}\\[~]|€");

export interface SmsSegmentInfo {
  encoding: "GSM-7" | "UCS-2";
  /** Septets for GSM-7 (extended chars count as 2), UTF-16 code units for UCS-2. */
  length: number;
  segments: number;
}

/**
 * Measures SMS encoding and segment count according to GSM 03.38 / 3GPP TS 23.038.
 * GSM-7: 160 septets for 1 segment, 153 septets per segment for multi-part.
 * UCS-2: 70 code units for 1 segment, 67 code units per segment for multi-part.
 */
export function measureSmsSegments(text: string): SmsSegmentInfo {
  let septets = 0;
  let isGsm7 = true;

  for (const ch of text) {
    if (GSM7_BASIC.has(ch)) {
      septets += 1;
    } else if (GSM7_EXTENDED.has(ch)) {
      septets += 2;
    } else {
      isGsm7 = false;
      break;
    }
  }

  if (isGsm7) {
    const segments = septets <= 160 ? 1 : Math.ceil(septets / 153);
    return { encoding: "GSM-7", length: septets, segments };
  }

  const length = text.length;
  const segments = length <= 70 ? 1 : Math.ceil(length / 67);
  return { encoding: "UCS-2", length, segments };
}

const formatterCache = new Map<string, IntlMessageFormat>();

function getFormatter(locale: SmsLocale, eventKey: SmsEventKey): IntlMessageFormat {
  const cacheKey = `${locale}:${eventKey}`;
  let formatter = formatterCache.get(cacheKey);
  if (!formatter) {
    formatter = new IntlMessageFormat(SMS_TEMPLATES[locale][eventKey], locale);
    formatterCache.set(cacheKey, formatter);
  }
  return formatter;
}

/**
 * Renders one message via ICU MessageFormat. `{quantity}` is the only
 * placeholder the reviewed copy uses; docs/sms-templates.md asks for a
 * short, grouped integer ("1,200"), never a decimal.
 */
export function renderSms(
  locale: SmsLocale,
  eventKey: SmsEventKey,
  vars: { quantity?: number; sharePercent?: string; ussdCode?: string; pin?: string } = {},
): string {
  const quantity = Number.isFinite(vars.quantity)
    ? Math.trunc(vars.quantity as number).toLocaleString("en-US")
    : "";
  const formatted = getFormatter(locale, eventKey).format({
    quantity,
    sharePercent: vars.sharePercent ?? "",
    ussdCode: vars.ussdCode ?? "",
    pin: vars.pin ?? "",
  });
  return typeof formatted === "string" ? formatted : String(formatted);
}

/** `share_bps` (0-10000) as the two-decimal percentage string the templates expect, e.g. 1250 -> "12.50". */
export function shareBpsToPercent(shareBps: number): string {
  return (shareBps / 100).toFixed(2);
}
