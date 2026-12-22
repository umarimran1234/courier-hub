import { Body, Controller, Get, HttpCode, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Tenant } from '@prisma/client';
import { Response } from 'express';
import { ApiKeyGuard, CurrentTenant } from '../auth/auth.guard';
import { BookingsService } from './bookings.service';
import { BookShipmentDto, BulkBookDto, CancelShipmentDto, LabelsDto, ListShipmentsQuery, PaymentSummaryQuery, TrackBulkDto } from './shipments.dto';
import { ShipmentsService } from './shipments.service';

@Controller('v1/shipments')
@UseGuards(ApiKeyGuard)
export class ShipmentsController {
  constructor(private svc: ShipmentsService, private bookings: BookingsService) {}

  /** Book a parcel with any supported courier using one unified payload. */
  @Post()
  book(@CurrentTenant() t: Tenant, @Body() dto: BookShipmentDto) {
    return this.bookings.book(t, dto);
  }

  /** Book several orders in one call. The answer lists each order's result. */
  @Post('bulk')
  @HttpCode(200)
  bookMany(@CurrentTenant() t: Tenant, @Body() dto: BulkBookDto) {
    return this.bookings.bookMany(t, dto.items);
  }

  /** Labels for many parcels as one printable page (M&P). */
  @Post('labels')
  @HttpCode(200)
  labels(@CurrentTenant() t: Tenant, @Body() dto: LabelsDto) {
    return this.svc.labels(t, dto.ids);
  }

  @Get()
  list(@CurrentTenant() t: Tenant, @Query() q: ListShipmentsQuery) {
    return this.svc.list(t, q);
  }

  /** COD money per courier from saved courier data: delivered, paid out, still pending, recent payouts. */
  @Get('payments/summary')
  paymentSummary(@CurrentTenant() t: Tenant, @Query() q: PaymentSummaryQuery) {
    return this.svc.paymentSummary(t, q);
  }

  /** Track many tracking numbers (any mix of couriers) in one call. */
  @Post('track-bulk')
  trackBulk(@CurrentTenant() t: Tenant, @Body() dto: TrackBulkDto) {
    return this.svc.trackBulk(t, dto);
  }

  /** Live track by courier + tracking number ("courier id dal kar status"). Stored shipments are updated too. */
  @Get('track/:courier/:trackingNumber')
  track(@CurrentTenant() t: Tenant, @Param('courier') courier: string, @Param('trackingNumber') tn: string, @Query('accountId') accountId?: string) {
    return this.svc.liveTrack(t, courier, tn, accountId);
  }

  @Get(':id')
  get(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.get(t, id);
  }

  /** Force a live re-sync of this shipment from the courier. */
  @Post(':id/refresh')
  refresh(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.refresh(t, id);
  }

  @Post(':id/cancel')
  cancel(@CurrentTenant() t: Tenant, @Param('id') id: string, @Body() dto: CancelShipmentDto) {
    return this.svc.cancel(t, id, dto?.pickupAddressCode);
  }

  @Get(':id/label')
  async label(@CurrentTenant() t: Tenant, @Param('id') id: string, @Res() res: Response) {
    const l = await this.svc.getLabel(t, id);
    if ('url' in l) return res.redirect(l.url);
    res.setHeader('Content-Type', l.contentType);
    const html = l.contentType.startsWith('text/html');
    res.setHeader('Content-Disposition', `inline; filename="label-${id}.${html ? 'html' : 'pdf'}"`);
    // Our labels carry customer-typed text and need no scripts.
    if (html) res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    return res.send(l.data);
  }

  /** Who received the parcel (M&P). */
  @Get(':id/proof-of-delivery')
  proofOfDelivery(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.proofOfDelivery(t, id);
  }

  /** Ask the courier about this delivered parcel's money now, save the answer and return it. */
  @Post(':id/payment/refresh')
  @HttpCode(200)
  refreshPayment(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.refreshPayment(t, id);
  }

  /** COD settlement status where the courier exposes it (PostEx, TCS, InstaWorld, Trax, M&P). */
  @Get(':id/payment-status')
  paymentStatus(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.paymentStatus(t, id);
  }
}
