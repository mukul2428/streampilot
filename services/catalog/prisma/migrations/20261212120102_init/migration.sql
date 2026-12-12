-- Trigram matching for fuzzy keyword search. Trusted extension: the database owner may create it.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateEnum
CREATE TYPE "TitleType" AS ENUM ('MOVIE', 'SERIES', 'EPISODE');

-- CreateEnum
CREATE TYPE "MaturityRating" AS ENUM ('U', 'UA7', 'UA13', 'UA16', 'A');

-- CreateEnum
CREATE TYPE "TitleStatus" AS ENUM ('DRAFT', 'ENRICHING', 'IN_REVIEW', 'PUBLISHED', 'REJECTED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "DeviceType" AS ENUM ('WEB', 'MOBILE', 'SMART_TV', 'STB');

-- CreateTable
CREATE TABLE "Title" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "type" "TitleType" NOT NULL,
    "parentId" UUID,
    "seasonNumber" INTEGER,
    "episodeNumber" INTEGER,
    "name" TEXT NOT NULL,
    "synopsis" TEXT NOT NULL,
    "shortSynopsis" TEXT NOT NULL,
    "releaseYear" INTEGER,
    "durationSec" INTEGER,
    "maturityRating" "MaturityRating" NOT NULL,
    "languages" TEXT[],
    "genres" TEXT[],
    "moods" TEXT[],
    "tags" TEXT[],
    "cast" JSONB NOT NULL DEFAULT '[]',
    "posterUrl" TEXT,
    "backdropUrl" TEXT,
    "mediaKey" TEXT,
    "status" "TitleStatus" NOT NULL DEFAULT 'DRAFT',
    "aiGenerated" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "Title_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Collection" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL,
    "titleIds" UUID[],
    "deviceTargets" "DeviceType"[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Collection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlaybackDailyStats" (
    "titleId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "starts" INTEGER NOT NULL DEFAULT 0,
    "completes" INTEGER NOT NULL DEFAULT 0,
    "errors" INTEGER NOT NULL DEFAULT 0,
    "avgBitrateKbps" INTEGER NOT NULL DEFAULT 0,
    "avgStartupMs" INTEGER NOT NULL DEFAULT 0,
    "rebufferRatio" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "PlaybackDailyStats_pkey" PRIMARY KEY ("titleId","date")
);

-- CreateIndex
CREATE UNIQUE INDEX "Title_slug_key" ON "Title"("slug");

-- CreateIndex
CREATE INDEX "Title_status_type_publishedAt_idx" ON "Title"("status", "type", "publishedAt" DESC);

-- CreateIndex
CREATE INDEX "Title_genres_idx" ON "Title" USING GIN ("genres");

-- CreateIndex
CREATE INDEX "Title_name_trgm_idx" ON "Title" USING GIN ("name" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "Title_parentId_seasonNumber_episodeNumber_key" ON "Title"("parentId", "seasonNumber", "episodeNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Collection_slug_key" ON "Collection"("slug");

-- AddForeignKey
ALTER TABLE "Title" ADD CONSTRAINT "Title_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Title"("id") ON DELETE CASCADE ON UPDATE CASCADE;
