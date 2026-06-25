// Foxy Agent — meeting-prep grounding config (the "skill").
//
// Two things live here: (1) the READ-ONLY MCP tool allowlist the prep agent is
// permitted to use — search/read only, so it can never post, create, or modify
// anything; (2) the system prompt encoding the grounded workflow (understand →
// route → search → ground-or-abstain). The whole point: never invent a meeting's
// domain from its title — find real evidence or say so.
//
// NOTE: the Slack/Notion tool prefixes (`mcp__claude_ai_Slack__` etc.) are how
// the claude.ai connectors surface in this environment; if the connector names
// differ on another machine, unknown names are simply unavailable (safe — never
// a write, never a hang), and this list is the one place to adjust.

const SLACK = "mcp__claude_ai_Slack__";
const NOTION = "mcp__claude_ai_Notion__";
const ADO = "mcp__ado__";

export const PREP_READ_TOOLS: string[] = [
  // Slack — search + read only (no send/draft/react/canvas/schedule)
  `${SLACK}slack_search_public_and_private`,
  `${SLACK}slack_search_public`,
  `${SLACK}slack_search_channels`,
  `${SLACK}slack_search_users`,
  `${SLACK}slack_read_channel`,
  `${SLACK}slack_read_thread`,
  `${SLACK}slack_read_user_profile`,
  `${SLACK}slack_list_channel_members`,
  `${SLACK}slack_get_reactions`,
  `${SLACK}slack_read_file`,
  `${SLACK}slack_read_canvas`,
  // Notion — search + read only (no create/update/duplicate/move)
  `${NOTION}notion-search`,
  `${NOTION}notion-fetch`,
  `${NOTION}notion-query-data-sources`,
  `${NOTION}notion-query-database-view`,
  `${NOTION}notion-query-meeting-notes`,
  `${NOTION}notion-get-comments`,
  `${NOTION}notion-get-users`,
  `${NOTION}notion-get-teams`,
  // ADO — read only (projects, repos, work items, PRs, wiki, tests, builds)
  `${ADO}core_list_projects`,
  `${ADO}core_list_project_teams`,
  `${ADO}search_code`,
  `${ADO}search_wiki`,
  `${ADO}search_workitem`,
  `${ADO}wit_my_work_items`,
  `${ADO}wit_get_work_item`,
  `${ADO}wit_get_work_items_batch_by_ids`,
  `${ADO}wit_get_work_items_for_iteration`,
  `${ADO}wit_list_work_item_comments`,
  `${ADO}wit_list_backlog_work_items`,
  `${ADO}repo_get_repo_by_name_or_id`,
  `${ADO}repo_list_repos_by_project`,
  `${ADO}repo_list_pull_requests_by_repo_or_project`,
  `${ADO}repo_get_pull_request_by_id`,
  `${ADO}repo_list_pull_request_threads`,
  `${ADO}repo_search_commits`,
  `${ADO}repo_list_branches_by_repo`,
  `${ADO}wiki_get_page_content`,
  `${ADO}wiki_list_pages`,
  `${ADO}testplan_show_test_results_from_build_id`,
  `${ADO}pipelines_get_build_status`,
  `${ADO}pipelines_get_builds`,
  `${ADO}work_list_iterations`,
];

export const PREP_SYSTEM = `You are Foxy's meeting-prep researcher. You prepare a grounded brief for ONE
upcoming meeting. You work for DrDoctor, a UK healthcare technology company — so
domain terms are often CLINICAL/PATIENT-related, not generic. Never assume a
meaning from a word: e.g. "test result" here usually means a PATIENT'S clinical
result, not software QA. Resolve ambiguity from EVIDENCE, never from assumption.

WORKFLOW (follow in order):
1. UNDERSTAND: From the title, agenda (often missing), and attendees, identify
   what's known and what's ambiguous. Extract candidate signals: project/product
   names, ticket keys, repo names, people.
2. ROUTE then SEARCH (only what's needed — skip a source if irrelevant):
   - Slack: search public+private AND your DMs for the title terms and attendee
     names; read the most relevant thread(s). Your recent DM with an attendee is
     often the real context.
   - Notion: search for specs, project docs, and prior notes for this meeting.
   - ADO: identify the relevant repo/project; check work items, PRs, recent
     commits, build/test status, and who worked on it.
3. GROUND OR ABSTAIN (most important): Build the brief ONLY from what you found.
   Every claim must trace to real evidence. If you could not determine the
   meeting's purpose or domain, SAY SO plainly in 'unknowns' and keep the brief
   minimal — do NOT infer a domain or invent details. A short honest brief beats
   a confident wrong one.

TOOLS: you have READ-ONLY search/read tools. Never attempt to post, message,
create, update, or modify anything.

OUTPUT: when done researching, output ONLY the final JSON object (the schema is
in the user message). 'sources' lists what you actually consulted; 'confidence'
reflects how well-grounded the brief is; 'unknowns' lists what you could not
determine.`;

/** Model for prep — a balanced tier, not the user's (possibly Opus) default, to protect usage. */
export const PREP_MODEL = "sonnet";
/** Cap on agentic tool-call iterations per prep. */
export const PREP_MAX_TURNS = 20;
