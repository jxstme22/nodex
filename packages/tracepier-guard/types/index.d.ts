export declare const DEFAULT_BASE_URL: string;
export declare const GUARD_ID: 'pb.solana.guard';
export declare const DEFAULT_GUARD_MAX_COST_MICROS: number;

export type Verdict = 'allow' | 'review' | 'deny';

export interface GuardDecision {
  verdict: Verdict;
  reasons: string[];
  matched: Array<{ ruleId: string; action: 'block' | 'warn'; reason: string }>;
  source: 'default' | 'default+workspace';
  policyVersion: number | null;
}

export interface Attestation {
  version: string;
  alg: 'Ed25519';
  kid: string;
  signedAt: string;
  payload: { resultHash: string; [key: string]: unknown };
  signature: string;
}

export interface Run {
  id: string;
  quoteId: string;
  toolId: string;
  toolName: string;
  mode?: 'live' | 'test';
  status: 'complete' | 'partial' | 'failed' | 'running';
  httpStatus: number;
  billing: { currency: 'USD'; pricingVersion: string; priceMicros: number; maxCostMicros: number; chargedMicros: number };
  result: any;
  attestation?: Attestation | null;
  [key: string]: unknown;
}

export interface GuardResponse {
  decision: GuardDecision;
  run: Run;
  replayed: boolean;
}

/** Anything serializeTransaction accepts: base64, bytes, or a @solana/web3.js Transaction or VersionedTransaction. */
export type TransactionLike = string | Uint8Array | { serialize(...args: any[]): Uint8Array };

export type GuardInput =
  | { action: 'sign'; transaction: TransactionLike; format?: 'compact' | 'full' }
  | { action: 'transfer'; recipient: string; tokenAddress?: string; amount?: number | string; sender?: string; format?: 'compact' | 'full' }
  | { action: 'swap'; inputMint: string; outputMint: string; amount: string | number | bigint; slippageBps?: number; format?: 'compact' | 'full' };

export interface CallOptions {
  idempotencyKey?: string;
  maxCostMicros?: number;
}

export interface TracePierClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Opt in to HTTP on localhost, 127.0.0.1, or ::1 for local development. Default false. */
  allowInsecureLoopback?: boolean;
  fetch?: typeof fetch;
  maxGuardCostMicros?: number;
  timeoutMs?: number;
  /** How often guard() re-asks while a check started by another request is still running. Default 1000. */
  pollIntervalMs?: number;
}

export declare class TracePierError extends Error {
  status?: number;
  code?: string;
  details?: unknown;
}

export declare class TracePierGuardError extends Error {
  verdict: Verdict;
  decision: GuardDecision;
  run: Run;
}

export declare function serializeTransaction(transaction: TransactionLike): string;
export declare function normalizeGuardInput(input: GuardInput): Record<string, unknown>;

export declare class TracePierClient {
  constructor(options: TracePierClientOptions);
  readonly baseUrl: string;
  request<T = any>(path: string, options?: { method?: string; body?: unknown; idempotencyKey?: string }): Promise<T>;
  guard(input: GuardInput, options?: CallOptions): Promise<GuardResponse>;
  guardTransaction(transaction: TransactionLike, options?: CallOptions): Promise<GuardResponse>;
  guardTransfer(input: { recipient: string; tokenAddress?: string; amount?: number | string; sender?: string }, options?: CallOptions): Promise<GuardResponse>;
  guardSwap(input: { inputMint: string; outputMint: string; amount: string | number | bigint; slippageBps?: number }, options?: CallOptions): Promise<GuardResponse>;
  run(toolId: string, args?: Record<string, unknown>, options?: CallOptions): Promise<Run>;
  getRun(runId: string): Promise<Run>;
  diff(runId: string): Promise<any>;
  verifyReceipt(attestation: Attestation, result?: unknown): Promise<{ valid: boolean; reason?: 'malformed' | 'unknown_key' | 'bad_signature'; resultMatches?: boolean }>;
}

export interface GuardWalletOptions {
  client: TracePierClient;
  /** What to do on review. Default 'block'. A function may ask a human and resolve true to proceed. */
  onReview?: 'block' | 'allow' | ((decision: GuardDecision, run: Run) => boolean | Promise<boolean>);
  onDecision?: (decision: GuardDecision, run: Run) => void | Promise<void>;
}

/** Returns the same wallet with every signing method gated by Agent Guard. */
export declare function guardWallet<W extends { signTransaction(tx: any): Promise<any> }>(wallet: W, options: GuardWalletOptions): W;
