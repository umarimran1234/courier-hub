import { PaymentState, Prisma, ShipmentStatus } from '@prisma/client';
import { PaymentInfo } from '../couriers/courier.types';

/** The parts of a saved parcel that decide what its payment state is. */
export interface PaymentSubject {
  status: ShipmentStatus;
  codAmount: number | null;
  paymentState: PaymentState | null;
  paidAmount: number | null;
  paidAt: Date | null;
  paymentRef: string | null;
  feeAmount: number | null;
  paymentRaw: Prisma.JsonValue | null;
}

/** Cash is only due on a delivered parcel that was booked with cash to collect. */
export function paymentDue(s: Pick<PaymentSubject, 'status' | 'codAmount'>): boolean {
  return s.status === ShipmentStatus.DELIVERED && (s.codAmount ?? 0) > 0;
}

function cleaned(detail: Record<string, unknown> | undefined): Prisma.InputJsonValue | undefined {
  if (!detail) return undefined;
  const entries = Object.entries(detail).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return entries.length ? (Object.fromEntries(entries) as Prisma.InputJsonValue) : undefined;
}

/**
 * The columns to save after the courier said something about a parcel's payment.
 *  - A courier field that is missing never wipes a saved one.
 *  - PAID is never taken back by a later reply that is silent about it.
 *  - A delivered cash parcel with no payout yet is PENDING; anything else has no payment state.
 * `asked` is true when this reply came from a payment check (it moves `paymentCheckedAt`).
 */
export function paymentUpdate(s: PaymentSubject, info: PaymentInfo | undefined, asked: boolean, now = new Date()): Prisma.ShipmentUpdateInput {
  const out: Prisma.ShipmentUpdateInput = {};
  if (asked) out.paymentCheckedAt = now;

  const paid = info?.paid === true || s.paymentState === PaymentState.PAID;
  const due = paymentDue(s);
  let state: PaymentState | null = s.paymentState;
  if (paid) state = PaymentState.PAID;
  else if (due) state = PaymentState.PENDING;
  if (state !== s.paymentState) out.paymentState = state;

  if (info?.amountPaid !== undefined && info.amountPaid !== s.paidAmount) out.paidAmount = info.amountPaid;
  if (info?.paidAt && info.paidAt.getTime() !== s.paidAt?.getTime()) out.paidAt = info.paidAt;
  if (info?.reference && info.reference !== s.paymentRef) out.paymentRef = info.reference;
  if (info?.fees !== undefined && info.fees !== s.feeAmount) out.feeAmount = info.fees;
  const detail = cleaned(info?.detail);
  if (detail) out.paymentRaw = { ...((s.paymentRaw as Record<string, unknown> | null) ?? {}), ...(detail as Record<string, unknown>) } as Prisma.InputJsonValue;
  return out;
}

/** The merchant-facing view of the saved payment columns. Null when the courier has said nothing about money. */
export function paymentView(s: Partial<PaymentSubject> & { paymentCheckedAt?: Date | null }) {
  if (!s.paymentState && s.feeAmount == null && !s.paymentRaw && !s.paymentRef) return null;
  return {
    /** PENDING (delivered, not paid out yet), PAID, or null (no cash due, e.g. prepaid or returned). */
    state: s.paymentState ?? null,
    paid: s.paymentState === PaymentState.PAID,
    amountPaid: s.paidAmount ?? null,
    paidAt: s.paidAt ?? null,
    reference: s.paymentRef ?? null,
    courierFees: s.feeAmount ?? null,
    lastCheckedAt: s.paymentCheckedAt ?? null,
    courierDetail: s.paymentRaw ?? null,
  };
}
