import { PaymentStatus } from '@prisma/client';

export interface PaidAtOptions {
  /**
   * Whether a change to `paid` sets paidAt to now. True for hand edits (a person marks
   * the invoice paid now). False for extraction: reading `paid` on an invoice only says
   * it was paid at some point, and the upload time is not the payment date.
   */
  setOnPaid: boolean;
  now?: Date;
}

/**
 * paidAt follows paymentStatus: set to now when a person marks the invoice paid, cleared
 * whenever it stops being paid, and left alone otherwise, so an unrelated edit never moves
 * an existing date. Invoices read as paid by extraction, and old invoices marked paid
 * before this rule (no backfill), have no date; analytics leaves them out of DPO.
 *
 * @param previous paymentStatus stored now
 * @param next paymentStatus about to be written; undefined = not part of this change
 * @returns the paidAt change to merge into the update, or {} for none
 */
export function paidAtChange(
  previous: PaymentStatus | null,
  next: PaymentStatus | null | undefined,
  { setOnPaid, now = new Date() }: PaidAtOptions,
): { paidAt?: Date | null } {
  if (next === undefined || next === previous) return {};
  if (next === PaymentStatus.paid) return setOnPaid ? { paidAt: now } : {};
  if (previous === PaymentStatus.paid) return { paidAt: null };
  return {};
}
