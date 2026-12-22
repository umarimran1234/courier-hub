import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { Tenant } from '@prisma/client';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsOptional, IsString, IsUrl } from 'class-validator';
import { randomBytes } from 'crypto';
import { AdminGuard, ApiKeyGuard, CurrentTenant } from '../auth/auth.guard';
import { CryptoService } from '../common/crypto.service';
import { requirePublicUrl } from '../common/public-url';
import { PrismaService } from '../prisma/prisma.service';
import { PrivacyService } from './privacy.service';

class CreateTenantDto {
  @IsString() name: string;
  @IsOptional() @IsUrl({ require_tld: false }) webhookUrl?: string;
}

class WebhookDto {
  @IsUrl({ require_tld: false }) url: string;
  @IsOptional() @IsString() secret?: string;
}

class DeleteTenantDto {
  /** The merchant's name exactly as stored, so the wrong one isn't erased by a mistyped id. */
  @IsString() confirmName: string;
}

class RedactDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsString({ each: true }) orderRefs: string[];
}

/** Operator endpoints (x-admin-key). */
@Controller('v1/admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(private prisma: PrismaService) {}

  /** Creates a tenant and returns its API key ONCE. */
  @Post('tenants')
  async createTenant(@Body() dto: CreateTenantDto) {
    if (dto.webhookUrl) await requirePublicUrl(dto.webhookUrl, 'webhookUrl');
    const apiKey = CryptoService.randomApiKey();
    const webhookSecret = dto.webhookUrl ? randomBytes(24).toString('hex') : null;
    const t = await this.prisma.tenant.create({
      data: { name: dto.name, apiKeyHash: CryptoService.hashApiKey(apiKey), webhookUrl: dto.webhookUrl, webhookSecret },
    });
    return { id: t.id, name: t.name, apiKey, webhookSecret, note: 'Store the apiKey now; it cannot be shown again.' };
  }

  /** A new API key for a lost or leaked one. The old key stops working at once. */
  @Post('tenants/:id/rotate-key')
  @HttpCode(200)
  async rotateKey(@Param('id') id: string) {
    const apiKey = CryptoService.randomApiKey();
    const { count } = await this.prisma.tenant.updateMany({ where: { id }, data: { apiKeyHash: CryptoService.hashApiKey(apiKey) } });
    if (!count) throw new NotFoundException('Tenant not found');
    return { id, apiKey, note: 'Store the apiKey now; it cannot be shown again.' };
  }

  /** Erases a merchant and everything stored for them. There is no undo. Parcels at the couriers are not touched. */
  @Delete('tenants/:id')
  async deleteTenant(@Param('id') id: string, @Body() dto: DeleteTenantDto) {
    const t = await this.prisma.tenant.findUnique({ where: { id }, include: { _count: { select: { shipments: true } } } });
    if (!t) throw new NotFoundException('Tenant not found');
    if (dto.confirmName !== t.name) throw new BadRequestException('confirmName does not match this merchant');
    await this.prisma.tenant.delete({ where: { id } });
    return { ok: true, deletedShipments: t._count.shipments };
  }

  /** Raw courier statuses the mapper could not classify. Extend RULES in status-mapper.ts for these. */
  @Get('unmapped-statuses')
  unmapped() {
    return this.prisma.unmappedStatus.findMany({ orderBy: [{ count: 'desc' }], take: 200 });
  }
}

/** Tenant self-service. */
@Controller('v1/tenant')
@UseGuards(ApiKeyGuard)
export class TenantController {
  constructor(private prisma: PrismaService, private privacy: PrivacyService) {}

  @Get()
  me(@CurrentTenant() t: Tenant) {
    return { id: t.id, name: t.name, webhookUrl: t.webhookUrl };
  }

  /** Erase one customer's personal data, by order number (Shopify's customers/redact sends these). */
  @Post('redact-customer')
  @HttpCode(200)
  redact(@CurrentTenant() t: Tenant, @Body() dto: RedactDto) {
    return this.privacy.redactOrders(t.id, dto.orderRefs);
  }

  @Patch('webhook')
  async setWebhook(@CurrentTenant() t: Tenant, @Body() dto: WebhookDto) {
    await requirePublicUrl(dto.url, 'url');
    const secret = dto.secret ?? t.webhookSecret ?? randomBytes(24).toString('hex');
    await this.prisma.tenant.update({ where: { id: t.id }, data: { webhookUrl: dto.url, webhookSecret: secret } });
    return { webhookUrl: dto.url, webhookSecret: secret, signatureHeader: 'x-courierhub-signature (HMAC-SHA256 hex of raw body)' };
  }
}
