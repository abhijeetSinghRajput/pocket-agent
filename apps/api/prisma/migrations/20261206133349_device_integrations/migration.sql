-- AlterTable
ALTER TABLE "devices" ADD COLUMN     "integrationKey" JSONB,
ADD COLUMN     "integrationKeyVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "integrationKeyVerifiedBy" UUID,
ADD COLUMN     "integrations" JSONB,
ADD COLUMN     "integrationsRevision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "integrationsUpdatedAt" TIMESTAMP(3);
