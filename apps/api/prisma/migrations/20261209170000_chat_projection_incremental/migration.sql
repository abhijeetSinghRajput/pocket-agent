ALTER TABLE "agent_events" ADD COLUMN "chatSequence" BIGINT, ADD COLUMN "chatQueuedAt" TIMESTAMP(3);
ALTER TABLE "chat_projection_work"
  ADD COLUMN "appliedRevision" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "fullReplay" BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX "agent_events_sessionId_chatSequence_idx" ON "agent_events" ("sessionId", "chatSequence");

CREATE INDEX "agent_events_chat_tool_idx" ON "agent_events" ("sessionId", (payload->>'toolUseId'), "createdAt", "id")
  WHERE "eventType" IN ('agent.tool.started', 'agent.tool.completed', 'agent.tool.failed');
CREATE INDEX "agent_events_chat_request_idx" ON "agent_events" ("sessionId", (payload->>'requestId'), "createdAt", "id")
  WHERE "eventType" IN ('agent.permission.requested', 'agent.permission.resolved');
