-- A chat approval's progress line ("Gmail · organise: 39 done in this chat …") no longer splits a run
-- of tool calls, and a run names the connections it used (their icons on the row). Rebuild every
-- stored timeline in the background; the current one stays readable until it is replaced.
UPDATE "chat_projection_work"
SET "pending" = true, "fullReplay" = true, "revision" = "revision" + 1, "availableAt" = now()
WHERE "timelineReady" = true;
