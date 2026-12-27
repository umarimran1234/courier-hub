import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { BookingAttempt, BookingState, Courier, CourierAccount, Prisma, ShipmentStatus, Tenant } from '@prisma/client';
import { AccountsService } from '../accounts/accounts.service';
import { CourierRegistry } from '../couriers/courier.registry';
import { BookingResult, BulkBookingOutcome, CourierAdapter, ParcelDetails, TrackResult } from '../couriers/courier.types';
import { describeCourierError } from '../common/courier-error.filter';
import { normalizePkPhone } from '../couriers/util';
import { CourierError } from '../couriers/courier.errors';
import { PrismaService } from '../prisma/prisma.service';
import { BookShipmentDto, ResolveBookingDto } from './shipments.dto';
import { ShipmentsService } from './shipments.service';

/** A PENDING attempt older than this means the request that made it died: it needs a person, like a timeout. */
const STALE_PENDING_MS = 10 * 60 * 1000;

interface AttemptDetails {
  codAmount: number;
  consigneeName: string;
  consigneePhone: string;
  city: string;
  parcel?: ParcelDetails;
}

/** The courier clearly did not take the parcel, so booking it again is safe. */
function refused(e: unknown): boolean {
  return e instanceof CourierError && (!e.retriable || !!e.opts.notSent || e.opts.httpStatus === 429);
}

/** A parcel found at the courier that is safe to take as the one we tried to book. */
interface Match {
  trackingNumber: string;
  tracked: TrackResult;
}

const needsCheck = (a: BookingAttempt) =>
  a.state === BookingState.UNKNOWN || (a.state === BookingState.PENDING && a.updatedAt.getTime() < Date.now() - STALE_PENDING_MS);

/**
 * Booking. Every attempt is written down before the courier is called and holds a unique lock for its order,
 * so a timeout, a crash or a second server can't turn one order into two parcels.
 */
@Injectable()
export class BookingsService {
  private log = new Logger('Bookings');

  constructor(
    private prisma: PrismaService,
    private registry: CourierRegistry,
    private accounts: AccountsService,
    private shipments: ShipmentsService,
  ) {}

  async book(tenant: Tenant, dto: BookShipmentDto) {
    const courier = this.registry.parse(dto.courier);
    const adapter = this.registry.get(courier);
    const account = await this.accounts.resolve(tenant.id, courier, dto.accountId);
    const attempt = await this.claim(tenant.id, account.id, courier, dto);

    let sent = false;
    let result: BookingResult;
    try {
      // Checked while holding the lock, so a booking that finished a moment ago is seen.
      await this.refuseDuplicate(tenant.id, courier, dto);
      result = await adapter.book(
        this.accounts.toContext(account),
        this.input(dto, () => {
          sent = true;
        }),
      );
    } catch (e) {
      return this.afterFailure(tenant, attempt, account, courier, adapter, dto, e, sent);
    }

    return this.store(attempt, result);
  }

  /**
   * What happens to an attempt whose booking did not come back with a parcel: released when the courier clearly did not take it,
   * otherwise kept locked as UNKNOWN, after a look at the courier for the parcel. Returns the parcel if that look finds it.
   */
  private async afterFailure(tenant: Tenant, attempt: BookingAttempt, account: CourierAccount, courier: Courier, adapter: CourierAdapter, dto: BookShipmentDto, e: unknown, sent: boolean) {
    const safeToRepeat = !sent || refused(e) || (!!adapter.retrySafeBooking && !dto.allowDuplicate);
    if (safeToRepeat) {
      await this.release(attempt.id, sent ? (e as Error).message : null);
      throw e;
    }
    const error = (e as Error).message.slice(0, 500);
    this.log.warn(`${courier} booking for "${dto.orderRef}" is unconfirmed: ${error}`);
    // If even this write fails, the attempt stays PENDING and locked, and shows up for checking once stale.
    await this.prisma.bookingAttempt.update({ where: { id: attempt.id }, data: { state: BookingState.UNKNOWN, error } }).catch(() => undefined);
    // Where the courier can search by order number, the parcel may be there already.
    const found = await this.lookup(attempt, account)
      .then((match) => (match ? this.confirm(tenant, attempt, account, match) : null))
      .catch((err) => {
        this.log.warn(`could not check "${dto.orderRef}" at ${courier}: ${(err as Error).message}`);
        return null;
      });
    if (found) return found;
    throw this.unconfirmed({ ...attempt, error });
  }

  /** The input the courier adapter takes, from a booking request. */
  private input(dto: BookShipmentDto, onSubmit?: () => void) {
    return {
      orderRef: dto.orderRef,
      consignee: dto.consignee,
      codAmount: dto.codAmount,
      weightKg: dto.weightKg ?? 0.5,
      pieces: dto.pieces ?? 1,
      itemsDescription: dto.itemsDescription,
      remarks: dto.remarks,
      fragile: dto.fragile,
      orderType: dto.orderType,
      pickupAddressCode: dto.pickupAddressCode,
      serviceCode: dto.serviceCode,
      allowDuplicate: dto.allowDuplicate,
      declaredValue: dto.declaredValue,
      ...(onSubmit ? { onSubmit } : {}),
    };
  }

  /**
   * Many orders, each with the same protection as a single booking, one failure not stopping the rest. A courier that has a bulk
   * call (M&P) books its orders for one account together in one request; the others go one after another.
   */
  async bookMany(tenant: Tenant, items: BookShipmentDto[]) {
    const results: Record<string, unknown>[] = new Array(items.length);
    const about = (dto: BookShipmentDto) => ({ orderRef: dto.orderRef, courier: dto.courier });
    const done = (index: number, run: Promise<unknown>) =>
      run.then(
        (shipment) => void (results[index] = { ...about(items[index]), ok: true, shipment }),
        (e) => void (results[index] = { ...about(items[index]), ok: false, error: this.describe(e) }),
      );

    // Which orders can go together: the same courier and account, for a courier with a bulk call.
    const groups = new Map<string, { courier: Courier; account: CourierAccount; indexes: number[] }>();
    const singles: number[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const dto = items[index];
      try {
        const courier = this.registry.parse(dto.courier);
        const adapter = this.registry.get(courier);
        if (!adapter.bookMany || process.env.COURIER_BULK_BOOKING === 'off') {
          singles.push(index);
          continue;
        }
        const account = await this.accounts.resolve(tenant.id, courier, dto.accountId);
        const key = `${courier}:${account.id}`;
        const group = groups.get(key) ?? { courier, account, indexes: [] };
        group.indexes.push(index);
        groups.set(key, group);
      } catch (e) {
        results[index] = { ...about(dto), ok: false, error: this.describe(e) };
      }
    }
    for (const group of groups.values()) {
      // One order alone gains nothing from the bulk call.
      if (group.indexes.length === 1) singles.push(...group.indexes);
      else await this.bookTogether(tenant, items, group, results);
    }
    for (const index of singles.sort((a, b) => a - b)) await done(index, this.book(tenant, items[index]));

    return { booked: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  }

  private async bookTogether(tenant: Tenant, items: BookShipmentDto[], group: { courier: Courier; account: CourierAccount; indexes: number[] }, results: Record<string, unknown>[]) {
    const { courier, account } = group;
    const adapter = this.registry.get(courier);
    const about = (dto: BookShipmentDto) => ({ orderRef: dto.orderRef, courier: dto.courier });
    const fail = (index: number, e: unknown) => void (results[index] = { ...about(items[index]), ok: false, error: this.describe(e) });

    // Every order is written down and locked before the courier is called, exactly as for a single booking.
    const ready: Array<{ index: number; dto: BookShipmentDto; attempt: BookingAttempt }> = [];
    for (const index of group.indexes) {
      const dto = items[index];
      let attempt: BookingAttempt | null = null;
      try {
        attempt = await this.claim(tenant.id, account.id, courier, dto);
        await this.refuseDuplicate(tenant.id, courier, dto);
        ready.push({ index, dto, attempt });
      } catch (e) {
        if (attempt) await this.release(attempt.id, null).catch(() => undefined);
        fail(index, e);
      }
    }
    if (ready.length === 0) return;

    let outcomes: BulkBookingOutcome[];
    try {
      outcomes = await adapter.bookMany!(this.accounts.toContext(account), ready.map((item) => this.input(item.dto)));
    } catch (e) {
      // The call itself broke: whether the courier took any of them is unknown.
      outcomes = ready.map(() => ({ ok: false as const, error: e as Error, sent: true }));
    }
    for (let position = 0; position < ready.length; position += 1) {
      const { index, dto, attempt } = ready[position];
      const outcome = outcomes[position] ?? { ok: false as const, error: new Error('The courier gave no answer for this order'), sent: true };
      try {
        const shipment = outcome.ok ? await this.store(attempt, outcome.result) : await this.afterFailure(tenant, attempt, account, courier, adapter, dto, outcome.error, outcome.sent);
        results[index] = { ...about(dto), ok: true, shipment };
      } catch (e) {
        fail(index, e);
      }
    }
  }

  private describe(e: unknown) {
    if (e instanceof CourierError) return describeCourierError(e);
    if (e instanceof HttpException) {
      const body = e.getResponse();
      return typeof body === 'string' ? { statusCode: e.getStatus(), message: body } : { statusCode: e.getStatus(), ...body };
    }
    this.log.error(`bulk booking item failed: ${(e as Error).message}`);
    return { statusCode: 500, message: 'Internal server error' };
  }

  // ------------------------------------------------------------------ unconfirmed bookings

  async listUnconfirmed(tenant: Tenant) {
    const rows = await this.prisma.bookingAttempt.findMany({
      where: {
        tenantId: tenant.id,
        OR: [{ state: BookingState.UNKNOWN }, { state: BookingState.PENDING, updatedAt: { lt: new Date(Date.now() - STALE_PENDING_MS) } }],
      },
      orderBy: { createdAt: 'asc' },
    });
    return {
      items: rows.map((a) => ({
        bookingId: a.id,
        courier: a.courier,
        orderRef: a.orderRef,
        accountId: a.accountId,
        trackingNumber: a.trackingNumber,
        ...(a.details as unknown as AttemptDetails),
        error: a.error,
        createdAt: a.createdAt,
      })),
    };
  }

  /** The merchant has looked at the courier portal: either the parcel is there (tracking number) or it isn't. */
  async resolve(tenant: Tenant, id: string, dto: ResolveBookingDto) {
    const trackingNumber = dto.trackingNumber?.trim();
    if (!!trackingNumber === !!dto.notBooked) throw new BadRequestException('Send either trackingNumber or notBooked: true');

    const attempt = await this.openAttempt(tenant, id);
    const { courier } = attempt;
    const open = { id, lockKey: { not: null } };

    if (!trackingNumber) {
      // Where the courier can be asked, don't let "not booked" release an order it is holding a parcel for.
      const match = await this.accounts
        .forShipment(tenant.id, attempt.accountId, courier)
        .then((account) => this.lookup(attempt, account))
        .catch(() => null);
      if (match) {
        throw new ConflictException(
          `${courier} shows parcel ${match.trackingNumber} for order "${attempt.orderRef}". Confirm it with that tracking number, or void it in the ${courier} portal first.`,
        );
      }
      await this.prisma.bookingAttempt.updateMany({ where: open, data: { state: BookingState.FAILED, lockKey: null } });
      return { bookingId: id, state: BookingState.FAILED, message: `Order "${attempt.orderRef}" can be booked again.` };
    }

    const existing = await this.prisma.shipment.findFirst({ where: { tenantId: tenant.id, courier, trackingNumber } });
    if (existing) {
      if (existing.orderRef !== attempt.orderRef) throw new ConflictException(`${trackingNumber} already belongs to order "${existing.orderRef}"`);
      await this.prisma.bookingAttempt.updateMany({ where: open, data: { state: BookingState.BOOKED, lockKey: null, trackingNumber, shipmentId: existing.id } });
      return { bookingId: id, state: BookingState.BOOKED, shipment: await this.shipments.get(tenant, existing.id) };
    }

    const account = await this.accounts.forShipment(tenant.id, attempt.accountId, courier);
    const tracked = await this.registry.get(courier).track(this.accounts.toContext(account), trackingNumber);
    if (!tracked.found) {
      throw new BadRequestException(`${courier} does not show ${trackingNumber} on this account. Check the number, or try again later.`);
    }
    return { bookingId: id, state: BookingState.BOOKED, shipment: await this.confirm(tenant, attempt, account, { trackingNumber, tracked }) };
  }

  /** Ask the courier again, by order number. */
  async check(tenant: Tenant, id: string) {
    const attempt = await this.openAttempt(tenant, id);
    const { courier, orderRef } = attempt;
    if (!this.registry.get(courier).findByOrderRef) throw new BadRequestException(`${courier} can't be searched by order number. Check its portal and use /resolve.`);
    const account = await this.accounts.forShipment(tenant.id, attempt.accountId, courier);
    const match = await this.lookup(attempt, account);
    if (!match) {
      return { bookingId: id, state: attempt.state, message: `${courier} does not show one matching new parcel for order "${orderRef}". Check its portal, or try again later.` };
    }
    return { bookingId: id, state: BookingState.BOOKED, shipment: await this.confirm(tenant, attempt, account, match) };
  }

  private async openAttempt(tenant: Tenant, id: string): Promise<BookingAttempt> {
    const attempt = await this.prisma.bookingAttempt.findFirst({ where: { id, tenantId: tenant.id } });
    if (!attempt) throw new NotFoundException('Booking not found');
    if (!attempt.lockKey) throw new ConflictException(`This booking is already settled (${attempt.state})`);
    if (!needsCheck(attempt)) throw new ConflictException('This order is still being booked. Try again in a few minutes.');
    return attempt;
  }

  /**
   * Strict on purpose, because order numbers get reused: exactly one parcel with the same order number, COD and phone,
   * not already saved here, and still only booked. Anything else is left for the merchant.
   */
  private async lookup(attempt: BookingAttempt, account: CourierAccount): Promise<Match | null> {
    const adapter = this.registry.get(attempt.courier);
    if (!adapter.findByOrderRef) return null;
    const ctx = this.accounts.toContext(account);
    const d = attempt.details as unknown as AttemptDetails;
    const same = (await adapter.findByOrderRef(ctx, attempt.orderRef)).filter(
      (p) => p.codAmount === d.codAmount && normalizePkPhone(p.consigneePhone) === normalizePkPhone(d.consigneePhone),
    );
    if (!same.length) return null;
    const saved = await this.prisma.shipment.findMany({
      where: { tenantId: attempt.tenantId, courier: attempt.courier, trackingNumber: { in: same.map((p) => p.trackingNumber) } },
      select: { trackingNumber: true },
    });
    const unsaved = same.filter((p) => !saved.some((s) => s.trackingNumber === p.trackingNumber));
    if (unsaved.length !== 1) return null;
    const { trackingNumber } = unsaved[0];
    const tracked = await adapter.track(ctx, trackingNumber);
    return tracked.found && tracked.status === ShipmentStatus.CREATED ? { trackingNumber, tracked } : null;
  }

  private async confirm(tenant: Tenant, attempt: BookingAttempt, account: CourierAccount, { trackingNumber, tracked }: Match) {
    const { id } = attempt;
    const shipment = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.bookingAttempt.updateMany({ where: { id, lockKey: { not: null } }, data: { state: BookingState.BOOKED, lockKey: null, trackingNumber } });
      if (!claimed.count) throw new ConflictException('This booking was just settled by another request');
      const created = await tx.shipment.create({ data: this.shipmentData({ ...attempt, accountId: account.id }, trackingNumber) });
      await tx.bookingAttempt.update({ where: { id }, data: { shipmentId: created.id } });
      return created;
    });
    await this.shipments.applyTrackResult(shipment, tracked);
    return this.shipments.get(tenant, shipment.id);
  }

  // ------------------------------------------------------------------ internals

  private async claim(tenantId: string, accountId: string, courier: Courier, dto: BookShipmentDto): Promise<BookingAttempt> {
    const lockKey = `${tenantId}:${courier}:${dto.orderRef}`;
    const details: AttemptDetails = {
      codAmount: dto.codAmount,
      consigneeName: dto.consignee.name,
      consigneePhone: dto.consignee.phone,
      city: dto.consignee.city,
      parcel: {
        address: dto.consignee.address,
        pieces: dto.pieces ?? 1,
        weightKg: dto.weightKg ?? 0.5,
        serviceCode: dto.serviceCode,
        itemsDescription: dto.itemsDescription,
        remarks: dto.remarks,
        fragile: dto.fragile,
      },
    };
    try {
      return await this.prisma.bookingAttempt.create({
        data: {
          tenantId,
          accountId,
          courier,
          orderRef: dto.orderRef,
          lockKey,
          details: details as unknown as Prisma.InputJsonValue,
          courierMeta: dto.pickupAddressCode ? { pickupLocationId: dto.pickupAddressCode } : undefined,
        },
      });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
      const open = await this.prisma.bookingAttempt.findUnique({ where: { lockKey } });
      if (open && needsCheck(open)) throw this.unconfirmed(open);
      throw new ConflictException({ message: `Order "${dto.orderRef}" is being booked with ${courier} right now.` });
    }
  }

  private async refuseDuplicate(tenantId: string, courier: Courier, dto: BookShipmentDto) {
    if (dto.allowDuplicate) return;
    const dup = await this.prisma.shipment.findFirst({
      where: { tenantId, courier, orderRef: dto.orderRef, status: { not: ShipmentStatus.CANCELLED } },
    });
    if (!dup) return;
    throw new ConflictException({
      message: `Order "${dto.orderRef}" is already booked with ${courier} (${dup.trackingNumber}). Pass allowDuplicate=true to book again.`,
      shipmentId: dup.id,
      trackingNumber: dup.trackingNumber,
    });
  }

  /** No parcel was made. An attempt that never reached the courier leaves no record. */
  private async release(id: string, courierError: string | null) {
    const done =
      courierError === null
        ? this.prisma.bookingAttempt.delete({ where: { id } })
        : this.prisma.bookingAttempt.update({ where: { id }, data: { state: BookingState.FAILED, lockKey: null, error: courierError.slice(0, 500) } });
    // The caller must still get the real error.
    await done.catch((e) => this.log.error(`could not release booking attempt ${id}: ${(e as Error).message}`));
  }

  private shipmentData(a: BookingAttempt, trackingNumber: string): Prisma.ShipmentUncheckedCreateInput {
    const d = a.details as unknown as AttemptDetails;
    return {
      tenantId: a.tenantId,
      accountId: a.accountId,
      courier: a.courier,
      trackingNumber,
      orderRef: a.orderRef,
      status: ShipmentStatus.CREATED,
      rawStatus: 'Booked',
      codAmount: d.codAmount,
      consigneeName: d.consigneeName,
      consigneePhone: d.consigneePhone,
      city: d.city,
      parcel: d.parcel as unknown as Prisma.InputJsonValue | undefined,
      labelUrl: a.labelUrl,
      courierMeta: (a.courierMeta ?? undefined) as Prisma.InputJsonValue | undefined,
      events: { create: [{ status: ShipmentStatus.CREATED, rawStatus: 'Booked', occurredAt: new Date() }] },
    };
  }

  private async store(attempt: BookingAttempt, result: BookingResult) {
    const booked = {
      trackingNumber: result.trackingNumber,
      labelUrl: result.labelUrl ?? null,
      courierMeta: (result.meta ?? attempt.courierMeta ?? undefined) as Prisma.InputJsonValue | undefined,
    };
    try {
      const shipment = await this.prisma.$transaction(async (tx) => {
        const data = this.shipmentData({ ...attempt, labelUrl: booked.labelUrl, courierMeta: (booked.courierMeta ?? null) as Prisma.JsonValue }, result.trackingNumber);
        const created = await tx.shipment.create({ data: { ...data, bookingRaw: result.raw as Prisma.InputJsonValue } });
        await tx.bookingAttempt.update({ where: { id: attempt.id }, data: { ...booked, state: BookingState.BOOKED, lockKey: null, shipmentId: created.id } });
        return created;
      });
      return this.shipments.serialize(shipment);
    } catch (e) {
      // The courier has the parcel. Saving it failed, but its tracking number must still reach the caller.
      this.log.error(`${attempt.courier} booked ${result.trackingNumber} for "${attempt.orderRef}" but it could not be saved: ${(e as Error).message}`);
      await this.prisma.bookingAttempt
        .update({ where: { id: attempt.id }, data: { ...booked, state: BookingState.UNKNOWN, error: 'Booked at the courier but could not be saved here' } })
        .catch(() => undefined);
      return {
        id: null,
        bookingId: attempt.id,
        courier: attempt.courier,
        trackingNumber: result.trackingNumber,
        orderRef: attempt.orderRef,
        status: ShipmentStatus.CREATED,
        labelUrl: booked.labelUrl,
        saved: false,
      };
    }
  }

  private unconfirmed(a: BookingAttempt) {
    return new ConflictException({
      statusCode: 409,
      code: 'BOOKING_UNCONFIRMED',
      message: `The ${a.courier} booking for order "${a.orderRef}" could not be confirmed, so the parcel may or may not exist. Check the ${a.courier} portal, then POST /v1/bookings/${a.id}/resolve.`,
      courierMessage: a.error,
      bookingId: a.id,
      courier: a.courier,
      orderRef: a.orderRef,
      trackingNumber: a.trackingNumber ?? undefined,
      retriable: false,
    });
  }
}
