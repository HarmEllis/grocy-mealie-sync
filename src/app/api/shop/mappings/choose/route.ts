import { z } from 'zod';
import { readJson, shopRoute } from '@/lib/shop/api-helpers';
import { chooseMapping } from '@/lib/shop/voice-mapping';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  mealieItemId: z.string().min(1).max(128),
  retailerProductId: z.string().min(1).max(128),
  optionKey: z.string().min(1).max(64),
  packageBaseAmount: z.number().positive().finite(),
  installationId: z.string().min(1).max(64).optional(),
}).strict();

/** Save the offered product the user picked as the row's preferred retailer product, then check the list. */
export async function POST(request: Request) {
  return shopRoute('Choose mapping', async () => chooseMapping(bodySchema.parse(await readJson(request))));
}
