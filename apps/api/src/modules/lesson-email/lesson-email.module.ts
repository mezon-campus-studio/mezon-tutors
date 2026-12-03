import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import {
  LESSON_EMAIL_QUEUE,
  LessonEmailProcessor,
  LessonEmailPublisher,
} from './lesson-email.queue';
import { LessonEmailService } from './lesson-email.service';

@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          url: config.get<string>('REDIS_URL') || 'redis://localhost:6379',
          maxRetriesPerRequest: null,
        },
      }),
    }),
    BullModule.registerQueue({ name: LESSON_EMAIL_QUEUE }),
  ],
  providers: [LessonEmailService, LessonEmailPublisher, LessonEmailProcessor],
  exports: [LessonEmailService],
})
export class LessonEmailModule {}
