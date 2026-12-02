import { PaymentStatus } from '@prisma/client';

/**
 * paidAt follows paymentStatus: set to now when it becomes paid, cleared when it stops
 * being paid, and left alone otherwise, so an unrelated edit never moves an existing date.
 * Old invoices marked paid before this rule have no date (no backfill); analytics leaves
 * them out of DPO.
 *
 * @param previous paymentStatus stored now
 * @param next paymentStatus about to be written; undefined = not part of this change
 * @returns the paidAt change to merge into the update, or {} for none
 */
export function paidAtChange(
  previous: PaymentStatus | null,
  next: PaymentStatus | null | undefined,
  now: Date = new Date(),
): { paidAt?: Date | null } {
  if (next === undefined || next === previous) return {};
  if (next === PaymentStatus.paid) return { paidAt: now };
  if (previous === PaymentStatus.paid) return { paidAt: null };
  return {};
}
