export const LIFECYCLES = ['new', 'engaged', 'interested', 'qualified', 'customer', 'lost'] as const;
export const LIFECYCLE_LABELS: Record<string, string> = {
  new: 'New enquiry', engaged: 'Engaged', interested: 'Interested', qualified: 'Qualified', customer: 'Converted', lost: 'Lost',
};
export const CLASSIFICATIONS = ['interested', 'info_request', 'quotation', 'not_interested', 'out_of_office', 'unsubscribe', 'bounce', 'manual_review'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];
export const CLASSIFICATION_LABELS: Record<string, string> = {
  interested: 'Interested', info_request: 'Wants information', quotation: 'Wants a quotation', not_interested: 'Not interested',
  out_of_office: 'Out of office', unsubscribe: 'Unsubscribe', bounce: 'Bounced', manual_review: 'Needs review',
};
export const SOURCES = ['manual', 'csv_import', 'online_sheet', 'website_form', 'landing_page', 'meta_lead', 'email_reply', 'api', 'webhook', 'workflow'] as const;
export const SOURCE_LABELS: Record<string, string> = {
  manual: 'Added by hand', csv_import: 'File import', online_sheet: 'Online sheet', website_form: 'Website form', landing_page: 'Landing page', meta_lead: 'Meta lead form',
  email_reply: 'Email reply', api: 'API', webhook: 'Webhook', workflow: 'Workflow',
};
/** Standard contact columns that can be mapped, filtered, templated and updated. */
export const CONTACT_FIELDS: { key: string; label: string; aliases: string[] }[] = [
  { key: 'email', label: 'Email', aliases: ['email', 'emailaddress', 'mail', 'workemail', 'emailid', 'contactemail'] },
  { key: 'first_name', label: 'First name', aliases: ['firstname', 'fname', 'givenname', 'first'] },
  { key: 'last_name', label: 'Last name', aliases: ['lastname', 'lname', 'surname', 'familyname', 'last'] },
  { key: 'full_name', label: 'Full name', aliases: ['name', 'fullname', 'contactname', 'contactperson', 'customername', 'leadname'] },
  { key: 'phone', label: 'Phone', aliases: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'mobileno', 'contactnumber', 'contactno', 'tel', 'telephone', 'whatsapp', 'cell', 'phoneno'] },
  { key: 'company', label: 'Company', aliases: ['company', 'companyname', 'organisation', 'organization', 'business', 'businessname', 'firm', 'account'] },
  { key: 'title', label: 'Job title', aliases: ['title', 'jobtitle', 'designation', 'role', 'position'] },
  { key: 'location', label: 'Location', aliases: ['location', 'city', 'address', 'region', 'state', 'country', 'area'] },
  { key: 'industry', label: 'Industry', aliases: ['industry', 'sector', 'vertical'] },
  { key: 'service_interest', label: 'Interested in', aliases: ['serviceinterest', 'service', 'interest', 'interestedin', 'product', 'requirement', 'enquiryfor'] },
  { key: 'website', label: 'Website', aliases: ['website', 'url', 'web', 'site', 'domain'] },
  { key: 'timezone', label: 'Time zone', aliases: ['timezone', 'tz'] },
  { key: 'owner', label: 'Owner', aliases: ['owner', 'assignedto', 'leadowner', 'salesperson'] },
];
export const AGENT_SCOPES = {
  read: 'Read configuration, campaigns, workflows and totals',
  leads: 'Read contacts, conversations and replies',
  draft: 'Create and edit drafts',
  execute: 'Add leads, notes and tasks, run tests, pause automation, complete AI tasks, request approval',
} as const;
export type AgentScope = keyof typeof AGENT_SCOPES;
/** Stands in for a real person in previews and test runs. It is never stored. */
export const SAMPLE_CONTACT = { id: 'sample', first_name: 'Sam', last_name: 'Taylor', email: 'sam@example.com', phone: '+1 555 0100', company: 'Example Ltd', title: 'Manager', location: 'Springfield', lifecycle: 'new', score: 0, email_status: 'unknown', consent: 'granted', custom: {} as Record<string, unknown> };
