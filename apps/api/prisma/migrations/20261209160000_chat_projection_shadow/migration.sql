CREATE TABLE "chat_turns" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL,
    "toolCount" INTEGER NOT NULL,
    "readCount" INTEGER NOT NULL,
    "writeCount" INTEGER NOT NULL,
    "commandCount" INTEGER NOT NULL,
    "failedCount" INTEGER NOT NULL,
    CONSTRAINT "chat_turns_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chat_turns_id_fkey" FOREIGN KEY ("id") REFERENCES "agent_events"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "chat_turns_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "agent_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "chat_messages" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "turnId" UUID,
    "role" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "attachments" JSONB,
    "isProgress" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chat_messages_id_fkey" FOREIGN KEY ("id") REFERENCES "agent_events"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "chat_messages_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "agent_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "chat_messages_turnId_fkey" FOREIGN KEY ("turnId") REFERENCES "chat_turns"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "chat_turn_events" (
    "eventId" UUID NOT NULL,
    "turnId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "chat_turn_events_pkey" PRIMARY KEY ("eventId"),
    CONSTRAINT "chat_turn_events_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "agent_events"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "chat_turn_events_turnId_fkey" FOREIGN KEY ("turnId") REFERENCES "chat_turns"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "chat_projection_work" (
    "sessionId" UUID NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 1,
    "pending" BOOLEAN NOT NULL DEFAULT true,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "failures" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "chat_projection_work_pkey" PRIMARY KEY ("sessionId"),
    CONSTRAINT "chat_projection_work_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "agent_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "chat_messages_sessionId_createdAt_id_idx" ON "chat_messages"("sessionId", "createdAt", "id");
CREATE INDEX "chat_messages_turnId_idx" ON "chat_messages"("turnId");
CREATE INDEX "chat_turns_sessionId_startedAt_id_idx" ON "chat_turns"("sessionId", "startedAt", "id");
CREATE INDEX "chat_turn_events_turnId_createdAt_eventId_idx" ON "chat_turn_events"("turnId", "createdAt", "eventId");
CREATE INDEX "chat_projection_work_pending_availableAt_sessionId_idx" ON "chat_projection_work"("pending", "availableAt", "sessionId");
