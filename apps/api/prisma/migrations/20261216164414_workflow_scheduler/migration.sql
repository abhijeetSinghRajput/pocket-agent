-- AlterTable
ALTER TABLE "devices" ADD COLUMN     "workflowSyncSeq" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "workflowsSyncedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "workflowHistoryRetentionDays" INTEGER NOT NULL DEFAULT 90;

-- CreateTable
CREATE TABLE "workflows" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "activeRev" INTEGER,
    "eligibleRev" INTEGER,
    "headRev" INTEGER,
    "agentId" TEXT NOT NULL,
    "nextRunAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "lastRunStatus" TEXT,
    "pcUpdatedAt" TIMESTAMP(3) NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_revisions" (
    "workflowId" UUID NOT NULL,
    "rev" INTEGER NOT NULL,
    "hash" TEXT NOT NULL,
    "policyHash" TEXT NOT NULL,
    "origin" JSONB NOT NULL,
    "definition" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workflow_revisions_pkey" PRIMARY KEY ("workflowId","rev")
);

-- CreateTable
CREATE TABLE "workflow_revision_states" (
    "workflowId" UUID NOT NULL,
    "rev" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL,
    "changedBy" JSONB,
    "reason" TEXT,
    "supersededByRev" INTEGER,
    "approval" JSONB,

    CONSTRAINT "workflow_revision_states_pkey" PRIMARY KEY ("workflowId","rev")
);

-- CreateTable
CREATE TABLE "workflow_skill_blobs" (
    "userId" UUID NOT NULL,
    "sha256" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "files" JSONB NOT NULL,
    "size" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_skill_blobs_pkey" PRIMARY KEY ("userId","sha256")
);

-- CreateTable
CREATE TABLE "workflow_runs" (
    "id" UUID NOT NULL,
    "workflowId" UUID NOT NULL,
    "rev" INTEGER NOT NULL,
    "revHash" TEXT NOT NULL,
    "trigger" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "failureCode" TEXT,
    "failureDetail" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "agent" JSONB,
    "usage" JSONB,
    "truncated" BOOLEAN NOT NULL DEFAULT false,
    "logBytes" INTEGER NOT NULL DEFAULT 0,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_run_steps" (
    "runId" UUID NOT NULL,
    "stepId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "output" JSONB,
    "finalText" TEXT,
    "failureCode" TEXT,
    "failureDetail" TEXT,
    "usage" JSONB,

    CONSTRAINT "workflow_run_steps_pkey" PRIMARY KEY ("runId","stepId","attempt")
);

-- CreateTable
CREATE TABLE "workflow_run_logs" (
    "runId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "workflow_run_logs_pkey" PRIMARY KEY ("runId","seq")
);

-- CreateTable
CREATE TABLE "workflow_drafts" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "workflowId" UUID,
    "baseRev" INTEGER,
    "baseRevHash" TEXT,
    "body" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "claimToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "result" JSONB,
    "supersededBy" UUID,
    "authorSessionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "workflow_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_asks" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "workflowId" UUID NOT NULL,
    "workflowName" TEXT NOT NULL,
    "stepId" TEXT,
    "kind" TEXT NOT NULL,
    "tool" TEXT,
    "message" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "decision" TEXT,
    "decidedBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "workflow_asks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "workflows_userId_deviceId_idx" ON "workflows"("userId", "deviceId");

-- CreateIndex
CREATE INDEX "workflow_runs_workflowId_startedAt_idx" ON "workflow_runs"("workflowId", "startedAt");

-- CreateIndex
CREATE INDEX "workflow_runs_startedAt_idx" ON "workflow_runs"("startedAt");

-- CreateIndex
CREATE INDEX "workflow_drafts_deviceId_status_submittedAt_idx" ON "workflow_drafts"("deviceId", "status", "submittedAt");

-- CreateIndex
CREATE INDEX "workflow_drafts_workflowId_status_idx" ON "workflow_drafts"("workflowId", "status");

-- CreateIndex
CREATE INDEX "workflow_asks_userId_status_idx" ON "workflow_asks"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_asks_deviceId_requestId_key" ON "workflow_asks"("deviceId", "requestId");

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_revisions" ADD CONSTRAINT "workflow_revisions_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_revision_states" ADD CONSTRAINT "workflow_revision_states_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_skill_blobs" ADD CONSTRAINT "workflow_skill_blobs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_run_steps" ADD CONSTRAINT "workflow_run_steps_runId_fkey" FOREIGN KEY ("runId") REFERENCES "workflow_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_run_logs" ADD CONSTRAINT "workflow_run_logs_runId_fkey" FOREIGN KEY ("runId") REFERENCES "workflow_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_drafts" ADD CONSTRAINT "workflow_drafts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_drafts" ADD CONSTRAINT "workflow_drafts_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_asks" ADD CONSTRAINT "workflow_asks_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_asks" ADD CONSTRAINT "workflow_asks_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
