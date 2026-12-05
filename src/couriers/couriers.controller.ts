import { BadRequestException, Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { Tenant } from '@prisma/client';
import { AccountsService } from '../accounts/accounts.service';
import { ApiKeyGuard, CurrentTenant } from '../auth/auth.guard';
import { CourierRegistry } from './courier.registry';
import { SettlementQuery } from './courier.types';

@Controller('v1/couriers')
@UseGuards(ApiKeyGuard)
export class CouriersController {
  constructor(private registry: CourierRegistry, private accounts: AccountsService) {}

  /** Supported couriers, the credentials each needs, and which features are verified vs. best-effort. */
  @Get()
  list() {
    return this.registry.list().map((a) => ({ courier: a.courier, requiredCredentials: a.requiredCredentials, capabilities: a.capabilities }));
  }

  @Get(':courier/cities')
  async cities(@CurrentTenant() t: Tenant, @Param('courier') courier: string, @Query('accountId') accountId?: string) {
    const c = this.registry.parse(courier);
    const acc = await this.accounts.resolve(t.id, c, accountId);
    const cities = await this.registry.get(c).getCities(this.accounts.toContext(acc));
    return { count: cities.length, cities };
  }

  /** The courier's own status list (PostEx get-order-status, TCS delivery status list, InstaWorld's status vocabulary). */
  @Get(':courier/status-catalog')
  async catalog(@CurrentTenant() t: Tenant, @Param('courier') courier: string, @Query('accountId') accountId?: string) {
    const c = this.registry.parse(courier);
    const adapter = this.registry.get(c);
    if (!adapter.getStatusCatalog) throw new BadRequestException(`${c} does not expose a status catalog`);
    const acc = await this.accounts.resolve(t.id, c, accountId);
    return adapter.getStatusCatalog(this.accounts.toContext(acc));
  }

  /** What the saved credentials can do: brand, key scopes, pickup locations, bookable couriers (InstaWorld). */
  @Get(':courier/account-info')
  async accountInfo(@CurrentTenant() t: Tenant, @Param('courier') courier: string, @Query('accountId') accountId?: string) {
    const c = this.registry.parse(courier);
    const adapter = this.registry.get(c);
    if (!adapter.getAccountInfo) throw new BadRequestException(`${c} does not expose account info`);
    const acc = await this.accounts.resolve(t.id, c, accountId);
    return adapter.getAccountInfo(this.accounts.toContext(acc));
  }

  /** COD settlements (invoices). Query: status, from, to (YYYY-MM-DD), limit (1-200), cursor. */
  @Get(':courier/settlements')
  async settlements(@CurrentTenant() t: Tenant, @Param('courier') courier: string, @Query() q: Record<string, string>) {
    const c = this.registry.parse(courier);
    const adapter = this.registry.get(c);
    if (!adapter.listSettlements) throw new BadRequestException(`${c} does not expose settlements`);
    const query = this.settlementQuery(q);
    const acc = await this.accounts.resolve(t.id, c, q.accountId);
    return adapter.listSettlements(this.accounts.toContext(acc), query);
  }

  /** Per-parcel COD and charges for one invoice. */
  @Get(':courier/settlements/:invoiceNumber/shipments')
  async settlementShipments(@CurrentTenant() t: Tenant, @Param('courier') courier: string, @Param('invoiceNumber') invoice: string, @Query() q: Record<string, string>) {
    const c = this.registry.parse(courier);
    const adapter = this.registry.get(c);
    if (!adapter.listSettlementShipments) throw new BadRequestException(`${c} does not expose settlements`);
    const query = this.settlementQuery(q);
    const acc = await this.accounts.resolve(t.id, c, q.accountId);
    return adapter.listSettlementShipments(this.accounts.toContext(acc), invoice, query);
  }

  private settlementQuery(q: Record<string, string>): SettlementQuery {
    const date = /^\d{4}-\d{2}-\d{2}$/;
    for (const k of ['from', 'to']) if (q[k] && !date.test(q[k])) throw new BadRequestException(`${k} must be YYYY-MM-DD`);
    let limit: number | undefined;
    if (q.limit !== undefined) {
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BadRequestException('limit must be a whole number from 1 to 200');
    }
    return { status: q.status, from: q.from, to: q.to, limit, cursor: q.cursor };
  }
}
