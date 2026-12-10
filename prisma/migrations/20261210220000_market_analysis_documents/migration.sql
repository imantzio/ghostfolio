CREATE TABLE "MarketAnalysisDocument" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MarketAnalysisDocument_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MarketAnalysisDocument_kind_check" CHECK ("kind" IN ('SCRIPT', 'LAYOUT')),
    CONSTRAINT "MarketAnalysisDocument_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "MarketAnalysisDocument_userId_kind_idx" ON "MarketAnalysisDocument"("userId", "kind");
