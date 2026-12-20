import { describe, it, expect, vi } from "vitest";
import {
  LogWhatsAppProvider,
  MetaWhatsAppProvider,
  whatsAppProviderFromEnv,
  WHATSAPP_TEMPLATE_NAMES,
} from "../src/whatsapp/provider.js";
import { ConfigurationError } from "../src/errors.js";

/** Issue #548: WhatsApp Business API adapter, same shape/tests as sms/provider.ts's Termii coverage. */

describe("WhatsApp providers", () => {
  it("defaults to the log provider, which sends nothing and redacts the number", async () => {
    expect(whatsAppProviderFromEnv({})).toBeInstanceOf(LogWhatsAppProvider);
    const lines: string[] = [];
    await new LogWhatsAppProvider((l) => lines.push(l)).send("2348031234567", "harvestlock_advance_released", ["12.50"]);
    expect(lines[0]).toContain("***4567");
    expect(lines[0]).not.toContain("2348031234567");
  });

  it("refuses WHATSAPP_PROVIDER=cloud without credentials, and unknown providers", () => {
    expect(() => whatsAppProviderFromEnv({ WHATSAPP_PROVIDER: "cloud" })).toThrow(ConfigurationError);
    expect(() => whatsAppProviderFromEnv({ WHATSAPP_PROVIDER: "pigeon-post" })).toThrow(ConfigurationError);
    expect(
      whatsAppProviderFromEnv({
        WHATSAPP_PROVIDER: "cloud",
        WHATSAPP_ACCESS_TOKEN: "token",
        WHATSAPP_PHONE_NUMBER_ID: "123",
      }),
    ).toBeInstanceOf(MetaWhatsAppProvider);
  });

  it("calls the Cloud API's documented template-message body", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: "wamid.abc" }] }), { status: 200 }));
    const provider = new MetaWhatsAppProvider({
      accessToken: "secret-token",
      phoneNumberId: "123456",
      baseUrl: "https://graph.facebook.com/v21.0/",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(await provider.send("2348031234567", "harvestlock_advance_released", ["12.50"])).toEqual({
      messageId: "wamid.abc",
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://graph.facebook.com/v21.0/123456/messages");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret-token");
    expect(JSON.parse(init.body as string)).toEqual({
      messaging_product: "whatsapp",
      to: "2348031234567",
      type: "template",
      template: {
        name: "harvestlock_advance_released",
        language: { code: "en" },
        components: [{ type: "body", parameters: [{ type: "text", text: "12.50" }] }],
      },
    });
  });

  it("surfaces a Cloud API rejection without leaking the access token", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: { message: "Template not approved" } }), { status: 400 }),
    );
    const provider = new MetaWhatsAppProvider({
      accessToken: "secret-token",
      phoneNumberId: "123456",
      baseUrl: "https://graph.facebook.com/v21.0",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const err = await provider.send("2348031234567", "harvestlock_advance_released", []).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Template not approved");
    expect((err as Error).message).not.toContain("secret-token");
  });

  it("has a template name for every SMS event key that notifications.ts can fall back from", () => {
    for (const key of ["advance_released", "checkpoint_marked", "delivery_confirmed", "dispute_flagged", "dispute_resolved", "settlement_complete"]) {
      expect(WHATSAPP_TEMPLATE_NAMES[key]).toMatch(/^harvestlock_/);
    }
  });
});
