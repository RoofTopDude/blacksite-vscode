// Blacksite Data Workbench — schema v4 (embedded for runtime bundling).
// Keep this DDL identical to v4.sql.

export const V4_SCHEMA = `-- Blacksite Data Workbench — schema v4
-- Removes what nothing ever wrote, and gives every conversation its title: the first thing the
-- user said in it.

DROP VIEW IF EXISTS v_recent_agent_activity;
DROP TABLE IF EXISTS core_tool_events;
DROP TABLE IF EXISTS core_retrieval_runs;

UPDATE core_agent_sessions
SET title = (
  SELECT substr(trim(replace(replace(m.content, char(10), ' '), char(13), ' ')), 1, 80)
  FROM core_messages m
  WHERE m.session_id = core_agent_sessions.id AND m.role = 'user' AND m.content NOT LIKE 'Context (%'
  ORDER BY m.turn_index, m.created_at LIMIT 1
)
WHERE title IS NULL;
`;
