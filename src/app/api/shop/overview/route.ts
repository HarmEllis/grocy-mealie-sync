import { shopOverview, summarizeShopOverview } from '@/lib/shop/overview';
import { shopRoute } from '@/lib/shop/api-helpers';

export const dynamic = 'force-dynamic';

/** `?detail=summary` drops receipt lines and cuts long lists; the UI reads the full overview. */
export async function GET(request: Request) {
  return shopRoute('Shop overview', () => {
    const overview = shopOverview();
    const detail = new URL(request.url).searchParams.get('detail');
    return detail === 'summary' ? summarizeShopOverview(overview) : overview;
  });
}
