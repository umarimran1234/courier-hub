-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "loadsheetId" TEXT;

-- CreateTable
CREATE TABLE "Loadsheet" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "courier" "Courier" NOT NULL,
    "riderName" TEXT,
    "riderCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Loadsheet_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Loadsheet_tenantId_createdAt_idx" ON "Loadsheet"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "Shipment_loadsheetId_idx" ON "Shipment"("loadsheetId");

-- AddForeignKey
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_loadsheetId_fkey" FOREIGN KEY ("loadsheetId") REFERENCES "Loadsheet"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Loadsheet" ADD CONSTRAINT "Loadsheet_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

