import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Queue } from 'bullmq';
import { PaymentState, Prisma, ShipmentStatus } from '@prisma/client';
import { AccountsService } from '../accounts/accounts.service';
import { CourierRegistry } from '../couriers/courier.registry';
import { CourierError } from '../couriers/courier.errors';
import { PrismaService } from '../prisma/prisma.service';
import { ShipmentsService } from '../shipments/shipments.service';

export const SYNC_QUEUE = 'shipment-sync';
const MAX_AGE_DAYS = 90;
const PER_ACCOUNT_BATCH = 500;
/** Couriers pay weeks after delivery, so unpaid parcels keep being checked for this long after booking. */
const PAYMENT_MAX_AGE_DAYS = 150;
const PAYMENT_BATCH = 200;

/**
 * One job per account at a time: the fixed id stops a second one while the first is waiting or running.
 * The job must be removed as soon as it ends (done or given up), because BullMQ ignores a new job whose id
 * still exists, and a kept one stopped the account from being synced again for about a day.
 */
export function syncJobOptions(accountId: string) {
  return { jobId: `sync-${accountId}`, attempts: 3, backoff: { type: 'exponential' as const, delay: 30_000 }, removeOnComplete: true, removeOnFail: true };
}

/** Same rule as `syncJobOptions`, for the payment check of one account. */
export function paymentJobOptions(accountId: string) {
  return { jobId: `pay-${accountId}`, attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 }, removeOnComplete: true, removeOnFail: true };
}

/** Registers the repeating "scan" job. */
@Injectable()
export class SyncScheduler implements OnModuleInit {
  private log = new Logger('SyncScheduler');
  constructor(@InjectQueue(SYNC_QUEUE) private q: Queue, private cfg: ConfigService) {}

  async onModuleInit() {
    if (this.cfg.get('SYNC_ENABLED') === 'false') {
      this.log.warn('Background sync disabled (SYNC_ENABLED=false)');
      return;
    }
    const minutes = Math.max(5, Number(this.cfg.get('SYNC_INTERVAL_MINUTES') ?? 30));
    await this.q.upsertJobScheduler('scan-scheduler', { every: minutes * 60_000 }, { name: 'scan', opts: { removeOnComplete: 50, removeOnFail: 200 } });
    this.log.log(`Tracking sync scheduled every ${minutes} min`);
    const payMinutes = Math.max(15, Number(this.cfg.get('PAYMENT_SYNC_INTERVAL_MINUTES') ?? 180));
    await this.q.upsertJobScheduler('payments-scheduler', { every: payMinutes * 60_000 }, { name: 'scan-payments', opts: { removeOnComplete: 50, removeOnFail: 200 } });
    this.log.log(`Payment sync scheduled every ${payMinutes} min`);
  }
}

/**
 * scan  -> finds accounts that have in-progress shipments and fans out one "sync-account" job each
 * sync-account -> batch-tracks that account's open shipments and applies the results
 */
@Processor(SYNC_QUEUE, { concurrency: 3 })
export class SyncProcessor extends WorkerHost {
  private log = new Logger('Sync');

  constructor(
    private prisma: PrismaService,
    private registry: CourierRegistry,
    private accounts: AccountsService,
    private shipments: ShipmentsService,
    @InjectQueue(SYNC_QUEUE) private q: Queue,
    private cfg: ConfigService,
  ) {
    super();
  }

  async process(job: Job) {
    if (job.name === 'scan') return this.scan();
    if (job.name === 'sync-account') return this.syncAccount(job.data.accountId as string);
    if (job.name === 'scan-payments') return this.scanPayments();
    if (job.name === 'sync-payments') return this.syncPayments(job.data.accountId as string);
  }

  /** Delivered cash parcels the courier hasn't paid out, and hasn't been asked about lately. */
  private unpaidWhere(accountId?: string): Prisma.ShipmentWhereInput {
    const recheckMs = Number(this.cfg.get('PAYMENT_RECHECK_MINUTES') ?? 180) * 60_000;
    return {
      ...(accountId ? { accountId } : {}),
      status: ShipmentStatus.DELIVERED,
      codAmount: { gt: 0 },
      createdAt: { gt: new Date(Date.now() - PAYMENT_MAX_AGE_DAYS * 86_400_000) },
      account: { active: true },
      AND: [
        { OR: [{ paymentState: null }, { paymentState: PaymentState.PENDING }] },
        { OR: [{ paymentCheckedAt: null }, { paymentCheckedAt: { lt: new Date(Date.now() - recheckMs) } }] },
      ],
    };
  }

  private async scanPayments() {
    const rows = await this.prisma.shipment.groupBy({ by: ['accountId', 'courier'], where: this.unpaidWhere() });
    let queued = 0;
    for (const r of rows) {
      if (!this.registry.get(r.courier).getPayments) continue;
      await this.q.add('sync-payments', { accountId: r.accountId }, paymentJobOptions(r.accountId));
      queued++;
    }
    return { accounts: queued };
  }

  private async syncPayments(accountId: string) {
    const acc = await this.prisma.courierAccount.findUnique({ where: { id: accountId } });
    if (!acc || !acc.active) return;
    const adapter = this.registry.get(acc.courier);
    if (!adapter.getPayments) return;
    const due = await this.prisma.shipment.findMany({
      where: this.unpaidWhere(accountId),
      orderBy: { paymentCheckedAt: { sort: 'asc', nulls: 'first' } },
      take: PAYMENT_BATCH,
    });
    if (!due.length) return { checked: 0 };
    try {
      const rows = await adapter.getPayments(this.accounts.toContext(acc), due.map((s) => s.trackingNumber));
      const byTn = new Map(rows.map((r) => [r.trackingNumber, r.payment]));
      let paid = 0;
      for (const s of due) {
        const after = await this.shipments.applyPayment(s, byTn.get(s.trackingNumber));
        if (after.paymentState === PaymentState.PAID && s.paymentState !== PaymentState.PAID) paid++;
      }
      this.log.log(`${acc.courier}/${acc.label}: checked payment of ${due.length}, ${paid} newly paid`);
      return { checked: due.length, paid };
    } catch (e) {
      const msg = (e as Error).message.slice(0, 300);
      this.log.warn(`${acc.courier}/${acc.label}: payment check failed: ${msg}`);
      if (e instanceof CourierError && !e.retriable) return { error: msg };
      throw e;
    }
  }

  private async scan() {
    const minAgeMs = Number(this.cfg.get('SYNC_MIN_RECHECK_MINUTES') ?? 15) * 60_000;
    const rows = await this.prisma.shipment.groupBy({
      by: ['accountId'],
      where: {
        isTerminal: false,
        createdAt: { gt: new Date(Date.now() - MAX_AGE_DAYS * 86_400_000) },
        account: { active: true },
        OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: new Date(Date.now() - minAgeMs) } }],
      },
    });
    for (const r of rows) {
      await this.q.add('sync-account', { accountId: r.accountId }, syncJobOptions(r.accountId));
    }
    return { accounts: rows.length };
  }

  private async syncAccount(accountId: string) {
    const acc = await this.prisma.courierAccount.findUnique({ where: { id: accountId } });
    if (!acc || !acc.active) return;
    const minAgeMs = Number(this.cfg.get('SYNC_MIN_RECHECK_MINUTES') ?? 15) * 60_000;

    const open = await this.prisma.shipment.findMany({
      where: {
        accountId,
        isTerminal: false,
        createdAt: { gt: new Date(Date.now() - MAX_AGE_DAYS * 86_400_000) },
        OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: new Date(Date.now() - minAgeMs) } }],
      },
      orderBy: { lastSyncedAt: { sort: 'asc', nulls: 'first' } },
      take: PER_ACCOUNT_BATCH,
    });
    if (!open.length) return { synced: 0 };

    const adapter = this.registry.get(acc.courier);
    const ctx = this.accounts.toContext(acc);
    try {
      const results = await adapter.trackMany(ctx, open.map((s) => s.trackingNumber));
      const byTn = new Map(results.map((r) => [r.trackingNumber, r]));
      let changed = 0;
      for (const s of open) {
        const r = byTn.get(s.trackingNumber);
        if (!r) continue;
        const before = s.status;
        const after = await this.shipments.applyTrackResult(s, r);
        if (after.status !== before) changed++;
      }
      this.log.log(`${acc.courier}/${acc.label}: synced ${open.length}, ${changed} changed`);
      return { synced: open.length, changed };
    } catch (e) {
      const msg = (e as Error).message.slice(0, 300);
      await this.prisma.shipment.updateMany({ where: { id: { in: open.map((s) => s.id) } }, data: { syncError: msg } });
      this.log.warn(`${acc.courier}/${acc.label}: sync failed: ${msg}`);
      // retriable courier outages -> let BullMQ retry; auth/validation errors -> don't loop
      if (e instanceof CourierError && !e.retriable) return { error: msg };
      throw e;
    }
  }
}
