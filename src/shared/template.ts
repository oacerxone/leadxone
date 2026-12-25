import { z } from 'zod';
import { condition, workflowSpec } from './workflow.ts';

const key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'use lower-case letters, numbers and underscores');
/** Industry templates are data. Anything here can be edited in the app or written by an agent. */
export const industryTemplate = z.object({
  version: z.number().int().default(1), key, name: z.string().min(1).max(80), description: z.string().max(400).default(''),
  contactFields: z.array(z.object({ key, label: z.string().min(1).max(80), type: z.enum(['text', 'number', 'date', 'select']), options: z.array(z.string().max(80)).max(50).optional() })).max(60).default([]),
  pipeline: z.object({ name: z.string().min(1).max(80), stages: z.array(z.object({ name: z.string().min(1).max(60), kind: z.enum(['open', 'won', 'lost']).default('open'), probability: z.number().min(0).max(100) })).min(2).max(20) }),
  scoring: z.array(z.object({ event: z.string().optional(), when: condition.optional(), points: z.number().min(-100).max(100), label: z.string().max(80) })).max(50).default([]),
  qualifyScore: z.number().min(1).max(1000).default(50), qualification: z.string().max(2000).default(''),
  conversionGoals: z.array(z.object({ name: z.string().max(80), kind: z.enum(['stage', 'won']), stage: z.string().optional() })).max(10).default([]),
  emailTemplates: z.array(z.object({ key, name: z.string().max(100), subject: z.string().max(300), html: z.string().max(100_000) })).max(50).default([]),
  campaigns: z.array(z.object({ name: z.string().max(120), objective: z.string().max(300).default(''), steps: z.array(z.object({ template: key, delay_hours: z.number().min(0).max(8760) })).min(1).max(20) })).max(20).default([]),
  followUp: z.object({ firstResponseHours: z.number().min(0), sequenceDays: z.array(z.number().min(0)) }).optional(),
  forms: z.array(z.object({ name: z.string().max(100), fields: z.array(key).max(30) })).max(10).default([]),
  workflows: z.array(workflowSpec).max(20).default([]),
  compliance: z.object({
    regulated: z.boolean().optional(), requireReviewer: z.boolean().optional(), audienceStatement: z.string().max(500).optional(),
    contentRules: z.array(z.object({ pattern: z.string().max(200), message: z.string().max(300), block: z.boolean().optional() })).max(50).default([]),
    adCategories: z.array(z.enum(['HOUSING', 'EMPLOYMENT', 'FINANCIAL_PRODUCTS_SERVICES', 'ISSUES_ELECTIONS_POLITICS'])).default([]), notes: z.string().max(2000).default(''),
  }).default({ contentRules: [], adCategories: [], notes: '' }),
  ads: z.object({ objective: z.string() }).optional(),
});
export type IndustryTemplate = z.infer<typeof industryTemplate>;
