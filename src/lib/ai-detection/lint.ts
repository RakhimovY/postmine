


import {
  AI_TELL_RULES,
  AGREEMENT_OPENER_TERMS,
  BANNED_CONNECTOR_TERMS,
  BANNED_EN_TERMS,
  CONTRAST_PATTERN,
  HEDGING_OPENER_TERMS,
  LONG_DASH_PATTERN,
  NOT_ONLY_PATTERN,
  STACCATO_PATTERN,
  WRAP_UP_TERMS,
  type AiTellRuleId,
  type AiTellTerm,
} from '@/lib/adapt/ai-tells';
import type { AiDetectionReason } from './contract';

export const LINT_WEIGHT_SATURATION = 5;
export const MAX_REASONS = 3;

 
export function lintTableState() {
  return {
    terms: [BANNED_EN_TERMS, BANNED_CONNECTOR_TERMS, HEDGING_OPENER_TERMS, WRAP_UP_TERMS, AGREEMENT_OPENER_TERMS]
      .map((list) => list.map((term) => [term.label, term.pattern?.source ?? null, term.pattern?.flags ?? null])),
    rules: Object.entries(AI_TELL_RULES).map(([id, rule]) => [id, rule.weight, rule.reason.toString()]),
    structure: [CONTRAST_PATTERN, STACCATO_PATTERN, NOT_ONLY_PATTERN, LONG_DASH_PATTERN].map((pattern) => pattern.source),
  };
}

type Finding = { weight: number; reason: AiDetectionReason };

export interface LintResult {
  /** L in [0, 1]. */
  l: number;
  /** Up to three reasons, spans in canonical coordinates. */
  reasons: AiDetectionReason[];
}

function finding(rule: AiTellRuleId, label: string, start: number, end: number): Finding {
  const { weight, reason } = AI_TELL_RULES[rule];
  return { weight, reason: { text: reason(label), start, end } };
}

function termFindings(text: string, terms: readonly AiTellTerm[], rule: AiTellRuleId): Finding[] {
  const found: Finding[] = [];
  for (const entry of terms) {
    if (!entry.pattern) continue;
    const match = text.match(new RegExp(entry.pattern.source, entry.pattern.flags.replace('g', '')));
    if (match?.index !== undefined) found.push(finding(rule, entry.label, match.index, match.index + match[0].length));
  }
  return found;
}

function firstMatch(text: string, pattern: RegExp, rule: AiTellRuleId): Finding[] {
  const match = text.match(new RegExp(pattern.source, pattern.flags.replace('g', '')));
  return match?.index === undefined ? [] : [finding(rule, '', match.index, match.index + match[0].length)];
}

type Sentence = { start: number; end: number; words: string[] };

function sentences(text: string): Sentence[] {
  const result: Sentence[] = [];
  for (const match of text.matchAll(/[^.!?\n]+[.!?]*/gu)) {
    const words = match[0].match(/[\p{L}\p{N}]+(?:['\u2019-][\p{L}\p{N}]+)*/gu) ?? [];
    if (words.length === 0) continue;
    const leading = match[0].length - match[0].trimStart().length;
    result.push({ start: match.index + leading, end: match.index + match[0].trimEnd().length, words });
  }
  return result;
}

function rhythmFindings(text: string): Finding[] {
  const found: Finding[] = [];
  const list = sentences(text);
  for (let index = 1; index < list.length; index += 1) {
    const previous = list[index - 1]!;
    const current = list[index]!;
    const opener = current.words[0]!.toLowerCase();
    if (opener.length > 1 && opener === previous.words[0]!.toLowerCase()) {
      found.push(finding('repeatedOpener', '', previous.start, current.end));
      break;
    }
  }
  // Low burstiness: four or more sentences, none short, all within three words of the mean.
  if (list.length >= 4) {
    const lengths = list.map((sentence) => sentence.words.length);
    const mean = lengths.reduce((sum, value) => sum + value, 0) / lengths.length;
    if (lengths.every((value) => value >= 6 && Math.abs(value - mean) <= 3)) {
      found.push(finding('flatRhythm', '', list[0]!.start, list.at(-1)!.end));
    }
  }
  return found;
}

function dashFindings(text: string): Finding[] {
  const matches = [...text.matchAll(LONG_DASH_PATTERN)];
  // One long dash alone is not a tell (the judge's template question says the same).
  if (matches.length < 2) return [];
  const first = matches[0]!;
  return [finding('longDashes', '', first.index, first.index + first[0].length)];
}

export function lintAiTells(text: string): LintResult {
  const findings = [
    ...termFindings(text, BANNED_EN_TERMS, 'bannedPhrase'),
    ...termFindings(text, HEDGING_OPENER_TERMS, 'hedgingOpener'),
    ...termFindings(text, WRAP_UP_TERMS, 'wrapUp'),
    ...termFindings(text, BANNED_CONNECTOR_TERMS, 'connector'),
    ...termFindings(text, AGREEMENT_OPENER_TERMS, 'agreementOpener'),
    ...firstMatch(text, CONTRAST_PATTERN, 'contrast'),
    ...firstMatch(text, STACCATO_PATTERN, 'staccato'),
    ...firstMatch(text, NOT_ONLY_PATTERN, 'notOnly'),
    ...dashFindings(text),
    ...rhythmFindings(text),
  ];
  const total = findings.reduce((sum, item) => sum + item.weight, 0);
  const reasons = [...findings]
    .sort((a, b) => b.weight - a.weight || a.reason.start - b.reason.start)
    .slice(0, MAX_REASONS)
    .map((item) => item.reason);
  return { l: Math.min(1, total / LINT_WEIGHT_SATURATION), reasons };
}
