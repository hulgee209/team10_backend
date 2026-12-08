import { BadRequestException, Injectable } from '@nestjs/common';
import { ListingStatus, ListingType, Prisma } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { findPage, Page } from '../common/http/page';
import { PrismaService } from '../prisma/prisma.service';
import { ListingQueryDto, ListingSort } from './dto/listing-query.dto';
import { pricePerSqm, PricedListing } from './listing-pricing';
import { SearchFiltersDto } from './dto/search-filters.dto';
import {
  listingCardSelect,
  listingMapPointSelect,
  toListingCard,
} from './listing.selects';

const MAP_POINT_LIMIT = 500;

type SearchInput = SearchFiltersDto & Partial<ListingQueryDto>;

/** Use cases: Үнэ, байршлаар шүүж хайх · Газрын зураг дээр зарлал харах. ACTIVE listings only. */
@Injectable()
export class ListingSearchService {
  constructor(private readonly prisma: PrismaService) {}

  async search(query: ListingQueryDto, viewer?: AuthUser) {
    const where = this.buildWhere(query);
    const page = isPerSqmSort(query.sort)
      ? await this.findPageByPricePerSqm(query, where)
      : await findPage(
          query,
          (p) =>
            this.prisma.listing.findMany({
              where,
              select: listingCardSelect,
              orderBy: this.buildOrderBy(query),
              ...p,
            }),
          () => this.prisma.listing.count({ where }),
        );

    const favoriteIds = await this.favoriteIdsOf(viewer, page.items);
    return page.map((row) => ({
      ...toListingCard(row),
      isFavorite: favoriteIds.has(row.id),
    }));
  }

  /**
   * Price per m² is computed, so Prisma cannot order by it and adding a column would
   * need a migration. Instead: load only id, price and area for the matching listings
   * (same `where`), sort them here, then load the cards of one page in that order.
   * Listings without a price per m² go last; ties fall back to newest first.
   */
  private async findPageByPricePerSqm(
    query: ListingQueryDto,
    where: Prisma.ListingWhereInput,
  ) {
    const rows = await this.prisma.listing.findMany({
      where,
      select: {
        id: true,
        listingType: true,
        monthlyRent: true,
        salePrice: true,
        areaM2: true,
      },
    });
    const ids = sortByPricePerSqm(
      rows,
      query.sort === 'price_per_sqm_desc' ? 'desc' : 'asc',
    );
    const skip = (query.page - 1) * query.limit;
    const pageIds = ids.slice(skip, skip + query.limit);

    const cards = await this.prisma.listing.findMany({
      where: { id: { in: pageIds } },
      select: listingCardSelect,
    });
    const byId = new Map(cards.map((c) => [c.id, c]));
    const items = pageIds
      .map((id) => byId.get(id))
      .filter((c): c is (typeof cards)[number] => c !== undefined);
    return new Page(items, ids.length, query.page, query.limit);
  }

  async mapPoints(query: ListingQueryDto) {
    const rows = await this.prisma.listing.findMany({
      where: this.buildWhere(query),
      select: listingMapPointSelect,
      orderBy: { publishedAt: 'desc' },
      take: MAP_POINT_LIMIT,
    });
    return rows.map(toListingCard);
  }

  /** Also used by saved searches. */
  buildWhere(query: SearchInput): Prisma.ListingWhereInput {
    const where: Prisma.ListingWhereInput = {
      status: ListingStatus.ACTIVE,
      listingType: query.listingType,
      propertyType: query.propertyType,
    };
    if (query.districtIds?.length) where.districtId = { in: query.districtIds };
    if (query.ownerId !== undefined) {
      where.ownerId = BigInt(query.ownerId);
    }
    if (query.rooms !== undefined) where.rooms = { gte: query.rooms };
    if (query.minArea !== undefined || query.maxArea !== undefined) {
      where.areaM2 = { gte: query.minArea, lte: query.maxArea };
    }

    const conditions = [
      ...this.amenityConditions(query),
      this.priceCondition(query),
      this.textCondition(query),
      this.mapAreaCondition(query),
    ].filter((c): c is Prisma.ListingWhereInput => c !== undefined);

    return { ...where, AND: conditions };
  }

  // ---------------------------------------------------------------- filters

  /** The listing must have every requested amenity. */
  private amenityConditions(query: SearchInput) {
    return (query.amenityIds ?? []).map((amenityId) => ({
      amenities: { some: { amenityId } },
    }));
  }

  /** Price means monthly rent for RENT and sale price for SALE. */
  private priceCondition(
    query: SearchInput,
  ): Prisma.ListingWhereInput | undefined {
    const { minPrice, maxPrice, listingType } = query;
    if (minPrice === undefined && maxPrice === undefined) return undefined;
    if (
      minPrice !== undefined &&
      maxPrice !== undefined &&
      minPrice > maxPrice
    ) {
      throw new BadRequestException('minPrice must be <= maxPrice');
    }

    const range = {
      gte: minPrice === undefined ? undefined : BigInt(minPrice),
      lte: maxPrice === undefined ? undefined : BigInt(maxPrice),
    };
    const rentMatch = { listingType: ListingType.RENT, monthlyRent: range };
    const saleMatch = { listingType: ListingType.SALE, salePrice: range };

    if (listingType === ListingType.RENT) return rentMatch;
    if (listingType === ListingType.SALE) return saleMatch;
    return { OR: [rentMatch, saleMatch] };
  }

  private textCondition(
    query: SearchInput,
  ): Prisma.ListingWhereInput | undefined {
    const text = query.q?.trim();
    if (!text) return undefined;
    const contains = { contains: text, mode: 'insensitive' as const };
    return {
      OR: [
        { title: contains },
        { address: contains },
        { description: contains },
      ],
    };
  }

  /** Map bounding box: all four values or none. */
  private mapAreaCondition(
    query: SearchInput,
  ): Prisma.ListingWhereInput | undefined {
    const { minLat, maxLat, minLng, maxLng } = query;
    const values = [minLat, maxLat, minLng, maxLng];
    if (values.every((v) => v === undefined)) return undefined;
    if (values.some((v) => v === undefined)) {
      throw new BadRequestException(
        'Send all of minLat, maxLat, minLng, maxLng or none',
      );
    }
    return {
      latitude: { gte: minLat, lte: maxLat },
      longitude: { gte: minLng, lte: maxLng },
    };
  }

  // ---------------------------------------------------------------- sorting

  private buildOrderBy(
    query: ListingQueryDto,
  ): Prisma.ListingOrderByWithRelationInput[] {
    const newestFirst = { id: 'desc' } as const;

    switch (query.sort) {
      case 'price_asc':
      case 'price_desc':
        return [...this.priceOrder(query), newestFirst];
      case 'popular':
        return [{ viewCount: 'desc' }, newestFirst];
      default:
        return [{ publishedAt: { sort: 'desc', nulls: 'last' } }, newestFirst];
    }
  }

  private priceOrder(
    query: ListingQueryDto,
  ): Prisma.ListingOrderByWithRelationInput[] {
    const sort = query.sort === 'price_desc' ? 'desc' : 'asc';
    if (query.listingType === ListingType.SALE) return [{ salePrice: sort }];
    if (query.listingType === ListingType.RENT) return [{ monthlyRent: sort }];
    return [
      { monthlyRent: { sort, nulls: 'last' } },
      { salePrice: { sort, nulls: 'last' } },
    ];
  }

  // ---------------------------------------------------------------- helpers

  private async favoriteIdsOf(
    viewer: AuthUser | undefined,
    rows: { id: bigint }[],
  ) {
    if (!viewer || !rows.length) return new Set<bigint>();
    const favorites = await this.prisma.favorite.findMany({
      where: { userId: viewer.id, listingId: { in: rows.map((r) => r.id) } },
      select: { listingId: true },
    });
    return new Set(favorites.map((f) => f.listingId));
  }
}

function isPerSqmSort(sort: ListingSort) {
  return sort === 'price_per_sqm_asc' || sort === 'price_per_sqm_desc';
}

/** Ids ordered by price per m²; missing values last, ties newest (highest id) first. */
export function sortByPricePerSqm(
  rows: (PricedListing & { id: bigint })[],
  direction: 'asc' | 'desc',
): bigint[] {
  const sign = direction === 'asc' ? 1 : -1;
  return rows
    .map((row) => ({ id: row.id, value: pricePerSqm(row) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) {
        if (a.value !== b.value) return a.value === null ? 1 : -1;
      } else if (a.value !== b.value) {
        return sign * (a.value - b.value);
      }
      return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
    })
    .map((row) => row.id);
}
