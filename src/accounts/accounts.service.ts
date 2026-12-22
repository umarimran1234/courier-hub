import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Courier, CourierAccount } from '@prisma/client';
import { randomUUID } from 'crypto';
import { CryptoService } from '../common/crypto.service';
import { requirePublicUrl } from '../common/public-url';
import { CourierRegistry } from '../couriers/courier.registry';
import { AccountContext, CourierAdapter } from '../couriers/courier.types';
import { CourierError } from '../couriers/courier.errors';
import { PrismaService } from '../prisma/prisma.service';

const ACCOUNT_NUMBER_FIELDS = ['accountNo', 'accountNumber'];

export interface CreateAccountInput {
  courier: Courier;
  label?: string;
  sandbox?: boolean;
  credentials: Record<string, any>;
  verify?: boolean;
}

@Injectable()
export class AccountsService {
  constructor(private prisma: PrismaService, private crypto: CryptoService, private registry: CourierRegistry) {}

  toContext(acc: CourierAccount): AccountContext {
    return { id: acc.id, courier: acc.courier, sandbox: acc.sandbox, credentials: this.crypto.decryptJson(acc.credentialsEnc) };
  }

  /** Never returns credentials. */
  public(acc: CourierAccount) {
    return {
      id: acc.id,
      courier: acc.courier,
      label: acc.label,
      sandbox: acc.sandbox,
      active: acc.active,
      webhookToken: acc.webhookToken,
      createdAt: acc.createdAt,
    };
  }

  async create(tenantId: string, input: CreateAccountInput) {
    const adapter = this.registry.get(input.courier);
    const label = input.label || 'default';
    const exists = await this.prisma.courierAccount.findUnique({ where: { tenantId_courier_label: { tenantId, courier: input.courier, label } } });
    if (exists) throw new ConflictException(`An account "${label}" for ${input.courier} already exists`);

    if (input.credentials?.baseUrl) await requirePublicUrl(input.credentials.baseUrl, 'baseUrl');
    const check = input.verify !== false;
    let credentials = input.credentials;
    if (check && adapter.completeCredentials) {
      credentials = await this.asBadRequest(() => adapter.completeCredentials!({ id: 'verify', courier: input.courier, sandbox: !!input.sandbox, credentials }));
    }
    const missing = adapter.requiredCredentials.filter((k) => credentials?.[k] === undefined || credentials[k] === '');
    if (missing.length) throw new BadRequestException(`Missing credential fields for ${input.courier}: ${missing.join(', ')}`);
    if (check) await this.checkWithCourier(adapter, { id: 'verify', courier: input.courier, sandbox: !!input.sandbox, credentials });

    const acc = await this.prisma.courierAccount.create({
      data: {
        tenantId,
        courier: input.courier,
        label,
        sandbox: !!input.sandbox,
        credentialsEnc: this.crypto.encryptJson(credentials),
      },
    });
    return this.public(acc);
  }

  /** Look up what a login can choose from. Nothing is stored. */
  async discover(courier: Courier, sandbox: boolean, credentials: Record<string, any>) {
    const adapter = this.registry.get(courier);
    if (!adapter.discoverAccounts) throw new BadRequestException(`${courier} has nothing to look up: connect it with POST /v1/accounts`);
    return this.asBadRequest(() => adapter.discoverAccounts!({ id: 'discover', courier, sandbox, credentials }));
  }

  private async asBadRequest<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      if (e instanceof CourierError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  async list(tenantId: string) {
    const rows = await this.prisma.courierAccount.findMany({ where: { tenantId, deletedAt: null }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => this.public(r));
  }

  async get(tenantId: string, id: string): Promise<CourierAccount> {
    const acc = await this.prisma.courierAccount.findFirst({ where: { id, tenantId, deletedAt: null } });
    if (!acc) throw new NotFoundException('Courier account not found');
    return acc;
  }

  /** Explicit account, or the tenant's first active account for that courier. */
  async resolve(tenantId: string, courier: Courier, accountId?: string): Promise<CourierAccount> {
    if (accountId) {
      const acc = await this.get(tenantId, accountId);
      if (acc.courier !== courier) throw new BadRequestException(`Account ${accountId} belongs to ${acc.courier}, not ${courier}`);
      return acc;
    }
    const acc = await this.prisma.courierAccount.findFirst({ where: { tenantId, courier, active: true }, orderBy: { createdAt: 'asc' } });
    if (!acc) throw new NotFoundException(`No active ${courier} account connected. Add one via POST /v1/accounts`);
    return acc;
  }

  /**
   * The account for a stored parcel. If it was deleted, the merchant's current account for that courier is used:
   * after reconnecting they can still check an old parcel's tracking and payment.
   */
  async forShipment(tenantId: string, accountId: string, courier: Courier): Promise<CourierAccount> {
    const acc = await this.prisma.courierAccount.findFirst({ where: { id: accountId, tenantId, deletedAt: null } });
    return acc ?? this.resolve(tenantId, courier);
  }

  async verify(tenantId: string, id: string) {
    const acc = await this.get(tenantId, id);
    await this.registry.get(acc.courier).verifyCredentials(this.toContext(acc));
    return { ok: true };
  }

  /** Turn an account on or off, and/or change its credentials. New credentials are saved only if the courier accepts them. */
  async update(tenantId: string, id: string, input: { active?: boolean; credentials?: Record<string, any> }) {
    const acc = await this.get(tenantId, id);
    if (input.active === undefined && input.credentials === undefined) throw new BadRequestException('Send active and/or credentials');
    const data: { active?: boolean; credentialsEnc?: string } = {};
    if (input.active !== undefined) data.active = input.active;
    if (input.credentials !== undefined) data.credentialsEnc = this.crypto.encryptJson(await this.checkedCredentials(acc, input.credentials));
    const updated = await this.prisma.courierAccount.update({ where: { id }, data });
    return this.public(updated);
  }

  /**
   * Fields not sent keep their value; an empty string or null removes an optional one.
   * A change of `baseUrl` keeps nothing, so stored secrets are never sent to a newly named server.
   */
  private async checkedCredentials(acc: CourierAccount, patch: Record<string, any>) {
    const adapter = this.registry.get(acc.courier);
    const current: Record<string, any> = this.crypto.decryptJson(acc.credentialsEnc);
    const newServer = 'baseUrl' in patch && String(patch.baseUrl ?? '') !== String(current.baseUrl ?? '');
    const next: Record<string, any> = newServer ? {} : { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === '') delete next[key];
      else next[key] = value;
    }
    if (newServer && next.baseUrl) await requirePublicUrl(next.baseUrl, 'baseUrl');
    const missing = adapter.requiredCredentials.filter((k) => next[k] === undefined);
    if (missing.length) {
      const why = newServer ? ' (changing baseUrl needs every credential again)' : '';
      throw new BadRequestException(`Missing credential fields for ${acc.courier}: ${missing.join(', ')}${why}`);
    }
    // Stored parcels belong to the courier account they were booked on.
    for (const key of ACCOUNT_NUMBER_FIELDS) {
      if (current[key] !== undefined && String(next[key] ?? '').trim().toUpperCase() !== String(current[key]).trim().toUpperCase()) {
        throw new BadRequestException(`${key} can't be changed. Connect the other courier account separately (POST /v1/accounts with a new label).`);
      }
    }
    // A one-off id, so a login cached for this account can't stand in for the new credentials.
    await this.checkWithCourier(adapter, { id: `verify:${randomUUID()}`, courier: acc.courier, sandbox: acc.sandbox, credentials: next });
    return next;
  }

  private async checkWithCourier(adapter: CourierAdapter, ctx: AccountContext) {
    try {
      await adapter.verifyCredentials(ctx);
    } catch (e) {
      if (e instanceof CourierError) throw new BadRequestException(`Courier rejected these credentials: ${e.message}`);
      throw e;
    }
  }

  /** An account that has shipments is only marked deleted: their history, COD amounts included, stays. */
  async remove(tenantId: string, id: string) {
    const acc = await this.get(tenantId, id);
    const inUse = await this.prisma.shipment.count({ where: { accountId: id, isTerminal: false } });
    if (inUse) throw new ConflictException(`${inUse} shipment(s) on this account are still in progress. Deactivate it instead (PATCH active=false).`);
    const unconfirmed = await this.prisma.bookingAttempt.count({ where: { accountId: id, lockKey: { not: null } } });
    if (unconfirmed) throw new ConflictException(`${unconfirmed} booking(s) on this account are not confirmed yet. Resolve them first (GET /v1/bookings/unconfirmed).`);

    if (!(await this.prisma.shipment.count({ where: { accountId: id } }))) {
      await this.prisma.courierAccount.delete({ where: { id } });
      return { ok: true };
    }
    await this.prisma.courierAccount.update({
      where: { id },
      // The label is renamed so the same one can be connected again.
      data: { deletedAt: new Date(), active: false, credentialsEnc: this.crypto.encryptJson({}), label: `${acc.label} (deleted ${id})` },
    });
    return { ok: true };
  }
}
