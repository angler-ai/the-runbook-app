// Delivery of sign-in codes. Never log a code, an address or a provider error.

export interface CodeMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type MailKind = 'sign-in' | 'notification';

export interface MailTransport {
  /** Rejects when the message was not accepted; the caller then voids the code. */
  send(message: CodeMessage, otp: string, kind?: MailKind): Promise<void>;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function codeMessage(from: string, to: string, otp: string): CodeMessage {
  return {
    from,
    to,
    subject: `${otp} is your The Runbook sign-in code`,
    text: `Your The Runbook sign-in code is ${otp}. It expires in 10 minutes and works once.\n\nIf you did not request this code, you can ignore this email.`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:440px;margin:auto;padding:24px"><p>Your The Runbook sign-in code:</p><p style="font-size:32px;letter-spacing:8px;font-weight:700">${escapeHtml(otp)}</p><p style="color:#555">It expires in 10 minutes and works once. If you did not request this code, you can ignore this email.</p></div>`,
  };
}

/** The subset of nodemailer's `createTransport` this module needs. */
export type CreateSmtpTransport = (url: string) => { sendMail(message: CodeMessage): Promise<unknown> };

export function smtpTransport(createTransport: CreateSmtpTransport, smtpUrl: string): MailTransport {
  const mailer = createTransport(smtpUrl);
  return {
    async send(message) {
      await mailer.sendMail(message);
    },
  };
}

/**
 * Test-only (D48): appends one JSON line per code to a file, for e2e tests and
 * local development. config.ts refuses it unless RUNBOOK_ORIGIN is loopback.
 * Line format: {"at": ISO-8601, "to": email, "type": "sign-in", "code": "123456", "subject": string}
 */
export function captureTransport(file: string, appendLine: (file: string, line: string) => Promise<void>): MailTransport {
  return {
    async send(message, otp, kind = 'sign-in') {
      const line = JSON.stringify({ at: new Date().toISOString(), to: message.to, type: kind, code: otp, subject: message.subject });
      await appendLine(file, `${line}\n`);
    },
  };
}
