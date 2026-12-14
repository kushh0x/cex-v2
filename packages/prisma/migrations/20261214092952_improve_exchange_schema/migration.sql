-- DropIndex
DROP INDEX "Order_symbol_key";

-- AlterTable
ALTER TABLE "Order" ALTER COLUMN "filledQty" SET DEFAULT 0;

-- CreateIndex
CREATE INDEX "Fill_orderId_idx" ON "Fill"("orderId");

-- CreateIndex
CREATE INDEX "Fill_userId_idx" ON "Fill"("userId");

-- CreateIndex
CREATE INDEX "Order_userId_idx" ON "Order"("userId");

-- CreateIndex
CREATE INDEX "Order_stockId_status_idx" ON "Order"("stockId", "status");
