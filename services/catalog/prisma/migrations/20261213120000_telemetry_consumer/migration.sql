-- Phase 4: live playback telemetry (Kafka consumer). Existing rows count their starts as bitrate samples.
-- AlterTable
ALTER TABLE "PlaybackDailyStats" ADD COLUMN     "bitrateSamples" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ProcessedPlaybackEvent" (
    "eventId" UUID NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProcessedPlaybackEvent_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "PlaybackAlert" (
    "titleId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "errorRate" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlaybackAlert_pkey" PRIMARY KEY ("titleId","date")
);

-- CreateIndex
CREATE INDEX "ProcessedPlaybackEvent_processedAt_idx" ON "ProcessedPlaybackEvent"("processedAt");


UPDATE "PlaybackDailyStats" SET "bitrateSamples" = "starts";
