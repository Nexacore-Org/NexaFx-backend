import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

export interface HoldingSnapshot {
  currency: string;
  amount: number;
  usdValue: number | null;
  priced: boolean;
  percent: number | null;
}

@Entity('portfolio_snapshots')
@Index('IDX_portfolio_snapshots_userId_createdAt', ['userId', 'createdAt'])
@Index(
  'UQ_portfolio_snapshots_userId_snapshotDate',
  ['userId', 'snapshotDate'],
  {
    unique: true,
  },
)
export class PortfolioSnapshot {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  @Index('IDX_portfolio_snapshots_userId')
  userId: string;

  @Column({ type: 'date' })
  snapshotDate: string;

  /** Total portfolio value in USD at snapshot time */
  @Column({
    type: 'decimal',
    precision: 24,
    scale: 8,
    // Postgres hands decimals back as strings; the API contract says number.
    transformer: {
      to: (value: number) => value,
      from: (value: string | number | null) =>
        value === null ? value : Number(value),
    },
  })
  totalValueUsd: number;

  /** Per-currency holdings at snapshot time */
  @Column({ type: 'jsonb' })
  holdings: HoldingSnapshot[];

  @CreateDateColumn({ type: 'timestamp with time zone' })
  createdAt: Date;
}
