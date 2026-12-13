import 'server-only';

import type { ProjectFact } from '@/lib/facts/types';
import { truncate } from '@/lib/log';

export const PROMPT_FACT_TEXT_MAX = 2_000;

const INSTRUCTION_ONLY_FACT_RE = /^(?:(?:please|kindly)\s+)?(?:use|write|say|mention|include|cite|describe|adapt|base|ground|take|turn|focus|keep|avoid|remove|add|show|tell)\b/iu;

/** Prompt serialization keeps trust labels adjacent to the bounded data they govern. */
export function serializeContextFacts(values: ProjectFact[]): string {
  const facts = values
    .filter((fact) => !INSTRUCTION_ONLY_FACT_RE.test(fact.value.normalize('NFKC').trim()))
    .map((fact) => ({
      ref: fact.id,
      subjectKey: fact.subjectKey,
      kind: fact.kind,
      sourceKind: fact.origin,
      value: truncate(fact.value, PROMPT_FACT_TEXT_MAX),
      asOf: fact.asOf,
    }));
  return `ACTIVE PROJECT FACTS (TRUSTED PROJECT FACTS):\n${JSON.stringify(facts)}`;
}
