// Persisted Cypher - registered once via the TWG Query Builder.
// This file is NOT sent at runtime; the app only sends TWG_QUERY_KEY + { userId }.
//
// Declared parameter: userId (Entity ID / ARI, required)
//   Format: ari:cloud:identity::user/{accountId}
//
// Note: The live registered query returns (user, wi). Extended OPTIONAL MATCH edges
// for blockers, specs, goals, and external PRs are kept below as comments because
// those relationship names vary by Teamwork Graph schema availability (Confluence
// specs also have a Jira remote-link fallback in code).

MATCH (user:AtlassianUser {ari: $userId})
      -[:atlassian_user_assigned_jira_work_item]->(wi:JiraWorkItem)
RETURN user, wi
LIMIT 25

// Planned extended query (adjust relationship names in TWG Query Builder if enabled):
// OPTIONAL MATCH (wi)-[:jira_work_item_is_blocked_by]->(blocker:JiraWorkItem)
// OPTIONAL MATCH (wi)-[:jira_work_item_remote_link]->(spec:ConfluencePage)
// OPTIONAL MATCH (wi)-[:jira_work_item_contributes_to]->(goal:AtlassianGoal)
// OPTIONAL MATCH (wi)-[:jira_work_item_links_external_pull_request]->(pr:ExternalPullRequest)
