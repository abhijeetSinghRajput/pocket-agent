-- Tokens a chat's turns used (input without cache reads, and output), from agent.turn.usage.
-- AlterTable
ALTER TABLE "agent_sessions" ADD COLUMN "inputTokens" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "outputTokens" BIGINT NOT NULL DEFAULT 0;
