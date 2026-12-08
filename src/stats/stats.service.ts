import { Injectable } from '@nestjs/common';
import { ListingType, Prisma, PropertyType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** Results are cached in memory; listings change slowly compared to how often stats are read. */
export const STATS_CACHE_TTL_MS = 5 * 60 * 1000;

export interface DistrictStats {
  districtId: number;
  districtName: string;
  activeListings: number;
  /** Whole MNT per m². Null when the district has no matching listings. */
  avgPricePerSqm: number | null;
  minPricePerSqm: number | null;
  maxPricePerSqm: number | null;
}

interface DistrictStatsRow {
  districtId: number;
  districtName: string;
  activeListings: number;
  avgPricePerSqm: bigint | null;
  minPricePerSqm: bigint | null;
  maxPricePerSqm: bigint | null;
}

/** Use case: Дүүргийн үнийн статистик (ACTIVE зарлалын м² үнэ). */
@Injectable()
export class StatsService {
  private readonly cache = new Map<
    string,
    { expiresAt: number; value: DistrictStats[] }
  >();

  constructor(private readonly prisma: PrismaService) {}

  /** Every district, including the ones without listings (count 0, prices null). */
  async districtStats(
    listingType: ListingType,
    propertyType?: PropertyType,
  ): Promise<DistrictStats[]> {
    const key = `${listingType}:${propertyType ?? ''}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const value = (
      await this.queryDistrictStats(listingType, propertyType)
    ).map(toDistrictStats);
    this.cache.set(key, { expiresAt: Date.now() + STATS_CACHE_TTL_MS, value });
    return value;
  }

  /** Average price per m² of ACTIVE listings of the same type in one district. */
  async districtAvgPricePerSqm(
    districtId: number,
    listingType: ListingType,
    propertyType?: PropertyType,
  ): Promise<number | null> {
    const stats = await this.districtStats(listingType, propertyType);
    return (
      stats.find((s) => s.districtId === districtId)?.avgPricePerSqm ?? null
    );
  }

  private queryDistrictStats(
    listingType: ListingType,
    propertyType?: PropertyType,
  ) {
    const propertyFilter = propertyType
      ? Prisma.sql`AND l.property_type = ${propertyType}::property_type`
      : Prisma.empty;
    // Same formula as pricePerSqm() in listing-pricing.ts, per listing, then aggregated.
    const pricePerSqm = Prisma.sql`(COALESCE(l.monthly_rent, l.sale_price) / l.area_m2)`;

    return this.prisma.$queryRaw<DistrictStatsRow[]>`
      SELECT d.id AS "districtId",
             d.name AS "districtName",
             COUNT(l.id)::int AS "activeListings",
             ROUND(AVG(${pricePerSqm}))::bigint AS "avgPricePerSqm",
             ROUND(MIN(${pricePerSqm}))::bigint AS "minPricePerSqm",
             ROUND(MAX(${pricePerSqm}))::bigint AS "maxPricePerSqm"
      FROM districts d
      LEFT JOIN listings l
        ON l.district_id = d.id
       AND l.status = 'ACTIVE'
       AND l.listing_type = ${listingType}::listing_type
       ${propertyFilter}
      GROUP BY d.id, d.name
      ORDER BY d.id`;
  }
}

function toDistrictStats(row: DistrictStatsRow): DistrictStats {
  return {
    districtId: row.districtId,
    districtName: row.districtName,
    activeListings: Number(row.activeListings),
    avgPricePerSqm: toNumber(row.avgPricePerSqm),
    minPricePerSqm: toNumber(row.minPricePerSqm),
    maxPricePerSqm: toNumber(row.maxPricePerSqm),
  };
}

function toNumber(value: bigint | null) {
  return value === null ? null : Number(value);
}
