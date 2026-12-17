-- A sensitive tool's approval preview on a pending run approval (cleared when it closes).
ALTER TABLE "workflow_asks" ADD COLUMN "preview" JSONB;
