import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthUser } from '../common/auth-user';
import { PrismaService } from '../prisma/prisma.service';
import { diffFromAvgPct } from './listing-pricing';
import { canViewListing } from './listing-status';
import { listingDetailInclude, toListingDetail } from './listing.selects';

type CompareItem = ReturnType<typeof toListingDetail>;

/** Use case: Зарлал харьцуулах. Stateless: the client keeps the list of ids. */
@Injectable()
export class ListingCompareService {
  constructor(private readonly prisma: PrismaService) {}

  async compare(ids: number[], viewer?: AuthUser) {
    const listingIds = ids.map((id) => BigInt(id));
    const rows = await this.prisma.listing.findMany({
      where: { id: { in: listingIds } },
      include: listingDetailInclude,
    });

    // Same visibility as the detail page; keep the order the client asked for.
    const items = listingIds.map((id) => {
      const row = rows.find((r) => r.id === id);
      if (!row || !canViewListing(row, viewer)) {
        throw new NotFoundException('Listing not found');
      }
      return toListingDetail(row);
    });
    this.assertSameListingType(items);

    const favoriteIds = await this.favoriteIdsOf(viewer, listingIds);
    const avgPricePerSqm = average(items.map((i) => i.pricePerSqm));

    return {
      listingType: items[0].listingType,
      items: items.map((item) => ({
        ...item,
        isOwner: viewer?.id === item.ownerId,
        isFavorite: favoriteIds.has(item.id),
        diffFromAvgPct: diffFromAvgPct(item.pricePerSqm, avgPricePerSqm),
      })),
      summary: { avgPricePerSqm, best: bestOf(items) },
    };
  }

  private assertSameListingType(items: CompareItem[]) {
    const isMixed = items.some((i) => i.listingType !== items[0].listingType);
    if (isMixed) {
      throw new BadRequestException('Listings must have the same listingType');
    }
  }

  private async favoriteIdsOf(viewer: AuthUser | undefined, ids: bigint[]) {
    if (!viewer) return new Set<bigint>();
    const favorites = await this.prisma.favorite.findMany({
      where: { userId: viewer.id, listingId: { in: ids } },
      select: { listingId: true },
    });
    return new Set(favorites.map((f) => f.listingId));
  }
}

// ---------------------------------------------------------------- pure helpers

/** Whole MNT; null when no item has a value. */
export function average(values: (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null);
  if (!known.length) return null;
  return Math.round(known.reduce((sum, v) => sum + v, 0) / known.length);
}

/**
 * Winner id per metric: lowest price per m², lowest price, largest area.
 * Ties go to the earlier item; null when no item has the value.
 */
export function bestOf(items: CompareItem[]) {
  return {
    pricePerSqm: pickId(items, (i) => i.pricePerSqm, 'min'),
    price: pickId(items, priceOf, 'min'),
    area: pickId(items, (i) => Number(i.areaM2), 'max'),
  };
}

function priceOf(item: CompareItem): number | null {
  const price = item.listingType === 'RENT' ? item.monthlyRent : item.salePrice;
  return price === null ? null : Number(price);
}

function pickId(
  items: CompareItem[],
  valueOf: (item: CompareItem) => number | null,
  direction: 'min' | 'max',
): bigint | null {
  let best: { id: bigint; value: number } | null = null;
  for (const item of items) {
    const value = valueOf(item);
    if (value === null) continue;
    const isBetter =
      best === null ||
      (direction === 'min' ? value < best.value : value > best.value);
    if (isBetter) best = { id: item.id, value };
  }
  return best?.id ?? null;
}
