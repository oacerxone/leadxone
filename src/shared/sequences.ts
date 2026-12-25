/** Ready-made drip sequences. [[key]] is filled from the answers; a paragraph whose optional answer is empty is left out. */
export interface Question { key: string; label: string; example: string; help?: string; optional?: boolean; long?: boolean; link?: boolean }
export interface Sequence { key: string; name: string; goal: string; when: string; questions: Question[]; steps: { delay_hours: number; subject: string; preheader?: string; html: string; same_thread: boolean }[] }

const hi = '<p>Hi {{contact.first_name|there}},</p>', bye = '<p>{{sender.name}}<br>{{business.name}}</p>', D = 24;
const link: Question = { key: 'link', label: 'Link to more information', example: 'https://www.example.com/spring', optional: true, link: true, help: 'Leave empty to ask for a reply instead. Replies usually work better for small lists.' };
const mail = (delay_hours: number, subject: string, preheader: string, body: string, same_thread = false) => ({ delay_hours, subject, preheader, html: hi + body + bye, same_thread });

export const SEQUENCES: Sequence[] = [
  { key: 'welcome', name: 'Welcome new leads', goal: 'Turn a new enquiry or sign-up into a conversation', when: 'Someone just filled in your form, signed up or asked for information.',
    questions: [{ key: 'offer', label: 'What do you help people with?', example: 'planning and fitting a new kitchen' }, { key: 'benefit', label: 'What is the main benefit?', example: 'one fixed price and one team from start to finish' }, { key: 'question', label: 'What would you like to know about them?', example: 'When would you like the work to start?' }, { key: 'tip', label: 'One useful tip for a beginner', example: 'Measure the room before you choose appliances. It avoids most delays.', long: true, optional: true }, link],
    steps: [mail(0, 'Welcome to {{business.name}}', 'What happens next', '<p>Thank you for getting in touch. We help with [[offer]].</p><p>What people value most is [[benefit]].</p><p>To point you in the right direction: [[question]]</p><p>Just reply to this email. A person reads every answer.</p>'),
      mail(2 * D, 'Something useful to start with', 'Before you decide anything', '<p>A quick note before you decide anything.</p><p>[[tip]]</p><p>You can read more here: [[link]]</p><p>If you have a question about [[offer]], reply and I will answer it.</p>'),
      mail(4 * D, 'Shall we talk?', 'Ten minutes is enough', '<p>Would a short call help? Ten minutes is usually enough to see whether we are a good fit.</p><p>Reply with a time that suits you, or tell me what is holding you back.</p>')] },
  { key: 'introduce', name: 'Introduce your business', goal: 'Start conversations with businesses that fit what you offer', when: 'You have contacts who know you, or whom you may lawfully write to.',
    questions: [{ key: 'offer', label: 'What do you offer?', example: 'bookkeeping for small restaurants' }, { key: 'problem', label: 'Which problem does it solve?', example: 'receipts piling up until the tax deadline' }, { key: 'benefit', label: 'What changes for the customer?', example: 'the books are done by the fifth of each month' }, { key: 'proof', label: 'A true result or fact', example: 'We work with 14 restaurants in Leeds.', optional: true, help: 'Only something you can show to be true.' }, link],
    steps: [mail(0, 'A question about {{contact.company|your business}}', '', '<p>Many businesses we talk to struggle with [[problem]].</p><p>We offer [[offer]], so that [[benefit]].</p><p>Is this something you are looking at?</p>'),
      mail(3 * D, 'What this looks like in practice', '', '<p>A little more detail, in case it helps.</p><p>[[proof]]</p><p>You can see how it works here: [[link]]</p><p>If [[problem]] sounds familiar, I am happy to explain how we would start.</p>', true),
      mail(5 * D, 'Worth a short call?', '', '<p>Would a ten-minute call be useful? I can show you how we would approach it, and you can decide afterwards.</p>', true),
      mail(7 * D, 'Shall I close this?', '', '<p>I have not heard from you, so I will assume the timing is not right and stop writing.</p><p>If that changes, reply to this email and we can pick it up.</p>', true)] },
  { key: 'quote', name: 'Follow up a quotation', goal: 'Get a clear yes or no on a quotation', when: 'You sent a price and have not heard back.',
    questions: [{ key: 'offer', label: 'What was the quotation for?', example: 'the new office cleaning contract' }, { key: 'benefit', label: 'Why do customers choose you?', example: 'the same trained team comes every time' }, { key: 'valid', label: 'Until when is the price valid?', example: '30 April', optional: true, help: 'Only if it is a real date.' }],
    steps: [mail(0, 'Your quotation for [[offer]]', '', '<p>I wanted to check that our quotation for [[offer]] reached you.</p><p>Is anything unclear, or would you like something changed?</p>'),
      mail(3 * D, 'Any questions?', '', '<p>Customers often ask what makes the difference. For most of them it is that [[benefit]].</p><p>If the price or the scope does not fit, tell me. There is often another way to do it.</p>', true),
      mail(5 * D, 'Should I keep this open?', '', '<p>The price is valid until [[valid]].</p><p>Would you like to go ahead, wait, or leave it? A one-word reply is fine.</p>', true)] },
  { key: 'winback', name: 'Win back past customers', goal: 'Bring back customers who have gone quiet', when: 'People bought from you before, but not for a while.',
    questions: [{ key: 'news', label: 'What is new since they last bought?', example: 'We now deliver on Saturdays.', long: true }, { key: 'offer', label: 'What could they come back for?', example: 'a spring service for your bike' }, { key: 'deal', label: 'A special offer for them', example: 'Reply before 30 April and the safety check is free.', optional: true, long: true }, link],
    steps: [mail(0, 'It has been a while', 'What has changed here', '<p>It has been a while since we last worked together, and I hope you are well.</p><p>[[news]]</p><p>Could we help with [[offer]]?</p>'),
      mail(4 * D, 'For returning customers', '', '<p>A short follow-up for people who know us already.</p><p>[[deal]]</p><p>The details are here: [[link]]</p><p>Reply if you would like [[offer]], and I will arrange it.</p>'),
      mail(7 * D, 'Would you still like to hear from us?', '', '<p>I do not want to fill your inbox. If you would still like to hear from us, there is nothing to do.</p><p>If not, use the unsubscribe link below and we will not write again.</p>')] },
  { key: 'event', name: 'Invite to an event', goal: 'Fill the seats at an event, webinar or open day', when: 'You have a date set, at least ten days from now.',
    questions: [{ key: 'event', label: 'Name of the event', example: 'our open day' }, { key: 'date', label: 'Date, time and place', example: 'Saturday 18 April, 10:00, 5 Mill Lane' }, { key: 'learn', label: 'What will people get from it?', example: 'see three finished kitchens and talk to our designers' }, { ...link, label: 'Registration link', help: 'Leave empty to let people register by replying.' }],
    steps: [mail(0, 'You are invited: [[event]]', '[[date]]', '<p>I would like to invite you to [[event]].</p><p><strong>[[date]]</strong></p><p>You will [[learn]].</p><p>Save your place here: [[link]]</p><p>You can also reply "yes" and I will put you on the list.</p>'),
      mail(4 * D, 'Will you join us?', '[[date]]', '<p>There are still places for [[event]] on [[date]].</p><p>Register here: [[link]]</p><p>If you cannot come, reply and I will send you a summary afterwards.</p>'),
      mail(4 * D, 'Last reminder: [[event]]', '[[date]]', '<p>This is my last reminder about [[event]].</p><p><strong>[[date]]</strong></p><p>Reply "yes" and I will expect you.</p>')] },
  { key: 'tips', name: 'Teach and build trust', goal: 'Stay in mind with useful advice until people are ready to buy', when: 'People are interested, but not ready to buy yet.',
    questions: [{ key: 'topic', label: 'What is the advice about?', example: 'buying your first home' }, { key: 'tip1', label: 'First tip', example: 'Get your mortgage offer before you view homes.', long: true }, { key: 'tip2', label: 'Second tip', example: 'Visit the street at night as well as during the day.', long: true }, { key: 'tip3', label: 'Third tip', example: 'Ask for the energy bills of the last two years.', long: true }, { key: 'offer', label: 'How can you help?', example: 'We search and negotiate for you, for a fixed fee.', long: true }, link],
    steps: [mail(0, 'Three tips on [[topic]]: the first', '', '<p>Over the next days I will send you three short tips on [[topic]]. Here is the first.</p><p>[[tip1]]</p>'),
      mail(3 * D, 'The second tip on [[topic]]', '', '<p>Here is the second tip.</p><p>[[tip2]]</p><p>Was the first one useful? I would like to know.</p>'),
      mail(3 * D, 'The third tip on [[topic]]', '', '<p>And the last one.</p><p>[[tip3]]</p><p>There is more here: [[link]]</p>'),
      mail(4 * D, 'If you would like some help', '', '<p>I hope the tips were useful.</p><p>[[offer]]</p><p>If you would like to talk about [[topic]], reply to this email.</p>')] },
];
export const sequenceByKey = (k: string) => SEQUENCES.find((s) => s.key === k);

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** `sample` shows the example where an answer is still missing, for the preview only. */
export function buildSequence(s: Sequence, answers: Record<string, string>, sample = false) {
  const missing: string[] = [], val: Record<string, string> = {};
  for (const q of s.questions) {
    // Typed braces must not become template variables.
    const v = (answers[q.key] ?? '').trim().replace(/\{\{/g, '{ {');
    if (q.link && v && !/^https?:\/\/[^\s"<>]+$/i.test(v)) { if (sample) continue; missing.push(`${q.label} (a full address that starts with https://)`); continue; }
    if (v) val[q.key] = v; else if (sample && !q.optional) val[q.key] = q.example; else if (!q.optional) missing.push(q.label);
  }
  const text = (t: string) => t.replace(/\[\[(\w+)\]\]/g, (_, k) => (val[k] ?? '').replace(/\s*\n+\s*/g, ' '));
  const isLink = (k: string) => s.questions.find((q) => q.key === k)?.link;
  // A typed sentence keeps its own full stop.
  const html = (t: string) => t.replace(/<p>(?:(?!<\/p>).)*<\/p>/g, (p) => ([...p.matchAll(/\[\[(\w+)\]\]/g)].some((m) => !val[m[1]]) ? '' : p.replace(/\[\[(\w+)\]\](\.?)/g, (_, k, dot) => (isLink(k) ? `<a href="${esc(val[k])}">${esc(val[k])}</a>${dot}` : esc(dot ? val[k].replace(/\.$/, '') : val[k]).replace(/\n+/g, '<br>') + dot))));
  return { missing, steps: s.steps.map((x) => ({ delay_hours: x.delay_hours, subject: text(x.subject), preheader: text(x.preheader ?? '') || null, html: html(x.html), mode: 'rich' as const, same_thread: x.same_thread })) };
}
