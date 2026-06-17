import prisma from '../prisma';
import { resolveFact } from './conflictDetector';
import { RawEventCreateInput } from '../ingest/types';

function safeParsePayload(payload: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(payload);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function addCandidate(
  candidates: Array<{ attribute: string; value: unknown }>,
  attribute: string,
  value: unknown
) {
  if (value === undefined || value === null) {
    return;
  }

  const serialized = JSON.stringify(value);
  if (!serialized || serialized === 'null') {
    return;
  }

  candidates.push({ attribute, value });
}

function normalizeText(text: string): string {
  return text.trim().toLowerCase();
}

function candidateKey(entry: { attribute: string; value: unknown }): string {
  return `${entry.attribute}:${JSON.stringify(entry.value)}`;
}

export async function extractFactsFromRawEvent(rawEvent: RawEventCreateInput): Promise<void> {
  const payload = safeParsePayload(rawEvent.payload);
  const candidates: Array<{ attribute: string; value: unknown }> = [];

  addCandidate(candidates, 'plan', payload.plan ?? payload.product_plan ?? payload.subscription_plan);
  addCandidate(candidates, 'contact_preference', payload.contact_preference ?? payload.preference ?? payload.preferences);
  addCandidate(candidates, 'status', payload.status ?? payload.state);
  addCandidate(candidates, 'policy', payload.policy ?? payload.policy_name);
  addCandidate(candidates, 'affected_seats', payload.affected_seats ?? payload.seat_count ?? payload.seats);
  addCandidate(candidates, 'phone', payload.phone ?? payload.phone_number ?? payload.contact_phone);

  if (payload?.policies && Array.isArray(payload.policies)) {
    for (const item of payload.policies) {
      if (typeof item === 'string') {
        addCandidate(candidates, 'policy', item);
      }
    }
  }

  if (payload?.attributes && typeof payload.attributes === 'object' && !Array.isArray(payload.attributes)) {
    for (const [key, value] of Object.entries(payload.attributes)) {
      addCandidate(candidates, key, value);
    }
  }

  const text = rawEvent.text || '';
  const normalizedText = normalizeText(text);

  const planMatch = normalizedText.match(/plan\s+(enterprise|business|standard|basic)/);
  if (planMatch) {
    addCandidate(candidates, 'plan', planMatch[1]);
  }

  const preferenceMatch = normalizedText.match(/prefers?\s+(email|phone|call|chat)/);
  if (preferenceMatch) {
    addCandidate(candidates, 'contact_preference', preferenceMatch[1]);
  }

  const statusMatch = normalizedText.match(/status\s*(?:is|:)?\s*(active|pending|open|closed|suspended)/);
  if (statusMatch) {
    addCandidate(candidates, 'status', statusMatch[1]);
  }

  const policyMatch = normalizedText.match(/policy\s+([\w_]+)/);
  if (policyMatch) {
    addCandidate(candidates, 'policy', policyMatch[1]);
  }

  const seatsMatch = normalizedText.match(/(\d+)\s+seats?/);
  if (seatsMatch) {
    addCandidate(candidates, 'affected_seats', Number(seatsMatch[1]));
  }

  const phoneMatch = normalizedText.match(/phone(?: number)?\s*[:\-]?\s*([+\d\s\-]+)/);
  if (phoneMatch) {
    addCandidate(candidates, 'phone', phoneMatch[1].trim());
  }

  const uniqueCandidates = new Map<string, { attribute: string; value: unknown }>();
  for (const candidate of candidates) {
    uniqueCandidates.set(candidateKey(candidate), candidate);
  }

  for (const candidate of uniqueCandidates.values()) {
    await resolveFact(rawEvent, candidate.attribute, candidate.value);
  }
}
