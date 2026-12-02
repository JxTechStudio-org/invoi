-- Issue #152: one status column, mock flag, and indexes for /analytics/latest and the AI budget.

-- AlterTable: `status` (AnalysisJobStatus) is the only job state; `state` was never updated.
ALTER TABLE "AnalysisJob" DROP COLUMN "state",
ADD COLUMN "mock" BOOLEAN NOT NULL DEFAULT false;

-- DropIndex
DROP INDEX "AnalysisJob_userId_type_status_idx";

-- CreateIndex
CREATE INDEX "AnalysisJob_userId_type_status_createdAt_idx" ON "AnalysisJob"("userId", "type", "status", "createdAt");

-- CreateIndex
CREATE INDEX "AnalysisJob_createdAt_idx" ON "AnalysisJob"("createdAt");
