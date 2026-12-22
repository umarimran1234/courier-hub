-- CreateEnum
CREATE TYPE "PaymentState" AS ENUM ('PENDING', 'PAID');

-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "feeAmount" DOUBLE PRECISION,
ADD COLUMN     "paidAmount" DOUBLE PRECISION,
ADD COLUMN     "paidAt" TIMESTAMP(3),
ADD COLUMN     "paymentCheckedAt" TIMESTAMP(3),
ADD COLUMN     "paymentRaw" JSONB,
ADD COLUMN     "paymentRef" TEXT,
ADD COLUMN     "paymentState" "PaymentState";

-- CreateIndex
CREATE INDEX "Shipment_tenantId_paymentState_idx" ON "Shipment"("tenantId", "paymentState");
