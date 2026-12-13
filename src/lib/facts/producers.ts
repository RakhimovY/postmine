/** Named form producers that constrain extraction and persist durable source provenance. */
import 'server-only';
import { applyUserFactExtraction } from './extractor';

type ProducerContext = { projectId: string; workspaceId: string; userId: string; asOf: string };
export const produceResultFact = (context: ProducerContext, text: string) =>
  applyUserFactExtraction({ ...context, message: text, hints: { expectedKinds: ['client_story', 'metric_result'], sourceRef: 'result' } });
export const produceWhatsNewFact = (context: ProducerContext, text: string, eventDate: string) =>
  applyUserFactExtraction({ ...context, asOf: eventDate, message: text, hints: { expectedKinds: ['product_fact'], expectedVolatility: 'event', eventDate, sourceRef: 'whats_new' } });
