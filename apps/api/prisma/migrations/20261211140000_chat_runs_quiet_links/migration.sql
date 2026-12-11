-- A folded run now offers only the one link its output asked to open, and result links (package,
-- pull request, deploy); a list of URLs no longer turns into "Action needed" chips. Rebuild every
-- stored timeline in the background; the current one stays readable until it is replaced.
UPDATE "chat_projection_work"
SET "pending" = true, "fullReplay" = true, "revision" = "revision" + 1, "availableAt" = now()
WHERE "timelineReady" = true;
