import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Courier, PaymentState, Prisma, Shipment, ShipmentStatus, Tenant } from '@prisma/client';
import { AccountsService } from '../accounts/accounts.service';
import { CourierRegistry } from '../couriers/courier.registry';
import { ParcelDetails, PaymentInfo, StoredParcel, TERMINAL_STATUSES, TrackResult } from '../couriers/courier.types';
import { LabelData, renderLabels } from '../couriers/label';
import { CourierError } from '../couriers/courier.errors';
import { mapStatus } from '../couriers/status-mapper';
import { trackingLink } from '../couriers/tracking-link';
import { dateRange } from '../couriers/util';
import { NotifyService } from '../notify/notify.service';
import { PrismaService } from '../prisma/prisma.service';
import { paymentUpdate, paymentView } from './payment';
import { ListShipmentsQuery, PaymentSummaryQuery, TrackBulkDto } from './shipments.dto';

type ShipmentWithEvents = Shipment & { events?: unknown[] };

@Injectable()
export class ShipmentsService {
  private log = new Logger('Shipments');

  constructor(
    private prisma: PrismaService,
    private registry: CourierRegistry,
    private accounts: AccountsService,
    private notify: NotifyService,
  ) {}

  serialize(s: ShipmentWithEvents) {
    const { bookingRaw, courierMeta, paymentState, paidAmount, paidAt, paymentRef, feeAmount, paymentCheckedAt, paymentRaw, ...rest } = s as any;
    return {
      ...rest,
      trackingLink: trackingLink(rest.courier, rest.trackingNumber),
      payment: paymentView({ paymentState, paidAmount, paidAt, paymentRef, feeAmount, paymentCheckedAt, paymentRaw }),
    };
  }

  // ------------------------------------------------------------------ read

  async get(tenant: Tenant, id: string) {
    const s = await this.prisma.shipment.findFirst({ where: { id, tenantId: tenant.id }, include: { events: { orderBy: { occurredAt: 'asc' } } } });
    if (!s) throw new NotFoundException('Shipment not found');
    return this.serialize(s);
  }

  async list(tenant: Tenant, q: ListShipmentsQuery) {
    const where: Prisma.ShipmentWhereInput = { tenantId: tenant.id };
    if (q.courier) where.courier = this.registry.parse(q.courier);
    if (q.status) {
      const st = q.status.toUpperCase();
      if (!(st in ShipmentStatus)) throw new BadRequestException(`Unknown status "${q.status}". One of: ${Object.keys(ShipmentStatus).join(', ')}`);
      where.status = st as ShipmentStatus;
    }
    if (q.orderRef) where.orderRef = q.orderRef;
    if (q.trackingNumber) where.trackingNumber = q.trackingNumber;
    if (q.from || q.to) where.createdAt = dateRange(q.from, q.to);
    if (q.payment) {
      const p = q.payment.toUpperCase();
      if (p !== 'PAID' && p !== 'PENDING') throw new BadRequestException('payment must be PAID or PENDING');
      // A delivered cash parcel the courier hasn't been asked about yet counts as pending.
      where.AND = [p === 'PAID' ? { paymentState: PaymentState.PAID } : this.pendingWhere()];
    }
    const limit = q.limit ?? 50;
    const rows = await this.prisma.shipment.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((r) => this.serialize(r));
    return { items, nextCursor: hasMore ? items[items.length - 1].id : null };
  }

  // ------------------------------------------------------------------ money

  /** Delivered cash parcels the courier hasn't paid out (or hasn't been asked about yet). */
  private pendingWhere(): Prisma.ShipmentWhereInput {
    return { status: ShipmentStatus.DELIVERED, codAmount: { gt: 0 }, OR: [{ paymentState: null }, { paymentState: PaymentState.PENDING }] };
  }

  /** Save what the courier said about one parcel's money. `info` is empty when the courier had nothing to say. */
  async applyPayment(shipment: Shipment, info?: PaymentInfo): Promise<Shipment> {
    const data = paymentUpdate(shipment, info, true);
    return this.prisma.shipment.update({ where: { id: shipment.id }, data });
  }

  /** Ask the courier about this parcel's money now and save the answer. */
  async refreshPayment(tenant: Tenant, id: string) {
    const s = await this.prisma.shipment.findFirst({ where: { id, tenantId: tenant.id } });
    if (!s) throw new NotFoundException('Shipment not found');
    const adapter = this.registry.get(s.courier);
    if (!adapter.getPayments) throw new BadRequestException(`${s.courier} payments are not saved yet`);
    if (s.status !== ShipmentStatus.DELIVERED) throw new BadRequestException('Cash is only due once the parcel is delivered');
    const account = await this.accounts.forShipment(tenant.id, s.accountId, s.courier);
    const [row] = await adapter.getPayments(this.accounts.toContext(account), [s.trackingNumber]);
    const saved = await this.applyPayment(s, row?.payment);
    return { found: !!row, payment: this.serialize(saved).payment };
  }

  /**
   * COD money per courier, from what the couriers told us and we saved. `from`/`to` are the delivery date.
   * Pending covers parcels not yet asked about too (`neverChecked` says how many).
   */
  async paymentSummary(tenant: Tenant, q: PaymentSummaryQuery) {
    const where: Prisma.ShipmentWhereInput = { tenantId: tenant.id, status: ShipmentStatus.DELIVERED, codAmount: { gt: 0 } };
    if (q.courier) where.courier = this.registry.parse(q.courier);
    if (q.from || q.to) where.deliveredAt = dateRange(q.from, q.to);

    const [groups, unchecked, charged, payouts, noAmount] = await Promise.all([
      this.prisma.shipment.groupBy({
        by: ['courier', 'paymentState'],
        where,
        _count: { _all: true },
        _sum: { codAmount: true, paidAmount: true },
        _min: { deliveredAt: true },
      }),
      this.prisma.shipment.groupBy({ by: ['courier'], where: { ...where, paymentCheckedAt: null, NOT: { paymentState: PaymentState.PAID } }, _count: { _all: true } }),
      this.prisma.shipment.groupBy({ by: ['courier'], where: { tenantId: tenant.id, ...(q.courier ? { courier: where.courier } : {}), feeAmount: { not: null } }, _sum: { feeAmount: true } }),
      this.prisma.shipment.groupBy({
        by: ['courier', 'paymentRef'],
        where: { ...where, paymentState: PaymentState.PAID, paymentRef: { not: null } },
        _count: { _all: true },
        _sum: { codAmount: true, paidAmount: true },
        _max: { paidAt: true },
        orderBy: { _max: { paidAt: 'desc' } },
        take: 50,
      }),
      // PostEx says a parcel was paid but not how much.
      this.prisma.shipment.groupBy({ by: ['courier'], where: { ...where, paymentState: PaymentState.PAID, paidAmount: null }, _count: { _all: true } }),
    ]);

    const couriers = new Map<string, any>();
    const row = (c: Courier) => {
      if (!couriers.has(c)) {
        couriers.set(c, {
          courier: c,
          delivered: { parcels: 0, codAmount: 0 },
          paid: { parcels: 0, codAmount: 0, paidAmount: 0, parcelsWithoutAmount: 0 },
          pending: { parcels: 0, codAmount: 0, oldestDeliveredAt: null as Date | null, neverChecked: 0 },
          courierFees: 0,
        });
      }
      return couriers.get(c);
    };
    for (const g of groups) {
      const r = row(g.courier);
      const cod = g._sum.codAmount ?? 0;
      r.delivered.parcels += g._count._all;
      r.delivered.codAmount += cod;
      if (g.paymentState === PaymentState.PAID) {
        r.paid.parcels += g._count._all;
        r.paid.codAmount += cod;
        r.paid.paidAmount += g._sum.paidAmount ?? 0;
      } else {
        r.pending.parcels += g._count._all;
        r.pending.codAmount += cod;
        const oldest = g._min.deliveredAt;
        if (oldest && (!r.pending.oldestDeliveredAt || oldest < r.pending.oldestDeliveredAt)) r.pending.oldestDeliveredAt = oldest;
      }
    }
    for (const u of unchecked) row(u.courier).pending.neverChecked = u._count._all;
    for (const n of noAmount) row(n.courier).paid.parcelsWithoutAmount = n._count._all;
    for (const c of charged) if (couriers.has(c.courier)) row(c.courier).courierFees = Math.round((c._sum.feeAmount ?? 0) * 100) / 100;
    const out = [...couriers.values()];
    for (const r of out) {
      r.paid.paidAmount = Math.round(r.paid.paidAmount * 100) / 100;
    }
    return {
      couriers: out,
      payouts: payouts.map((p) => ({ courier: p.courier, reference: p.paymentRef, paidAt: p._max.paidAt, parcels: p._count._all, codAmount: p._sum.codAmount ?? 0, paidAmount: p._sum.paidAmount })),
    };
  }

  // ------------------------------------------------------------------ track

  /** Track by courier + tracking number. Works for shipments booked outside this platform too. */
  async liveTrack(tenant: Tenant, courierInput: string, trackingNumber: string, accountId?: string) {
    const courier = this.registry.parse(courierInput);
    const existing = await this.prisma.shipment.findFirst({ where: { tenantId: tenant.id, courier, trackingNumber } });
    const account =
      !accountId && existing
        ? await this.accounts.forShipment(tenant.id, existing.accountId, courier)
        : await this.accounts.resolve(tenant.id, courier, accountId);
    const result = await this.registry.get(courier).track(this.accounts.toContext(account), trackingNumber);

    if (existing) {
      await this.applyTrackResult(existing, result);
      return { stored: true, ...(await this.get(tenant, existing.id)), live: this.liveView(result) };
    }
    return { stored: false, courier, trackingLink: trackingLink(courier, trackingNumber), ...this.liveView(result) };
  }

  async refresh(tenant: Tenant, id: string) {
    const s = await this.prisma.shipment.findFirst({ where: { id, tenantId: tenant.id } });
    if (!s) throw new NotFoundException('Shipment not found');
    const account = await this.accounts.forShipment(tenant.id, s.accountId, s.courier);
    const result = await this.registry.get(s.courier).track(this.accounts.toContext(account), s.trackingNumber);
    await this.applyTrackResult(s, result);
    return this.get(tenant, id);
  }

  async trackBulk(tenant: Tenant, dto: TrackBulkDto) {
    // group by courier + account so each courier gets one batched call
    type Key = string;
    const groups = new Map<Key, { courier: Courier; accountId?: string; items: { idx: number; tn: string }[] }>();
    dto.items.forEach((it, idx) => {
      const courier = this.registry.parse(it.courier);
      const key = `${courier}:${it.accountId ?? ''}`;
      if (!groups.has(key)) groups.set(key, { courier, accountId: it.accountId, items: [] });
      groups.get(key)!.items.push({ idx, tn: it.trackingNumber });
    });

    const out: any[] = new Array(dto.items.length);
    for (const g of groups.values()) {
      try {
        const account = await this.accounts.resolve(tenant.id, g.courier, g.accountId);
        const results = await this.registry.get(g.courier).trackMany(this.accounts.toContext(account), g.items.map((i) => i.tn));
        for (let i = 0; i < g.items.length; i++) {
          const r = results[i];
          const stored = await this.prisma.shipment.findFirst({ where: { tenantId: tenant.id, courier: g.courier, trackingNumber: g.items[i].tn } });
          if (stored) await this.applyTrackResult(stored, r);
          out[g.items[i].idx] = { courier: g.courier, trackingLink: trackingLink(g.courier, g.items[i].tn), ...this.liveView(r), stored: !!stored, shipmentId: stored?.id };
        }
      } catch (e) {
        for (const i of g.items) out[i.idx] = { courier: g.courier, trackingNumber: i.tn, error: (e as Error).message };
      }
    }
    return { results: out };
  }

  // ------------------------------------------------------------------ cancel / label

  async cancel(tenant: Tenant, id: string, pickupAddressCode?: string) {
    const s = await this.prisma.shipment.findFirst({ where: { id, tenantId: tenant.id } });
    if (!s) throw new NotFoundException('Shipment not found');
    // Asking again after it was cancelled (the first answer was lost, or a second tab) is not a failure: it is cancelled.
    if (s.status === ShipmentStatus.CANCELLED) return { ok: true, message: 'Already cancelled', shipment: this.serialize(s) };
    if (s.isTerminal) throw new BadRequestException(`Shipment is already ${s.status} and cannot be cancelled`);
    const account = await this.accounts.forShipment(tenant.id, s.accountId, s.courier);
    const r = await this.registry.get(s.courier).cancel(this.accounts.toContext(account), s.trackingNumber, {
      meta: (s.courierMeta ?? undefined) as Record<string, string> | undefined,
      pickupAddressCode,
    });
    // The courier answered but didn't confirm the cancel: the parcel is still live, so nothing is marked here.
    if (!r.ok) throw new CourierError(s.courier, `Cancel not confirmed: ${r.message ?? 'the courier did not say it was cancelled'}`, { raw: r.raw });
    const prevStatus = s.status;
    const updated = await this.prisma.shipment.update({
      where: { id },
      data: {
        status: ShipmentStatus.CANCELLED,
        rawStatus: 'Cancelled',
        isTerminal: true,
        events: { create: [{ status: ShipmentStatus.CANCELLED, rawStatus: 'Cancelled by merchant', occurredAt: new Date() }] },
      },
    });
    await this.emitChange(updated, prevStatus);
    return { ok: r.ok, message: r.message, shipment: this.serialize(updated) };
  }

  async getLabel(tenant: Tenant, id: string): Promise<{ contentType: string; data: Buffer } | { url: string }> {
    const s = await this.prisma.shipment.findFirst({ where: { id, tenantId: tenant.id } });
    if (!s) throw new NotFoundException('Shipment not found');
    if (s.labelUrl) return { url: s.labelUrl };
    const adapter = this.registry.get(s.courier);
    const account = await this.accounts.forShipment(tenant.id, s.accountId, s.courier);
    const ctx = this.accounts.toContext(account);
    if (!adapter.labelData) return adapter.getLabel(ctx, s.trackingNumber);
    if (s.status === ShipmentStatus.CANCELLED) throw new BadRequestException('This shipment is cancelled, so it has no label');
    return { contentType: 'text/html; charset=utf-8', data: Buffer.from(renderLabels([await adapter.labelData(ctx, this.storedParcel(s))])) };
  }

  /**
   * Labels we draw come back as one printable page; labels the courier hosts (Leopards, Shiprocket) as links.
   * Parcels that have neither are listed with the reason.
   */
  async labels(tenant: Tenant, ids: string[]) {
    const pages: LabelData[] = [];
    const printed: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    const links: { id: string; trackingNumber: string; url: string }[] = [];
    for (const id of [...new Set(ids)]) {
      try {
        const s = await this.prisma.shipment.findFirst({ where: { id, tenantId: tenant.id } });
        if (!s) throw new NotFoundException('Shipment not found');
        if (s.status === ShipmentStatus.CANCELLED) throw new BadRequestException('Cancelled');
        if (s.labelUrl) {
          links.push({ id, trackingNumber: s.trackingNumber, url: s.labelUrl });
          continue;
        }
        const adapter = this.registry.get(s.courier);
        if (!adapter.labelData) throw new BadRequestException(`${s.courier} labels can't be combined: open them one at a time`);
        const account = await this.accounts.forShipment(tenant.id, s.accountId, s.courier);
        pages.push(await adapter.labelData(this.accounts.toContext(account), this.storedParcel(s)));
        printed.push(id);
      } catch (e) {
        skipped.push({ id, reason: (e as Error).message });
      }
    }
    return { printed, links, skipped, html: pages.length ? renderLabels(pages) : null };
  }

  private storedParcel(s: Shipment): StoredParcel {
    return { ...s, parcel: s.parcel as unknown as ParcelDetails | null, meta: s.courierMeta as Record<string, string> | null };
  }

  async paymentStatus(tenant: Tenant, id: string) {
    const s = await this.prisma.shipment.findFirst({ where: { id, tenantId: tenant.id } });
    if (!s) throw new NotFoundException('Shipment not found');
    const adapter = this.registry.get(s.courier);
    if (!adapter.getPaymentStatus) throw new BadRequestException(`${s.courier} does not expose COD payment status via API`);
    const account = await this.accounts.forShipment(tenant.id, s.accountId, s.courier);
    return adapter.getPaymentStatus(this.accounts.toContext(account), s.trackingNumber);
  }

  async proofOfDelivery(tenant: Tenant, id: string) {
    const s = await this.prisma.shipment.findFirst({ where: { id, tenantId: tenant.id } });
    if (!s) throw new NotFoundException('Shipment not found');
    const adapter = this.registry.get(s.courier);
    if (!adapter.getProofOfDelivery) throw new BadRequestException(`${s.courier} does not expose proof of delivery via API`);
    const account = await this.accounts.forShipment(tenant.id, s.accountId, s.courier);
    return { trackingNumber: s.trackingNumber, proofOfDelivery: await adapter.getProofOfDelivery(this.accounts.toContext(account), s.trackingNumber) };
  }

  // ------------------------------------------------------------------ shared: apply courier data

  liveView(r: TrackResult) {
    return {
      trackingNumber: r.trackingNumber,
      found: r.found,
      status: r.status,
      rawStatus: r.rawStatus,
      deliveredAt: r.deliveredAt ?? null,
      receiverName: r.receiverName ?? null,
      events: r.events
        .slice()
        .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
        .map((e) => ({ status: e.status, rawStatus: e.rawStatus, at: e.occurredAt, location: e.location ?? null, note: e.note ?? null })),
    };
  }

  /** Persist tracking result: events, current status, terminal flag, unmapped-status log, outbound webhook. */
  async applyTrackResult(shipment: Shipment, result: TrackResult): Promise<Shipment> {
    const now = new Date();
    if (!result.found) {
      return this.prisma.shipment.update({ where: { id: shipment.id }, data: { lastSyncedAt: now, syncError: 'Not found at courier (yet)' } });
    }

    if (result.events.length) {
      await this.prisma.shipmentEvent.createMany({
        data: result.events.map((e) => ({
          shipmentId: shipment.id,
          status: e.status,
          rawStatus: e.rawStatus.slice(0, 500),
          location: e.location,
          note: shipment.redactedAt ? null : e.note,
          occurredAt: e.occurredAt,
        })),
        skipDuplicates: true,
      });
    }

    const unknown = new Set<string>();
    for (const e of result.events) if (e.status === ShipmentStatus.UNKNOWN && e.rawStatus) unknown.add(e.rawStatus);
    if (result.status === ShipmentStatus.UNKNOWN && result.rawStatus) unknown.add(result.rawStatus);
    for (const raw of unknown) {
      await this.prisma.unmappedStatus
        .upsert({
          where: { courier_rawStatus: { courier: shipment.courier, rawStatus: raw.slice(0, 300) } },
          create: { courier: shipment.courier, rawStatus: raw.slice(0, 300) },
          update: { count: { increment: 1 }, lastSeen: now },
        })
        .catch(() => undefined);
    }

    const prev = shipment.status;
    let next = result.status;
    if (shipment.isTerminal) next = prev; // delivered / returned / cancelled are final
    if (next === ShipmentStatus.UNKNOWN) next = prev; // never regress to UNKNOWN
    const isTerminal = TERMINAL_STATUSES.includes(next);

    const updated = await this.prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        status: next,
        rawStatus: result.rawStatus || shipment.rawStatus,
        deliveredAt: result.deliveredAt ?? shipment.deliveredAt,
        receiverName: (next === ShipmentStatus.DELIVERED && !shipment.redactedAt ? result.receiverName : undefined) ?? shipment.receiverName,
        isTerminal,
        lastSyncedAt: now,
        syncError: null,
        // Money is only recorded once the parcel has ended (delivered, or returned with a reversal charge).
        ...paymentUpdate({ ...shipment, status: next }, isTerminal ? result.payment : undefined, false, now),
      },
    });
    if (next !== prev) await this.emitChange(updated, prev);
    return updated;
  }

  /** From a push/webhook: single event. */
  async applyWebhookEvent(shipment: Shipment, ev: { rawStatus: string; occurredAt?: Date; note?: string; receiverName?: string }) {
    const status = mapStatus(shipment.courier, ev.rawStatus).status;
    const occurredAt = ev.occurredAt ?? new Date();
    // Pushes can arrive late or out of order: an older step is added to the history but doesn't move the parcel back.
    const newer = TERMINAL_STATUSES.includes(status)
      ? null
      : await this.prisma.shipmentEvent.findFirst({
          where: {
            shipmentId: shipment.id,
            occurredAt: { gt: new Date(occurredAt.getTime() + 1000) },
            status: { notIn: [ShipmentStatus.UNKNOWN, ShipmentStatus.CREATED] },
          },
        });
    return this.applyTrackResult(shipment, {
      trackingNumber: shipment.trackingNumber,
      found: true,
      status: newer ? shipment.status : status,
      rawStatus: newer ? shipment.rawStatus ?? '' : ev.rawStatus,
      events: [{ status, rawStatus: ev.rawStatus, occurredAt, note: ev.note }],
      receiverName: ev.receiverName,
      deliveredAt: status === ShipmentStatus.DELIVERED ? occurredAt : undefined,
      raw: ev,
    });
  }

  private async emitChange(s: Shipment, previous: ShipmentStatus) {
    try {
      const tenant = await this.prisma.tenant.findUnique({ where: { id: s.tenantId } });
      if (!tenant?.webhookUrl) return;
      await this.notify.enqueue({
        url: tenant.webhookUrl,
        secret: tenant.webhookSecret,
        payload: {
          event: 'shipment.status_changed',
          at: new Date().toISOString(),
          shipment: {
            id: s.id,
            courier: s.courier,
            trackingNumber: s.trackingNumber,
            orderRef: s.orderRef,
            previousStatus: previous,
            status: s.status,
            rawStatus: s.rawStatus,
            deliveredAt: s.deliveredAt,
            receiverName: s.receiverName,
          },
        },
      });
    } catch (e) {
      this.log.warn(`could not enqueue webhook: ${(e as Error).message}`);
    }
  }
}
