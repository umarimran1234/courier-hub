import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Loadsheet, Prisma, Shipment, ShipmentStatus, Tenant } from '@prisma/client';
import { AccountsService } from '../accounts/accounts.service';
import { CourierRegistry } from '../couriers/courier.registry';
import { CourierError } from '../couriers/courier.errors';
import { ParcelDetails } from '../couriers/courier.types';
import { pkDate } from '../couriers/label';
import { renderLoadsheet } from '../couriers/loadsheet';
import { dateRange } from '../couriers/util';
import { PrismaService } from '../prisma/prisma.service';
import { CreateLoadsheetDto, ResolveLoadsheetDto } from './shipments.dto';

const MAX_PARCELS = 200;
/** Longer than any courier call takes, so a sheet that is still being made can't be settled by hand. */
const IN_FLIGHT_MS = 60_000;
const COURIER_NAMES: Record<string, string> = { MNP: 'M&P' };

const reference = (s: Loadsheet) => s.courierRef ?? `LS-${pkDate(s.createdAt).replace(/-/g, '')}-${s.id.slice(-6).toUpperCase()}`;
const sum = (rows: { codAmount: number | null; status: ShipmentStatus }[]) =>
  rows.filter((r) => r.status !== ShipmentStatus.CANCELLED).reduce((total, r) => total + (r.codAmount ?? 0), 0);

/**
 * Loadsheets. Leopards makes its own, which we request and print. For couriers whose API has none (M&P) we draw one:
 * it is the merchant's handover record, and the courier's system is not told about it.
 */
@Injectable()
export class LoadsheetsService {
  private log = new Logger('Loadsheets');

  constructor(private prisma: PrismaService, private registry: CourierRegistry, private accounts: AccountsService) {}

  /** The given parcels, or every parcel still waiting for the rider. A parcel goes on one sheet only. */
  async create(tenant: Tenant, dto: CreateLoadsheetDto) {
    const courier = this.registry.parse(dto.courier);
    const adapter = this.registry.get(courier);
    if (adapter.createLoadsheet && (!dto.riderName || !dto.riderCode)) {
      throw new BadRequestException(`${courier} needs the rider's name and code: send riderName and riderCode`);
    }
    const skipped: { id: string; reason: string }[] = [];
    let rows: Shipment[];
    if (dto.shipmentIds) {
      const ids = [...new Set(dto.shipmentIds)];
      const found = await this.prisma.shipment.findMany({ where: { tenantId: tenant.id, id: { in: ids } }, orderBy: { createdAt: 'asc' } });
      for (const id of ids) if (!found.some((s) => s.id === id)) skipped.push({ id, reason: 'Shipment not found' });
      rows = found.filter((s) => {
        const reason =
          s.courier !== courier ? `Booked with ${s.courier}`
          : dto.accountId && s.accountId !== dto.accountId ? 'Booked on another courier account'
          : s.status !== ShipmentStatus.CREATED ? `Not waiting for pickup (${s.status})`
          : s.loadsheetId ? 'Already on a loadsheet'
          : null;
        if (reason) skipped.push({ id: s.id, reason });
        return !reason;
      });
    } else {
      rows = await this.prisma.shipment.findMany({
        where: {
          tenantId: tenant.id,
          courier,
          accountId: dto.accountId,
          status: ShipmentStatus.CREATED,
          loadsheetId: null,
          ...(dto.pickupLocationId ? { courierMeta: { path: ['pickupLocationId'], equals: dto.pickupLocationId } } : {}),
        },
        orderBy: { createdAt: 'asc' },
        take: MAX_PARCELS,
      });
    }
    if (!rows.length) throw new BadRequestException({ message: 'No parcels waiting for pickup to put on a loadsheet', skipped });
    if (new Set(rows.map((s) => s.accountId)).size > 1) {
      throw new BadRequestException('These parcels were booked on several courier accounts. Make one loadsheet per account (pass accountId).');
    }

    const sheet = await this.prisma.$transaction(async (tx) => {
      const created = await tx.loadsheet.create({
        data: {
          tenantId: tenant.id,
          accountId: rows[0].accountId,
          courier,
          riderName: dto.riderName,
          riderCode: dto.riderCode,
          // Until the courier has answered, nobody knows. A crash in between leaves it visible as unconfirmed.
          confirmed: !adapter.createLoadsheet,
        },
      });
      const taken = await tx.shipment.updateMany({ where: { id: { in: rows.map((s) => s.id) }, loadsheetId: null }, data: { loadsheetId: created.id } });
      if (taken.count !== rows.length) throw new ConflictException('Some of these parcels were just put on another loadsheet. Try again.');
      return created;
    });
    const made = adapter.createLoadsheet ? await this.makeAtCourier(tenant, sheet, rows) : sheet;
    return { id: made.id, reference: reference(made), count: rows.length, totalCod: sum(rows), skipped };
  }

  private async makeAtCourier(tenant: Tenant, sheet: Loadsheet, rows: Shipment[]): Promise<Loadsheet> {
    let sent = false;
    try {
      const account = await this.accounts.forShipment(tenant.id, sheet.accountId, sheet.courier);
      const ctx = this.accounts.toContext(account);
      sent = true;
      const { id } = await this.registry.get(sheet.courier).createLoadsheet!(ctx, {
        trackingNumbers: rows.map((s) => s.trackingNumber),
        riderName: sheet.riderName!,
        riderCode: sheet.riderCode!,
      });
      return await this.prisma.loadsheet.update({ where: { id: sheet.id }, data: { courierRef: id, confirmed: true } });
    } catch (e) {
      const refused = !sent || (e instanceof CourierError && (!e.retriable || !!e.opts.notSent || e.opts.httpStatus === 429));
      if (refused) {
        await this.prisma.loadsheet.delete({ where: { id: sheet.id } }); // frees the parcels
        throw e;
      }
      this.log.warn(`${sheet.courier} loadsheet ${sheet.id} is unconfirmed: ${(e as Error).message}`);
      throw this.unconfirmed(sheet);
    }
  }

  private unconfirmed(s: Loadsheet) {
    return new ConflictException({
      statusCode: 409,
      code: 'LOADSHEET_UNCONFIRMED',
      message: `${s.courier} did not confirm this loadsheet, so it may or may not exist. Check the ${s.courier} portal, then POST /v1/loadsheets/${s.id}/resolve.`,
      loadsheetId: s.id,
      retriable: false,
    });
  }

  /** After a lost reply: the merchant looked in the courier's portal. */
  async resolve(tenant: Tenant, id: string, dto: ResolveLoadsheetDto) {
    const courierRef = dto.loadsheetNumber?.trim();
    if (!!courierRef === !!dto.notCreated) throw new BadRequestException('Send either loadsheetNumber or notCreated: true');
    const sheet = await this.find(tenant, id);
    if (sheet.confirmed) throw new ConflictException('This loadsheet is already confirmed');
    if (sheet.createdAt.getTime() > Date.now() - IN_FLIGHT_MS) throw new ConflictException('This loadsheet is still being made. Try again in a minute.');
    if (!courierRef) {
      await this.prisma.loadsheet.delete({ where: { id } });
      return { id, message: 'These parcels can be put on a new loadsheet.' };
    }
    const saved = await this.prisma.loadsheet.update({ where: { id }, data: { courierRef, confirmed: true } });
    return { id, reference: reference(saved) };
  }

  /** Newest first. `from` and `to` are whole days in Pakistan time. */
  async list(tenant: Tenant, from?: string, to?: string) {
    const sheets = await this.prisma.loadsheet.findMany({
      where: { tenantId: tenant.id, createdAt: dateRange(from, to) },
      include: { shipments: { select: { codAmount: true, status: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return {
      items: sheets.map((s) => ({
        id: s.id,
        reference: reference(s),
        courier: s.courier,
        confirmed: s.confirmed,
        createdAt: s.createdAt,
        riderName: s.riderName,
        riderCode: s.riderCode,
        count: s.shipments.filter((p) => p.status !== ShipmentStatus.CANCELLED).length,
        totalCod: sum(s.shipments),
      })),
    };
  }

  async print(tenant: Tenant, id: string): Promise<{ contentType: string; data: Buffer }> {
    const sheet = await this.find(tenant, id);
    if (!sheet.confirmed) throw this.unconfirmed(sheet);
    if (sheet.courierRef) {
      const account = await this.accounts.forShipment(tenant.id, sheet.accountId, sheet.courier);
      return this.registry.get(sheet.courier).downloadLoadsheet!(this.accounts.toContext(account), sheet.courierRef);
    }
    return { contentType: 'text/html; charset=utf-8', data: Buffer.from(await this.draw(tenant, sheet)) };
  }

  private async draw(tenant: Tenant, sheet: Loadsheet & { shipments: Shipment[] }): Promise<string> {
    // The account may have been deleted since: the row is kept, its credentials are empty.
    const account = await this.prisma.courierAccount.findFirst({ where: { id: sheet.accountId, tenantId: tenant.id } });
    const credentials = account ? this.accounts.toContext(account).credentials : {};
    const meta = (s: Shipment) => (s.courierMeta ?? {}) as Record<string, string>;
    return renderLoadsheet({
      reference: reference(sheet),
      courier: COURIER_NAMES[sheet.courier] ?? sheet.courier,
      createdAt: sheet.createdAt,
      accountNo: credentials.accountNo ?? credentials.accountNumber,
      shipperName: credentials.shipperName || sheet.shipments.map((s) => meta(s).shipperName).find(Boolean),
      riderName: sheet.riderName,
      riderCode: sheet.riderCode,
      rows: sheet.shipments.map((s) => {
        const parcel = s.parcel as unknown as ParcelDetails | null;
        return {
          trackingNumber: s.trackingNumber,
          orderRef: s.orderRef,
          bookedAt: s.createdAt,
          codAmount: s.codAmount ?? 0,
          destination: s.city ?? '',
          service: parcel?.serviceCode || credentials.service || (sheet.courier === 'MNP' ? 'Overnight' : '-'),
          weightKg: parcel?.weightKg,
          pieces: parcel?.pieces,
          cancelled: s.status === ShipmentStatus.CANCELLED,
        };
      }),
    });
  }

  /** Undo a sheet made by mistake, while the courier has none of its parcels yet. */
  async remove(tenant: Tenant, id: string) {
    const sheet = await this.find(tenant, id);
    if (!sheet.confirmed) throw this.unconfirmed(sheet);
    if (sheet.courierRef) throw new ConflictException(`${sheet.courier} made this loadsheet and offers no way to delete it`);
    if (sheet.shipments.some((s) => s.status !== ShipmentStatus.CREATED && s.status !== ShipmentStatus.CANCELLED)) {
      throw new ConflictException('The courier already has parcels from this loadsheet, so it is kept');
    }
    await this.prisma.loadsheet.delete({ where: { id } });
    return { ok: true };
  }

  private async find(tenant: Tenant, id: string) {
    const sheet = await this.prisma.loadsheet.findFirst({ where: { id, tenantId: tenant.id }, include: { shipments: { orderBy: { createdAt: 'asc' } } } });
    if (!sheet) throw new NotFoundException('Loadsheet not found');
    return sheet;
  }
}
