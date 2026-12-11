import { Injectable, Logger } from '@nestjs/common';
import { Prisma, ESubscriptionLessonSlotStatus } from '@mezon-tutors/db';
import {
  DEFAULT_TIMEZONE,
  ROUTES,
  subscriptionConcreteOccurrencesSorted,
} from '@mezon-tutors/shared';
import { PrismaService } from '../../prisma/prisma.service';
import {
  confirmationMessage,
  emailChrome,
  emailLocale,
  learningNeedsMessage,
  reminderMessage,
  type EmailLocale,
} from './lesson-email.messages';

type Db = Prisma.TransactionClient;
type EmailKind = 'trial' | 'subscription';
type EmailInsert = Prisma.EmailJobCreateManyInput;

const OFFSETS = [
  { key: '24h', ms: 24 * 60 * 60_000 },
  { key: '1h', ms: 60 * 60_000 },
  { key: '10m', ms: 10 * 60_000 },
] as const;

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char] ?? char
  );
}

function formatLessonTime(startAt: Date, timezone: string | null, locale: EmailLocale): string {
  try {
    return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      dateStyle: 'full',
      timeStyle: 'short',
      timeZone: timezone || DEFAULT_TIMEZONE,
    }).format(startAt);
  } catch {
    return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      dateStyle: 'full',
      timeStyle: 'short',
      timeZone: DEFAULT_TIMEZONE,
    }).format(startAt);
  }
}

function renderLessonEmailHtml(input: {
  locale: EmailLocale;
  eyebrow: string;
  headline: string;
  message: string;
  time?: string;
  actionLabel: string;
  url: string;
}): string {
  const eyebrow = escapeHtml(input.eyebrow);
  const headline = escapeHtml(input.headline);
  const message = escapeHtml(input.message);
  const actionLabel = escapeHtml(input.actionLabel);
  const url = escapeHtml(input.url);
  const time = input.time && escapeHtml(input.time);
  const chrome = emailChrome[input.locale];

  return `<!doctype html>
<html lang="${input.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f2fb;font-family:Arial,Helvetica,sans-serif;color:#2b2550">
  <div style="display:none;font-size:1px;line-height:1px;color:#f4f2fb;max-height:0;max-width:0;opacity:0;overflow:hidden">${message}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#f4f2fb"><tr><td align="center" style="padding:36px 16px">
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:600px;background:#ffffff;border:1px solid #e8e3f5;border-radius:20px;overflow:hidden">
      <tr><td style="height:7px;background:#6c5ce7;font-size:0;line-height:0">&nbsp;</td></tr>
      <tr><td style="padding:30px 36px 12px">
        <img src="cid:mezonly-logo" width="210" height="46" alt="Mezonly" style="display:block;width:210px;height:46px;border:0;outline:none;text-decoration:none">
      </td></tr>
      <tr><td style="padding:22px 36px 34px">
        <p style="margin:0 0 12px;color:#6c5ce7;font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase">${eyebrow}</p>
        <h1 style="margin:0 0 18px;color:#241d4b;font-size:28px;line-height:1.3;letter-spacing:-0.6px">${headline}</h1>
        <p style="margin:0 0 26px;color:#544d6c;font-size:16px;line-height:1.75">${message}</p>
        ${time ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 28px;background:#f7f5ff;border:1px solid #ebe6fb;border-radius:12px"><tr><td style="padding:18px 20px"><p style="margin:0 0 7px;color:#766b9b;font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase">${chrome.time}</p><p style="margin:0;color:#302665;font-size:16px;font-weight:700;line-height:1.5">${time}</p></td></tr></table>` : ''}
        <table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:#6c5ce7;border-radius:10px"><a href="${url}" style="display:inline-block;padding:15px 23px;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700">${actionLabel} &rarr;</a></td></tr></table>
        <p style="margin:24px 0 0;color:#8a849e;font-size:13px;line-height:1.6">${chrome.fallback}</p>
      </td></tr>
      <tr><td style="padding:20px 36px;background:#faf9fe;border-top:1px solid #eeeaf6;color:#9089a3;font-size:12px;line-height:1.6">Mezonly · ${chrome.tagline}<br>${chrome.automated}</td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

@Injectable()
export class LessonEmailService {
  private readonly logger = new Logger(LessonEmailService.name);
  constructor(private readonly prisma: PrismaService) {}

  private get enabled(): boolean {
    return process.env.LESSON_EMAIL_ENABLED === 'true';
  }

  private async create(
    tx: Db,
    input: {
      key: string;
      recipient: {
        id: string;
        email: string | null;
        timezone: string | null;
        locale?: string | null;
      };
      type: string;
      resourceType: EmailKind | 'learning-needs';
      resourceId: string;
      occurrenceKey?: string;
      scheduledAt: Date;
      subject: string;
      eyebrow?: string;
      headline?: string;
      message: string;
      url: string;
      actionLabel?: string;
      startAt?: Date;
      graceMs?: number;
    },
    batch?: EmailInsert[]
  ): Promise<void> {
    if (!input.recipient.email) {
      this.logger.warn(
        `Email address missing for recipient ${input.recipient.id}, ${input.type} ${input.resourceId}`
      );
      return;
    }
    const locale = emailLocale(input.recipient.locale);
    const chrome = emailChrome[locale];
    const time = input.startAt
      ? formatLessonTime(input.startAt, input.recipient.timezone, locale)
      : undefined;
    const headline = input.headline ?? input.subject;
    const actionLabel = input.actionLabel ?? chrome.action;
    const text = `${headline}\n\n${input.message}${time ? `\n${chrome.timeText}: ${time}` : ''}\n\n${actionLabel}: ${input.url}`;
    const html = renderLessonEmailHtml({
      locale,
      eyebrow: input.eyebrow ?? chrome.defaultEyebrow,
      headline,
      message: input.message,
      time,
      actionLabel,
      url: input.url,
    });
    const row: EmailInsert = {
      dedupeKey: input.key,
      type: input.type,
      recipientUserId: input.recipient.id,
      recipientEmail: input.recipient.email,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      occurrenceKey: input.occurrenceKey,
      scheduledAt: input.scheduledAt,
      payload: {
        subject: input.subject,
        text,
        html,
        startAt: input.startAt?.toISOString(),
        graceMs: input.graceMs,
      },
    };
    if (batch) batch.push(row);
    else await tx.emailJob.createMany({ data: [row], skipDuplicates: true });
  }

  async trialConfirmed(tx: Db, bookingId: string): Promise<void> {
    if (!this.enabled) return;
    const booking = await tx.trialLessonBooking.findUnique({
      where: { id: bookingId },
      include: { student: true, tutor: { include: { user: true } } },
    });
    if (!booking) return;
    const now = new Date();
    const batch: EmailInsert[] = [];
    const tutorName =
      `${booking.tutor.firstName ?? ''} ${booking.tutor.lastName ?? ''}`.trim() ||
      booking.tutor.user.username ||
      'gia sư';
    const recipients = [
      { user: booking.student, peer: tutorName, role: 'student' },
      {
        user: { ...booking.tutor.user, email: booking.tutor.user.email ?? booking.tutor.email },
        peer: booking.student.username || 'học sinh',
        role: 'tutor',
      },
    ];
    const frontend = process.env.FRONTEND_URL || 'http://localhost:3000';
    for (const item of recipients) {
      const content = confirmationMessage(
        'trial',
        item.role as 'student' | 'tutor',
        emailLocale(item.user.locale),
        item.peer,
        booking.tutor.subject
      );
      const url = `${frontend}${item.role === 'tutor' ? ROUTES.DASHBOARD.TRIAL_BOOKING_DETAIL(booking.id) : ROUTES.DASHBOARD.MY_LESSONS}`;
      await this.create(
        tx,
        {
          key: `trial-${booking.id}-confirmed-${item.user.id}`,
          recipient: item.user,
          type: 'confirmed',
          resourceType: 'trial',
          resourceId: booking.id,
          scheduledAt: now,
          startAt: booking.startAt,
          url,
          ...content,
        },
        batch
      );
    }
    if (batch.length) await tx.emailJob.createMany({ data: batch, skipDuplicates: true });
    await this.trialReminders(tx, bookingId);
  }

  async trialReminders(tx: Db, bookingId: string, scheduleRevision?: string): Promise<void> {
    if (!this.enabled) return;
    const booking = await tx.trialLessonBooking.findUnique({
      where: { id: bookingId },
      include: { student: true, tutor: { include: { user: true } } },
    });
    if (!booking) return;
    const now = new Date();
    const batch: EmailInsert[] = [];
    const frontend = process.env.FRONTEND_URL || 'http://localhost:3000';
    for (const user of [
      booking.student,
      { ...booking.tutor.user, email: booking.tutor.user.email ?? booking.tutor.email },
    ]) {
      const url = `${frontend}${user.id === booking.tutor.userId ? ROUTES.DASHBOARD.TRIAL_BOOKING_DETAIL(booking.id) : ROUTES.DASHBOARD.MY_LESSONS}`;
      await this.reminders(
        tx,
        'trial',
        booking.id,
        `${booking.id}-${booking.startAt.toISOString()}`,
        booking.startAt,
        user,
        url,
        now,
        batch,
        scheduleRevision
      );
    }
    if (batch.length) await tx.emailJob.createMany({ data: batch, skipDuplicates: true });
  }

  async subscriptionConfirmed(tx: Db, enrollmentId: string): Promise<void> {
    if (!this.enabled) return;
    const enrollment = await tx.subscriptionEnrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        student: true,
        tutor: { include: { user: true } },
        group: { include: { members: { include: { user: true } } } },
      },
    });
    if (!enrollment) return;
    const now = new Date();
    const batch: EmailInsert[] = [];
    const tutorName =
      `${enrollment.tutor.firstName ?? ''} ${enrollment.tutor.lastName ?? ''}`.trim() ||
      enrollment.tutor.user.username ||
      'gia sư';
    const frontend = process.env.FRONTEND_URL || 'http://localhost:3000';
    for (const item of [
      { user: enrollment.student, peer: tutorName, role: 'student' },
      {
        user: {
          ...enrollment.tutor.user,
          email: enrollment.tutor.user.email ?? enrollment.tutor.email,
        },
        peer: enrollment.student.username || 'học sinh',
        role: 'tutor',
      },
    ]) {
      const content = confirmationMessage(
        'subscription',
        item.role as 'student' | 'tutor',
        emailLocale(item.user.locale),
        item.peer,
        enrollment.tutor.subject
      );
      const url = `${frontend}${item.user.id === enrollment.tutor.userId ? ROUTES.DASHBOARD.MY_SCHEDULE : ROUTES.DASHBOARD.MY_LESSONS}`;
      await this.create(
        tx,
        {
          key: `subscription-${enrollment.id}-confirmed-${item.user.id}`,
          recipient: item.user,
          type: 'confirmed',
          resourceType: 'subscription',
          resourceId: enrollment.id,
          scheduledAt: now,
          url,
          ...content,
        },
        batch
      );
    }
    if (batch.length) await tx.emailJob.createMany({ data: batch, skipDuplicates: true });
    await this.subscriptionReminders(tx, enrollmentId);
  }

  async subscriptionReminders(
    tx: Db,
    enrollmentId: string,
    options: { slotIndex?: number; recipientUserId?: string } = {}
  ): Promise<void> {
    if (!this.enabled) return;
    const enrollment = await tx.subscriptionEnrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        student: true,
        tutor: { include: { user: true } },
        group: { include: { members: { include: { user: true } } } },
      },
    });
    if (!enrollment) return;
    const now = new Date();
    const batch: EmailInsert[] = [];
    const frontend = process.env.FRONTEND_URL || 'http://localhost:3000';
    const slots = enrollment.weeklySlots as unknown as Array<{
      dayOfWeek: number;
      startTime: string;
      durationMinutes: number;
      date?: string;
      status?: ESubscriptionLessonSlotStatus;
      emailScheduleRevision?: string;
    }>;
    const students = [
      enrollment.student,
      ...(enrollment.group?.members.map((member) => member.user) ?? []),
    ];
    const tutorUser = {
      ...enrollment.tutor.user,
      email: enrollment.tutor.user.email ?? enrollment.tutor.email,
    };
    const recipients = [
      ...new Map([...students, tutorUser].map((user) => [user.id, user])).values(),
    ].filter((user) => !options.recipientUserId || user.id === options.recipientUserId);
    for (const occurrence of subscriptionConcreteOccurrencesSorted(slots, DEFAULT_TIMEZONE)) {
      if (options.slotIndex !== undefined && occurrence.slotIndex !== options.slotIndex) continue;
      const status = slots[occurrence.slotIndex]?.status;
      if (status && status !== ESubscriptionLessonSlotStatus.SCHEDULED) continue;
      const key = `${occurrence.slotIndex}-${occurrence.startAt.toISOString()}`;
      for (const user of recipients) {
        const url = `${frontend}${user.id === enrollment.tutor.userId ? ROUTES.DASHBOARD.MY_SCHEDULE : ROUTES.DASHBOARD.MY_LESSONS}`;
        await this.reminders(
          tx,
          'subscription',
          enrollment.id,
          key,
          occurrence.startAt,
          user,
          url,
          now,
          batch,
          slots[occurrence.slotIndex]?.emailScheduleRevision
        );
      }
    }
    if (batch.length) await tx.emailJob.createMany({ data: batch, skipDuplicates: true });
  }

  private async reminders(
    tx: Db,
    kind: EmailKind,
    resourceId: string,
    occurrenceKey: string,
    startAt: Date,
    user: { id: string; email: string | null; timezone: string | null; locale?: string | null },
    url: string,
    now: Date,
    batch: EmailInsert[],
    scheduleRevision?: string
  ): Promise<void> {
    for (const offset of OFFSETS) {
      const scheduledAt = new Date(startAt.getTime() - offset.ms);
      if (scheduledAt <= now) continue;
      await this.create(
        tx,
        {
          key: `${kind}-${resourceId}-${occurrenceKey}-reminder-${offset.key}-${user.id}${scheduleRevision ? `-${scheduleRevision}` : ''}`,
          recipient: user,
          type: `reminder-${offset.key}`,
          resourceType: kind,
          resourceId,
          occurrenceKey,
          scheduledAt,
          startAt,
          url,
          graceMs:
            offset.key === '24h' ? 30 * 60_000 : offset.key === '1h' ? 10 * 60_000 : 3 * 60_000,
          ...reminderMessage(offset.key, emailLocale(user.locale)),
        },
        batch
      );
    }
  }

  async learningNeedsShared(tx: Db, id: string): Promise<void> {
    if (!this.enabled) return;
    const record = await tx.learningNeeds.findUnique({
      where: { id },
      include: { student: true, tutor: { include: { user: true } } },
    });
    if (!record?.sharedAt) return;
    const answers = record.sharedAnswers as Record<string, unknown> | null;
    const recipient = {
      ...record.tutor.user,
      email: record.tutor.user.email ?? record.tutor.email,
    };
    const content = learningNeedsMessage(
      emailLocale(recipient.locale),
      record.student.username ||
        (emailLocale(recipient.locale) === 'vi' ? 'Học sinh' : 'A student'),
      answers
    );
    await this.create(tx, {
      key: `learning-needs-${id}-shared-${record.sharedRevision}-${record.tutor.userId}`,
      recipient,
      type: 'learning-needs-shared',
      resourceType: 'learning-needs',
      resourceId: id,
      scheduledAt: new Date(),
      url: `${process.env.FRONTEND_URL || 'http://localhost:3000'}${ROUTES.DASHBOARD.TRIAL_BOOKING_DETAIL(record.trialLessonBookingId)}`,
      ...content,
    });
  }
}
