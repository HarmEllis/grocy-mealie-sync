import { z } from 'zod';
import { readJson, shopRoute } from '@/lib/shop/api-helpers';
import { mappingOptions } from '@/lib/shop/voice-mapping';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  mealieItemId: z.string().min(1).max(128),
  query: z.string().trim().max(200).optional(),
  installationId: z.string().min(1).max(64).optional(),
}).strict();

/** Up to three retailer products for one open shopping list row. A POST because a live catalogue search is remembered. */
export async function POST(request: Request) {
  return shopRoute('Mapping options', async () => mappingOptions(bodySchema.parse(await readJson(request))));
}
