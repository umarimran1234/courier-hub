import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Tenant } from '@prisma/client';
import { Response } from 'express';
import { ApiKeyGuard, CurrentTenant } from '../auth/auth.guard';
import { LoadsheetsService } from './loadsheets.service';
import { CreateLoadsheetDto, ResolveLoadsheetDto } from './shipments.dto';

@Controller('v1/loadsheets')
@UseGuards(ApiKeyGuard)
export class LoadsheetsController {
  constructor(private svc: LoadsheetsService) {}

  @Post()
  create(@CurrentTenant() t: Tenant, @Body() dto: CreateLoadsheetDto) {
    return this.svc.create(t, dto);
  }

  @Get()
  list(@CurrentTenant() t: Tenant, @Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.list(t, from, to);
  }

  /** The printable page. */
  @Get(':id')
  async print(@CurrentTenant() t: Tenant, @Param('id') id: string, @Res() res: Response) {
    const sheet = await this.svc.print(t, id);
    res.setHeader('Content-Type', sheet.contentType);
    if (sheet.contentType.startsWith('text/html')) res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    else res.setHeader('Content-Disposition', `inline; filename="loadsheet-${id}.pdf"`);
    res.send(sheet.data);
  }

  /** Only for a loadsheet the courier didn't confirm. */
  @Post(':id/resolve')
  @HttpCode(200)
  resolve(@CurrentTenant() t: Tenant, @Param('id') id: string, @Body() dto: ResolveLoadsheetDto) {
    return this.svc.resolve(t, id, dto);
  }

  @Delete(':id')
  remove(@CurrentTenant() t: Tenant, @Param('id') id: string) {
    return this.svc.remove(t, id);
  }
}
