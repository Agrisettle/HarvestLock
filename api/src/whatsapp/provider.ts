import { randomUUID } from "node:crypto";
import { ConfigurationError } from "../errors.js";

/**
 * Issue #548. Deliberately the same narrow shape as sms/provider.ts's
 * SmsProvider: the notification pipeline (see notifications.ts) picks
 * whichever of the two it needs per member and falls back to SMS if
 * this one throws, so both interfaces stay this close on purpose.
 */
export interface WhatsAppProvider {
  readonly name: string;
  /**
   * `to` is digits-only international format (e.g. 2348012345678).
   * `templateName`/`params` address an approved WhatsApp message
   * template -- WhatsApp Business API cannot send free-form text to a
   * user who has not messaged first, so every outbound notification has
   * to go through a template, never `text`. Throws on rejection.
   */
  send(
    to: string,
    templateName: string,
    params: string[],
  ): Promise<{ messageId: string | null }>;
}

/** Same role as sms/provider.ts's LogSmsProvider: the safe default everywhere a real key isn't configured. */
export class LogWhatsAppProvider implements WhatsAppProvider {
  readonly name = "log";
  constructor(private readonly log: (msg: string) => void = (msg) => console.log(msg)) {}
  async send(to: string, templateName: string, params: string[]): Promise<{ messageId: string | null }> {
    this.log(`[whatsapp:log] to=***${to.slice(-4)} template=${templateName} params=${JSON.stringify(params)}`);
    return { messageId: `log-${randomUUID()}` };
  }
}

/**
 * Meta's WhatsApp Cloud API (https://developers.facebook.com/docs/whatsapp/
 * cloud-api/reference/messages) -- `POST /{phone-number-id}/messages`
 * with a bearer access token, sending an approved template message.
 *
 * Not yet verified against a live Meta app or an approved template (that
 * approval is itself part of this issue's acceptance criteria -- see
 * docs/whatsapp-templates.md). Before first real use: confirm the four
 * language templates are approved under the exact names
 * `WHATSAPP_TEMPLATE_<EVENT_KEY>`, and that the sending number is on a
 * tier whose messaging limit covers the member count.
 */
export class MetaWhatsAppProvider implements WhatsAppProvider {
  readonly name = "whatsapp-cloud";
  constructor(
    private readonly opts: {
      accessToken: string;
      phoneNumberId: string;
      baseUrl: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async send(to: string, templateName: string, params: string[]): Promise<{ messageId: string | null }> {
    const doFetch = this.opts.fetchImpl ?? fetch;
    const res = await doFetch(
      `${this.opts.baseUrl.replace(/\/+$/, "")}/${this.opts.phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.opts.accessToken}`,
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to,
          type: "template",
          template: {
            name: templateName,
            language: { code: "en" },
            components: params.length
              ? [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }]
              : [],
          },
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // Non-JSON error page; status code below is still decisive.
    }
    if (!res.ok) {
      // Never echo the request (it carries the access token); only the
      // gateway's own error description.
      const message = (body as { error?: { message?: unknown } })?.error?.message;
      throw new Error(
        `whatsapp cloud api rejected the message: HTTP ${res.status}${typeof message === "string" ? ` -- ${message}` : ""}`,
      );
    }
    const messageId = (body as { messages?: { id?: unknown }[] })?.messages?.[0]?.id;
    return { messageId: typeof messageId === "string" ? messageId : null };
  }
}

/**
 * Same fail-loudly contract as smsProviderFromEnv: an explicit
 * WHATSAPP_PROVIDER=cloud with missing credentials is a ConfigurationError
 * at boot, never a silent fallback to the log provider.
 */
export function whatsAppProviderFromEnv(env: NodeJS.ProcessEnv = process.env): WhatsAppProvider {
  const name = (env.WHATSAPP_PROVIDER ?? "log").trim().toLowerCase();
  if (name === "" || name === "log") return new LogWhatsAppProvider();
  if (name === "cloud") {
    const accessToken = env.WHATSAPP_ACCESS_TOKEN?.trim();
    const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
    if (!accessToken || !phoneNumberId) {
      throw new ConfigurationError("WHATSAPP_PROVIDER=cloud needs WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID");
    }
    return new MetaWhatsAppProvider({
      accessToken,
      phoneNumberId,
      baseUrl: env.WHATSAPP_BASE_URL?.trim() || "https://graph.facebook.com/v21.0",
    });
  }
  throw new ConfigurationError(`unknown WHATSAPP_PROVIDER "${name}" (expected "log" or "cloud")`);
}

/**
 * Approved WhatsApp template name for each SMS event key -- see
 * docs/whatsapp-templates.md for the submitted copy. Kept as a fixed
 * mapping (not reusing SMS_EVENT_KEYS' strings directly as template
 * names) because Meta's template-name charset and the review process are
 * independent of this app's own event vocabulary.
 */
export const WHATSAPP_TEMPLATE_NAMES: Record<string, string> = {
  advance_released: "harvestlock_advance_released",
  checkpoint_marked: "harvestlock_checkpoint_marked",
  delivery_confirmed: "harvestlock_delivery_confirmed",
  dispute_flagged: "harvestlock_dispute_flagged",
  dispute_resolved: "harvestlock_dispute_resolved",
  settlement_complete: "harvestlock_settlement_complete",
};
