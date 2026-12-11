import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  EmailJobStatus,
  ESubscriptionEnrollmentStatus,
  ESubscriptionLessonSlotStatus,
  ETrialLessonStatus,
} from '@mezon-tutors/db';
import { DEFAULT_TIMEZONE, subscriptionConcreteOccurrencesSorted } from '@mezon-tutors/shared';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService, LessonEmailProviderError } from '../../shared/services/email.service';

export const LESSON_EMAIL_QUEUE = 'lesson-email';

type Payload = { subject: string; html: string; text: string; startAt?: string; graceMs?: number };

@Injectable()
export class LessonEmailPublisher {
  private readonly logger = new Logger(LessonEmailPublisher.name);
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @InjectQueue(LESSON_EMAIL_QUEUE) private readonly queue?: Queue
  ) {}

  @Cron(CronExpression.EVERY_10_SECONDS)
  async publishPending(): Promise<void> {
    if (!this.queue || process.env.LESSON_EMAIL_ENABLED !== 'true') return;
    const rows = await this.prisma.emailJob.findMany({
      where: { status: EmailJobStatus.PENDING },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    for (const row of rows) {
      try {
        await this.queue.add(
          row.type,
          { emailJobId: row.id },
          {
            jobId: row.id,
            delay: Math.max(0, row.scheduledAt.getTime() - Date.now()),
            attempts: 5,
            backoff: { type: 'exponential', delay: 60_000 },
            removeOnComplete: { age: 7 * 24 * 3600 },
            removeOnFail: { age: 30 * 24 * 3600 },
          }
        );
        const updated = await this.prisma.emailJob.updateMany({
          where: { id: row.id, status: EmailJobStatus.PENDING },
          data: { status: EmailJobStatus.QUEUED, queuedAt: new Date() },
        });
        if (updated.count === 0) {
          const current = await this.prisma.emailJob.findUnique({ where: { id: row.id } });
          if (current?.status === EmailJobStatus.CANCELLED) {
            const queued = await this.queue.getJob(row.id);
            if (queued) await queued.remove().catch(() => undefined);
          }
        }
      } catch (error) {
        this.logger.warn(
          `Could not publish email job ${row.id}: ${error instanceof Error ? error.message : error}`
        );
        break;
      }
    }
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async reconcile(): Promise<void> {
    if (!this.queue || process.env.LESSON_EMAIL_ENABLED !== 'true') return;
    const cancelled = await this.prisma.emailJob.findMany({
      where: { status: EmailJobStatus.CANCELLED, queuedAt: { not: null } },
      take: 100,
    });
    for (const row of cancelled) {
      try {
        const job = await this.queue.getJob(row.id);
        if (job && (await job.getState()) !== 'active') await job.remove();
        await this.prisma.emailJob.updateMany({
          where: { id: row.id, status: EmailJobStatus.CANCELLED },
          data: { queuedAt: null },
        });
      } catch (error) {
        this.logger.warn(`Could not remove cancelled email job ${row.id}: ${error}`);
      }
    }
    const rows = await this.prisma.emailJob.findMany({
      where: {
        status: EmailJobStatus.QUEUED,
        queuedAt: { lt: new Date(Date.now() - 10 * 60_000) },
      },
      take: 100,
    });
    for (const row of rows) {
      const job = await this.queue.getJob(row.id);
      if (job) {
        const state = await job.getState();
        if (state === 'failed') {
          await this.prisma.emailJob.updateMany({
            where: { id: row.id, status: EmailJobStatus.QUEUED },
            data: {
              status: EmailJobStatus.FAILED,
              queuedAt: null,
              lastError: job.failedReason || 'BullMQ exhausted all attempts before delivery',
            },
          });
          continue;
        }
        if (state !== 'completed') continue;
        try {
          await job.remove();
        } catch (error) {
          this.logger.warn(`Could not remove completed email job ${row.id}: ${error}`);
          continue;
        }
      }
      await this.prisma.emailJob.updateMany({
        where: { id: row.id, status: EmailJobStatus.QUEUED },
        data: { status: EmailJobStatus.PENDING, queuedAt: null },
      });
    }
    const stale = await this.prisma.emailJob.findMany({
      where: {
        status: EmailJobStatus.PROCESSING,
        processingAt: { lt: new Date(Date.now() - 15 * 60_000) },
      },
      take: 100,
    });
    for (const row of stale) {
      const job = await this.queue.getJob(row.id);
      if (job && (await job.getState()) === 'active') continue;
      // Provider idempotency is limited to 24h. Older ambiguous sends need review.
      const safeToRetry =
        !!row.processingAt && row.processingAt.getTime() > Date.now() - 23 * 3600_000;
      await this.prisma.emailJob.updateMany({
        where: { id: row.id, status: EmailJobStatus.PROCESSING, processingAt: row.processingAt },
        data: {
          status: safeToRetry ? EmailJobStatus.PENDING : EmailJobStatus.FAILED,
          processingAt: null,
          lastError: 'Worker stopped before delivery was recorded',
        },
      });
      if (job && safeToRetry) {
        try {
          await job.remove();
        } catch {
          /* A concurrent worker may have claimed it. */
        }
      }
    }
    const counts = await this.prisma.emailJob.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    const overdue = await this.prisma.emailJob.count({
      where: {
        status: { in: [EmailJobStatus.PENDING, EmailJobStatus.QUEUED] },
        scheduledAt: { lt: new Date() },
      },
    });
    this.logger.log(
      `Email outbox status=${JSON.stringify(Object.fromEntries(counts.map((item) => [item.status, item._count._all])))} overdue=${overdue}`
    );
  }
}

@Processor(LESSON_EMAIL_QUEUE, { concurrency: 5 })
export class LessonEmailProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService
  ) {
    super();
  }

  async process(job: Job<{ emailJobId: string }>): Promise<void> {
    const row = await this.prisma.emailJob.findUnique({ where: { id: job.data.emailJobId } });
    if (
      !row ||
      row.status === EmailJobStatus.SENT ||
      row.status === EmailJobStatus.CANCELLED ||
      row.status === EmailJobStatus.SKIPPED
    )
      return;
    const payload = row.payload as Payload;
    if (row.type.startsWith('reminder-')) {
      if (Date.now() > row.scheduledAt.getTime() + (payload.graceMs ?? 0)) {
        await this.prisma.emailJob.updateMany({
          where: { id: row.id, status: { not: EmailJobStatus.SENT } },
          data: { status: EmailJobStatus.SKIPPED },
        });
        return;
      }
      if (
        !(await this.reminderStillValid(
          row.resourceType,
          row.resourceId,
          row.occurrenceKey,
          payload.startAt,
          row.recipientUserId
        ))
      ) {
        await this.prisma.emailJob.updateMany({
          where: { id: row.id, status: { not: EmailJobStatus.SENT } },
          data: { status: EmailJobStatus.CANCELLED },
        });
        return;
      }
    }
    if (row.type === 'confirmed') {
      const valid =
        row.resourceType === 'trial'
          ? (
              await this.prisma.trialLessonBooking.findUnique({
                where: { id: row.resourceId },
                select: { status: true },
              })
            )?.status === ETrialLessonStatus.CONFIRMED
          : (
              await this.prisma.subscriptionEnrollment.findUnique({
                where: { id: row.resourceId },
                select: { status: true },
              })
            )?.status === ESubscriptionEnrollmentStatus.ACTIVE;
      if (!valid) {
        await this.prisma.emailJob.updateMany({
          where: { id: row.id, status: { not: EmailJobStatus.SENT } },
          data: { status: EmailJobStatus.CANCELLED },
        });
        return;
      }
    }
    const claim = await this.prisma.emailJob.updateMany({
      where: { id: row.id, status: { in: [EmailJobStatus.QUEUED, EmailJobStatus.PENDING] } },
      data: {
        status: EmailJobStatus.PROCESSING,
        processingAt: new Date(),
        attempts: { increment: 1 },
      },
    });
    if (claim.count === 0) return;
    try {
      // Cancellation may commit while the worker is validating the old schedule.
      const current = await this.prisma.emailJob.findUnique({ where: { id: row.id } });
      if (current?.status !== EmailJobStatus.PROCESSING) return;
      if (row.type.startsWith('reminder-')) {
        if (
          Date.now() > row.scheduledAt.getTime() + (payload.graceMs ?? 0) ||
          !(await this.reminderStillValid(
            row.resourceType,
            row.resourceId,
            row.occurrenceKey,
            payload.startAt,
            row.recipientUserId
          ))
        ) {
          await this.prisma.emailJob.updateMany({
            where: { id: row.id, status: EmailJobStatus.PROCESSING },
            data: { status: EmailJobStatus.SKIPPED, processingAt: null },
          });
          return;
        }
      }
      const providerMessageId = await this.email.sendLessonEmail({
        to: row.recipientEmail,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
        idempotencyKey: row.id,
      });
      await this.prisma.emailJob.updateMany({
        where: { id: row.id, status: EmailJobStatus.PROCESSING },
        data: {
          status: EmailJobStatus.SENT,
          providerMessageId,
          sentAt: new Date(),
          processingAt: null,
        },
      });
    } catch (error) {
      const permanent =
        error instanceof LessonEmailProviderError &&
        error.statusCode !== undefined &&
        error.statusCode >= 400 &&
        error.statusCode < 500 &&
        error.statusCode !== 408 &&
        error.statusCode !== 409 &&
        error.statusCode !== 429;
      await this.prisma.emailJob.updateMany({
        where: { id: row.id, status: EmailJobStatus.PROCESSING },
        data: {
          status:
            permanent || job.attemptsMade + 1 >= (job.opts.attempts ?? 1)
              ? EmailJobStatus.FAILED
              : EmailJobStatus.QUEUED,
          lastError: error instanceof Error ? error.message : String(error),
          processingAt: null,
        },
      });
      if (permanent)
        throw new UnrecoverableError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async reminderStillValid(
    resourceType: string,
    resourceId: string,
    occurrenceKey?: string | null,
    startAt?: string,
    recipientUserId?: string | null
  ): Promise<boolean> {
    if (!startAt || !recipientUserId) return false;
    if (resourceType === 'trial') {
      const booking = await this.prisma.trialLessonBooking.findUnique({
        where: { id: resourceId },
        include: { tutor: true },
      });
      return (
        !!booking &&
        booking.status === ETrialLessonStatus.CONFIRMED &&
        booking.startAt.toISOString() === startAt &&
        [booking.studentId, booking.tutor.userId].includes(recipientUserId)
      );
    }
    if (resourceType !== 'subscription') return false;
    const enrollment = await this.prisma.subscriptionEnrollment.findUnique({
      where: { id: resourceId },
      include: { tutor: true, group: { include: { members: true } } },
    });
    if (!enrollment || enrollment.status !== ESubscriptionEnrollmentStatus.ACTIVE) return false;
    const slots = enrollment.weeklySlots as Array<{
      dayOfWeek: number;
      startTime: string;
      durationMinutes: number;
      date?: string;
      status?: ESubscriptionLessonSlotStatus;
    }>;
    const valid = subscriptionConcreteOccurrencesSorted(slots, DEFAULT_TIMEZONE).some(
      (item) =>
        `${item.slotIndex}-${item.startAt.toISOString()}` === occurrenceKey &&
        item.startAt.toISOString() === startAt &&
        (!slots[item.slotIndex]?.status ||
          slots[item.slotIndex]?.status === ESubscriptionLessonSlotStatus.SCHEDULED)
    );
    if (!valid) return false;
    const slotIndex = Number.parseInt(occurrenceKey?.split('-')[0] ?? '', 10);
    if (!Number.isInteger(slotIndex)) return false;
    const cancellation = await this.prisma.cancelRescheduleReason.findFirst({
      where: {
        subscriptionEnrollmentId: resourceId,
        subscriptionSlotIndex: slotIndex,
        originalStartAt: new Date(startAt),
        action: 'CANCEL',
      },
      select: { id: true },
    });
    if (cancellation) return false;
    const recipients = [
      enrollment.studentId,
      ...(enrollment.group?.members.map((member) => member.userId) ?? []),
    ];
    return [...recipients, enrollment.tutor.userId].includes(recipientUserId);
  }
}
