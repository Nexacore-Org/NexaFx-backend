import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  Index,
} from 'typeorm';

@Entity('webhook_deliveries')
export class WebhookDelivery {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index('IDX_webhook_deliveries_endpointId')
  @Column()
  endpointId: string;

  @Column()
  eventType: string;

  @Column('jsonb')
  payload: any;

  @Column({ nullable: true })
  responseStatus: number;

  @Column('text', { nullable: true })
  responseBody: string;

  @Column({ default: 0 })
  attemptCount: number;

  @Index('IDX_webhook_deliveries_nextRetryAt')
  @Column({ type: 'timestamp', nullable: true })
  nextRetryAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  deliveredAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;
}
