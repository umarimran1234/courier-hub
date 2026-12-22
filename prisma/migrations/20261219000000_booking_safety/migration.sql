-- CreateEnum
CREATE TYPE "BookingState" AS ENUM ('PENDING', 'BOOKED', 'FAILED', 'UNKNOWN');

-- DropForeignKey
ALTER TABLE "Shipment" DROP CONSTRAINT "Shipment_accountId_fkey";

-- AlterTable
ALTER TABLE "CourierAccount" ADD COLUMN     "deletedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "courierMeta" JSONB;

-- CreateTable
CREATE TABLE "BookingAttempt" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "courier" "Courier" NOT NULL,
    "orderRef" TEXT NOT NULL,
    "state" "BookingState" NOT NULL DEFAULT 'PENDING',
    "lockKey" TEXT,
    "trackingNumber" TEXT,
    "labelUrl" TEXT,
    "courierMeta" JSONB,
    "details" JSONB NOT NULL,
    "error" TEXT,
    "shipmentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BookingAttempt_lockKey_key" ON "BookingAttempt"("lockKey");

-- CreateIndex
CREATE INDEX "BookingAttempt_tenantId_state_idx" ON "BookingAttempt"("tenantId", "state");

-- AddForeignKey
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CourierAccount"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingAttempt" ADD CONSTRAINT "BookingAttempt_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

