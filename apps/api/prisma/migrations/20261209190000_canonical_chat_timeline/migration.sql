ALTER TABLE "chat_projection_work" ADD COLUMN "timelineReady" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "chat_timeline_entries" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "eventIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "summary" JSONB,
    CONSTRAINT "chat_timeline_entries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chat_timeline_entries_id_fkey" FOREIGN KEY ("id") REFERENCES "agent_events"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "chat_timeline_entries_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "agent_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "chat_timeline_entries_sessionId_createdAt_id_idx" ON "chat_timeline_entries"("sessionId", "createdAt", "id");
