// Model reviews of finished runs, one at a time, on demand: claims the oldest queued review, asks its model about
// the run's evidence and saves the checked opinion. Each review gets one model call; any failure ends it as error.
import { rule } from '../src/backend.ts';
import * as Schema from 'effect/Schema';
import { reviewModel } from '../nodes/haiku.ts';
import { hasImages } from './models.ts';
import { evidence, readOpinion } from './review-evidence.ts';
import type { ReviewModel, Store } from './store.ts';

const isTraceId = Schema.is(Schema.String.check(Schema.isUUID()));
type Ask = (model: ReviewModel, prompt: string, images: string[], signal: AbortSignal) => Promise<{ text: string; traceId: string }>;

// False when nothing is queued. Never rejects for a claimed review and never asks its model twice.
export async function reviewNext(store: Store, roots: string[], signal: AbortSignal, ask: Ask = reviewModel): Promise<boolean> {
  const events = { polled: false, found: false, loaded: false, ready: false,
    answered: false, parsed: false, failed: false, finished: false };
  let review: ReturnType<Store['claimReview']>;
  let run: ReturnType<Store['get']>;
  let input: ReturnType<typeof evidence> | undefined;
  let reply: Awaited<ReturnType<Ask>> | undefined;
  let opinion: ReturnType<typeof readOpinion> | undefined;
  // Never store raw errors, which may contain model output or private evidence.
  let step = 'Nu am putut citi rularea.';
  for (;;) {
    const action = rule('review_cycle', events);
    if (action === 'claim') {
      review = store.claimReview();
      events.polled = true;
      events.found = !!review;
      continue;
    }
    if (action === 'idle') return false;
    if (action === 'done') return true;
    if (!review) throw Error('Review action without a claim');
    try {
      switch (action) {
        case 'read':
          run = store.get(review.runId);
          if (!run) throw Error('missing run');
          events.loaded = true;
          break;
        case 'prepare':
          step = 'Nu am putut pregăti pașii și capturile.';
          input = evidence(roots, run!, hasImages(review.model));
          events.ready = true;
          break;
        case 'ask':
          step = 'Nu am primit un răspuns verificabil de la model. Poți cere din nou verificarea.';
          reply = await ask(review.model, input!.prompt, input!.images, signal);
          events.answered = true;
          break;
        case 'parse':
          step = 'Modelul a răspuns fără un verdict sau o explicație validă.';
          opinion = readOpinion(reply!.text);
          events.parsed = true;
          break;
        case 'save':
          step = 'Nu am putut salva verificarea.';
          store.finishReview(review.id, opinion!.status, opinion!.body, reply!.traceId);
          events.finished = true;
          break;
        case 'fail':
          try {
            store.finishReview(review.id, 'error', step, isTraceId(reply?.traceId) ? reply.traceId : undefined);
          } catch {
            // The next startup recovers a review if the store has closed.
          }
          events.finished = true;
          break;
      }
    } catch {
      events.failed = true;
    }
  }
}
