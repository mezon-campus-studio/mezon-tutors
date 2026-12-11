import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ECurrency as PrismaCurrency,
  ELessonChangeAction,
  ELessonChangeInitiatorRole,
  ELessonChangeLessonType,
  ELessonSettlementJobStatus,
  EPaymentStatus,
  ESubscriptionEnrollmentStatus,
  ETrialLessonStatus,
  Prisma,
  VerificationStatus,
} from '@mezon-tutors/db';
import {
  ECurrency,
  EPaymentProvider,
  buildSubscriptionPaymentDescription,
  formatTutorDisplayName,
  inferPaymentProviderFromUrl,
  LESSON_AUTO_COMPLETE_GRACE_MINUTES,
  buildMonthlySubscriptionSlotJson,
  DEFAULT_TIMEZONE,
  expandCalendarSlotToSteps,
  getWeekMondayInTimezone,
  jsDayToDbDayOfWeek,
  ESubscriptionLessonSlotStatus,
  normalizeSubscriptionSlotStatus,
  subscriptionConcreteOccurrencesSorted,
  timeToMinutes,
  instantFitsUtcWeeklyAvailability,
  utcWeeklySlotsToCalendarInstances,
  type SubscriptionEligibilityDto,
  type SubscriptionEnrollmentDetailDto,
  type SubscriptionEnrollmentDto,
  type SubscriptionSlotCancelResult,
  type SubscriptionSlotRescheduleOptionsResponse,
  type SubscriptionSlotRescheduleResult,
  type SubscriptionWeeklySlotDto,
  type TutorSubscriptionPlanDto,
  type TutorLessonCancelResult,
  type TutorSubscriptionSlotRescheduleRequestResult,
  type TutorSubscriptionWeekOccurrenceDto,
  subscriptionSlotGrossAmount,
  subscriptionSlotsOccurrencesForWeek,
  TRIAL_LESSON_PAYMENT_HOLD_MS,
  isTrialLessonPaymentHoldActive,
  trialLessonPaymentHoldExpiresAt,
  calculateGroupSubscriptionPrice,
  ERROR_TUTOR_HIDDEN,
  ERROR_TUTOR_BUSY,
} from '@mezon-tutors/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { LessonSettlementService } from '../lesson-settlement/lesson-settlement.service';
import { GoogleCalendarSyncService } from '../google-calendar/google-calendar-sync.service';
import { LessonEmailService } from '../lesson-email/lesson-email.service';
import { NotificationService } from '../notification/notification.service';
import { PaymentCheckoutService } from '../payment/payment-checkout.service';
import { WalletCheckoutService } from '../wallet/wallet-checkout.service';
import { transactionEconomicsFromGrossTutorFee } from '../wallet/transaction-economics';
import { WalletService } from '../wallet/wallet.service';
import { TrialLessonBookingService } from '../trial-lesson-booking/trial-lesson-booking.service';
import { AppSettingsService } from '../app-settings/app-settings.service';
import type { CreateSubscriptionEnrollmentBodyDto } from './dto/create-subscription-enrollment.dto';
import type { CancelSubscriptionSlotBodyDto } from './dto/cancel-subscription-slot.dto';
import type { RescheduleSubscriptionSlotBodyDto } from './dto/reschedule-subscription-slot.dto';
import { randomUUID } from 'node:crypto';
import dayjs = require('dayjs');
import utc = require('dayjs/plugin/utc');
import timezone = require('dayjs/plugin/timezone');

dayjs.extend(utc);
dayjs.extend(timezone);

const PRESET_LESSONS_MIN = 1;
const PRESET_LESSONS_MAX = 7;
const SUBSCRIPTION_SLOT_DURATION_MINUTES = 60;
const SUBSCRIPTION_RESCHEDULE_GRID_INTERVAL_MINUTES = 60;

type SubscriptionEnrollmentSerializeRow = {
  id: string;
  tutorId: string;
  lessonsPerWeek: number;
  status: ESubscriptionEnrollmentStatus;
  weeklySlots: Prisma.JsonValue;
  currency: PrismaCurrency | null;
  createdAt: Date;
  grossAmount: bigint;
  platformFee: bigint;
  tutorAmount: bigint;
  deductAmount: bigint;
  paymentStatus: EPaymentStatus;
  paymentRef: string | null;
  paymentUrl: string | null;
  paidAt: Date | null;
  groupId: string | null;
  memberCount: number | null;
  groupDiscountRate: Prisma.Decimal | null;
};

function trialToPresetMonthlyPriceRow(
  trial: {
    baseCurrency: PrismaCurrency;
    usd: Prisma.Decimal;
    vnd: bigint;
    php: Prisma.Decimal;
  },
  lessonsPerWeek: number
): { baseCurrency: PrismaCurrency; usd: Prisma.Decimal; vnd: bigint; php: Prisma.Decimal } {
  const sessionsPerMonth = lessonsPerWeek * 4;
  return {
    baseCurrency: trial.baseCurrency,
    usd: new Prisma.Decimal((Number(trial.usd) * sessionsPerMonth).toFixed(6)),
    vnd: trial.vnd * BigInt(sessionsPerMonth),
    php: new Prisma.Decimal((Number(trial.php) * sessionsPerMonth).toFixed(6)),
  };
}

function toPresetPlanDto(
  tutorProfileId: string,
  lessonsPerWeek: number,
  price: {
    baseCurrency: PrismaCurrency;
    usd: Prisma.Decimal;
    vnd: bigint;
    php: Prisma.Decimal;
  }
): TutorSubscriptionPlanDto {
  return {
    id: String(lessonsPerWeek),
    tutorId: tutorProfileId,
    lessonsPerWeek,
    price: {
      baseCurrency: price.baseCurrency as ECurrency,
      usd: Number(price.usd),
      vnd: Number(price.vnd),
      php: Number(price.php),
    },
  };
}

@Injectable()
export class SubscriptionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentCheckoutService: PaymentCheckoutService,
    private readonly trialLessonBookingService: TrialLessonBookingService,
    private readonly appSettingsService: AppSettingsService,
    private readonly walletCheckoutService: WalletCheckoutService,
    private readonly walletService: WalletService,
    private readonly notificationService: NotificationService,
    private readonly lessonSettlementService: LessonSettlementService,
    private readonly googleCalendarSyncService: GoogleCalendarSyncService,
    private readonly lessonEmailService: LessonEmailService,
  ) {}

  private rangesOverlap(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
    return aStart < bEnd && aEnd > bStart;
  }

  private async loadStudentSubscriptionSlotContext(
    studentUserId: string,
    enrollmentId: string,
    slotIndex: number
  ) {
    const enrollment = await this.prisma.subscriptionEnrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        tutor: {
          select: {
            id: true,
            userId: true,
            isHidden: true,
            activeStatus: true,
            user: { select: { username: true, timezone: true } },
          },
        },
      },
    });

    if (!enrollment) {
      throw new NotFoundException('Enrollment not found');
    }
    if (enrollment.studentId !== studentUserId) {
      throw new ForbiddenException('Not allowed to modify this lesson');
    }
    if (enrollment.tutor.isHidden === true) {
      throw new BadRequestException(ERROR_TUTOR_HIDDEN);
    }
    if (enrollment.tutor.activeStatus === false) {
      throw new BadRequestException(ERROR_TUTOR_BUSY);
    }
    if (enrollment.status !== ESubscriptionEnrollmentStatus.ACTIVE) {
      throw new BadRequestException('Only active subscriptions can be modified');
    }
    if (enrollment.paymentStatus !== EPaymentStatus.SUCCEEDED) {
      throw new BadRequestException('Payment must be completed before modifying a lesson');
    }

    const slots = this.parseWeeklySlots(enrollment.weeklySlots);
    if (slotIndex < 0 || slotIndex >= slots.length) {
      throw new BadRequestException('Invalid lesson slot');
    }

    const slot = slots[slotIndex];
    const slotStatus = normalizeSubscriptionSlotStatus(slot?.status);
    if (slotStatus === ESubscriptionLessonSlotStatus.CANCELLED) {
      throw new BadRequestException('This lesson is already cancelled');
    }
    if (slotStatus === ESubscriptionLessonSlotStatus.REFUNDED) {
      throw new BadRequestException('This lesson has already been refunded');
    }
    if (slotStatus === ESubscriptionLessonSlotStatus.COMPLETED) {
      throw new BadRequestException('Completed lessons cannot be modified');
    }

    const occurrences = subscriptionConcreteOccurrencesSorted(slots, DEFAULT_TIMEZONE);
    const occurrence = occurrences.find((o) => o.slotIndex === slotIndex);
    if (!occurrence) {
      throw new BadRequestException('Lesson time could not be resolved');
    }

    const tutorTimezone = enrollment.tutor.user?.timezone ?? DEFAULT_TIMEZONE;
    return { enrollment, slots, slot, slotIndex, occurrence, tutorTimezone };
  }

  private async loadTutorSubscriptionSlotContext(
    tutorUserId: string,
    enrollmentId: string,
    slotIndex: number,
    occurrenceStartAtIso: string
  ) {
    const tutor = await this.prisma.tutorProfile.findUnique({
      where: { userId: tutorUserId },
      select: { id: true },
    });
    if (!tutor) {
      throw new NotFoundException('Tutor profile not found for current user');
    }

    const enrollment = await this.prisma.subscriptionEnrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        tutor: {
          select: {
            id: true,
            userId: true,
            user: { select: { timezone: true, username: true } },
          },
        },
      },
    });

    if (!enrollment) {
      throw new NotFoundException('Enrollment not found');
    }
    if (enrollment.tutorId !== tutor.id) {
      throw new ForbiddenException('Not allowed to reschedule this lesson');
    }
    if (enrollment.status !== ESubscriptionEnrollmentStatus.ACTIVE) {
      throw new BadRequestException('Only active subscriptions can be modified');
    }
    if (enrollment.paymentStatus !== EPaymentStatus.SUCCEEDED) {
      throw new BadRequestException('Payment must be completed before modifying a lesson');
    }

    const slots = this.parseWeeklySlots(enrollment.weeklySlots);
    if (slotIndex < 0 || slotIndex >= slots.length) {
      throw new BadRequestException('Invalid lesson slot');
    }

    const slot = slots[slotIndex];
    const slotStatus = normalizeSubscriptionSlotStatus(slot?.status);
    if (slotStatus === ESubscriptionLessonSlotStatus.CANCELLED) {
      throw new BadRequestException('This lesson is already cancelled');
    }
    if (slotStatus === ESubscriptionLessonSlotStatus.REFUNDED) {
      throw new BadRequestException('This lesson has already been refunded');
    }
    if (slotStatus === ESubscriptionLessonSlotStatus.COMPLETED) {
      throw new BadRequestException('Completed lessons cannot be modified');
    }

    const occurrenceStart = dayjs(occurrenceStartAtIso).utc();
    if (!occurrenceStart.isValid()) {
      throw new BadRequestException('Invalid lesson start time');
    }

    const weekStart = occurrenceStart.utc().startOf('day');
    const mondayOffset = weekStart.day() === 0 ? 6 : weekStart.day() - 1;
    const weekStartYmd = weekStart.subtract(mondayOffset, 'day').format('YYYY-MM-DD');
    const weekOccurrences = subscriptionSlotsOccurrencesForWeek(
      weekStartYmd,
      slots,
      DEFAULT_TIMEZONE,
      DEFAULT_TIMEZONE,
    );
    const occurrence = weekOccurrences.find((o) => {
      if (o.slotIndex !== slotIndex) {
        return false;
      }
      return dayjs(o.startAt).utc().isSame(occurrenceStart, 'minute');
    });
    if (!occurrence) {
      throw new BadRequestException('Lesson occurrence not found for this time');
    }

    return { enrollment, slot, occurrence, tutor };
  }

  async listPlansByTutorProfileId(tutorProfileId: string): Promise<TutorSubscriptionPlanDto[]> {
    const tutor = await this.prisma.tutorProfile.findFirst({
      where: { id: tutorProfileId, verificationStatus: VerificationStatus.APPROVED },
      include: { trialLessonPrice: true },
    });
    if (!tutor) {
      throw new NotFoundException('Tutor not found');
    }
    const trial = tutor.trialLessonPrice;
    if (!trial) {
      return [];
    }
    const out: TutorSubscriptionPlanDto[] = [];
    for (let n = PRESET_LESSONS_MIN; n <= PRESET_LESSONS_MAX; n += 1) {
      const row = trialToPresetMonthlyPriceRow(trial, n);
      out.push(toPresetPlanDto(tutorProfileId, n, row));
    }
    return out;
  }

  async getEligibility(
    studentUserId: string,
    tutorProfileId: string
  ): Promise<SubscriptionEligibilityDto> {
    const tutor = await this.prisma.tutorProfile.findFirst({
      where: { id: tutorProfileId, verificationStatus: VerificationStatus.APPROVED },
      select: { id: true },
    });
    if (!tutor) {
      return {
        eligible: false,
        reason: 'NOT_FOUND',
        trialStatus: null,
        trialPaymentStatus: null,
      };
    }

    const trial = await this.prisma.trialLessonBooking.findFirst({
      where: {
        studentId: studentUserId,
        tutorId: tutorProfileId,
        status: { not: ETrialLessonStatus.CANCELLED },
      },
      orderBy: { createdAt: 'desc' },
      select: { status: true, paymentStatus: true },
    });

    if (
      !trial ||
      trial.status !== ETrialLessonStatus.COMPLETED ||
      trial.paymentStatus !== EPaymentStatus.SUCCEEDED
    ) {
      return {
        eligible: false,
        reason: 'TRIAL_NOT_COMPLETED',
        trialStatus: trial?.status ?? null,
        trialPaymentStatus: trial?.paymentStatus ?? null,
      };
    }

    const trialPrice = await this.prisma.trialLessonPrice.findUnique({
      where: { tutorId: tutorProfileId },
      select: { id: true },
    });
    if (!trialPrice) {
      return {
        eligible: false,
        reason: 'NO_TRIAL_PRICE',
        trialStatus: trial.status,
        trialPaymentStatus: trial.paymentStatus,
      };
    }

    const dup = await this.prisma.subscriptionEnrollment.findFirst({
      where: {
        studentId: studentUserId,
        tutorId: tutorProfileId,
        status: {
          in: [ESubscriptionEnrollmentStatus.PENDING_PAYMENT, ESubscriptionEnrollmentStatus.ACTIVE],
        },
      },
      select: { id: true },
    });
    if (dup) {
      return {
        eligible: false,
        reason: 'ALREADY_ENROLLED',
        trialStatus: trial.status,
        trialPaymentStatus: trial.paymentStatus,
      };
    }

    return {
      eligible: true,
      reason: null,
      trialStatus: trial.status,
      trialPaymentStatus: trial.paymentStatus,
    };
  }

  private slotFitsAvailability(
    availability: { dayOfWeek: number; startTime: string; endTime: string; isActive: boolean }[],
    dayOfWeek: number,
    startTime: string,
    durationMinutes: number
  ): boolean {
    const startM = timeToMinutes(startTime);
    const endM = startM + durationMinutes;
    return availability.some((a) => {
      if (!a.isActive || a.dayOfWeek !== dayOfWeek) {
        return false;
      }
      const winStart = timeToMinutes(a.startTime);
      const winEnd = timeToMinutes(a.endTime);
      return startM >= winStart && endM <= winEnd;
    });
  }

  private parseWeeklySlots(value: Prisma.JsonValue): SubscriptionWeeklySlotDto[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value as unknown as SubscriptionWeeklySlotDto[];
  }

  private serializeEnrollmentRow(
    row: SubscriptionEnrollmentSerializeRow,
    weeklySlots: SubscriptionWeeklySlotDto[],
    paymentProvider: EPaymentProvider = inferPaymentProviderFromUrl(row.paymentUrl),
  ): SubscriptionEnrollmentDto {
    return {
      id: row.id,
      tutorId: row.tutorId,
      lessonsPerWeek: row.lessonsPerWeek,
      status: row.status,
      weeklySlots,
      currency: (row.currency as ECurrency | null) ?? null,
      createdAt: row.createdAt.toISOString(),
      grossAmount: Number(row.grossAmount),
      platformFee: Number(row.platformFee),
      tutorAmount: Number(row.tutorAmount),
      deductAmount: Number(row.deductAmount),
      paymentStatus: row.paymentStatus,
      paymentRef: row.paymentRef,
      paymentUrl: row.paymentUrl,
      paymentProvider,
      paidAt: row.paidAt?.toISOString() ?? null,
      groupId: row.groupId,
      memberCount: row.memberCount ?? undefined,
      groupDiscountRate: row.groupDiscountRate ? Number(row.groupDiscountRate) : undefined,
    };
  }

  async getEnrollmentDetail(
    studentUserId: string,
    enrollmentId: string
  ): Promise<SubscriptionEnrollmentDetailDto> {
    const row = await this.prisma.subscriptionEnrollment.findFirst({
      where: { id: enrollmentId, studentId: studentUserId },
      include: {
        tutor: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            user: { select: { avatar: true, timezone: true } },
          },
        },
      },
    });
    if (!row) {
      throw new NotFoundException('Enrollment not found');
    }
    const weeklySlots = this.parseWeeklySlots(row.weeklySlots);
    const displayName =
      `${row.tutor.firstName} ${row.tutor.lastName}`.trim() || row.tutor.firstName;
    const base = this.serializeEnrollmentRow(
      row as unknown as SubscriptionEnrollmentSerializeRow,
      weeklySlots
    );
    return {
      ...base,
      lessonsPerWeek: row.lessonsPerWeek,
      tutor: {
        id: row.tutor.id,
        displayName,
        avatarUrl: row.tutor.user?.avatar?.trim() ? row.tutor.user.avatar : null,
        timezone: row.tutor.user?.timezone?.trim() || DEFAULT_TIMEZONE,
      },
    };
  }

  async createEnrollment(
    studentUserId: string,
    dto: CreateSubscriptionEnrollmentBodyDto,
    clientIp: string
  ): Promise<SubscriptionEnrollmentDto> {
    const eligibility = await this.getEligibility(studentUserId, dto.tutorId);
    if (!eligibility.eligible) {
      throw new BadRequestException(eligibility.reason ?? 'Not eligible');
    }

    const tutorProfile = await this.prisma.tutorProfile.findUnique({
      where: { id: dto.tutorId },
      select: {
        userId: true,
        firstName: true,
        lastName: true,
        isHidden: true,
        activeStatus: true,
        user: { select: { username: true } },
      },
    });
    if (!tutorProfile) {
      throw new NotFoundException('Tutor not found');
    }

    if (tutorProfile.isHidden === true) {
      throw new BadRequestException(ERROR_TUTOR_HIDDEN);
    }

    if (tutorProfile.activeStatus === false) {
      throw new BadRequestException(ERROR_TUTOR_BUSY);
    }

    if (
      dto.lessonsPerWeek < PRESET_LESSONS_MIN ||
      dto.lessonsPerWeek > PRESET_LESSONS_MAX ||
      !Number.isInteger(dto.lessonsPerWeek)
    ) {
      throw new BadRequestException('Invalid lessons per week');
    }

    const trial = await this.prisma.trialLessonPrice.findUnique({
      where: { tutorId: dto.tutorId },
    });
    if (!trial) {
      throw new NotFoundException('Tutor trial pricing not found');
    }

    const planPrice = trialToPresetMonthlyPriceRow(trial, dto.lessonsPerWeek);

    if (dto.slots.length !== dto.lessonsPerWeek) {
      throw new BadRequestException('Slot count must match lessons per week');
    }

    const availability = await this.prisma.tutorAvailability.findMany({
      where: { tutorId: dto.tutorId, isActive: true },
    });

    const normalized: SubscriptionWeeklySlotDto[] = [];
    const seen = new Set<string>();
    for (const s of dto.slots) {
      const slotStart = dayjs.tz(
        `${s.date} ${s.startTime}`,
        'YYYY-MM-DD HH:mm',
        DEFAULT_TIMEZONE,
      );
      if (!slotStart.isValid()) {
        throw new BadRequestException('Invalid slot start time');
      }
      const startM = timeToMinutes(s.startTime);
      const endM = timeToMinutes(s.endTime);
      if (endM <= startM) {
        throw new BadRequestException('Invalid slot time range');
      }
      const durationMinutes = endM - startM;
      if (durationMinutes !== SUBSCRIPTION_SLOT_DURATION_MINUTES) {
        throw new BadRequestException('Each subscription slot must be 60 minutes');
      }
      if (
        !instantFitsUtcWeeklyAvailability(
          slotStart.utc().toISOString(),
          durationMinutes,
          availability,
        )
      ) {
        throw new BadRequestException('Slot outside tutor availability');
      }
      await this.trialLessonBookingService.assertTutorSlotAvailable(
        dto.tutorId,
        slotStart.utc().toISOString(),
        durationMinutes,
        DEFAULT_TIMEZONE,
      );
      await this.trialLessonBookingService.assertStudentSlotAvailable(
        studentUserId,
        slotStart.utc().toISOString(),
        durationMinutes,
        DEFAULT_TIMEZONE,
      );
      const dbDay = jsDayToDbDayOfWeek(slotStart.day());
      const key = `${dbDay}|${s.startTime}|${durationMinutes}`;
      if (seen.has(key)) {
        throw new BadRequestException('Duplicate weekly slot');
      }
      seen.add(key);
      normalized.push({
        dayOfWeek: dbDay,
        startTime: s.startTime,
        durationMinutes,
      });
    }

    const selectedCurrency = dto.currency;
    const settings = await this.appSettingsService.getSettings();

    let effectiveGroupId: string | undefined;
    let memberCount = 1;
    if (dto.groupId) {
      const group = await this.prisma.group.findUnique({
        where: { id: dto.groupId },
        select: {
          leaderId: true,
          members: { select: { userId: true } },
        },
      });
      if (group && group.leaderId === studentUserId && group.members.length >= 2) {
        effectiveGroupId = dto.groupId;
        memberCount = group.members.length;
      }
    }

    let baseMonthlyPrice = Number(planPrice.vnd);
    if (selectedCurrency === ECurrency.USD) {
      baseMonthlyPrice = Number(planPrice.usd);
    } else if (selectedCurrency === ECurrency.PHP) {
      baseMonthlyPrice = Number(planPrice.php);
    }

    const pricingResult = calculateGroupSubscriptionPrice({
      baseMonthlyPrice,
      memberCount,
      groupDiscountRate: settings.subscriptionGroupDiscountRate,
      platformFeeRate: settings.platformFeePercentage,
    });

    const grossAmount = BigInt(pricingResult.grossAmount);
    const platformFee = BigInt(pricingResult.platformFee);
    const tutorAmount = BigInt(pricingResult.tutorAmount);

    const walletBalance =
      await this.walletCheckoutService.getStudentWalletBalance(studentUserId);
    const { deductAmount, vnpayAmount } =
      this.walletCheckoutService.resolveWalletCheckoutSplit({
        grossAmount,
        walletBalance,
        useWalletBalance: dto.useWalletBalance ?? false,
        currency: selectedCurrency,
      });
    this.walletCheckoutService.assertSufficientWalletBalance(
      walletBalance,
      deductAmount,
    );

    const gatewayAmountNumber = Number(vnpayAmount);
    const paymentProvider = this.paymentCheckoutService.resolveProvider(dto.paymentProvider);
    if (vnpayAmount > 0n) {
      this.paymentCheckoutService.assertGatewayConfigured(paymentProvider);
      if (!Number.isFinite(gatewayAmountNumber) || gatewayAmountNumber < 1) {
        throw new BadRequestException('Invalid payment amount');
      }
    }

    const expandedSlots = buildMonthlySubscriptionSlotJson(
      dto.slots,
      normalized,
      4,
      DEFAULT_TIMEZONE,
    ) as SubscriptionWeeklySlotDto[];

    if (vnpayAmount === 0n) {
      return this.createEnrollmentPaidByWallet({
        studentUserId,
        tutorId: dto.tutorId,
        tutorUserId: tutorProfile.userId,
        lessonsPerWeek: dto.lessonsPerWeek,
        expandedSlots,
        grossAmount,
        platformFee,
        tutorAmount,
        deductAmount,
        currency: selectedCurrency,
        groupId: effectiveGroupId,
        memberCount: pricingResult.memberCount,
        groupDiscountRate: pricingResult.groupDiscountRate,
      });
    }

    const created = await this.prisma.subscriptionEnrollment.create({
      data: {
        studentId: studentUserId,
        tutorId: dto.tutorId,
        lessonsPerWeek: dto.lessonsPerWeek,
        status: ESubscriptionEnrollmentStatus.PENDING_PAYMENT,
        weeklySlots: expandedSlots as unknown as Prisma.InputJsonValue,
        currency: selectedCurrency,
        grossAmount,
        platformFee,
        tutorAmount,
        deductAmount,
        paymentStatus: EPaymentStatus.PENDING,
        groupId: effectiveGroupId,
        memberCount: pricingResult.memberCount,
        groupDiscountRate: pricingResult.groupDiscountRate,
      },
      select: { id: true },
    });

    const firstSlot = [...dto.slots].sort((a, b) =>
      `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`),
    )[0];
    const description = buildSubscriptionPaymentDescription({
      enrollmentId: created.id,
      lessonsPerWeek: dto.lessonsPerWeek,
      firstSlotDate: firstSlot.date,
      firstSlotStartTime: firstSlot.startTime,
      tutorName: formatTutorDisplayName({
        firstName: tutorProfile.firstName,
        lastName: tutorProfile.lastName,
        username: tutorProfile.user.username,
      }),
      timezone: DEFAULT_TIMEZONE,
    });
    const checkout = await this.paymentCheckoutService.createCheckout({
      provider: paymentProvider,
      resourceId: created.id,
      amount: gatewayAmountNumber,
      description,
      checkoutKind: 'subscription',
      clientIp,
    });

    const updated = await this.prisma.subscriptionEnrollment.update({
      where: { id: created.id },
      data: {
        paymentRef: checkout.paymentRef,
        paymentUrl: checkout.paymentUrl,
      },
    });

    return this.serializeEnrollmentRow(
      updated as unknown as SubscriptionEnrollmentSerializeRow,
      expandedSlots,
      checkout.paymentProvider,
    );
  }

  private async createEnrollmentPaidByWallet(params: {
    studentUserId: string;
    tutorId: string;
    tutorUserId: string;
    lessonsPerWeek: number;
    expandedSlots: SubscriptionWeeklySlotDto[];
    grossAmount: bigint;
    platformFee: bigint;
    tutorAmount: bigint;
    deductAmount: bigint;
    currency: PrismaCurrency;
    groupId?: string;
    memberCount?: number;
    groupDiscountRate?: number;
  }): Promise<SubscriptionEnrollmentDto> {
    const now = new Date();

    const enrollment = await this.prisma.$transaction(async (tx) => {
      const created = await tx.subscriptionEnrollment.create({
        data: {
          studentId: params.studentUserId,
          tutorId: params.tutorId,
          lessonsPerWeek: params.lessonsPerWeek,
          status: ESubscriptionEnrollmentStatus.ACTIVE,
          weeklySlots: params.expandedSlots as unknown as Prisma.InputJsonValue,
          currency: params.currency,
          grossAmount: params.grossAmount,
          platformFee: params.platformFee,
          tutorAmount: params.tutorAmount,
          deductAmount: params.deductAmount,
          paymentStatus: EPaymentStatus.SUCCEEDED,
          paidAt: now,
          groupId: params.groupId,
          memberCount: params.memberCount,
          groupDiscountRate: params.groupDiscountRate,
        },
      });

      await this.walletCheckoutService.debitStudentForSubscriptionEnrollment(tx, {
        studentUserId: params.studentUserId,
        enrollmentId: created.id,
        deductAmount: params.deductAmount,
        economics: transactionEconomicsFromGrossTutorFee(
          params.grossAmount,
          params.tutorAmount,
          params.platformFee,
        ),
      });
      await this.walletCheckoutService.creditTutorForSubscriptionEnrollment(tx, {
        tutorUserId: params.tutorUserId,
        enrollmentId: created.id,
        tutorAmount: params.tutorAmount,
        economics: transactionEconomicsFromGrossTutorFee(
          params.grossAmount,
          params.tutorAmount,
          params.platformFee,
        ),
      });

      await this.lessonEmailService.subscriptionConfirmed(tx, created.id);

      return created;
    });

    await this.notificationService.notifySubscriptionEnrollmentConfirmed({
      enrollmentId: enrollment.id,
      studentId: params.studentUserId,
      tutorProfileId: params.tutorId,
    });
    await this.lessonSettlementService.scheduleSubscriptionEnrollmentSettlements(
      enrollment.id,
    );
    this.googleCalendarSyncService.dispatchSubscriptionEnrollmentSync(enrollment.id);

    return this.serializeEnrollmentRow(
      enrollment as unknown as SubscriptionEnrollmentSerializeRow,
      params.expandedSlots,
    );
  }

  async listTutorWeekOccurrences(
    tutorUserId: string,
    weekStartYmd: string,
    timezoneName = DEFAULT_TIMEZONE,
  ): Promise<TutorSubscriptionWeekOccurrenceDto[]> {
    const tutor = await this.prisma.tutorProfile.findUnique({
      where: { userId: tutorUserId },
      select: { id: true },
    });
    if (!tutor) {
      return [];
    }
    const enrollments = await this.prisma.subscriptionEnrollment.findMany({
      where: {
        tutorId: tutor.id,
        status: ESubscriptionEnrollmentStatus.ACTIVE,
        paymentStatus: EPaymentStatus.SUCCEEDED,
      },
      include: {
        student: {
          select: {
            id: true,
            username: true,
            avatar: true,
            mezonUserId: true,
          },
        },
        group: true,
      },
    });
    const viewerTimezone = timezoneName?.trim() || DEFAULT_TIMEZONE;
    const out: TutorSubscriptionWeekOccurrenceDto[] = [];
    for (const e of enrollments) {
      const slots = this.parseWeeklySlots(e.weeklySlots);
      const times = subscriptionSlotsOccurrencesForWeek(
        weekStartYmd,
        slots,
        viewerTimezone,
        DEFAULT_TIMEZONE,
      );
      for (const t of times) {
        const slot = slots[t.slotIndex];
        if (!slot) {
          continue;
        }
        const slotStatus = normalizeSubscriptionSlotStatus(slot.status);
        if (
          slotStatus === ESubscriptionLessonSlotStatus.CANCELLED ||
          slotStatus === ESubscriptionLessonSlotStatus.REFUNDED
        ) {
          continue;
        }
        out.push({
          scheduleKind: 'subscription',
          id: `sub-${e.id}-${t.slotIndex}-${t.startAt.toISOString()}`,
          enrollmentId: e.id,
          slotIndex: t.slotIndex,
          studentId: e.student.id,
          studentMezonUserId: e.student.mezonUserId,
          studentName: e.student.username,
          studentAvatarUrl: e.student.avatar?.trim() ? e.student.avatar : null,
          tutorProfileId: tutor.id,
          startAt: t.startAt.toISOString(),
          durationMinutes: slot.durationMinutes,
          groupName: e.group?.name,
        });
      }
    }
    if (out.length === 0) {
      return out;
    }

    const enrollmentIds = [...new Set(out.map((row) => row.enrollmentId))];
    const occurrenceKey = (
      enrollmentId: string,
      slotIndex: number,
      startAt: Date | string
    ) =>
      `${enrollmentId}:${slotIndex}:${dayjs(startAt).utc().toISOString()}`;

    const [rescheduleRows, cancelRows] = await Promise.all([
      this.prisma.findCancelRescheduleReasons({
        tutorId: tutor.id,
        action: ELessonChangeAction.RESCHEDULE,
        subscriptionEnrollmentId: { in: enrollmentIds },
      }),
      this.prisma.findCancelRescheduleReasons({
        tutorId: tutor.id,
        action: ELessonChangeAction.CANCEL,
        subscriptionEnrollmentId: { in: enrollmentIds },
      }),
    ]);

    const toOccurrenceKeys = (rows: typeof rescheduleRows) =>
      new Set(
        rows
          .filter(
            (row) =>
              row.subscriptionEnrollmentId != null &&
              row.subscriptionSlotIndex != null &&
              row.originalStartAt
          )
          .map((row) =>
            occurrenceKey(
              row.subscriptionEnrollmentId!,
              row.subscriptionSlotIndex!,
              row.originalStartAt!
            )
          )
      );

    const rescheduleSubmittedKeys = toOccurrenceKeys(rescheduleRows);
    const cancellationSubmittedKeys = toOccurrenceKeys(cancelRows);

    return out.map((row) => {
      const key = occurrenceKey(row.enrollmentId, row.slotIndex, row.startAt);
      return {
        ...row,
        rescheduleRequestSubmitted: rescheduleSubmittedKeys.has(key),
        cancellationRequestSubmitted: cancellationSubmittedKeys.has(key),
      };
    });
  }

  async listTutorCancelledSubscriptionOccurrences(
    tutorUserId: string,
  ): Promise<TutorSubscriptionWeekOccurrenceDto[]> {
    const tutor = await this.prisma.tutorProfile.findUnique({
      where: { userId: tutorUserId },
      select: { id: true },
    });
    if (!tutor) {
      return [];
    }

    const cancelRows = await this.prisma.findCancelRescheduleReasons({
      tutorId: tutor.id,
      action: ELessonChangeAction.CANCEL,
      lessonType: ELessonChangeLessonType.SUBSCRIPTION,
      subscriptionEnrollmentId: { not: null },
      subscriptionSlotIndex: { not: null },
    });

    if (cancelRows.length === 0) {
      return [];
    }

    const occurrenceKey = (
      enrollmentId: string,
      slotIndex: number,
      startAt: Date | string,
    ) => `${enrollmentId}:${slotIndex}:${dayjs(startAt).utc().toISOString()}`;

    const uniqueByOccurrence = new Map<string, (typeof cancelRows)[number]>();
    for (const row of cancelRows) {
      if (
        row.subscriptionEnrollmentId == null ||
        row.subscriptionSlotIndex == null ||
        !row.originalStartAt
      ) {
        continue;
      }
      const key = occurrenceKey(
        row.subscriptionEnrollmentId,
        row.subscriptionSlotIndex,
        row.originalStartAt,
      );
      const existing = uniqueByOccurrence.get(key);
      if (!existing || row.createdAt > existing.createdAt) {
        uniqueByOccurrence.set(key, row);
      }
    }

    const enrollmentIds = [
      ...new Set(
        [...uniqueByOccurrence.values()]
          .map((row) => row.subscriptionEnrollmentId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];

    const enrollments = await this.prisma.subscriptionEnrollment.findMany({
      where: { id: { in: enrollmentIds } },
      include: {
        student: {
          select: {
            id: true,
            username: true,
            avatar: true,
            mezonUserId: true,
          },
        },
        group: true,
      },
    });
    const enrollmentById = new Map(enrollments.map((e) => [e.id, e]));

    const out: TutorSubscriptionWeekOccurrenceDto[] = [];
    for (const row of uniqueByOccurrence.values()) {
      const enrollmentId = row.subscriptionEnrollmentId!;
      const enrollment = enrollmentById.get(enrollmentId);
      if (!enrollment) {
        continue;
      }
      const slotIndex = row.subscriptionSlotIndex!;
      const startAt = row.originalStartAt!;
      out.push({
        scheduleKind: 'subscription',
        id: `sub-cancelled-${enrollmentId}-${slotIndex}-${dayjs(startAt).utc().toISOString()}`,
        enrollmentId,
        slotIndex,
        studentId: enrollment.student.id,
        studentMezonUserId: enrollment.student.mezonUserId,
        studentName: enrollment.student.username,
        studentAvatarUrl: enrollment.student.avatar?.trim()
          ? enrollment.student.avatar
          : null,
        tutorProfileId: tutor.id,
        startAt: startAt.toISOString(),
        durationMinutes: row.originalDurationMinutes ?? SUBSCRIPTION_SLOT_DURATION_MINUTES,
        groupName: enrollment.group?.name,
      });
    }

    out.sort(
      (a, b) => dayjs(b.startAt).valueOf() - dayjs(a.startAt).valueOf(),
    );

    return out;
  }

  async requestTutorSubscriptionSlotReschedule(
    tutorUserId: string,
    enrollmentId: string,
    slotIndex: number,
    payload: { reason: string; message?: string; occurrenceStartAt: string }
  ): Promise<TutorSubscriptionSlotRescheduleRequestResult> {
    const { enrollment, slot, occurrence } = await this.loadTutorSubscriptionSlotContext(
      tutorUserId,
      enrollmentId,
      slotIndex,
      payload.occurrenceStartAt
    );

    const { lessonChangePeriodHours } = await this.appSettingsService.getSettings();
    const hoursUntilStart = dayjs(occurrence.startAt).utc().diff(dayjs().utc(), 'hour', true);
    if (hoursUntilStart <= lessonChangePeriodHours) {
      throw new BadRequestException(
        `Cannot request reschedule within ${lessonChangePeriodHours} hours of the lesson start time`
      );
    }

    const existingRequest = await this.prisma.findCancelRescheduleReasons({
      subscriptionEnrollmentId: enrollmentId,
      subscriptionSlotIndex: slotIndex,
      originalStartAt: occurrence.startAt,
      action: ELessonChangeAction.RESCHEDULE,
    });
    if (existingRequest.length > 0) {
      throw new BadRequestException('A reschedule request was already submitted for this lesson');
    }

    const log = await this.prisma.createCancelRescheduleReason({
      data: {
        studentId: enrollment.studentId,
        tutorId: enrollment.tutorId,
        initiatedByUserId: tutorUserId,
        initiatedByRole: ELessonChangeInitiatorRole.TUTOR,
        action: ELessonChangeAction.RESCHEDULE,
        lessonType: ELessonChangeLessonType.SUBSCRIPTION,
        reason: payload.reason.trim(),
        message: payload.message?.trim() || null,
        subscriptionEnrollmentId: enrollmentId,
        subscriptionSlotIndex: slotIndex,
        originalStartAt: occurrence.startAt,
        originalDurationMinutes: slot.durationMinutes,
      },
    });

    return { success: true, logId: log.id };
  }

  /**
   * Tutor cancels a subscription lesson occurrence: refunds the student, updates tutor pending balance, marks slot refunded.
   */
  async requestTutorSubscriptionSlotCancel(
    tutorUserId: string,
    enrollmentId: string,
    slotIndex: number,
    payload: { reason: string; message?: string; occurrenceStartAt: string }
  ): Promise<TutorLessonCancelResult> {
    const reason = payload.reason?.trim();
    if (!reason) {
      throw new BadRequestException('Cancellation reason is required');
    }

    const { enrollment, slot, occurrence } = await this.loadTutorSubscriptionSlotContext(
      tutorUserId,
      enrollmentId,
      slotIndex,
      payload.occurrenceStartAt
    );

    const slots = this.parseWeeklySlots(enrollment.weeklySlots);
    const slotCount = slots.length;
    const refundAmountBigInt = subscriptionSlotGrossAmount(
      enrollment.grossAmount,
      slotCount,
      slotIndex
    );
    const currency = (enrollment.currency as ECurrency | null) ?? ECurrency.VND;
    const tutorLabel = enrollment.tutor.user.username ?? 'tutor';

    let refunded = false;
    if (refundAmountBigInt > 0n) {
      refunded = await this.walletService.refundSubscriptionLessonSlot({
        enrollmentId: enrollment.id,
        slotIndex,
        studentUserId: enrollment.studentId,
        tutorUserId: enrollment.tutor.userId,
        grossAmount: enrollment.grossAmount,
        tutorAmount: enrollment.tutorAmount,
        platformFee: enrollment.platformFee,
        slotCount,
        description: `Refund for subscription lesson cancelled by tutor ${tutorLabel}`,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.emailJob.updateMany({
        where: { resourceType: 'subscription', resourceId: enrollment.id, occurrenceKey: `${slotIndex}-${occurrence.startAt.toISOString()}`, type: { startsWith: 'reminder-' }, status: { in: ['PENDING', 'QUEUED', 'PROCESSING'] } },
        data: { status: 'CANCELLED' },
      });
      await tx.cancelRescheduleReason.create({
        data: {
          studentId: enrollment.studentId,
          tutorId: enrollment.tutorId,
          initiatedByUserId: tutorUserId,
          initiatedByRole: ELessonChangeInitiatorRole.TUTOR,
          action: ELessonChangeAction.CANCEL,
          lessonType: ELessonChangeLessonType.SUBSCRIPTION,
          reason,
          message: payload.message?.trim() || null,
          subscriptionEnrollmentId: enrollmentId,
          subscriptionSlotIndex: slotIndex,
          originalStartAt: occurrence.startAt,
          originalDurationMinutes: slot.durationMinutes,
        },
      });

      await tx.lessonSettlementJob.updateMany({
        where: {
          enrollmentId: enrollment.id,
          slotIndex,
          status: ELessonSettlementJobStatus.PENDING,
        },
        data: {
          status: ELessonSettlementJobStatus.CANCELLED,
          processedAt: new Date(),
        },
      });

      await tx.lessonCompletionJob.updateMany({
        where: {
          enrollmentId: enrollment.id,
          slotIndex,
          status: ELessonSettlementJobStatus.PENDING,
        },
        data: {
          status: ELessonSettlementJobStatus.CANCELLED,
          processedAt: new Date(),
        },
      });
    });

    this.googleCalendarSyncService.dispatchSubscriptionSlotSync({
      enrollmentId,
      slotIndex,
      previousOccurrenceStartAt: occurrence.startAt,
    });

    return {
      success: true,
      refunded,
      refundAmount: refunded ? Number(refundAmountBigInt) : 0,
      currency,
    };
  }

  async cancelStudentSubscriptionSlot(
    studentUserId: string,
    enrollmentId: string,
    slotIndex: number,
    payload: CancelSubscriptionSlotBodyDto
  ): Promise<SubscriptionSlotCancelResult> {
    const enrollment = await this.prisma.subscriptionEnrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        tutor: {
          select: {
            id: true,
            userId: true,
            user: { select: { username: true, timezone: true } },
          },
        },
      },
    });

    if (!enrollment) {
      throw new NotFoundException('Enrollment not found');
    }
    if (enrollment.studentId !== studentUserId) {
      throw new ForbiddenException('Not allowed to cancel this lesson');
    }
    if (enrollment.status !== ESubscriptionEnrollmentStatus.ACTIVE) {
      throw new BadRequestException('Only active subscriptions can be modified');
    }
    if (enrollment.paymentStatus !== EPaymentStatus.SUCCEEDED) {
      throw new BadRequestException('Payment must be completed before cancelling a lesson');
    }

    const slots = this.parseWeeklySlots(enrollment.weeklySlots);
    if (slotIndex < 0 || slotIndex >= slots.length) {
      throw new BadRequestException('Invalid lesson slot');
    }

    const slot = slots[slotIndex];
    const slotStatus = normalizeSubscriptionSlotStatus(slot?.status);
    if (slotStatus === ESubscriptionLessonSlotStatus.CANCELLED) {
      throw new BadRequestException('This lesson is already cancelled');
    }
    if (slotStatus === ESubscriptionLessonSlotStatus.REFUNDED) {
      throw new BadRequestException('This lesson has already been refunded');
    }
    if (slotStatus === ESubscriptionLessonSlotStatus.COMPLETED) {
      throw new BadRequestException('Completed lessons cannot be cancelled');
    }

    const occurrences = subscriptionConcreteOccurrencesSorted(slots, DEFAULT_TIMEZONE);
    const occurrence = occurrences.find((o) => o.slotIndex === slotIndex);
    if (!occurrence) {
      throw new BadRequestException('Lesson time could not be resolved');
    }

    const updatedSlots = slots.map((s, i) =>
      i === slotIndex ? { ...s, status: ESubscriptionLessonSlotStatus.CANCELLED } : s
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.subscriptionEnrollment.update({
        where: { id: enrollment.id },
        data: { weeklySlots: updatedSlots as unknown as Prisma.InputJsonValue },
      });
      await tx.emailJob.updateMany({
        where: { resourceType: 'subscription', resourceId: enrollment.id, occurrenceKey: { startsWith: `${slotIndex}-` }, type: { startsWith: 'reminder-' }, status: { in: ['PENDING', 'QUEUED', 'PROCESSING'] } },
        data: { status: 'CANCELLED' },
      });

      await tx.cancelRescheduleReason.create({
        data: {
          studentId: enrollment.studentId,
          tutorId: enrollment.tutorId,
          initiatedByUserId: studentUserId,
          initiatedByRole: ELessonChangeInitiatorRole.STUDENT,
          action: ELessonChangeAction.CANCEL,
          lessonType: ELessonChangeLessonType.SUBSCRIPTION,
          reason: payload.reason.trim(),
          message: payload.message?.trim() || null,
          subscriptionEnrollmentId: enrollment.id,
          subscriptionSlotIndex: slotIndex,
          originalStartAt: occurrence.startAt,
          originalDurationMinutes: slot.durationMinutes,
        },
      });

      await tx.lessonSettlementJob.updateMany({
        where: {
          enrollmentId: enrollment.id,
          slotIndex,
          status: ELessonSettlementJobStatus.PENDING,
        },
        data: {
          status: ELessonSettlementJobStatus.CANCELLED,
          processedAt: new Date(),
        },
      });

      await tx.lessonCompletionJob.updateMany({
        where: {
          enrollmentId: enrollment.id,
          slotIndex,
          status: ELessonSettlementJobStatus.PENDING,
        },
        data: {
          status: ELessonSettlementJobStatus.CANCELLED,
          processedAt: new Date(),
        },
      });
    });

    this.googleCalendarSyncService.dispatchSubscriptionSlotSync({
      enrollmentId: enrollment.id,
      slotIndex,
      previousOccurrenceStartAt: occurrence.startAt,
    });

    return {
      credited: false,
      refundAmount: 0,
      currency: (enrollment.currency as ECurrency | null) ?? ECurrency.VND,
    };
  }

  async getSubscriptionSlotRescheduleOptions(
    studentUserId: string,
    enrollmentId: string,
    slotIndex: number,
    weekStartYmd: string,
    viewerTimezone: string
  ): Promise<SubscriptionSlotRescheduleOptionsResponse> {
    const { enrollment, slot, occurrence, tutorTimezone } =
      await this.loadStudentSubscriptionSlotContext(studentUserId, enrollmentId, slotIndex);

    const { lessonChangePeriodHours } = await this.appSettingsService.getSettings();
    const hoursUntilStart = dayjs(occurrence.startAt).utc().diff(dayjs().utc(), 'hour', true);
    if (hoursUntilStart <= lessonChangePeriodHours) {
      throw new BadRequestException(
        `Cannot reschedule within ${lessonChangePeriodHours} hours of the lesson start time`
      );
    }

    const durationMinutes = slot.durationMinutes || SUBSCRIPTION_SLOT_DURATION_MINUTES;
    const availability = await this.prisma.tutorAvailability.findMany({
      where: { tutorId: enrollment.tutorId, isActive: true },
      orderBy: { startTime: 'asc' },
    });

    const weekStart = dayjs.tz(weekStartYmd, viewerTimezone || DEFAULT_TIMEZONE).startOf('day');
    if (!weekStart.isValid()) {
      throw new BadRequestException('Invalid week start date');
    }

    const baseMonday = getWeekMondayInTimezone(viewerTimezone || DEFAULT_TIMEZONE);
    const weekOffset = weekStart.diff(baseMonday, 'week');

    const utcSlots = availability.map((row) => ({
      dayOfWeek: row.dayOfWeek,
      startTime: row.startTime,
      endTime: row.endTime,
      isActive: row.isActive,
    }));

    const instances = utcWeeklySlotsToCalendarInstances(
      utcSlots,
      viewerTimezone || DEFAULT_TIMEZONE,
      weekOffset
    );

    const today = dayjs().tz(viewerTimezone || DEFAULT_TIMEZONE).startOf('day');
    const candidates = instances
      .filter((instance) => !dayjs.tz(instance.date, viewerTimezone).isBefore(today, 'day'))
      .flatMap((instance) =>
        expandCalendarSlotToSteps(
          instance,
          SUBSCRIPTION_RESCHEDULE_GRID_INTERVAL_MINUTES,
          durationMinutes
        )
      );

    const occupiedOptions = {
      excludeSubscriptionSlot: { enrollmentId, slotIndex },
    };
    const [tutorOccupied, studentOccupied] = await Promise.all([
      this.trialLessonBookingService.collectOccupiedSlotsForTutorWeek(
        enrollment.tutorId,
        weekStartYmd,
        viewerTimezone || DEFAULT_TIMEZONE,
        occupiedOptions
      ),
      this.trialLessonBookingService.collectOccupiedSlotsForStudentWeek(
        studentUserId,
        weekStartYmd,
        viewerTimezone || DEFAULT_TIMEZONE,
        occupiedOptions
      ),
    ]);
    const occupied = [...tutorOccupied, ...studentOccupied];

    // Return full availability grid (including earlier times today) so the client
    // can render past cells and 12h-blocked cells like trial reschedule.
    const blocked = candidates.filter((candidate) => {
      const startLocal = dayjs.tz(
        `${candidate.date} ${candidate.startTime}`,
        viewerTimezone || DEFAULT_TIMEZONE
      );
      if (!startLocal.isValid()) {
        return false;
      }

      const hoursUntilSlot = startLocal.utc().diff(dayjs().utc(), 'hour', true);
      if (hoursUntilSlot <= lessonChangePeriodHours) {
        return true;
      }

      if (startLocal.isBefore(dayjs())) {
        return false;
      }

      const candStart = startLocal.utc().toDate();
      const candEnd = startLocal.add(durationMinutes, 'minute').utc().toDate();
      return occupied.some((busy) => {
        const busyStart = new Date(busy.startAt);
        const busyEnd = new Date(
          busyStart.getTime() + busy.durationMinutes * 60 * 1000
        );
        return this.rangesOverlap(candStart, candEnd, busyStart, busyEnd);
      });
    });

    return {
      slots: candidates.map((s) => ({
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
      })),
      blockedSlots: blocked.map((s) => ({
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
      })),
      tutorTimezone,
      lessonDurationMinutes: durationMinutes,
      gridIntervalMinutes: SUBSCRIPTION_RESCHEDULE_GRID_INTERVAL_MINUTES,
    };
  }

  async rescheduleStudentSubscriptionSlot(
    studentUserId: string,
    enrollmentId: string,
    slotIndex: number,
    payload: RescheduleSubscriptionSlotBodyDto,
    viewerTimezone: string
  ): Promise<SubscriptionSlotRescheduleResult> {
    const { enrollment, slots, slot, occurrence, tutorTimezone } =
      await this.loadStudentSubscriptionSlotContext(studentUserId, enrollmentId, slotIndex);

    const { lessonChangePeriodHours, settlementPeriodHours } =
      await this.appSettingsService.getSettings();
    const hoursUntilStart = dayjs(occurrence.startAt).utc().diff(dayjs().utc(), 'hour', true);
    if (hoursUntilStart <= lessonChangePeriodHours) {
      throw new BadRequestException(
        `Cannot reschedule within ${lessonChangePeriodHours} hours of the lesson start time`
      );
    }

    const startM = timeToMinutes(payload.startTime);
    const endM = timeToMinutes(payload.endTime);
    if (endM <= startM) {
      throw new BadRequestException('Invalid slot time range');
    }
    const durationMinutes = endM - startM;
    if (durationMinutes !== (slot.durationMinutes || SUBSCRIPTION_SLOT_DURATION_MINUTES)) {
      throw new BadRequestException(
        `Lesson duration must remain ${slot.durationMinutes || SUBSCRIPTION_SLOT_DURATION_MINUTES} minutes`
      );
    }

    const newStartUtc = dayjs.tz(
      `${payload.date} ${payload.startTime}`,
      'YYYY-MM-DD HH:mm',
      DEFAULT_TIMEZONE,
    );
    if (!newStartUtc.isValid()) {
      throw new BadRequestException('Invalid slot start time');
    }
    if (newStartUtc.utc().isBefore(dayjs().utc())) {
      throw new BadRequestException('Cannot reschedule to a time in the past');
    }
    const hoursUntilNewStart = newStartUtc.utc().diff(dayjs().utc(), 'hour', true);
    if (hoursUntilNewStart <= lessonChangePeriodHours) {
      throw new BadRequestException(
        `Cannot reschedule to a time within ${lessonChangePeriodHours} hours from now`
      );
    }

    const availability = await this.prisma.tutorAvailability.findMany({
      where: { tutorId: enrollment.tutorId, isActive: true },
    });
    if (
      !instantFitsUtcWeeklyAvailability(
        newStartUtc.utc().toISOString(),
        durationMinutes,
        availability,
      )
    ) {
      throw new BadRequestException('Slot outside tutor availability');
    }

    await this.trialLessonBookingService.assertTutorSlotAvailable(
      enrollment.tutorId,
      newStartUtc.utc().toISOString(),
      durationMinutes,
      DEFAULT_TIMEZONE,
      { excludeSubscriptionSlot: { enrollmentId, slotIndex } }
    );
    await this.trialLessonBookingService.assertStudentSlotAvailable(
      studentUserId,
      newStartUtc.utc().toISOString(),
      durationMinutes,
      DEFAULT_TIMEZONE,
      { excludeSubscriptionSlot: { enrollmentId, slotIndex } }
    );

    const dbDay = jsDayToDbDayOfWeek(newStartUtc.day());
    const originalStartAt = occurrence.startAt;

    const updatedSlots = slots.map((s, i) =>
      i === slotIndex
        ? {
            ...s,
            date: payload.date,
            dayOfWeek: dbDay,
            startTime: payload.startTime,
            durationMinutes,
            status: ESubscriptionLessonSlotStatus.SCHEDULED,
            emailScheduleRevision: randomUUID(),
          }
        : s
    );

    const newEndAt = newStartUtc.add(durationMinutes, 'minute').toDate();
    const newRunAt = dayjs(newEndAt)
      .add(settlementPeriodHours, 'hour')
      .toDate();
    const newCompletionRunAt = dayjs(newEndAt)
      .add(LESSON_AUTO_COMPLETE_GRACE_MINUTES, 'minute')
      .toDate();

    await this.prisma.$transaction(async (tx) => {
      await tx.subscriptionEnrollment.update({
        where: { id: enrollment.id },
        data: { weeklySlots: updatedSlots as unknown as Prisma.InputJsonValue },
      });
      await tx.emailJob.updateMany({
        where: { resourceType: 'subscription', resourceId: enrollment.id, occurrenceKey: `${slotIndex}-${originalStartAt.toISOString()}`, type: { startsWith: 'reminder-' }, status: { in: ['PENDING', 'QUEUED', 'PROCESSING'] } },
        data: { status: 'CANCELLED' },
      });
      await this.lessonEmailService.subscriptionReminders(tx, enrollment.id, { slotIndex });

      await tx.cancelRescheduleReason.create({
        data: {
          studentId: enrollment.studentId,
          tutorId: enrollment.tutorId,
          initiatedByUserId: studentUserId,
          initiatedByRole: ELessonChangeInitiatorRole.STUDENT,
          action: ELessonChangeAction.RESCHEDULE,
          lessonType: ELessonChangeLessonType.SUBSCRIPTION,
          reason: 'studentReschedule',
          message: null,
          subscriptionEnrollmentId: enrollment.id,
          subscriptionSlotIndex: slotIndex,
          originalStartAt,
          originalDurationMinutes: slot.durationMinutes,
        },
      });

      await tx.lessonSettlementJob.updateMany({
        where: {
          enrollmentId: enrollment.id,
          slotIndex,
          status: ELessonSettlementJobStatus.PENDING,
        },
        data: {
          runAt: newRunAt,
        },
      });

      await tx.lessonCompletionJob.updateMany({
        where: {
          enrollmentId: enrollment.id,
          slotIndex,
          status: ELessonSettlementJobStatus.PENDING,
        },
        data: {
          runAt: newCompletionRunAt,
        },
      });
    });

    this.googleCalendarSyncService.dispatchSubscriptionSlotSync({
      enrollmentId: enrollment.id,
      slotIndex,
      previousOccurrenceStartAt: originalStartAt,
    });

    return { success: true };
  }

  async getStudentPendingPaymentEnrollments(studentId: string) {
    const holdCutoff = new Date(Date.now() - TRIAL_LESSON_PAYMENT_HOLD_MS);
    const rows = await this.prisma.subscriptionEnrollment.findMany({
      where: {
        studentId,
        status: ESubscriptionEnrollmentStatus.PENDING_PAYMENT,
        paymentStatus: EPaymentStatus.PENDING,
        createdAt: { gte: holdCutoff },
      },
      include: {
        tutor: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            user: { select: { avatar: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      items: rows.map((row) => {
        const tutorName = `${row.tutor.firstName} ${row.tutor.lastName}`.trim();
        return {
          id: row.id,
          tutorId: row.tutor.id,
          tutorName: tutorName || row.tutor.firstName,
          tutorAvatarUrl: row.tutor.user?.avatar || null,
          lessonsPerWeek: row.lessonsPerWeek,
          grossAmount: Number(row.grossAmount),
          currency: row.currency ?? ECurrency.VND,
          paymentUrl: row.paymentUrl,
          createdAt: row.createdAt.toISOString(),
          expiresAt: trialLessonPaymentHoldExpiresAt(row.createdAt).toISOString(),
        };
      }),
    };
  }

  async expireStalePendingPaymentEnrollments(): Promise<number> {
    const holdCutoff = new Date(Date.now() - TRIAL_LESSON_PAYMENT_HOLD_MS);
    const stale = await this.prisma.subscriptionEnrollment.findMany({
      where: {
        status: ESubscriptionEnrollmentStatus.PENDING_PAYMENT,
        paymentStatus: EPaymentStatus.PENDING,
        createdAt: { lt: holdCutoff },
      },
      select: { id: true },
    });

    let expired = 0;
    for (const row of stale) {
      const cancelled = await this.cancelExpiredPendingPaymentEnrollment(row.id);
      if (cancelled) {
        expired += 1;
      }
    }
    return expired;
  }

  private async cancelExpiredPendingPaymentEnrollment(
    enrollmentId: string,
  ): Promise<boolean> {
    const enrollment = await this.prisma.subscriptionEnrollment.findUnique({
      where: { id: enrollmentId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        createdAt: true,
      },
    });

    if (!enrollment) {
      return false;
    }
    if (enrollment.status === ESubscriptionEnrollmentStatus.CANCELLED) {
      return false;
    }
    if (
      enrollment.status !== ESubscriptionEnrollmentStatus.PENDING_PAYMENT ||
      enrollment.paymentStatus !== EPaymentStatus.PENDING
    ) {
      return false;
    }
    if (isTrialLessonPaymentHoldActive(enrollment.createdAt)) {
      return false;
    }

    await this.prisma.subscriptionEnrollment.update({
      where: { id: enrollment.id },
      data: {
        status: ESubscriptionEnrollmentStatus.CANCELLED,
        paymentStatus: EPaymentStatus.FAILED,
        failedAt: new Date(),
      },
    });

    return true;
  }
}
