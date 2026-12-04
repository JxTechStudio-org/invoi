import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const ANALYTICS_TYPES = [
  'ap_summary',
  'dpo_aging',
  'invoices_review',
  'custom_question',
  'payables_forecast',
  'overdue_high_value',
  'stale_payments',
] as const;
export type AnalyticsType = (typeof ANALYTICS_TYPES)[number];

export class AnalyticsRequestDto {
  @IsIn(ANALYTICS_TYPES)
  type!: AnalyticsType;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  question?: string;
}
