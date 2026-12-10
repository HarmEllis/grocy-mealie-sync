import { z } from 'zod';
import { readJson, shopRoute } from '@/lib/shop/api-helpers';
import { checkShopLists } from '@/lib/shop/list-check';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ refresh: z.boolean().default(true), installationId: z.string().min(1).max(64).optional() }).strict();

/**
 * Whether every open Mealie row is on the retailer list. A POST because the
 * default refresh observes Mealie, projects demand and synchronizes the
 * retailer list, exactly like the next scheduler run.
 */
export async function POST(request: Request) {
  return shopRoute('Check shopping list', async () => checkShopLists(bodySchema.parse(await readJson(request))));
}
