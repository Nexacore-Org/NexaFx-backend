import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FinancialHealthController } from './financial-health.controller';
import { FinancialHealthService } from './financial-health.service';
import { FinancialHealthScore } from './entities/financial-health-score.entity';
import { User } from '../users/user.entity';
import { Transaction } from '../transactions/entities/transaction.entity';
import { SavingsVault } from '../vaults/entities/savings-vault.entity';
import { VaultTransaction } from '../vaults/entities/vault-transaction.entity';
import { LoanRepayment } from '../loans/entities/loan-repayment.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      FinancialHealthScore,
      User,
      Transaction,
      SavingsVault,
      VaultTransaction,
      LoanRepayment,
    ]),
  ],
  controllers: [FinancialHealthController],
  providers: [FinancialHealthService],
  exports: [FinancialHealthService],
})
export class FinancialHealthModule {}
