import { z } from 'zod';

// Evolution 2.3.7 wraps BadRequestException arguments in response.message.
// Never persist arbitrary provider text: it can contain contacts, tokens or SQL.
const rejection = z.object({response:z.object({message:z.array(z.unknown()).length(1)})});
const missingRecipient = z.object({
  exists:z.literal(false), number:z.string().min(1).max(80),
  jid:z.string().regex(/^[1-9]\d{9,14}@s\.whatsapp\.net$/),
});

export function evolutionRejectionCode(status:number, body:unknown, recipient:string):string {
  const fallback=`HTTP_REJECTED_${status}`;
  if (status!==400) return fallback;
  const parsed=rejection.safeParse(body);
  if (!parsed.success) return fallback;
  const reason=parsed.data.response.message[0];
  if (reason==='Text is required') return `${fallback}_TEXT_REQUIRED`;
  const missing=missingRecipient.safeParse(reason);
  if (!missing.success) return fallback;
  const phone=recipient.replace(/@s\.whatsapp\.net$/,'');
  // Only identify the requested contact; do not infer Brazilian digit aliases.
  if (!/^[1-9]\d{9,14}$/.test(phone) ||
      (missing.data.number!==recipient && missing.data.number!==phone)) return fallback;
  return `${fallback}_RECIPIENT_NOT_ON_WHATSAPP`;
}
