-- CreateTable
CREATE TABLE "PlaybackErrorDailyStats" (
    "titleId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "errorCode" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "PlaybackErrorDailyStats_pkey" PRIMARY KEY ("titleId","date","errorCode")
);

-- CreateIndex
CREATE INDEX "PlaybackErrorDailyStats_date_errorCode_idx" ON "PlaybackErrorDailyStats"("date", "errorCode");

-- CreateIndex
CREATE INDEX "PlaybackDailyStats_date_idx" ON "PlaybackDailyStats"("date");
