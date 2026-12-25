import type { Classification } from '../../shared/constants.ts';
import { stripQuoted } from '../util.ts';

/**
 * Deterministic first pass. Deliberately cautious: anything unclear becomes manual_review,
 * which an AI provider (if configured) or a person then settles.
 */
const RULES: [Classification, RegExp][] = [
  ['unsubscribe', /^\s*(please\s+)?(unsubscribe|stop|remove( me)?|opt[- ]?out)( me)?( please)?[\s.!]*$|\b(unsubscribe me|remove (me|my (email|address|name))|take me off|opt me out|stop (emailing|sending|contacting|writing|these|mailing)|(do not|don'?t) (email|contact|mail|write)( to)? me|no more emails?)\b/i],
  ['out_of_office', /\b(out of (the )?office|on (annual |sick |maternity |parental )?leave|on vacation|on holiday|away from (my|the) (desk|office)|auto(matic|mated)?[- ]?(reply|response)|limited access to (my )?e?-?mail|will (be back|return) on)\b/i],
  ['not_interested', /\b(not (really |currently |at all )?interested|no,? thank(s| you)|no interest|not (for us|relevant|looking|a (good )?fit|at this time|right now)|(don'?t|do not) (need|want|require)|already have (a|an|one)|please pass|we('| a)?re (all )?(set|good|sorted)|decided (not to|against)|went with (another|someone|a different))\b/i],
  ['quotation', /\b(quot(e|ation|es)|price( ?list|s|ing)?|rates?|how much|costs?|estimate|proposal|fee structure|fees|budget(ary)? offer|commercials?)\b/i],
  ['info_request', /\b(more (info(rmation)?|details)|brochure|catalog(ue)?|send (me |us )?(the |some |your |more )?(info|details|documents|plans?|curriculum|profile|portfolio|certificates?|floor)|can you (explain|share|tell)|could you (explain|share|tell)|tell me more|what (is|are|does|do)|how (does|do|long|can)|where (is|are)|when (is|are|can|does))\b/i],
  ['interested', /\b(interested|sounds (good|great|interesting)|let'?s (talk|meet|connect|discuss|do)|(call|ring|phone) me|schedule (a )?(call|meeting|visit|demo)|book (a )?(call|meeting|visit|demo|slot)|yes[,.!]? (please|sure|go ahead)|would (love|like) to|keen|happy to (talk|meet|chat)|set up a (call|meeting)|count me in)\b|^\s*(yes|sure|ok(ay)?)[\s.!]*$/i],
];
export function classifyText(subject: string, text: string, autoSubmitted = false): Classification {
  const body = stripQuoted(text).slice(0, 4000);
  if (/^\s*unsubscribe\s*$/i.test(subject)) return 'unsubscribe';
  if (autoSubmitted) return 'out_of_office';
  if (/^(automatic reply|auto(matic)?[- ]?reply|out of office)/i.test(subject)) return 'out_of_office';
  for (const [c, re] of RULES) if (re.test(body)) return c;
  return 'manual_review';
}
