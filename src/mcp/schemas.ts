import { z } from 'zod';

export const productRefSchema = z.string().trim().min(1).describe(
  'Accepts mapping:<id>, grocy:<id>, mealie:<id>, or a raw Grocy numeric id. Use products.search to find the productRef first.',
);

const POSITIVE_MESSAGE = 'Too small: expected number to be >0';

/**
 * A number that must be greater than 0. Published tool schemas must not
 * contain exclusive bounds: Home Assistant re-renders them as OpenAPI 3.0
 * (`exclusiveMinimum: true`), which strict-grammar backends such as vLLM
 * reject for the whole request. The schema therefore publishes `minimum: 0`
 * and the refinement keeps rejecting 0 with the same message as `.positive()`.
 * Integer ids and counts use `positiveIntSchema()` instead.
 */
export function positiveNumberSchema() {
  // `abort` stops a negative value from also failing the refinement, so it
  // reports one issue with the same text as `.positive()`.
  return z.number().min(0, { message: POSITIVE_MESSAGE, abort: true })
    .refine(value => value > 0, { message: POSITIVE_MESSAGE });
}

/** An integer id or count of at least 1, with the same error text as `.int().positive()`. */
export function positiveIntSchema() {
  return z.number().int().min(1, { message: POSITIVE_MESSAGE });
}

export const verifiedGrocyUnitIdSchema = positiveIntSchema().describe(
  'Verified existing Grocy unit id only. Inspect units.list_catalog first and stop if the correct unit is unclear.',
);
