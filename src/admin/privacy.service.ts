import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class PrivacyService {
  constructor(private prisma: PrismaService) {}

  /**
   * Removes name, phone, address, receiver and the courier's raw answers. Order number, status and amounts stay for the
   * merchant's accounts. Parcels still on their way are left alone and listed: the courier needs them, so ask again later.
   */
  async redactOrders(tenantId: string, orderRefs: string[]) {
    return this.prisma.$transaction(async (tx) => {
      const mine = { tenantId, orderRef: { in: orderRefs } };
      const pending = await tx.shipment.findMany({ where: { ...mine, isTerminal: false }, select: { orderRef: true } });
      const unconfirmed = await tx.bookingAttempt.findMany({ where: { ...mine, lockKey: { not: null } }, select: { orderRef: true } });
      const done = await tx.shipment.findMany({ where: { ...mine, isTerminal: true }, select: { id: true } });
      const ids = done.map((s) => s.id);
      await tx.shipment.updateMany({
        where: { id: { in: ids } },
        data: {
          consigneeName: null, consigneePhone: null, city: null, receiverName: null, labelUrl: null,
          parcel: Prisma.DbNull, bookingRaw: Prisma.DbNull, redactedAt: new Date(),
        },
      });
      await tx.shipmentEvent.updateMany({ where: { shipmentId: { in: ids } }, data: { note: null } });
      const held = [...new Set([...pending, ...unconfirmed].map((r) => r.orderRef!))];
      await tx.bookingAttempt.updateMany({
        where: { tenantId, orderRef: { in: orderRefs, notIn: held }, lockKey: null },
        data: { details: {}, labelUrl: null, error: null },
      });
      return { redacted: ids.length, stillInProgress: held };
    });
  }
}
