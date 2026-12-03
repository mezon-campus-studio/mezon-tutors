CREATE TYPE "EmailJobStatus" AS ENUM ('PENDING', 'QUEUED', 'PROCESSING', 'SENT', 'FAILED', 'CANCELLED', 'SKIPPED');

CREATE TABLE "email_jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "dedupe_key" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "recipient_user_id" UUID,
    "recipient_email" TEXT NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT NOT NULL,
    "occurrence_key" TEXT,
    "scheduled_at" TIMESTAMP(3) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "EmailJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "provider_message_id" TEXT,
    "queued_at" TIMESTAMP(3),
    "processing_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "email_jobs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "email_jobs_dedupe_key_key" ON "email_jobs"("dedupe_key");
CREATE INDEX "email_jobs_status_scheduled_at_idx" ON "email_jobs"("status", "scheduled_at");
CREATE INDEX "email_jobs_resource_type_resource_id_status_idx" ON "email_jobs"("resource_type", "resource_id", "status");
