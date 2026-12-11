import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  LESSON_EMAIL_QUEUE,
  LessonEmailProcessor,
  LessonEmailPublisher,
} from './lesson-email.queue';

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const url = config.get<string>('REDIS_URL')?.trim();
        if (!url) throw new Error('REDIS_URL is required when LESSON_EMAIL_ENABLED=true');
        return { connection: { url, maxRetriesPerRequest: null } };
      },
    }),
    BullModule.registerQueue({ name: LESSON_EMAIL_QUEUE }),
  ],
  providers: [LessonEmailPublisher, LessonEmailProcessor],
})
export class LessonEmailQueueModule {}
