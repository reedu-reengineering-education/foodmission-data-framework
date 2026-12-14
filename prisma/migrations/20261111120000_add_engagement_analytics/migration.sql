-- Engagement vs. content analytics: the approval-gated, anonymised
-- long-format batch (src/analytics/engagement).

-- CreateEnum
CREATE TYPE "EngagementXAxis" AS ENUM ('CALENDAR_WEEK', 'WEEKS_SINCE_REG', 'WEEKS_FROM_FIRST_COMPLETION', 'CONTENT_BUCKET');

-- CreateTable
CREATE TABLE "engagement_analytics_batches" (
    "id" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "asOfWeek" DATE NOT NULL,
    "status" "AnalyticsBatchStatus" NOT NULL DEFAULT 'STAGING',
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "publishedBy" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectedBy" TEXT,
    "rejectionReason" TEXT,
    "recordCount" INTEGER NOT NULL DEFAULT 0,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "engagement_analytics_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "engagement_analytics_facts" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "metric" TEXT NOT NULL,
    "xAxis" "EngagementXAxis" NOT NULL,
    "x" TEXT NOT NULL,
    "xIndex" INTEGER NOT NULL,
    "series" TEXT NOT NULL DEFAULT '',
    "breakdownKey" TEXT NOT NULL DEFAULT '',
    "breakdownValue" TEXT NOT NULL DEFAULT '',
    "value" DOUBLE PRECISION,
    "nUsers" INTEGER NOT NULL,

    CONSTRAINT "engagement_analytics_facts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "engagement_analytics_batches_status_idx" ON "engagement_analytics_batches"("status");

-- CreateIndex
CREATE INDEX "engagement_analytics_batches_asOfWeek_idx" ON "engagement_analytics_batches"("asOfWeek");

-- CreateIndex
CREATE INDEX "engagement_analytics_batches_periodStart_periodEnd_idx" ON "engagement_analytics_batches"("periodStart", "periodEnd");

-- CreateIndex
CREATE INDEX "engagement_analytics_facts_batchId_metric_breakdownKey_idx" ON "engagement_analytics_facts"("batchId", "metric", "breakdownKey");

-- AddForeignKey
ALTER TABLE "engagement_analytics_facts" ADD CONSTRAINT "engagement_analytics_facts_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "engagement_analytics_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

