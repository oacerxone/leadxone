import { z } from 'zod';

const audience = z.object({ countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(25).default([]), ageMin: z.number().int().min(18).max(65).default(18), ageMax: z.number().int().min(18).max(65).default(65), genders: z.array(z.union([z.literal(1), z.literal(2)])).default([]), interests: z.array(z.object({ id: z.string().regex(/^\d+$/), name: z.string().max(200) })).max(50).default([]) });
export const adDraft = z.object({
  name: z.string().min(1).max(200), objective: z.enum(['OUTCOME_LEADS', 'OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'OUTCOME_ENGAGEMENT']).default('OUTCOME_LEADS'), dailyBudget: z.number().min(1).max(1_000_000),
  startAt: z.string().nullish(), endAt: z.string().nullish(), specialCategories: z.array(z.enum(['HOUSING', 'EMPLOYMENT', 'FINANCIAL_PRODUCTS_SERVICES', 'ISSUES_ELECTIONS_POLITICS'])).optional(),
  audience: audience.default({ countries: [], ageMin: 18, ageMax: 65, genders: [], interests: [] }),
  creative: z.object({ primaryText: z.string().max(5000).default(''), headline: z.string().max(255).default(''), description: z.string().max(255).default(''), link: z.union([z.literal(''), z.url({ protocol: /^https$/ })]).default(''), imageUrl: z.union([z.literal(''), z.url({ protocol: /^https$/ })]).default(''), cta: z.enum(['LEARN_MORE', 'SIGN_UP', 'CONTACT_US', 'GET_QUOTE', 'APPLY_NOW', 'DOWNLOAD']).default('LEARN_MORE'), leadFormId: z.string().regex(/^\d*$/).default('') }).prefault({}),
});
export type AdDraft = z.infer<typeof adDraft>;
