import { z } from 'zod';

export const EmailDraft = z
  .object({
    to: z.array(z.email().max(254)).max(50),
    cc: z.array(z.email().max(254)).max(50).optional(),
    bcc: z.array(z.email().max(254)).max(50).optional(),
    subject: z
      .string()
      .trim()
      .min(1)
      .max(998)
      .regex(/^[^\r\n]+$/),
    body: z.string().trim().min(1).max(24_000),
  })
  .refine((draft) => draft.to.length + (draft.cc?.length ?? 0) + (draft.bcc?.length ?? 0) > 0);
export type EmailDraft = z.infer<typeof EmailDraft>;

export const SendEmail = z.object({
  idempotencyKey: z.uuid(),
  senderEmail: z.email().max(254),
  draft: EmailDraft,
});

export const EmailReceipt = z.object({
  messageId: z.string().min(1).max(200),
  senderEmail: SendEmail.shape.senderEmail,
});
export type EmailReceipt = z.infer<typeof EmailReceipt>;

export const GmailSenders = z.array(
  z.object({
    deviceId: z.uuid(),
    deviceName: z.string(),
    connectionId: z.uuid(),
    email: SendEmail.shape.senderEmail,
    name: z.string(),
    avatarUrl: z.url({ protocol: /^https$/ }).optional(),
    available: z.boolean(),
    unavailableReason: z.string().optional(),
  }),
);
export type GmailSender = z.infer<typeof GmailSenders>[number];
