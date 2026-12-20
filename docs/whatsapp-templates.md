# WhatsApp templates (issue #548)

> **Status:** Draft, not yet submitted for Meta template approval.
> **Used by:** `api/src/whatsapp/provider.ts`'s `WHATSAPP_TEMPLATE_NAMES`.

WhatsApp Business API cannot send free-form text to a member who has not
messaged the business number first (Meta's "24-hour customer service
window"). Every outbound notification here has to go through a pre-approved
**template message** instead -- that is why this adapter's `send()` takes a
template name and a list of body parameters, never raw text, unlike the SMS
provider.

## What gets submitted

One template per SMS event key (see `docs/sms-templates.md`'s event
coverage table), body text identical to the English SMS copy with the
`{{1}}` placeholder standing in for whatever that message's own
placeholder is (`{quantity}`, or `{sharePercent}`/`{pin}` for
`allocation_recorded` -- submitted as additional numbered placeholders, one
per parameter):

| Template name | Category | Body (English) |
| --- | --- | --- |
| `harvestlock_advance_released` | UTILITY | Your advance has been released. Contact your cooperative to collect it. |
| `harvestlock_checkpoint_marked` | UTILITY | Warehouse checkpoint confirmed. Your next advance stage is now open. |
| `harvestlock_delivery_confirmed` | UTILITY | Delivery confirmed for {{1}} units. Settlement is being prepared. |
| `harvestlock_dispute_flagged` | UTILITY | A dispute has been flagged. Actions are paused until it is resolved. |
| `harvestlock_dispute_resolved` | UTILITY | The dispute has been resolved. Normal processing has resumed. |
| `harvestlock_settlement_complete` | UTILITY | Settlement is complete. Funds have been sent to your cooperative. |

Submitted once per language (English baseline here; Yoruba/Hausa/Igbo copy
is the same reviewed strings as `docs/sms-templates.{yoruba,hausa,igbo}.md`)
under Meta's WhatsApp Manager, category `UTILITY` (transactional status
updates to an existing relationship, not marketing) -- that category has a
materially faster and cheaper approval path than `MARKETING`.

`allocation_recorded`'s entitlement message (issue #551) is deliberately
**not** in this table: it carries a one-time PIN, and WhatsApp template
approval explicitly disallows sending authentication codes/PINs through a
`UTILITY`/`MARKETING` template (that is what the separate `AUTHENTICATION`
category and Meta's own one-time-password template type are for, not yet
integrated here). Until that is done, an `allocation_recorded` message is
always sent over SMS regardless of the member's `channel` preference --
`notifications.ts`'s `WHATSAPP_TEMPLATE_NAMES` map has no entry for it, so
`deliverPendingMessages` falls through to the SMS provider unconditionally
for that one event.

## Fallback

`allocation_members.channel` defaults to `'sms'`; a member who sets it to
`'whatsapp'` still gets SMS whenever the WhatsApp send itself throws (an
unapproved template, a messaging-limit tier exceeded, or a transient Cloud
API error) -- see `deliverPendingMessages` in `api/src/notifications.ts`
and `test/whatsappChannel.test.ts` for the fallback behaviour under test.

## Before first real use

- Submit the table above (plus the three translations) for approval under
  the WhatsApp Business Account this deployment's `WHATSAPP_PHONE_NUMBER_ID`
  belongs to, and confirm the approved names exactly match
  `WHATSAPP_TEMPLATE_NAMES`.
- Confirm the sending number's messaging-limit tier covers the pilot's
  member count.
- Decide on an `AUTHENTICATION`-category template (or another channel) for
  the PIN message before enabling WhatsApp for any member who hasn't
  already received their PIN by SMS.
