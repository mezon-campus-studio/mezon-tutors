export type EmailLocale = 'vi' | 'en';

export function emailLocale(value: string | null | undefined): EmailLocale {
  return value === 'en' ? 'en' : 'vi';
}

const subjectNames: Record<string, [string, string]> = {
  ENGLISH: ['Tiếng Anh', 'English'],
  VIETNAMESE: ['Tiếng Việt', 'Vietnamese'],
  CHINESE: ['Tiếng Trung', 'Chinese'],
  CHINESE_MANDARIN: ['Tiếng Trung (Quan Thoại)', 'Mandarin Chinese'],
  CHINESE_CANTONESE: ['Tiếng Trung (Quảng Đông)', 'Cantonese Chinese'],
  JAPANESE: ['Tiếng Nhật', 'Japanese'],
  KOREAN: ['Tiếng Hàn', 'Korean'],
  FRENCH: ['Tiếng Pháp', 'French'],
  GERMAN: ['Tiếng Đức', 'German'],
  SPANISH: ['Tiếng Tây Ban Nha', 'Spanish'],
  PORTUGUESE: ['Tiếng Bồ Đào Nha', 'Portuguese'],
  ITALIAN: ['Tiếng Ý', 'Italian'],
  RUSSIAN: ['Tiếng Nga', 'Russian'],
  ARABIC: ['Tiếng Ả Rập', 'Arabic'],
  HINDI: ['Tiếng Hindi', 'Hindi'],
  THAI: ['Tiếng Thái', 'Thai'],
  INDONESIAN: ['Tiếng Indonesia', 'Indonesian'],
  DUTCH: ['Tiếng Hà Lan', 'Dutch'],
  POLISH: ['Tiếng Ba Lan', 'Polish'],
  TURKISH: ['Tiếng Thổ Nhĩ Kỳ', 'Turkish'],
  MATH: ['Toán', 'Math'],
  SCIENCE: ['Khoa học', 'Science'],
  HISTORY: ['Lịch sử', 'History'],
  PHYSICS: ['Vật lý', 'Physics'],
  CHEMISTRY: ['Hóa học', 'Chemistry'],
  BIOLOGY: ['Sinh học', 'Biology'],
};

export function lessonSubject(value: string | null | undefined, locale: EmailLocale): string {
  const raw = value?.trim();
  if (!raw) return locale === 'vi' ? 'môn học' : 'lesson';
  return subjectNames[raw.toUpperCase()]?.[locale === 'vi' ? 0 : 1] ?? raw;
}

export const emailChrome = {
  vi: {
    time: 'Thời gian buổi học',
    timeText: 'Thời gian',
    action: 'Xem chi tiết trên Mezonly',
    defaultEyebrow: 'THÔNG BÁO LỊCH HỌC',
    fallback: 'Nếu nút không mở được, hãy đăng nhập Mezonly để xem chi tiết.',
    tagline: 'Đồng hành cùng hành trình học tập của bạn',
    automated: 'Đây là email tự động, vui lòng không trả lời trực tiếp.',
  },
  en: {
    time: 'Lesson time',
    timeText: 'Time',
    action: 'View details on Mezonly',
    defaultEyebrow: 'LESSON UPDATE',
    fallback: 'If the button does not open, sign in to Mezonly to view the details.',
    tagline: 'Supporting your learning journey',
    automated: 'This is an automated email. Please do not reply directly.',
  },
} as const;

export function confirmationMessage(
  kind: 'trial' | 'subscription',
  role: 'student' | 'tutor',
  locale: EmailLocale,
  peer: string,
  subject: string | null | undefined
) {
  const course = lessonSubject(subject, locale);
  if (locale === 'en') {
    if (kind === 'trial')
      return role === 'student'
        ? {
            subject: 'Trial lesson booked',
            eyebrow: 'BOOKING COMPLETE',
            headline: 'Your trial lesson is booked',
            message: `Your payment is complete. Your ${course} trial lesson with ${peer} is on your schedule. View the lesson details in your account.`,
            actionLabel: 'View my lesson',
          }
        : {
            subject: 'You have a new trial lesson',
            eyebrow: 'NEW TEACHING SCHEDULE',
            headline: 'A student booked a trial lesson with you',
            message: `${peer} has booked and paid for a ${course} trial lesson with you. View the lesson details and get ready for the session.`,
            actionLabel: 'View new lesson',
          };
    return role === 'student'
      ? {
          subject: 'Lesson plan booked',
          eyebrow: 'YOUR LESSON PLAN',
          headline: 'Your lessons are on your schedule',
          message: `Your payment is complete. Your ${course} lessons with ${peer} are on your schedule. View the upcoming lessons in your account.`,
          actionLabel: 'View my lessons',
        }
      : {
          subject: 'You have new lessons',
          eyebrow: 'NEW TEACHING SCHEDULE',
          headline: 'A student booked lessons with you',
          message: `${peer} has booked and paid for ${course} lessons with you. View the upcoming sessions on your schedule.`,
          actionLabel: 'View teaching schedule',
        };
  }
  if (kind === 'trial')
    return role === 'student'
      ? {
          subject: 'Đặt buổi học thử thành công',
          eyebrow: 'ĐẶT LỊCH THÀNH CÔNG',
          headline: 'Buổi học thử đã được đặt',
          message: `Thanh toán đã hoàn tất và buổi học thử ${course} với ${peer} đã được ghi nhận trên Mezonly. Bạn có thể xem thông tin buổi học trong tài khoản.`,
          actionLabel: 'Xem buổi học của tôi',
        }
      : {
          subject: 'Bạn có lịch học thử mới',
          eyebrow: 'LỊCH DẠY MỚI',
          headline: 'Có học sinh đặt buổi học thử với bạn',
          message: `${peer} đã đặt và thanh toán buổi học thử ${course} với bạn. Hãy xem thông tin buổi học và chuẩn bị cho lịch này.`,
          actionLabel: 'Xem lịch học mới',
        };
  return role === 'student'
    ? {
        subject: 'Đặt gói học thành công',
        eyebrow: 'GÓI HỌC CỦA BẠN',
        headline: 'Lịch học đã được ghi nhận',
        message: `Thanh toán đã hoàn tất và lịch học ${course} với ${peer} đã được ghi nhận trên Mezonly. Hãy xem các buổi học trong tài khoản.`,
        actionLabel: 'Xem các buổi học',
      }
    : {
        subject: 'Bạn có lịch học mới',
        eyebrow: 'LỊCH DẠY MỚI',
        headline: 'Có học sinh đặt lịch học với bạn',
        message: `${peer} đã đặt và thanh toán lịch học ${course} với bạn. Hãy xem các buổi học sắp tới trong lịch của mình.`,
        actionLabel: 'Xem lịch dạy',
      };
}

export function reminderMessage(offset: '24h' | '1h' | '10m', locale: EmailLocale) {
  const duration =
    locale === 'vi'
      ? { '24h': '24 giờ', '1h': '1 giờ', '10m': '10 phút' }[offset]
      : { '24h': '24 hours', '1h': '1 hour', '10m': '10 minutes' }[offset];
  return locale === 'vi'
    ? {
        subject: `Nhắc lịch học trước ${duration}`,
        eyebrow: 'SẮP ĐẾN GIỜ HỌC',
        message: `Buổi học của bạn sẽ bắt đầu sau ${duration}.`,
      }
    : {
        subject: `Lesson reminder: ${duration} to go`,
        eyebrow: 'YOUR LESSON IS COMING UP',
        message: `Your lesson starts in ${duration}.`,
      };
}

const goals: Record<string, [string, string]> = {
  CAREER_BUSINESS: ['Công việc và kinh doanh', 'Career and business'],
  EXAMS_CERTIFICATIONS: ['Thi cử và chứng chỉ', 'Exams and certifications'],
  TRAVEL: ['Du lịch', 'Travel'],
  PERSONAL_DEVELOPMENT: ['Phát triển bản thân', 'Personal development'],
};
const focusAreas: Record<string, [string, string]> = {
  FLUENCY: ['Trôi chảy', 'Fluency'],
  CONFIDENCE: ['Tự tin', 'Confidence'],
  ACCURACY: ['Chính xác', 'Accuracy'],
  VOCABULARY: ['Từ vựng', 'Vocabulary'],
  PRONUNCIATION_INTONATION: ['Phát âm và ngữ điệu', 'Pronunciation and intonation'],
  LISTENING: ['Nghe', 'Listening'],
  READING: ['Đọc', 'Reading'],
  WRITING: ['Viết', 'Writing'],
};

export function learningNeedsMessage(
  locale: EmailLocale,
  studentName: string,
  answers: Record<string, unknown> | null
) {
  const index = locale === 'vi' ? 0 : 1;
  const goal =
    typeof answers?.learningGoal === 'string' ? goals[answers.learningGoal]?.[index] : undefined;
  const focus = Array.isArray(answers?.focusAreas)
    ? answers.focusAreas
        .filter((value): value is string => typeof value === 'string')
        .map((value) => focusAreas[value]?.[index])
        .filter(Boolean)
        .join(', ')
    : '';
  const summary =
    locale === 'vi'
      ? [goal && `Mục tiêu: ${goal}.`, focus && `Trọng tâm: ${focus}.`].filter(Boolean).join(' ')
      : [goal && `Goal: ${goal}.`, focus && `Focus: ${focus}.`].filter(Boolean).join(' ');
  return locale === 'vi'
    ? {
        subject: `${studentName} đã chia sẻ nhu cầu học`,
        eyebrow: 'NHU CẦU HỌC TẬP',
        message: `${studentName} đã chia sẻ nhu cầu học cho buổi học. ${summary} Mở Mezonly để xem chi tiết.`,
      }
    : {
        subject: `${studentName} shared their learning needs`,
        eyebrow: 'LEARNING NEEDS',
        message: `${studentName} shared their learning needs for the lesson. ${summary} Open Mezonly to view the details.`,
      };
}
