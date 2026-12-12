/**
 * Seed the catalog with the shared synthetic dataset (@streampilot/seed-data):
 * ~200 movies and series plus episodes, and the home-page collections.
 * Idempotent: rows are upserted by their stable ids, so re-running is safe.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { buildCatalog, type SeedTitle } from '@streampilot/seed-data';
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

    const counts = await prisma.title.groupBy({ by: ['type'], _count: true });
    console.log(
      `Seeded ${titles.length} titles (${counts.map((row) => `${row.type}: ${row._count}`).join(', ')}) and ${collections.length} collections`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
