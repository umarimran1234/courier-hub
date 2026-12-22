-- AlterTable
ALTER TABLE "Loadsheet" ADD COLUMN     "confirmed" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "courierRef" TEXT;

-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "receiverName" TEXT;

