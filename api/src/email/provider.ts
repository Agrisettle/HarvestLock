import nodemailer from "nodemailer";
import { ConfigurationError } from "../errors.js";

/**
 * The email counterpart of src/sms/provider.ts: the one narrow
 * interface the deadline scheduler (#544) needs, with the same
 * log-by-default contract — "log" sends NOTHING and writes a redacted
 * line, so local development and CI can never mail real parties.
 * Real delivery is an explicit EMAIL_PROVIDER=smtp decision needing
 * the SMTP_* values; a misconfigured real provider fails at boot
 * (ConfigurationError) rather than silently falling back to log.
 */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<{ messageId: string | null }>;
}

export class LogEmailProvider implements EmailProvider {
  readonly name = "log";
  constructor(private readonly log: (msg: string) => void = (msg) => console.log(msg)) {}
  async send(message: EmailMessage): Promise<{ messageId: string | null }> {
    const [local] = message.to.split("@");
    this.log(
      `[email:log] to=${(local ?? "").slice(0, 2)}***@*** subject=${JSON.stringify(message.subject)} chars=${message.text.length}`,
    );
    return { messageId: null };
  }
}

export class SmtpEmailProvider implements EmailProvider {
  readonly name = "smtp";
  private readonly transporter: ReturnType<typeof nodemailer.createTransport>;
  constructor(
    private readonly opts: { host: string; port: number; secure: boolean; user?: string; pass?: string; from: string },
  ) {
    this.transporter = nodemailer.createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.secure,
      auth: opts.user ? { user: opts.user, pass: opts.pass } : undefined,
    });
  }

  async send(message: EmailMessage): Promise<{ messageId: string | null }> {
    const info = await this.transporter.sendMail({
      from: this.opts.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
    });
    return { messageId: info.messageId ?? null };
  }
}

export function emailProviderFromEnv(env: NodeJS.ProcessEnv = process.env): EmailProvider {
  const name = (env.EMAIL_PROVIDER ?? "log").trim().toLowerCase();
  if (name === "" || name === "log") return new LogEmailProvider();
  if (name === "smtp") {
    const host = env.SMTP_HOST?.trim();
    const from = env.SMTP_FROM?.trim();
    if (!host || !from) {
      throw new ConfigurationError("EMAIL_PROVIDER=smtp needs SMTP_HOST and SMTP_FROM");
    }
    const port = Number(env.SMTP_PORT ?? 587);
    if (!Number.isInteger(port) || port <= 0) {
      throw new ConfigurationError(`SMTP_PORT must be a positive integer, got ${env.SMTP_PORT}`);
    }
    return new SmtpEmailProvider({
      host,
      port,
      secure: env.SMTP_SECURE?.trim().toLowerCase() === "true" || port === 465,
      user: env.SMTP_USER?.trim() || undefined,
      pass: env.SMTP_PASS || undefined,
      from,
    });
  }
  throw new ConfigurationError(`unknown EMAIL_PROVIDER "${name}" (expected "log" or "smtp")`);
}
