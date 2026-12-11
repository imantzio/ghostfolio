CREATE TABLE "MarketAnalysisDataSource" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "contentJson" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MarketAnalysisDataSource_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MarketAnalysisDataSource_kind_check" CHECK ("kind" IN ('CSV', 'CREDENTIAL'))
);
CREATE UNIQUE INDEX "MarketAnalysisDataSource_userId_kind_name_key" ON "MarketAnalysisDataSource"("userId", "kind", "name");
CREATE INDEX "MarketAnalysisDataSource_userId_kind_idx" ON "MarketAnalysisDataSource"("userId", "kind");
ALTER TABLE "MarketAnalysisDataSource" ADD CONSTRAINT "MarketAnalysisDataSource_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
