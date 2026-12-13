/**
 * Seed the catalog with the shared synthetic dataset (@streampilot/seed-data):
 * ~200 movies and series plus episodes, the home-page collections, and 30 days of synthetic
 * playback analytics.
 * Idempotent: rows are upserted by their stable ids, so re-running is safe.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { buildCatalog, buildPlaybackAnalytics, type SeedTitle } from '@streampilot/seed-data';
import { PrismaClient, type Prisma } from '../src/generated/prisma/client';
import { connectionSettings } from '../src/prisma.service';

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set');
  const { connectionString, schema } = connectionSettings(databaseUrl);
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }, { schema }) });

  try {
    const { titles, collections } = buildCatalog();
    // Parents before episodes, for the foreign key.
    const ordered = [
      ...titles.filter((title) => title.type !== 'EPISODE'),
      ...titles.filter((title) => title.type === 'EPISODE'),
    ];

    const toData = (title: SeedTitle): Prisma.TitleUncheckedCreateInput => ({
      ...title,
      cast: title.cast,
    });

    // Small batches in transactions: fast enough, and never one huge transaction.
    for (let start = 0; start < ordered.length; start += 50) {
      const batch = ordered.slice(start, start + 50);
      await prisma.$transaction(
        batch.map((title) =>
          prisma.title.upsert({
            where: { id: title.id },
            create: toData(title),
            update: toData(title),
          }),
        ),
      );
    }

    await prisma.$transaction(
      collections.map((collection) =>
        prisma.collection.upsert({
          where: { id: collection.id },
          create: collection,
          update: collection,
        }),
      ),
    );

    // Synthetic playback analytics for the last 30 days, so analytics have history before
    // any real telemetry arrives.
    const analytics = buildPlaybackAnalytics(titles, { endDate: new Date(), days: 30 });
    // Fill only the days that have no stats yet: from Phase 4 the telemetry consumer adds
    // live events to these rows, and re-running the seed must not erase them.
    await prisma.$transaction([
      prisma.playbackDailyStats.createMany({
        data: analytics.daily.map((row) => ({ ...row, bitrateSamples: row.starts })),
        skipDuplicates: true,
      }),
      prisma.playbackErrorDailyStats.createMany({ data: analytics.errors, skipDuplicates: true }),
    ]);

    const counts = await prisma.title.groupBy({ by: ['type'], _count: true });
    console.log(
      `Seeded ${titles.length} titles (${counts.map((row) => `${row.type}: ${row._count}`).join(', ')}), ${collections.length} collections and ${analytics.daily.length} daily playback rows`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
