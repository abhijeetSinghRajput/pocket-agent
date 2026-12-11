-- Runs of tool calls are no longer split by events the chat never shows (status changes, token
-- usage, thinking-time notes), and they carry their links and result line. Rebuild every stored
-- timeline in the background; the current one stays readable until its replacement is written.
UPDATE "chat_projection_work"
SET "pending" = true, "fullReplay" = true, "revision" = "revision" + 1, "availableAt" = now()
WHERE "timelineReady" = true;
