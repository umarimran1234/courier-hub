import { Body, Controller, HttpCode, InternalServerErrorException, Logger, NotFoundException, Param, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import { CourierRegistry } from '../couriers/courier.registry';
import { CourierAdapter } from '../couriers/courier.types';
import { PrismaService } from '../prisma/prisma.service';
import { ShipmentsService } from '../shipments/shipments.service';

/**
 * Inbound courier push updates (Leopards Push API, Trax Shipment Status Subscription).
 * Give the courier this URL:  POST https://<host>/v1/webhooks/<leopards|trax>/<account.webhookToken>
 * The unguessable per-account token authenticates the call.
 * Leopards documents its own replies (202 / 401 / 400). Others get 200 for anything readable, so they don't
 * retry-storm. If an update could not be saved the answer is 500; sending the batch again is safe.
 */
@Controller('v1/webhooks')
export class WebhooksController {
  private log = new Logger('Webhooks');

  constructor(private prisma: PrismaService, private registry: CourierRegistry, private shipments: ShipmentsService) {}

  @Post(':courier/:token')
  @HttpCode(200)
  async receive(@Param('courier') courierParam: string, @Param('token') token: string, @Body() body: any, @Res({ passthrough: true }) res: Response) {
    const courier = this.registry.parse(courierParam);
    const adapter = this.registry.get(courier);
    const reply = (outcome: Parameters<NonNullable<CourierAdapter['webhookReply']>>[0], errors: string[], otherwise: unknown) => {
      const own = adapter.webhookReply?.(outcome, errors);
      if (!own) return otherwise;
      res.status(own.status);
      return own.body;
    };

    const account = await this.prisma.courierAccount.findUnique({ where: { webhookToken: token } });
    if (!account || account.deletedAt || account.courier !== courier) {
      if (adapter.webhookReply) return reply('unauthorized', ['Unknown address'], null);
      throw new NotFoundException();
    }
    if (!adapter.parseWebhook) return { ok: true, ignored: 'courier has no webhook support' };

    const items: any[] = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [body];
    const events = items.flatMap((item) => {
      const ev = adapter.parseWebhook!(item);
      // Keys only: the values hold customers' details.
      if (!ev) this.log.warn(`${courier} webhook item not understood, fields: ${Object.keys(item ?? {}).join(', ').slice(0, 300) || 'none'}`);
      return ev ? [ev] : [];
    });
    if (items.length && !events.length) return reply('invalid', ['No readable status update'], { ok: true, applied: 0 });

    // Oldest first, so a batch holding several steps of one parcel ends on the latest.
    events.sort((a, b) => (a.occurredAt?.getTime() ?? Infinity) - (b.occurredAt?.getTime() ?? Infinity) || 0);
    let applied = 0;
    let failed = 0;
    for (const ev of events) {
      try {
        const shipment = await this.prisma.shipment.findFirst({ where: { tenantId: account.tenantId, courier, trackingNumber: ev.trackingNumber } });
        if (!shipment) continue;
        await this.shipments.applyWebhookEvent(shipment, ev);
        applied++;
      } catch (e) {
        failed++;
        this.log.error(`${courier} update for ${ev.trackingNumber} not saved: ${(e as Error).message}`);
      }
    }
    if (failed) throw new InternalServerErrorException(`${failed} update(s) not saved, please send again`);
    return reply('accepted', [], { ok: true, applied });
  }
}
