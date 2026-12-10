/**
 * Decision stage for two-stage triage: a decision model that answers typed
 * questions judges importance, category, and the action flag first; the text
 * LLM stage then only explains each message. The single-LLM pipeline stays
 * the default: two-stage runs only when DECIDER_API_TOKEN and DECIDER_BASE_URL
 * are both set.
 *
 * The request is `{ model, state, questions }`, posted to DECIDER_BASE_URL as
 * the address was given. That reaches Cloudflare Workers AI, where the address
 * ends with the model (…/ai/run/@cf/cloudflare/clef-flash), and any gateway
 * that speaks the protocol under a path of its own (…/v1/systemone). A
 * decision model answers typed questions instead of generating text, so the
 * classification cannot invent a label outside the vocabulary and every answer
 * carries a confidence; screening a message through it also costs a fraction
 * of the cheapest text model. Answers come back in Cloudflare's envelope
 * (`result.answers`) or bare (`answers`), and both are read; a refusal is
 * reported in the service's own words, whichever shape it came in.
 *
 * Environment:
 *   DECIDER_BASE_URL          the complete address the request is posted to
 *   DECIDER_MODEL             clef-flash by default, or a decision model as the gateway names it
 *   DECIDER_API_TOKEN         bearer token for that address
 *   DECIDER_TIMEOUT_SECONDS   per-request timeout (default 15)
 */
import type { Rules } from '../config.js';
import { SENSITIVE_WORDS, sensitiveKindOf, type MailMessage } from '../imap/message.js';
import { getLogger } from '../logger.js';
import { intEnv, timeoutMsEnv } from '../env.js';
import { canonicalCategory, type Category } from './category.js';
import { redactForLlm } from './redact.js';
import { metrics } from '../metrics.js';
import type { Importance } from '../config.js';

const log = getLogger('decider');

/** The three typed questions asked for every message. */
const importanceQuestion = {
  type: 'choice' as const,
  instructions:
    'Judge whether ignoring this message could cause real harm; work and personal matters are equally ' +
    'important. Marketing stays the lowest level even when it says "last day" or "urgent". ' +
    'Judge automated notices by consequences, not by whether the sender is a bot.',
  criteria: {
    critical:
      'Delay could cause financial loss or an irreversible consequence: login anomalies, failed payments, ' +
      'overdue bills, expiring services or documents, medical results, legal notices, deadlines within 72 hours, ' +
      'bank activity, or urgent school notices.',
    warning:
      'The user needs to act, but it is not urgent: a human message, a reply request, a renewal due within a week, ' +
      'delivery issues, travel changes, interviews, invoices, or appointments.',
    info:
      'Awareness only; ignoring it causes no loss: marketing, newsletters, social notifications, routine reports, ' +
      'system logs, ordinary platform updates, ads, and completed confirmations.',
  },
};

const categoryQuestion = {
  type: 'choice' as const,
  instructions: 'Pick by what the message is about, not by who sent it.',
  criteria: {
    Security: 'Sign-in alerts, verification codes, and account safety',
    Finance: 'Bills, invoices, payments, refunds, payroll, and bank activity',
    Delivery: 'Shipping, pickup, and logistics',
    Travel: 'Flights, hotels, and bookings',
    Health: 'Appointments and medical results',
    Legal: 'Contracts, official and government notices',
    Work: 'Code review, builds, tickets, and colleagues',
    Personal: 'A real person writing to you outside work',
    Social: 'Platform and community notifications',
    Marketing: 'Ads, promotions, and newsletters',
    System: 'Automated reports, status, and platform updates',
    Other: 'None of the above fits',
  },
};

const actionQuestion = {
  type: 'noul' as const,
  instructions: 'Does this message ask the user to do something?',
  criteria: {
    true: 'The user must reply, confirm, pay, renew, pick up, attend, or otherwise act',
    false: 'Purely informational; no action is needed',
  },
};

/** The three typed questions asked for every message. */
export const DECIDER_QUESTIONS = {
  importance: importanceQuestion,
  category: categoryQuestion,
  action_required: actionQuestion,
};

export interface DeciderDecision {
  importance: Importance;
  /** 0-100, derived from the importance level scaled by the answer's confidence. */
  score: number;
  category: Category;
  actionRequired: boolean;
  /** Confidence of the importance answer, 0-1. */
  confidence: number;
}

/** Two-stage triage runs only when the decision stage is fully configured. */
export function deciderConfigured(): boolean {
  return Boolean(process.env.DECIDER_API_TOKEN?.trim() && deciderEndpoint());
}

/**
 * Extra request headers that route a call through a Cloudflare AI Gateway, so
 * its analytics and logs show every decision and summary. Set AI_GATEWAY_ID to
 * the gateway name (e.g. "default") to enable; leave it unset when the triage
 * endpoints are not Cloudflare, since the header is meaningless elsewhere.
 */
export function aiGatewayHeaders(): Record<string, string> {
  const gateway = process.env.AI_GATEWAY_ID?.trim();
  return gateway ? { 'cf-aig-gateway-id': gateway } : {};
}

/** The address the decision request is posted to, as it was set: trailing slashes off, nothing appended. */
function deciderEndpoint(): string {
  return process.env.DECIDER_BASE_URL?.trim().replace(/\/+$/, '') ?? '';
}

interface ClefChoice {
  type?: string;
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
}
interface ClefNoul {
  type?: string;
  noul?: number;
}
type Answers = Record<string, ClefChoice & ClefNoul>;
/** What a decision service answers: Cloudflare's envelope, a gateway's bare answers, or a refusal in either's words. */
interface DecisionResponse {
  answers?: Answers;
  result?: { answers?: Answers; usage?: { input_tokens?: number } };
  usage?: { input_tokens?: number };
  success?: boolean;
  errors?: Array<{ message?: string }>;
  error?: { message?: string; type?: string };
}

/**
 * The answers in a decision response, wherever the service put them, with the
 * tokens it counted. Throws, in the service's own words, when it refused or
 * answered nothing.
 */
export function answersOf(response: DecisionResponse): { answers: Answers; inputTokens: number } {
  const answers = response.result?.answers ?? response.answers;
  if (answers && typeof answers === 'object') {
    return { answers, inputTokens: response.result?.usage?.input_tokens ?? response.usage?.input_tokens ?? 0 };
  }
  if (response.error?.message) throw new Error(`decider refused: ${response.error.message}`);
  if (response.errors?.length) throw new Error(`decider refused: ${response.errors.map((e) => e.message ?? JSON.stringify(e)).join('; ')}`);
  throw new Error('decider returned no answers');
}

/** The service's own words for a refusal, when the body carries them in either shape; '' when it does not. */
export function describeRefusal(body: string): string {
  try {
    const parsed = JSON.parse(body) as DecisionResponse;
    return parsed.error?.message ?? parsed.errors?.map((e) => e.message ?? '').filter(Boolean).join('; ') ?? '';
  } catch {
    return '';
  }
}

/**
 * One decision request, as triage sends it: typed questions and the state of
 * one message, to the address that was set. Returns the answers and the time
 * it took. `options` stand in for the environment, for a test from the page.
 */
export async function askDecision(
  state: Record<string, unknown>,
  questions: Record<string, unknown>,
  options: { endpoint?: string; token?: string; model?: string; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<{ answers: Answers; inputTokens: number; ms: number }> {
  const endpoint = (options.endpoint ?? deciderEndpoint()).trim().replace(/\/+$/, '');
  const token = options.token ?? process.env.DECIDER_API_TOKEN ?? '';
  const model = (options.model ?? process.env.DECIDER_MODEL ?? 'clef-flash').trim();
  const timeout = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs : timeoutMsEnv('DECIDER_TIMEOUT_SECONDS', 15);
  const started = Date.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...aiGatewayHeaders(),
      ...(options.headers ?? {}),
    },
    body: JSON.stringify({ model, state, questions }),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    metrics.addCounter('mailsift.decider.requests', 1, { outcome: 'error' });
    metrics.recordHistogram('mailsift.decider.duration_ms', Date.now() - started, { outcome: 'error' });
    const body = (await response.text()).slice(0, 400);
    throw new Error(`decider HTTP ${response.status}: ${describeRefusal(body) || body.slice(0, 200)}`);
  }
  const { answers, inputTokens } = answersOf((await response.json()) as DecisionResponse);
  metrics.addCounter('mailsift.decider.requests', 1, { outcome: 'ok' });
  metrics.recordHistogram('mailsift.decider.duration_ms', Date.now() - started, { outcome: 'ok' });
  return { answers, inputTokens, ms: Date.now() - started };
}

/**
 * Map one Clef answer set onto a decision. Returns null when the answers are
 * missing or malformed; callers then fall back to the single-stage pipeline.
 */
export function mapDeciderAnswers(answers: unknown): DeciderDecision | null {
  if (typeof answers !== 'object' || answers === null) return null;
  const record = answers as Record<string, unknown>;
  const importanceAnswer = record['importance'] as ClefChoice | undefined;
  const categoryAnswer = record['category'] as ClefChoice | undefined;
  const actionAnswer = record['action_required'] as ClefNoul | undefined;
  if (!importanceAnswer || typeof importanceAnswer.choice !== 'string') return null;

  const importance = importanceAnswer.choice as Importance;
  if (!['info', 'warning', 'critical'].includes(importance)) return null;
  const confidence = clamp01(
    importanceAnswer.confidence ??
      importanceAnswer.probabilities?.[importanceAnswer.choice] ??
      0.75,
  );

  return {
    importance,
    score: scoreFor(importance, confidence),
    category: canonicalCategory(categoryAnswer?.choice),
    actionRequired: (actionAnswer?.noul ?? 0) >= 0.5,
    confidence,
  };
}

/** Keep each level's scores inside its band; higher confidence moves to the band's edge. */
function scoreFor(importance: Importance, confidence: number): number {
  if (importance === 'critical') return 80 + Math.round(20 * confidence);
  if (importance === 'warning') return 50 + Math.round(29 * confidence);
  // A confidently-unimportant message scores near zero; an uncertain one stays mid-band.
  return Math.round(49 * (1 - confidence));
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.75;
}

/** Build the per-message state, mirroring the payload the summary stage sends. */
function decisionState(message: MailMessage, rules: Rules): Record<string, unknown> {
  const bodyChars = intEnv('LLM_BODY_CHARS', 1200, 0);
  const redact = (process.env.LLM_REDACT_PII ?? 'true').toLowerCase() !== 'false';
  const safe = (value: string): string => (redact ? redactForLlm(value) : value);
  const kind = sensitiveKindOf(message.subject, message.body);
  const hidden = kind ? SENSITIVE_WORDS[kind].hidden : undefined;
  return {
    user_context: safe(rules.context) || '(no additional user context)',
    subject: hidden ?? (safe(message.subject) || '(no subject)'),
    from: safe(`${message.fromName} <${message.fromAddr}>`).trim(),
    in_spam: message.inSpam,
    is_bulk: message.listUnsubscribe,
    to_account: safe(message.account),
    body: hidden ?? safe(message.body.slice(0, bodyChars)),
  };
}

/**
 * Ask the decision model about every message in the batch, in parallel. All or
 * nothing: one failed request loses the whole batch to the single-stage path,
 * which mirrors how the existing LLM batch degrades.
 */
export async function decideMessages(
  messages: MailMessage[],
  rules: Rules,
  onFailure?: (error: unknown) => void,
): Promise<DeciderDecision[] | null> {
  if (messages.length === 0) return [];

  try {
    const responses = await Promise.all(
      messages.map((message) => askDecision(decisionState(message, rules), DECIDER_QUESTIONS)),
    );

    const decisions = responses.map(({ answers }, index) => {
      const decision = mapDeciderAnswers(answers);
      if (!decision) throw new Error(`decider returned unusable answers for message ${index}`);
      return decision;
    });

    const inputTokens = responses.reduce((sum, r) => sum + r.inputTokens, 0);
    log.info(
      `Decider usage | ${messages.length} messages | ${inputTokens} input tokens | ` +
        decisions.map((d) => `${d.importance}(conf ${d.confidence.toFixed(2)})`).join(', '),
    );
    return decisions;
  } catch (error) {
    log.warn(`Decider stage failed; falling back to single-stage triage: ${error}`);
    // The batch still gets judged in one stage, so this is easy to miss: the
    // caller turns repeated failures into a health alert.
    onFailure?.(error);
    return null;
  }
}
