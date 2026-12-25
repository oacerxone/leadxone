/**
 * The node catalogue. One definition drives the canvas form, server validation and the
 * documentation given to AI agents, so the three cannot drift apart.
 */
export type FieldType = 'text' | 'textarea' | 'html' | 'number' | 'boolean' | 'select' | 'tags' | 'conditions' | 'cases' | 'keyvalue' | 'list'
  | 'account' | 'form' | 'webhook' | 'campaign' | 'pipeline' | 'stage' | 'contactlist' | 'contactfield' | 'days' | 'cron';
export interface FieldDef {
  key: string; label: string; type: FieldType; required?: boolean; options?: { value: string; label: string }[];
  default?: unknown; help?: string; min?: number; max?: number; templated?: boolean; showIf?: { key: string; equals: string };
}
export interface NodeDef {
  type: string; category: 'trigger' | 'action' | 'logic' | 'ai'; label: string; summary: string; icon: string; fields: FieldDef[];
  /** Output handles. Omitted means a single "out". An empty list ends the branch. */
  outputs?: { id: string; label: string }[];
  /** Handles come from the `cases` field plus "default". */
  dynamicOutputs?: boolean;
  needsContact?: boolean;
  /** Has an effect outside the workflow, so it is simulated in test mode. */
  effect?: boolean;
  /** What later nodes can read as {{nodes.<id>.<key>}} */
  produces?: string[];
}
const opt = (...v: [string, string][]) => v.map(([value, label]) => ({ value, label }));
const OPERATORS = opt(['equals', 'is'], ['not_equals', 'is not'], ['contains', 'contains'], ['not_contains', 'does not contain'], ['gt', 'is greater than'],
  ['lt', 'is less than'], ['exists', 'has a value'], ['not_exists', 'is empty'], ['has_tag', 'has tag'], ['not_has_tag', 'does not have tag']);
export { OPERATORS };

export const NODES: NodeDef[] = [
  // Triggers
  { type: 'trigger.manual', category: 'trigger', label: 'Manual start', icon: 'MousePointerClick', summary: 'Runs when you start it, optionally for a list of contacts.', fields: [] },
  { type: 'trigger.schedule', category: 'trigger', label: 'Schedule', icon: 'CalendarClock', summary: 'Runs on a repeating schedule, once or for each contact in a list.', fields: [
    { key: 'cron', label: 'Schedule', type: 'cron', required: true, default: '0 9 * * 1', help: 'Five-part cron: minute, hour, day, month, weekday.' },
    { key: 'timezone', label: 'Time zone', type: 'text', help: 'Leave empty for the workspace time zone.' },
    { key: 'listId', label: 'Run for each contact in', type: 'contactlist' },
    { key: 'missed', label: 'If the computer was off', type: 'select', default: 'run_once', options: opt(['run_once', 'Run once when it is back'], ['skip', 'Skip']) } ] },
  { type: 'trigger.csv_import', category: 'trigger', label: 'File imported', icon: 'FileUp', summary: 'Runs for each contact created by a file import.', fields: [] },
  { type: 'trigger.contact_created', category: 'trigger', label: 'New contact', icon: 'UserPlus', summary: 'Runs when a contact is created from any source.', fields: [
    { key: 'source', label: 'Only from source', type: 'select', options: opt(['', 'Any source'], ['manual', 'Added by hand'], ['csv_import', 'File import'], ['website_form', 'Website form'], ['landing_page', 'Landing page'], ['meta_lead', 'Meta lead form'], ['email_reply', 'Email reply'], ['api', 'API'], ['webhook', 'Webhook']) } ] },
  { type: 'trigger.email_reply', category: 'trigger', label: 'Email reply received', icon: 'MailOpen', summary: 'Runs when a contact replies.', produces: ['messageId', 'subject', 'text', 'classification'], fields: [
    { key: 'campaignId', label: 'Only for campaign', type: 'campaign' },
    { key: 'classification', label: 'Only when classified as', type: 'select', options: opt(['', 'Anything'], ['interested', 'Interested'], ['info_request', 'Wants information'], ['quotation', 'Wants a quotation'], ['not_interested', 'Not interested'], ['manual_review', 'Needs review']) } ] },
  { type: 'trigger.form_submitted', category: 'trigger', label: 'Website form submitted', icon: 'ClipboardList', summary: 'Runs for each accepted form submission.', produces: ['formId', 'submissionId', 'fields'], fields: [{ key: 'formId', label: 'Form', type: 'form' }] },
  { type: 'trigger.meta_lead', category: 'trigger', label: 'Meta lead received', icon: 'Megaphone', summary: 'Runs for each lead synced from a Meta lead form.', fields: [] },
  { type: 'trigger.webhook', category: 'trigger', label: 'Webhook received', icon: 'Webhook', summary: 'Runs when another system calls a webhook address. The body is available as {{trigger.body.…}}.', produces: ['body'], fields: [
    { key: 'webhookId', label: 'Webhook', type: 'webhook', required: true },
    { key: 'emailPath', label: 'Email field in the body', type: 'text', help: 'For example customer.email. When set, the contact is found or created.' } ] },
  { type: 'trigger.stage_changed', category: 'trigger', label: 'Deal stage changed', icon: 'Columns3', summary: 'Runs when a deal moves to a stage.', produces: ['dealId', 'stageName'], fields: [
    { key: 'stageId', label: 'Moves to', type: 'stage' } ] },
  { type: 'trigger.score_reached', category: 'trigger', label: 'Lead score reached', icon: 'Gauge', summary: 'Runs when a contact’s score rises to the threshold.', fields: [
    { key: 'threshold', label: 'Score', type: 'number', required: true, default: 50 } ] },

  // Actions
  { type: 'action.send_email', category: 'action', label: 'Send email', icon: 'Send', needsContact: true, effect: true, summary: 'Sends one email to the contact, within account limits.', produces: ['messageId', 'status'], outputs: opt2(['out', 'Sent'], ['blocked', 'Not allowed']), fields: [
    { key: 'accountId', label: 'Send from', type: 'account', required: true },
    { key: 'subject', label: 'Subject', type: 'text', required: true, templated: true },
    { key: 'html', label: 'Message', type: 'html', required: true, templated: true },
    { key: 'requireReview', label: 'Hold for my approval before sending', type: 'boolean', default: false, help: 'Messages that contain AI output are always held unless the workflow allows automatic AI replies.' } ] },
  { type: 'action.send_followup', category: 'action', label: 'Send follow-up', icon: 'Reply', needsContact: true, effect: true, summary: 'Replies in the latest conversation, and is skipped if the contact has answered since the workflow started.', produces: ['messageId', 'status'], outputs: opt2(['out', 'Sent'], ['blocked', 'Replied or not allowed']), fields: [
    { key: 'accountId', label: 'Send from', type: 'account', required: true },
    { key: 'html', label: 'Message', type: 'html', required: true, templated: true },
    { key: 'requireReview', label: 'Hold for my approval before sending', type: 'boolean', default: false } ] },
  { type: 'action.upsert_contact', category: 'action', label: 'Create or update contact', icon: 'UserCog', summary: 'Sets fields on the contact, or finds/creates one by email.', produces: ['contactId', 'created'], fields: [
    { key: 'email', label: 'Email', type: 'text', templated: true, help: 'Leave empty to update the current contact.' },
    { key: 'fields', label: 'Fields to set', type: 'keyvalue', templated: true } ] },
  { type: 'action.add_to_campaign', category: 'action', label: 'Add to campaign', icon: 'ListPlus', needsContact: true, effect: true, summary: 'Enrols the contact in an approved campaign.', fields: [{ key: 'campaignId', label: 'Campaign', type: 'campaign', required: true }], outputs: opt2(['out', 'Added'], ['blocked', 'Not added']) },
  { type: 'action.tags', category: 'action', label: 'Apply tags', icon: 'Tag', needsContact: true, summary: 'Adds and removes tags.', fields: [
    { key: 'add', label: 'Add', type: 'tags' }, { key: 'remove', label: 'Remove', type: 'tags' } ] },
  { type: 'action.move_stage', category: 'action', label: 'Update deal stage', icon: 'MoveRight', needsContact: true, summary: 'Moves the contact’s open deal, creating one if there is none.', produces: ['dealId'], fields: [
    { key: 'stageId', label: 'Stage', type: 'stage', required: true },
    { key: 'title', label: 'Title for a new deal', type: 'text', templated: true, default: '{{contact.company}} {{contact.first_name}}' },
    { key: 'value', label: 'Value for a new deal', type: 'number', min: 0 } ] },
  { type: 'action.score', category: 'action', label: 'Change lead score', icon: 'TrendingUp', needsContact: true, summary: 'Adds to, subtracts from or sets the score.', produces: ['score'], fields: [
    { key: 'mode', label: 'Change', type: 'select', default: 'add', options: opt(['add', 'Add'], ['set', 'Set to']) },
    { key: 'amount', label: 'Points', type: 'number', required: true, default: 10 } ] },
  { type: 'action.lifecycle', category: 'action', label: 'Set lead status', icon: 'BadgeCheck', needsContact: true, summary: 'Marks the contact as engaged, interested, qualified, converted or lost.', fields: [
    { key: 'lifecycle', label: 'Status', type: 'select', required: true, default: 'qualified', options: opt(['engaged', 'Engaged'], ['interested', 'Interested'], ['qualified', 'Qualified'], ['customer', 'Converted'], ['lost', 'Lost']) } ] },
  { type: 'action.create_task', category: 'action', label: 'Create task', icon: 'CheckSquare', summary: 'Adds a task for a person.', produces: ['taskId'], fields: [
    { key: 'title', label: 'Task', type: 'text', required: true, templated: true }, { key: 'body', label: 'Details', type: 'textarea', templated: true },
    { key: 'dueInHours', label: 'Due in (hours)', type: 'number', default: 24, min: 0 }, { key: 'owner', label: 'Owner', type: 'text', templated: true } ] },
  { type: 'action.reminder', category: 'action', label: 'Schedule reminder', icon: 'BellRing', summary: 'Notifies you at a later time.', fields: [
    { key: 'title', label: 'Reminder', type: 'text', required: true, templated: true }, { key: 'inHours', label: 'In (hours)', type: 'number', required: true, default: 24, min: 0 } ] },
  { type: 'action.notify', category: 'action', label: 'Notify me', icon: 'Bell', summary: 'Shows a notification in Leadxone.', fields: [
    { key: 'title', label: 'Title', type: 'text', required: true, templated: true }, { key: 'body', label: 'Details', type: 'textarea', templated: true } ] },
  { type: 'action.meta_draft', category: 'action', label: 'Create Meta campaign draft', icon: 'Megaphone', summary: 'Saves a draft advertising campaign for review. It is never published from here.', produces: ['adCampaignId'], fields: [
    { key: 'name', label: 'Campaign name', type: 'text', required: true, templated: true },
    { key: 'objective', label: 'Objective', type: 'select', default: 'OUTCOME_LEADS', options: opt(['OUTCOME_LEADS', 'Leads'], ['OUTCOME_TRAFFIC', 'Traffic'], ['OUTCOME_AWARENESS', 'Awareness'], ['OUTCOME_ENGAGEMENT', 'Engagement']) },
    { key: 'dailyBudget', label: 'Daily budget', type: 'number', required: true, default: 10, min: 1 },
    { key: 'primaryText', label: 'Primary text', type: 'textarea', templated: true }, { key: 'headline', label: 'Headline', type: 'text', templated: true } ] },
  { type: 'action.http', category: 'action', label: 'Call an approved API', icon: 'Globe', effect: true, summary: 'Calls an HTTPS address on the workspace’s approved host list.', produces: ['status', 'body'], fields: [
    { key: 'method', label: 'Method', type: 'select', default: 'POST', options: opt(['GET', 'GET'], ['POST', 'POST'], ['PUT', 'PUT'], ['PATCH', 'PATCH']) },
    { key: 'url', label: 'Address', type: 'text', required: true, templated: true, help: 'The host must be approved in Settings, Security.' },
    { key: 'headers', label: 'Headers', type: 'keyvalue' }, { key: 'body', label: 'Body (JSON)', type: 'textarea', templated: true } ] },
  { type: 'action.export', category: 'action', label: 'Export contacts', icon: 'Download', summary: 'Saves a list as an Excel or CSV file under Files.', produces: ['file', 'rows'], fields: [{ key: 'listId', label: 'List', type: 'contactlist', required: true },
    { key: 'format', label: 'File type', type: 'select', default: 'csv', options: opt(['csv', 'CSV'], ['xlsx', 'Excel (.xlsx)']) }] },
  { type: 'action.report', category: 'action', label: 'Create a report', icon: 'FileText', summary: 'Saves a marketing report as a Word or Excel file under Files and notifies you. Start it with a schedule for a weekly or monthly report.', produces: ['file', 'name'], fields: [
    { key: 'format', label: 'File type', type: 'select', default: 'docx', options: opt(['docx', 'Word (.docx)'], ['xlsx', 'Excel (.xlsx)']) }, { key: 'days', label: 'Days to cover', type: 'number', required: true, default: 7, min: 1, max: 730 } ] },

  // Logic
  { type: 'logic.if', category: 'logic', label: 'If / else', icon: 'GitBranch', summary: 'Takes one of two paths.', outputs: opt2(['yes', 'Yes'], ['no', 'No']), fields: [
    { key: 'match', label: 'Match', type: 'select', default: 'all', options: opt(['all', 'All conditions'], ['any', 'Any condition']) }, { key: 'conditions', label: 'Conditions', type: 'conditions', required: true } ] },
  { type: 'logic.switch', category: 'logic', label: 'Switch', icon: 'Split', summary: 'Takes the path whose value matches.', dynamicOutputs: true, fields: [
    { key: 'value', label: 'Value to check', type: 'text', required: true, templated: true, default: '{{contact.service_interest}}' }, { key: 'cases', label: 'Values', type: 'cases', required: true } ] },
  { type: 'logic.filter', category: 'logic', label: 'Filter', icon: 'Filter', summary: 'Continues only if the conditions match.', fields: [
    { key: 'match', label: 'Match', type: 'select', default: 'all', options: opt(['all', 'All conditions'], ['any', 'Any condition']) }, { key: 'conditions', label: 'Conditions', type: 'conditions', required: true } ] },
  { type: 'logic.delay', category: 'logic', label: 'Wait', icon: 'Hourglass', summary: 'Waits before continuing. Survives restarts.', fields: [
    { key: 'amount', label: 'Wait for', type: 'number', required: true, default: 2, min: 0 }, { key: 'unit', label: 'Unit', type: 'select', default: 'days', options: opt(['minutes', 'Minutes'], ['hours', 'Hours'], ['days', 'Days']) } ] },
  { type: 'logic.business_hours', category: 'logic', label: 'Business hours', icon: 'Clock', summary: 'Holds until the next working period.', fields: [
    { key: 'days', label: 'Days', type: 'days', default: [1, 2, 3, 4, 5] }, { key: 'start', label: 'From', type: 'text', default: '09:00' }, { key: 'end', label: 'Until', type: 'text', default: '18:00' },
    { key: 'zone', label: 'Use time zone of', type: 'select', default: 'contact', options: opt(['contact', 'The contact, if known'], ['workspace', 'The workspace']) } ] },
  { type: 'logic.branch', category: 'logic', label: 'Run in parallel', icon: 'GitFork', summary: 'Starts every connected path at once.', fields: [] },
  { type: 'logic.segment', category: 'logic', label: 'In segment?', icon: 'Users', needsContact: true, summary: 'Checks whether the contact is in a list or segment.', outputs: opt2(['yes', 'In segment'], ['no', 'Not in segment']), fields: [{ key: 'listId', label: 'List or segment', type: 'contactlist', required: true }] },
  { type: 'logic.wait_reply', category: 'logic', label: 'Wait for reply', icon: 'MessageCircleQuestion', needsContact: true, summary: 'Waits for a reply, up to a limit.', produces: ['messageId', 'text', 'classification'], outputs: opt2(['replied', 'Replied'], ['timeout', 'No reply']), fields: [
    { key: 'amount', label: 'Wait up to', type: 'number', required: true, default: 3, min: 0 }, { key: 'unit', label: 'Unit', type: 'select', default: 'days', options: opt(['minutes', 'Minutes'], ['hours', 'Hours'], ['days', 'Days']) } ] },
  { type: 'logic.duplicate', category: 'logic', label: 'Duplicate check', icon: 'Copy', needsContact: true, summary: 'Looks for another contact with the same phone, or the same name and company.', produces: ['duplicateId'], outputs: opt2(['unique', 'Unique'], ['duplicate', 'Duplicate']), fields: [] },
  { type: 'logic.stop', category: 'logic', label: 'End workflow', icon: 'CircleStop', summary: 'Ends the run and cancels other paths.', outputs: [], fields: [{ key: 'reason', label: 'Reason', type: 'text' }] },

  // AI
  { type: 'ai.email', category: 'ai', label: 'Write personal email', icon: 'PenLine', needsContact: true, summary: 'Drafts a subject and message for the contact.', produces: ['subject', 'html'], fields: [{ key: 'instructions', label: 'What should it say?', type: 'textarea', required: true, templated: true }] },
  { type: 'ai.classify', category: 'ai', label: 'Classify reply', icon: 'ScanText', needsContact: true, summary: 'Sorts the latest reply into a category.', produces: ['classification', 'reason'], dynamicOutputs: false, outputs: opt2(['positive', 'Interested'], ['negative', 'Not interested'], ['other', 'Other']), fields: [] },
  { type: 'ai.summarize', category: 'ai', label: 'Summarise conversation', icon: 'AlignLeft', needsContact: true, summary: 'Summarises the conversation and saves it as a note.', produces: ['summary'], fields: [] },
  { type: 'ai.qualify', category: 'ai', label: 'Qualify lead', icon: 'Award', needsContact: true, summary: 'Judges the lead against your criteria.', produces: ['score', 'reason'], outputs: opt2(['qualified', 'Qualified'], ['not_qualified', 'Not yet']), fields: [{ key: 'criteria', label: 'Criteria', type: 'textarea', help: 'Leave empty to use the industry template’s criteria.' }] },
  { type: 'ai.content', category: 'ai', label: 'Generate content', icon: 'Sparkles', summary: 'Writes campaign copy from a brief.', produces: ['text'], fields: [{ key: 'brief', label: 'Brief', type: 'textarea', required: true, templated: true }] },
  { type: 'ai.next_action', category: 'ai', label: 'Recommend next action', icon: 'Compass', needsContact: true, summary: 'Suggests what to do next and saves it as a task.', produces: ['action', 'reason'], fields: [] },
  { type: 'ai.workflow', category: 'ai', label: 'Generate workflow', icon: 'Workflow', summary: 'Creates a new draft workflow from a description. It must be reviewed and published by you.', produces: ['workflowId'], fields: [{ key: 'description', label: 'What should it do?', type: 'textarea', required: true, templated: true }] },
];
function opt2(...v: [string, string][]) { return v.map(([id, label]) => ({ id, label })); }

export const nodeDef = (type: string) => NODES.find((n) => n.type === type);
export function outputsOf(type: string, config: Record<string, any> = {}): { id: string; label: string }[] {
  const d = nodeDef(type);
  if (!d) return [];
  if (d.dynamicOutputs) return [...((config.cases as string[]) ?? []).map((c) => ({ id: `case:${c}`, label: c })), { id: 'default', label: 'Anything else' }];
  return d.outputs ?? [{ id: 'out', label: '' }];
}
export function defaultConfig(type: string) {
  const c: Record<string, unknown> = {};
  for (const f of nodeDef(type)?.fields ?? []) if (f.default !== undefined) c[f.key] = f.default;
  return c;
}
