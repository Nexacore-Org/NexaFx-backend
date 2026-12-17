import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { User } from '../../users/user.entity';

@Entity('balance_snapshots')
@Index('IDX_balance_snapshots_userId_snapshotDate', ['userId', 'snapshotDate'])
export class BalanceSnapshot {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  @Index('IDX_balance_snapshots_userId')
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'userId',
    foreignKeyConstraintName: 'FK_balance_snapshots_user',
  })
  user: User;

  @Column({ type: 'jsonb' })
  balances: Record<string, number>;

  @Column({ type: 'date' })
  @Index('IDX_balance_snapshots_snapshotDate')
  snapshotDate: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
