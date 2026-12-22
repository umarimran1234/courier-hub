import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { Tenant } from '@prisma/client';
import { IsBoolean, IsObject, IsOptional, IsString } from 'class-validator';
import { ApiKeyGuard, CurrentTenant } from '../auth/auth.guard';
import { CourierRegistry } from '../couriers/courier.registry';
import { AccountsService } from './accounts.service';

class CreateAccountDto {
  @IsString() courier: string;
  @IsOptional() @IsString() label?: string;
  @IsOptional() @IsBoolean() sandbox?: boolean;
  /** Set false to skip the live credential check. */
  @IsOptional() @IsBoolean() verify?: boolean;
  @IsObject() credentials: Record<string, any>;
}

class DiscoverDto {
  @IsString() courier: string;
  @IsOptional() @IsBoolean() sandbox?: boolean;
  @IsObject() credentials: Record<string, any>;
}

class UpdateAccountDto {
  @IsOptional() @IsBoolean() active?: boolean;
  /** Only the fields that change. */
  @IsOptional() @IsObject() credentials?: Record<string, any>;
}

@Controller('v1/accounts')
@UseGuards(ApiKeyGuard)
export class AccountsController {
  constructor(private svc: AccountsService, private registry: CourierRegistry) {}

  @Post()
  create(@CurrentTenant() t: Tenant, @Body() dto: CreateAccountDto) {
    return this.svc.create(t.id, { ...dto, courier: this.registry.parse(dto.courier) });
  }

  /** M&P: with username and password, list the accounts, sub-accounts and locations to choose from. */
  @Post('discover')
  @HttpCode(200)
  discover(@Body() dto: DiscoverDto) {
    return this.svc.discover(this.registry.parse(dto.courier), !!dto.sandbox, dto.credentials);
  }

  @Get()
  list(@CurrentTenant() t: Tenant) {
    return this.svc.list(t.id);
  }

  @Post(':id/verify')
  verify(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.verify(t.id, id);
  }

  @Patch(':id')
  update(@CurrentTenant() t: Tenant, @Param('id') id: string, @Body() dto: UpdateAccountDto) {
    return this.svc.update(t.id, id, dto);
  }

  @Delete(':id')
  remove(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.remove(t.id, id);
  }
}
