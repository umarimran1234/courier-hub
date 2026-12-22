import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { Tenant } from '@prisma/client';
import { ApiKeyGuard, CurrentTenant } from '../auth/auth.guard';
import { BookingsService } from './bookings.service';
import { ResolveBookingDto } from './shipments.dto';

/** Bookings nobody could confirm (timeout, crash), waiting for the merchant to check the courier portal. */
@Controller('v1/bookings')
@UseGuards(ApiKeyGuard)
export class BookingsController {
  constructor(private svc: BookingsService) {}

  @Get('unconfirmed')
  unconfirmed(@CurrentTenant() t: Tenant) {
    return this.svc.listUnconfirmed(t);
  }

  /** M&P: search by order number again. */
  @Post(':id/check')
  @HttpCode(200)
  check(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.check(t, id);
  }

  @Post(':id/resolve')
  @HttpCode(200)
  resolve(@CurrentTenant() t: Tenant, @Param('id') id: string, @Body() dto: ResolveBookingDto) {
    return this.svc.resolve(t, id, dto);
  }
}
