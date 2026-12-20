import { describe, it, expect } from "vitest";
import {
  SMS_EVENT_KEYS,
  SMS_LOCALES,
  MAX_SMS_SEGMENTS,
  measureSmsSegments,
  renderSms,
} from "../src/sms/templates.js";

describe("SMS ICU MessageFormat templates", () => {
  const edgeQuantities: Array<number | undefined> = [
    undefined,
    0,
    1,
    2,
    999,
    1_200,
    1_200.7,
    1_200_000,
  ];

  it("renders every template in all four locales within the segment budget", () => {
    for (const locale of SMS_LOCALES) {
      for (const eventKey of SMS_EVENT_KEYS) {
        for (const quantity of edgeQuantities) {
          const rendered = renderSms(locale, eventKey, { quantity });
          expect(rendered.length).toBeGreaterThan(0);
          expect(rendered).not.toContain("{quantity}");

          const info = measureSmsSegments(rendered);
          expect(
            info.segments,
            `${locale}/${eventKey} (quantity=${String(quantity)}, encoding=${info.encoding}, len=${info.length}) exceeded ${MAX_SMS_SEGMENTS} segments`,
          ).toBeLessThanOrEqual(MAX_SMS_SEGMENTS);
        }
      }
    }
  });

  it("detects GSM-7 vs UCS-2 encoding accurately", () => {
    const gsm = measureSmsSegments("HarvestLock: Your advance has been released.");
    expect(gsm.encoding).toBe("GSM-7");
    expect(gsm.segments).toBe(1);

    const ucs2 = measureSmsSegments("HarvestLock: A ti san owó ìṣáájú rẹ.");
    expect(ucs2.encoding).toBe("UCS-2");
    expect(ucs2.segments).toBe(1);
  });

  it("formats integer quantities without decimals", () => {
    expect(renderSms("en", "delivery_confirmed", { quantity: 1200.7 })).toBe(
      "HarvestLock: Delivery confirmed for 1,200 units. Settlement is being prepared.",
    );
  });
});
