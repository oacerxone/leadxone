// Writes templates/*.json. Run once when adding a built-in industry; the JSON files are the source of truth after that.
import fs from 'node:fs';
const p = (...l) => l.map((x) => `<p>${x}</p>`).join('');
const f = (key, label, type = 'text', options) => ({ key, label, type, ...(options ? { options } : {}) });
const stages = (...s) => s.map(([name, probability, kind = 'open']) => ({ name, probability, kind }));
const HI = 'Hi {{contact.first_name|there}},', SIGN = '{{sender.name}}<br>{{business.name}}';

function workflows(t) {
  const ack = t.emails.find((e) => e.key === 'ack'), nudge = t.emails.find((e) => e.key === 'nudge');
  const n = (id, type, x, y, config = {}, name) => ({ id, type, position: { x, y }, config, ...(name ? { name } : {}) });
  const e = (source, target, sourceHandle = 'out') => ({ source, target, sourceHandle });
  return [
    { specVersion: 1, name: 'New enquiry follow-up', description: `Answers each ${t.leadWord}, waits for a reply, follows up once, then hands over to a person.`, settings: { reentry: 'once' },
      nodes: [n('start', 'trigger.form_submitted', 0, 120), n('ack', 'action.send_email', 260, 120, { subject: ack.subject, html: ack.html, requireReview: false }, 'Send acknowledgement'),
        n('call', 'action.create_task', 260, 300, { title: `${t.firstTask}: {{contact.first_name}} {{contact.last_name}}`, dueInHours: t.firstTaskHours }), n('wait', 'logic.wait_reply', 540, 120, { amount: 2, unit: 'days' }),
        n('hot', 'action.score', 820, 20, { mode: 'add', amount: 20 }), n('notify', 'action.notify', 1080, 20, { title: '{{contact.first_name}} replied', body: 'Reply while the conversation is fresh.' }),
        n('hours', 'logic.business_hours', 820, 220, { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', zone: 'contact' }), n('nudge', 'action.send_followup', 1080, 220, { html: nudge.html, requireReview: false }),
        n('wait2', 'logic.wait_reply', 1340, 220, { amount: 3, unit: 'days' }), n('handover', 'action.create_task', 1600, 280, { title: 'Call {{contact.first_name}}, no reply to two emails', dueInHours: 24 })],
      edges: [e('start', 'ack'), e('start', 'call'), e('ack', 'wait'), e('wait', 'hot', 'replied'), e('hot', 'notify'), e('wait', 'hours', 'timeout'), e('hours', 'nudge'), e('nudge', 'wait2'), e('wait2', 'handover', 'timeout')] },
    { specVersion: 1, name: 'Sort replies', description: 'Moves leads and creates tasks according to what they answered.', settings: { reentry: 'always' },
      nodes: [n('start', 'trigger.email_reply', 0, 160), n('sort', 'logic.switch', 260, 160, { value: '{{trigger.classification}}', cases: ['interested', 'quotation', 'info_request', 'not_interested'] }),
        n('interested', 'action.lifecycle', 560, 0, { lifecycle: 'interested' }), n('stage', 'action.move_stage', 820, 0, { stageId: `stage:${t.stages[1].name}`, title: '{{contact.company}} {{contact.first_name}}' }),
        n('quote', 'action.create_task', 560, 130, { title: `${t.quoteTask} for {{contact.first_name}} {{contact.last_name}}`, dueInHours: 8 }), n('info', 'action.create_task', 560, 260, { title: 'Answer {{contact.first_name}}’s question', dueInHours: 12 }),
        n('no', 'action.lifecycle', 560, 390, { lifecycle: 'lost' }), n('review', 'action.notify', 560, 520, { title: 'Check the reply from {{contact.first_name}}' })],
      edges: [e('start', 'sort'), e('sort', 'interested', 'case:interested'), e('interested', 'stage'), e('sort', 'quote', 'case:quotation'), e('sort', 'info', 'case:info_request'), e('sort', 'no', 'case:not_interested'), e('sort', 'review', 'default')] },
    { specVersion: 1, name: t.stageFlow.name, description: t.stageFlow.description, settings: { reentry: 'once' },
      nodes: [n('start', 'trigger.stage_changed', 0, 120, { stageId: `stage:${t.stageFlow.stage}` }), n('now', 'action.create_task', 260, 120, { title: t.stageFlow.task, dueInHours: 4 }), n('wait', 'logic.delay', 520, 120, { amount: t.stageFlow.days, unit: 'days' }),
        n('mail', 'action.send_email', 780, 120, { subject: t.stageFlow.subject, html: p(HI, ...t.stageFlow.body, SIGN), requireReview: true }), n('remind', 'action.reminder', 1040, 120, { title: `${t.stageFlow.reminder} {{contact.first_name}}`, inHours: 48 })],
      edges: [e('start', 'now'), e('now', 'wait'), e('wait', 'mail'), e('mail', 'remind')] },
  ];
}
const SCORING = (extra) => [
  { event: 'reply_interested', points: 30, label: 'Interested reply' }, { event: 'reply_quotation', points: 35, label: 'Asked for a quotation' }, { event: 'reply_info_request', points: 20, label: 'Asked a question' },
  { event: 'form_submitted', points: 20, label: 'Sent a form' }, { event: 'meta_lead', points: 15, label: 'Meta lead' }, { when: { field: 'phone', op: 'exists' }, points: 5, label: 'Has a phone number' }, ...extra];
const rule = (field, op, value, points, label) => ({ when: { field, op, value }, points, label });

const T = [
  { key: 'real_estate', name: 'Real estate', description: 'Developers, builders and property consultants', leadWord: 'property enquiry', firstTask: 'Call about the property enquiry', firstTaskHours: 1, quoteTask: 'Send price sheet',
    fields: [f('property_type', 'Property type', 'select', ['Apartment', 'Villa', 'Plot', 'Commercial']), f('budget', 'Budget', 'number'), f('preferred_area', 'Preferred area'), f('purpose', 'Purpose', 'select', ['Own use', 'Investment']), f('possession', 'Possession needed', 'select', ['Immediate', 'Within 6 months', 'Within 2 years']), f('site_visit', 'Site visit date', 'date')],
    stages: stages(['New enquiry', 5], ['Requirement understood', 15], ['Site visit booked', 35], ['Site visit done', 50], ['Negotiation', 70], ['Booked', 100, 'won'], ['Lost', 0, 'lost']),
    scoring: [rule('custom.possession', 'equals', 'Immediate', 20, 'Needs possession now'), rule('custom.budget', 'exists', '', 10, 'Budget known'), rule('custom.site_visit', 'exists', '', 25, 'Site visit planned')], qualifyScore: 50,
    criteria: 'Budget matches available inventory, location is one we serve, the decision maker is involved, and possession is needed within 12 months.',
    goals: [['Site visits', 'stage', 'Site visit done'], ['Bookings', 'won']],
    emails: [['ack', 'Enquiry acknowledgement', 'Your enquiry with {{business.name}}', ['Thank you for your enquiry about {{contact.service_interest|our projects}}.', 'So I only send homes that fit, could you reply with your budget, the area you prefer and when you need possession?', 'I can also arrange a site visit this week.']],
      ['intro', 'Project introduction', '{{contact.custom.property_type|Homes}} in {{contact.location|your area}}', ['We are {{business.name}}. We have availability in {{contact.location|your area}} that may suit what you are looking for.', 'If you share your budget and preferred size, I will send floor plans and current prices.']],
      ['value', 'Floor plans and prices', 'Floor plans and current prices', ['I can send the floor plans, price sheet and approval documents so you can compare calmly.', 'Which is more useful to you first: the plans or a visit?']],
      ['nudge', 'Gentle follow-up', 'Still looking?', ['I wanted to check whether you are still looking for a property.', 'If your plans changed, a one-line reply is enough and I will stop writing.']]],
    stageFlow: { name: 'After a site visit', description: 'Collects feedback after the visit.', stage: 'Site visit done', task: 'Note feedback from {{contact.first_name}}’s visit', days: 1, subject: 'How was the visit?', body: ['Thank you for visiting. What did you like, and what would you change?', 'I can hold a unit for a short time while you decide, if that helps.'], reminder: 'Discuss next step with' },
    form: ['Property enquiry', ['property_type', 'budget', 'preferred_area']], compliance: { adCategories: ['HOUSING'], contentRules: [{ pattern: 'guaranteed (return|appreciation|rent)', message: 'Guaranteed returns are usually not allowed in property advertising.' }], notes: 'Property adverts on Meta must declare the Housing category, which limits targeting by age, gender and postcode. Show project registration numbers where your law requires them.' }, adObjective: 'OUTCOME_LEADS' },

  { key: 'pharma', name: 'Pharmaceutical B2B', description: 'Manufacturers, distributors and B2B suppliers', leadWord: 'trade enquiry', firstTask: 'Verify licence and qualify', firstTaskHours: 8, quoteTask: 'Prepare quotation',
    fields: [f('business_type', 'Business type', 'select', ['Distributor', 'Hospital', 'Pharmacy chain', 'Manufacturer', 'Government']), f('licence_no', 'Drug licence number'), f('licence_verified', 'Licence verified', 'select', ['No', 'Yes']), f('molecules', 'Products or molecules'), f('order_volume', 'Monthly volume'), f('export_country', 'Destination country')],
    stages: stages(['New enquiry', 5], ['Licence check', 15], ['Documents shared', 30], ['Samples or audit', 50], ['Quotation', 65], ['Agreement', 85], ['Supplying', 100, 'won'], ['Not proceeding', 0, 'lost']),
    scoring: [rule('custom.licence_verified', 'equals', 'Yes', 30, 'Licence verified'), rule('custom.order_volume', 'exists', '', 15, 'Volume known')], qualifyScore: 60,
    criteria: 'A licensed business, not a patient or consumer. Products are in our range, volume is stated and the destination is a market we may supply.',
    goals: [['Licences verified', 'stage', 'Documents shared'], ['Supply agreements', 'won']],
    emails: [['ack', 'Trade enquiry acknowledgement', 'Your enquiry to {{business.name}}', ['Thank you for contacting {{business.name}}. We supply licensed businesses only.', 'To prepare a quotation, please reply with your licence number, the products you need, expected monthly volume and destination.']],
      ['intro', 'Supplier introduction', 'Supply partnership with {{business.name}}', ['{{business.name}} supplies licensed distributors and institutions. I am writing to {{contact.company|your company}} about a possible supply partnership.', 'If it is relevant, I can send our product list and quality certificates.']],
      ['value', 'Quality documents', 'Product list and certificates', ['I can share our product list, manufacturing certificates and sample documentation for your quality team.', 'Who should I address them to?']],
      ['nudge', 'Follow-up', 'Documents you may need', ['Following up on my earlier message. If you are not the right person for sourcing, could you point me to them?']]],
    stageFlow: { name: 'After documents are shared', description: 'Checks that the buyer’s quality team has what it needs.', stage: 'Documents shared', task: 'Confirm {{contact.company}} received the documents', days: 4, subject: 'Questions from your quality team?', body: ['Did your quality team find everything they need in the documents?', 'I can arrange a call with our regulatory colleagues or provide missing certificates.'], reminder: 'Follow up documents with' },
    form: ['Trade enquiry', ['business_type', 'licence_no', 'molecules', 'order_volume']],
    compliance: { regulated: true, requireReviewer: true, audienceStatement: 'Recipients are licensed businesses or healthcare professionals, not patients or the public.', contentRules: [{ pattern: '\\b(cures?|miracle|100% (safe|effective)|no side effects?|guaranteed (cure|results?))\\b', message: 'Absolute medical claims are not allowed.', block: true }, { pattern: '\\b(treats?|heals?|prevents?)\\b', message: 'Therapeutic claims need approved wording and evidence.' }, { pattern: 'without (a )?prescription', message: 'Do not promote supply without a prescription.', block: true }], adCategories: [], notes: 'Promotion of prescription medicines to the public is restricted in most countries, and Meta requires authorisation for pharmaceutical advertising. Have a qualified person review every campaign.' }, adObjective: 'OUTCOME_LEADS' },

  { key: 'education', name: 'Training and education', description: 'Institutes, academies and course providers', leadWord: 'course enquiry', firstTask: 'Counselling call', firstTaskHours: 4, quoteTask: 'Send fee structure',
    fields: [f('course', 'Course'), f('qualification', 'Highest qualification'), f('mode', 'Study mode', 'select', ['Classroom', 'Online', 'Hybrid']), f('start_month', 'Preferred start'), f('funding', 'Payment', 'select', ['Full', 'Instalments', 'Sponsored']), f('demo_date', 'Demo class date', 'date')],
    stages: stages(['Enquiry', 10], ['Counselled', 30], ['Demo attended', 55], ['Application', 75], ['Enrolled', 100, 'won'], ['Dropped', 0, 'lost']),
    scoring: [rule('custom.course', 'exists', '', 10, 'Course chosen'), rule('custom.demo_date', 'exists', '', 25, 'Demo booked')], qualifyScore: 45,
    criteria: 'Meets the entry requirement, has chosen a course, can start within three months and understands the fee.', goals: [['Demo attendance', 'stage', 'Demo attended'], ['Enrolments', 'won']],
    emails: [['ack', 'Course enquiry acknowledgement', 'About {{contact.custom.course|your course enquiry}}', ['Thanks for asking about {{contact.custom.course|our courses}}.', 'You can join a demo class before you decide. Which days suit you, weekdays or weekends?', 'If you tell me what you do now and what you want to do next, I can also suggest the right level.']],
      ['intro', 'Course introduction', 'Learning {{contact.service_interest|a new skill}} this season', ['{{business.name}} runs practical courses with small groups.', 'Would a free demo class be useful to see whether it fits you?']],
      ['value', 'Curriculum and schedule', 'Curriculum, schedule and fees', ['I can send the full curriculum, the next start dates and the fee options, including instalments.', 'Shall I send them here?']],
      ['nudge', 'Follow-up', 'Your seat in the demo class', ['Would you still like to try a demo class?', 'If now is not the right time, tell me when to ask again.']]],
    stageFlow: { name: 'After a demo class', description: 'Follows up on the demo and the application.', stage: 'Demo attended', task: 'Ask {{contact.first_name}} how the demo went', days: 2, subject: 'What did you think of the demo?', body: ['Thanks for joining the demo class. Did the pace suit you?', 'If you want to continue, I can explain the application and payment options.'], reminder: 'Application call with' },
    form: ['Course enquiry', ['course', 'mode', 'start_month']], compliance: { adCategories: [], contentRules: [{ pattern: '(guaranteed|100%) (job|placement|pass)', message: 'Job or result guarantees need proof and are restricted in many places.' }], notes: 'If you enrol minors, collect consent from a parent or guardian.' }, adObjective: 'OUTCOME_LEADS' },

  { key: 'software', name: 'Web and software development', description: 'Web development and software companies', leadWord: 'project enquiry', firstTask: 'Book discovery call', firstTaskHours: 8, quoteTask: 'Scope and estimate',
    fields: [f('project_type', 'Project type', 'select', ['Website', 'Web app', 'Mobile app', 'E-commerce', 'Integration', 'Maintenance']), f('budget_range', 'Budget range', 'select', ['Under 5k', '5k to 20k', '20k to 50k', 'Over 50k']), f('timeline', 'Timeline'), f('tech_stack', 'Current technology'), f('decision_role', 'Role in the decision')],
    stages: stages(['New enquiry', 5], ['Discovery', 20], ['Scoping', 40], ['Proposal sent', 60], ['Contract review', 80], ['Won', 100, 'won'], ['Lost', 0, 'lost']),
    scoring: [rule('custom.budget_range', 'equals', 'Over 50k', 25, 'Large budget'), rule('custom.budget_range', 'equals', '20k to 50k', 15, 'Good budget'), rule('website', 'exists', '', 5, 'Has a website')], qualifyScore: 50,
    criteria: 'A defined problem, a budget that fits the project type, access to the decision maker and a start within a quarter.', goals: [['Proposals sent', 'stage', 'Proposal sent'], ['Projects won', 'won']],
    emails: [['ack', 'Project enquiry acknowledgement', 'Your {{contact.custom.project_type|project}} enquiry', ['Thanks for telling us about your project.', 'Before suggesting a solution I would like to understand the problem. Could you reply with what should be different once it is finished, and any fixed date?', 'A 30-minute call this week also works.']],
      ['intro', 'Introduction', 'A question about {{contact.company|your}} website', ['I work with {{business.name}}, a software team. I had a look at how {{contact.company|your company}} presents itself online and have a few concrete suggestions.', 'Would it be useful if I sent them? No call needed.']],
      ['value', 'Comparable work', 'How we approach a project like yours', ['We start with a short paid discovery, so you get a plan and an estimate you can use with any team.', 'Would that be a sensible first step for you?']],
      ['nudge', 'Follow-up', 'Is this still a priority?', ['Is this still something you want to solve this quarter?', 'If not, I will close my notes and you can always write again.']]],
    stageFlow: { name: 'Proposal follow-up', description: 'Follows up a proposal after a few days.', stage: 'Proposal sent', task: 'Confirm {{contact.company}} opened the proposal', days: 3, subject: 'Questions about the proposal?', body: ['Did the proposal answer your questions? I am happy to adjust the scope if the budget or date moved.', 'If others need to review it, I can join a short call.'], reminder: 'Proposal decision with' },
    form: ['Project enquiry', ['project_type', 'budget_range', 'timeline']], compliance: { adCategories: [], contentRules: [], notes: '' }, adObjective: 'OUTCOME_LEADS' },

  { key: 'agency', name: 'Digital marketing agency', description: 'Marketing, advertising and growth agencies', leadWord: 'growth enquiry', firstTask: 'Run a quick account check', firstTaskHours: 8, quoteTask: 'Prepare retainer proposal',
    fields: [f('monthly_spend', 'Monthly ad spend', 'number'), f('channels', 'Current channels'), f('main_goal', 'Main goal', 'select', ['More leads', 'Online sales', 'Awareness', 'Retention']), f('current_agency', 'Current agency'), f('contract_end', 'Contract ends', 'date')],
    stages: stages(['New enquiry', 5], ['Audit', 25], ['Strategy call', 45], ['Proposal', 65], ['Retainer signed', 100, 'won'], ['Lost', 0, 'lost']),
    scoring: [rule('custom.monthly_spend', 'gt', 2000, 20, 'Meaningful ad spend'), rule('custom.contract_end', 'exists', '', 10, 'Contract end known')], qualifyScore: 50,
    criteria: 'Has an offer that already sells, an ad budget that can support learning, and someone who can act on leads.', goals: [['Audits delivered', 'stage', 'Audit'], ['Retainers signed', 'won']],
    emails: [['ack', 'Enquiry acknowledgement', 'Next step for {{contact.company|your marketing}}', ['Thanks for getting in touch.', 'We begin with an honest look at what is already running. Could you reply with your main goal and roughly what you spend each month?']],
      ['intro', 'Audit offer', 'A short audit for {{contact.company|your business}}', ['{{business.name}} helps businesses get more from the budget they already have.', 'I can send a one-page audit of your current campaigns and site. Shall I?']],
      ['value', 'What the audit covers', 'What we look at first', ['We check tracking first, then the offer, then the targeting. Most waste is found in the first two.', 'Would you like the audit this week?']],
      ['nudge', 'Follow-up', 'Should I close this?', ['I have not heard back, which usually means the timing is off.', 'Shall I write again next quarter, or leave it?']]],
    stageFlow: { name: 'After the audit', description: 'Turns the audit into a strategy call.', stage: 'Audit', task: 'Send {{contact.company}} the audit', days: 2, subject: 'One thing from the audit', body: ['Of everything in the audit, one change is likely to matter most. I would like to show you which one and why.', 'Do you have 20 minutes this week?'], reminder: 'Strategy call with' },
    form: ['Request an audit', ['monthly_spend', 'main_goal', 'channels']], compliance: { adCategories: [], contentRules: [], notes: '' }, adObjective: 'OUTCOME_LEADS' },

  { key: 'media', name: 'Media production', description: 'Video, photography and production companies', leadWord: 'production enquiry', firstTask: 'Ask for the brief', firstTaskHours: 6, quoteTask: 'Prepare production quote',
    fields: [f('production_type', 'Production type', 'select', ['Corporate film', 'Advert', 'Event', 'Social content', 'Product', 'Property film']), f('shoot_date', 'Shoot date', 'date'), f('shoot_location', 'Shoot location'), f('deliverables', 'Deliverables'), f('usage', 'Usage', 'select', ['Web', 'Social', 'Broadcast', 'Internal'])],
    stages: stages(['New enquiry', 5], ['Brief received', 25], ['Treatment and quote', 50], ['Date held', 75], ['Confirmed', 100, 'won'], ['Lost', 0, 'lost']),
    scoring: [rule('custom.shoot_date', 'exists', '', 25, 'Shoot date known'), rule('custom.deliverables', 'exists', '', 10, 'Deliverables known')], qualifyScore: 45,
    criteria: 'A clear purpose, a date or deadline, known deliverables and a budget suited to the production type.', goals: [['Quotes sent', 'stage', 'Treatment and quote'], ['Shoots confirmed', 'won']],
    emails: [['ack', 'Enquiry acknowledgement', 'Your {{contact.custom.production_type|production}} enquiry', ['Thanks for thinking of us.', 'Three answers let me quote quickly: where will people watch it, what should they do afterwards, and is there a fixed date?', 'A link to a film you like helps too.']],
      ['intro', 'Introduction', 'Film ideas for {{contact.company|your team}}', ['We are {{business.name}}, a production team. I have an idea for a short film that would suit {{contact.company|your company}}.', 'May I send a half-page outline?']],
      ['value', 'One shoot, many edits', 'One shoot, many edits', ['A single planned shoot day can give you a main film and a set of short cuts for social.', 'Shall I outline what that could look like for you?']],
      ['nudge', 'Follow-up', 'Dates are filling up', ['I am planning the schedule for next month and wanted to check whether you still need a crew.']]],
    stageFlow: { name: 'Quote follow-up', description: 'Follows up the quote before the date is lost.', stage: 'Treatment and quote', task: 'Check availability for {{contact.company}}’s date', days: 3, subject: 'Shall I hold the date?', body: ['Would you like me to hold the crew for your date while you decide?', 'If the quote needs to come down, tell me the number and I will suggest what to leave out.'], reminder: 'Release or confirm date for' },
    form: ['Production enquiry', ['production_type', 'shoot_date', 'deliverables']], compliance: { adCategories: [], contentRules: [], notes: '' }, adObjective: 'OUTCOME_LEADS' },

  { key: 'general', name: 'General B2B and services', description: 'Service businesses and B2B suppliers', leadWord: 'enquiry', firstTask: 'Call back', firstTaskHours: 4, quoteTask: 'Prepare quotation',
    fields: [f('requirement', 'Requirement'), f('budget', 'Budget', 'number'), f('timeline', 'Timeline'), f('company_size', 'Company size', 'select', ['1 to 10', '11 to 50', '51 to 250', 'Over 250'])],
    stages: stages(['New enquiry', 5], ['Contacted', 20], ['Qualified', 40], ['Quotation sent', 65], ['Won', 100, 'won'], ['Lost', 0, 'lost']),
    scoring: [rule('custom.requirement', 'exists', '', 10, 'Requirement known'), rule('custom.budget', 'exists', '', 10, 'Budget known')], qualifyScore: 50,
    criteria: 'A real requirement, a budget, a decision maker and a time frame.', goals: [['Quotations sent', 'stage', 'Quotation sent'], ['Customers won', 'won']],
    emails: [['ack', 'Enquiry acknowledgement', 'We received your enquiry', ['Thank you for contacting {{business.name}}.', 'So I can give you a useful answer, could you reply with a little about what you need and by when?']],
      ['intro', 'Introduction', 'Introducing {{business.name}}', ['I am writing from {{business.name}} because we work with businesses like {{contact.company|yours}}.', 'Is {{contact.service_interest|this}} something you are looking at this year?']],
      ['value', 'How we work', 'How we would start', ['We start small: one clear piece of work, a fixed price and a date. You decide afterwards whether to continue.', 'Is there something you would want solved first?']],
      ['nudge', 'Follow-up', 'Following up', ['I wanted to make sure my last message reached you.', 'If it is not relevant, reply "no" and I will not write again.']]],
    stageFlow: { name: 'Quotation follow-up', description: 'Follows up after a quotation.', stage: 'Quotation sent', task: 'Confirm {{contact.company}} received the quotation', days: 3, subject: 'Any questions about the quotation?', body: ['Do you have any questions about the quotation?', 'I am happy to change the scope or timing.'], reminder: 'Quotation decision with' },
    form: ['Contact us', ['requirement', 'timeline']], compliance: { adCategories: [], contentRules: [], notes: '' }, adObjective: 'OUTCOME_LEADS' },
];
fs.mkdirSync('templates', { recursive: true });
for (const t of T) {
  t.emails = t.emails.map(([key, name, subject, body]) => ({ key, name, subject, html: p(HI, ...body, SIGN) }));
  const { leadWord, firstTask, firstTaskHours, quoteTask, stageFlow, form, adObjective, criteria, goals, fields, stages: st, ...rest } = t;
  const def = { version: 1, key: t.key, name: t.name, description: t.description, contactFields: fields, pipeline: { name: 'Sales', stages: st }, scoring: SCORING(t.scoring), qualifyScore: t.qualifyScore, qualification: criteria,
    conversionGoals: goals.map(([name, kind, stage]) => ({ name, kind, ...(stage ? { stage } : {}) })), emailTemplates: t.emails,
    campaigns: [{ name: 'Introduction sequence', objective: 'Start conversations with new contacts', steps: [{ template: 'intro', delay_hours: 0 }, { template: 'value', delay_hours: 72 }, { template: 'nudge', delay_hours: 120 }] }],
    followUp: { firstResponseHours: firstTaskHours, sequenceDays: [0, 3, 8] }, forms: [{ name: form[0], fields: form[1] }], workflows: workflows({ ...t, stages: st }), compliance: t.compliance, ads: { objective: adObjective } };
  fs.writeFileSync(`templates/${t.key}.json`, JSON.stringify(def, null, 2) + '\n');
}
const keys = T.map((t) => t.key);
fs.writeFileSync('templates/index.ts', keys.map((k) => `import ${k} from './${k}.json';`).join('\n') + `\nexport const builtinTemplates: any[] = [${keys.join(', ')}];\n`);
