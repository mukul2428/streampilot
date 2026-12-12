import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { CATALOG_ENV, type CatalogEnv } from './env';
import { PrismaClient } from './generated/prisma/client';

/**
 * Split `?schema=` off the URL: Prisma's pg adapter takes the schema as an option,
 * and the pool sets search_path so hand-written SQL (keyword search) and the
 * pg_trgm functions resolve in the same schema.
 */
export function connectionSettings(databaseUrl: string): {
  connectionString: string;
  schema: string;
} {
  const url = new URL(databaseUrl);
  const schema = url.searchParams.get('schema') ?? 'public';
  url.searchParams.delete('schema');
  if (!/^[a-z_][a-z0-9_]*$/i.test(schema)) {
    throw new Error(`Invalid database schema name: ${schema}`);
  }
  return { connectionString: url.toString(), schema };
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  readonly schema: string;

  constructor(@Inject(CATALOG_ENV) env: CatalogEnv) {
    const { connectionString, schema } = connectionSettings(env.DATABASE_URL);
    super({
      adapter: new PrismaPg(
        {
          connectionString,
          max: env.DB_POOL_MAX,
          connectionTimeoutMillis: 5_000,
          // Kill runaway queries instead of letting them hold a connection.
          statement_timeout: 10_000,
          options: `-c search_path=${schema}`,
        },
        { schema },
      ),
    });
    this.schema = schema;
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
