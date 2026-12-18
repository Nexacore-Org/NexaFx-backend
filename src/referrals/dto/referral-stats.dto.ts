export class ReferralStatsDto {
  referralCode: string;
  referralCount: number;
  pendingRewards: number;
  totalEarned: Record<string, number>;
}
