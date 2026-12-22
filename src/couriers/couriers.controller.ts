import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString } from 'class-validator';
import { Tenant } from '@prisma/client';
import { AccountsService } from '../accounts/accounts.service';
import { ApiKeyGuard, CurrentTenant } from '../auth/auth.guard';
import { CourierRegistry } from './courier.registry';
import { ADVICE_ACTIONS, REATTEMPT_OPTIONS, SettlementQuery, ShipperAdviceReply } from './courier.types';

class ShipperAdviceReplyDto implements ShipperAdviceReply {
  @IsIn(ADVICE_ACTIONS) action: ShipperAdviceReply['action'];
  @IsOptional() @IsIn(REATTEMPT_OPTIONS) reattempt?: ShipperAdviceReply['reattempt'];
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() remarks?: string;
}

@Controller('v1/couriers')
@UseGuards(ApiKeyGuard)
export class CouriersController {
  constructor(private registry: CourierRegistry, private accounts: AccountsService) {}

  /** Supported couriers, the credentials each needs, and which features are verified vs. best-effort. */
  @Get()
  list() {
    return this.registry.list().map((a) => ({ courier: a.courier, requiredCredentials: a.requiredCredentials, filledFromCourier: a.filledFromCourier ?? [], capabilities: a.capabilities }));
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

  /** Failed deliveries waiting for an instruction (M&P). Query: status=open|closed, from, to, trackingNumber. */
  @Get(':courier/shipper-advices')
  async shipperAdvices(@CurrentTenant() t: Tenant, @Param('courier') courier: string, @Query() q: Record<string, string>) {
    const c = this.registry.parse(courier);
    const adapter = this.registry.get(c);
    if (!adapter.listShipperAdvices) throw new BadRequestException(`${c} does not offer shipper advice`);
    if (q.status && !['open', 'closed'].includes(q.status)) throw new BadRequestException('status must be open or closed');
    const { from, to } = this.settlementQuery(q);
    const acc = await this.accounts.resolve(t.id, c, q.accountId);
    const items = await adapter.listShipperAdvices(this.accounts.toContext(acc), { closed: q.status === 'closed', from, to, trackingNumber: q.trackingNumber });
    return { count: items.length, items };
  }

  /** Tell the courier to hold, return or re-attempt. Also works for parcels booked outside this platform. */
  @Post(':courier/shipper-advices/:trackingNumber')
  @HttpCode(200)
  async replyShipperAdvice(
    @CurrentTenant() t: Tenant,
    @Param('courier') courier: string,
    @Param('trackingNumber') trackingNumber: string,
    @Body() dto: ShipperAdviceReplyDto,
    @Query('accountId') accountId?: string,
  ) {
    const c = this.registry.parse(courier);
    const adapter = this.registry.get(c);
    if (!adapter.replyShipperAdvice) throw new BadRequestException(`${c} does not offer shipper advice`);
    const acc = await this.accounts.resolve(t.id, c, accountId);
    return adapter.replyShipperAdvice(this.accounts.toContext(acc), trackingNumber, dto);
  }

  private settlementQuery(q: Record<string, string>): SettlementQuery {
    const date = /^\d{4}-\d{2}-\d{2}$/;
    for (const k of ['from', 'to']) if (q[k] && !date.test(q[k])) throw new BadRequestException(`${k} must be YYYY-MM-DD`);
    let limit: number | undefined;
    if (q.limit !== undefined) {
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BadRequestException('limit must be a whole number from 1 to 200');
    }
    return { status: q.status, from: q.from, to: q.to, limit, cursor: q.cursor, locationId: q.locationId };
  }
}
