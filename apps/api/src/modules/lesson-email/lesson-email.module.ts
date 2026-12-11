import { Global, Module } from '@nestjs/common';
import { LessonEmailService } from './lesson-email.service';

@Global()
@Module({
  providers: [LessonEmailService],
  exports: [LessonEmailService],
})
export class LessonEmailModule {}
