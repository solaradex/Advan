import { z } from "zod";
import type { TreasuryEvaluation } from "./policy.js";

const identifier = z.string().min(1).max(160).refine((value) => value === value.trim() && !value.includes("\0"));
const amount = z.number().finite().nonnegative();
const score = amount.max(100);
export const policySchema = z.object({
  id: identifier, wallet: identifier,
  allowedAgents: z.array(identifier).optional(),
  allowedMints: z.array(identifier).optional(),
  deniedMints: z.array(identifier).optional(),
  maxTradeUsd: amount, dailyExposureUsd: amount, sessionExposureUsd: amount.optional(),
  maxSlippageBps: amount.int().max(10_000), maxPriceImpactPct: amount,
  maxRiskScore: score.optional(), approvalAboveUsd: amount.optional(),
}).strict();

export const evaluationSchema = z.object({
  policyId: identifier,
  intent: z.object({
    id: identifier.optional(), agentId: identifier, wallet: identifier,
    inputMint: identifier, outputMint: identifier, amountUsd: amount,
    slippageBps: amount.int().max(10_000), priceImpactPct: amount,
    tokenRiskScore: score, routeRiskScore: score, protocolRiskScore: score,
    dailyExposureUsd: amount, sessionExposureUsd: amount.optional(),
  }).strict(),
}).strict();

export const decisionSchema = z.object({
  id: z.string().uuid(), status: z.enum(["approved", "rejected"]),
  reason: z.string().max(2000).optional(),
});
export const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).max(2147483647).default(0),
});
export const reviewSchema = z.object({
  id: z.string().uuid(), intentId: identifier, policyId: identifier, policyVersion: z.number().int().positive(),
  status: z.enum(["pending","approved","rejected"]), requestedAt: z.string(),
  decidedAt: z.string().optional(), decidedBy: z.string().optional(), reason: z.string().optional(),
});
export type StoredEvaluation = TreasuryEvaluation & { policyVersion: number; approval?: z.infer<typeof reviewSchema> };
