import { IsIn } from 'class-validator';

export class UpdateUserLocaleDto {
  @IsIn(['vi', 'en'])
  locale!: 'vi' | 'en';
}
