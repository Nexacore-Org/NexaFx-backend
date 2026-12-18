import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  Inject,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { KYCApplication, KycStatus } from './entities/kyc-application.entity';
import { User, UserKycTier } from '../users/user.entity';
import {
  Notification,
  NotificationType,
} from '../notifications/entities/notification.entity';
import { FirebaseService } from '../firebase/firebase.service';
import { WebhookService } from '../webhooks/services/webhook.service';
import {
  STORAGE_SERVICE_TOKEN,
  StorageService,
} from '../modules/storage/storage.service';
import { scanBuffer } from '../common/helpers/virus-scanner.helper';
import { validateSelfieVideo } from '../common/helpers/video-duration-scanner.helper';
import { SanctionsService } from '../sanctions/sanctions.service';
import { ScreeningStatus } from '../sanctions/entities/kyc-screening.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { UnifiedActivityFeedService } from '../unified-activity-feed/unified-activity-feed.service';
import { ActivityFeedType } from '../unified-activity-feed/entities/activity-feed-item.entity';
import { KycEmailService } from './kyc-email.service';

type DocumentFiles = {
  governmentIdFront?: Express.Multer.File;
  governmentIdBack?: Express.Multer.File;
  selfie?: Express.Multer.File;
  proofOfAddress?: Express.Multer.File;
  videoSelfie?: Express.Multer.File;
};

@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);

  constructor(
    @InjectRepository(KYCApplication)
    private kycRepository: Repository<KYCApplication>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly firebaseService: FirebaseService,
    private readonly notificationsService: NotificationsService,
    private readonly webhookService: WebhookService,
    @Inject(STORAGE_SERVICE_TOKEN)
    private readonly storageService: StorageService,
    private readonly activityFeedService: UnifiedActivityFeedService,
    private readonly sanctionsService: SanctionsService,
    private readonly kycEmailService: KycEmailService,
  ) {}

  async applyForKyc(
    userId: string,
    targetTier: UserKycTier.STANDARD | UserKycTier.ENHANCED,
    files: DocumentFiles,
  ) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Reject an unusable tier before a single file is uploaded.
    if (
      targetTier !== UserKycTier.STANDARD &&
      targetTier !== UserKycTier.ENHANCED
    ) {
      throw new BadRequestException(
        'targetTier must be either STANDARD or ENHANCED.',
      );
    }

    if (user.kycTier === UserKycTier.NONE) {
      throw new BadRequestException(
        'User must verify email to reach BASIC tier first.',
      );
    }

    if (
      targetTier === UserKycTier.STANDARD &&
      user.kycTier !== UserKycTier.BASIC
    ) {
      throw new BadRequestException(
        'STANDARD tier requires BASIC tier first. Please verify your email.',
      );
    }

    if (
      targetTier === UserKycTier.ENHANCED &&
      user.kycTier !== UserKycTier.STANDARD
    ) {
      throw new BadRequestException(
        'ENHANCED tier requires STANDARD tier first. Please apply for STANDARD first.',
      );
    }

    const existingActiveKyc = await this.kycRepository.findOne({
      where: { userId, status: KycStatus.PENDING },
    });

    if (existingActiveKyc) {
      throw new ConflictException(
        'You already have a KYC submission under review.',
      );
    }

    const documents: Record<string, { s3Key: string; mimeType: string }> = {};
    const storagePath = `kyc/${userId}`;

    if (targetTier === UserKycTier.STANDARD) {
      if (!files.governmentIdFront) {
        throw new BadRequestException(
          'Government ID front is required for STANDARD tier.',
        );
      }
      if (!files.selfie) {
        throw new BadRequestException('Selfie is required for STANDARD tier.');
      }

      await scanBuffer(files.governmentIdFront.buffer);
      await scanBuffer(files.selfie.buffer);

      documents['governmentIdFront'] = {
        s3Key: await this.storageService.upload(
          files.governmentIdFront,
          storagePath,
        ),
        mimeType: files.governmentIdFront.mimetype,
      };

      if (files.governmentIdBack) {
        documents['governmentIdBack'] = {
          s3Key: await this.storageService.upload(
            files.governmentIdBack,
            storagePath,
          ),
          mimeType: files.governmentIdBack.mimetype,
        };
      }

      documents['selfie'] = {
        s3Key: await this.storageService.upload(files.selfie, storagePath),
        mimeType: files.selfie.mimetype,
      };
    }

    if (targetTier === UserKycTier.ENHANCED) {
      if (!files.proofOfAddress) {
        throw new BadRequestException(
          'Proof of Address is required for ENHANCED tier.',
        );
      }
      if (!files.videoSelfie) {
        throw new BadRequestException(
          'Video Selfie is required for ENHANCED tier.',
        );
      }

      await scanBuffer(files.proofOfAddress.buffer);
      await scanBuffer(files.videoSelfie.buffer);
      await validateSelfieVideo(files.videoSelfie.buffer);

      documents['proofOfAddress'] = {
        s3Key: await this.storageService.upload(
          files.proofOfAddress,
          storagePath,
        ),
        mimeType: files.proofOfAddress.mimetype,
      };

      documents['videoSelfie'] = {
        s3Key: await this.storageService.upload(files.videoSelfie, storagePath),
        mimeType: files.videoSelfie.mimetype,
      };
    }

    const newKyc = this.kycRepository.create({
      userId,
      targetTier,
      documents,
      status: KycStatus.PENDING,
      submittedAt: new Date(),
    });

    await this.kycRepository.save(newKyc);

    return {
      message: 'KYC submitted successfully',
      status: newKyc.status,
      targetTier: newKyc.targetTier,
    };
  }

  async resubmitKyc(
    applicationId: string,
    userId: string,
    targetTier: UserKycTier.STANDARD | UserKycTier.ENHANCED,
    files: DocumentFiles,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const existingKyc = await manager.findOne(KYCApplication, {
        where: { id: applicationId, userId },
        lock: { mode: 'pessimistic_write' },
      });

      if (
        !existingKyc ||
        existingKyc.status !== KycStatus.RESUBMISSION_REQUIRED
      ) {
        throw new BadRequestException(
          'Resubmission is only allowed when your KYC status is RESUBMISSION_REQUIRED.',
        );
      }

      // The tier belongs to the stored application, not to this request: a
      // STANDARD application must not be able to swap in ENHANCED documents and
      // be approved for a tier it never proved.
      if (targetTier !== existingKyc.targetTier) {
        throw new BadRequestException(
          `This application was submitted for ${existingKyc.targetTier} and must be resubmitted for that tier.`,
        );
      }

      const applicant = await manager.findOne(User, { where: { id: userId } });
      if (
        existingKyc.targetTier === UserKycTier.STANDARD &&
        applicant?.kycTier !== UserKycTier.BASIC
      ) {
        throw new BadRequestException(
          'STANDARD tier requires BASIC tier first. Please verify your email.',
        );
      }
      if (
        existingKyc.targetTier === UserKycTier.ENHANCED &&
        applicant?.kycTier !== UserKycTier.STANDARD
      ) {
        throw new BadRequestException(
          'ENHANCED tier requires STANDARD tier first. Please apply for STANDARD first.',
        );
      }

      const documents: Record<string, { s3Key: string; mimeType: string }> = {};
      const storagePath = `kyc/${userId}`;

      if (targetTier === UserKycTier.STANDARD) {
        if (!files.governmentIdFront) {
          throw new BadRequestException(
            'Government ID front is required for STANDARD tier.',
          );
        }
        if (!files.selfie) {
          throw new BadRequestException(
            'Selfie is required for STANDARD tier.',
          );
        }

        await scanBuffer(files.governmentIdFront.buffer);
        await scanBuffer(files.selfie.buffer);

        documents['governmentIdFront'] = {
          s3Key: await this.storageService.upload(
            files.governmentIdFront,
            storagePath,
          ),
          mimeType: files.governmentIdFront.mimetype,
        };

        if (files.governmentIdBack) {
          documents['governmentIdBack'] = {
            s3Key: await this.storageService.upload(
              files.governmentIdBack,
              storagePath,
            ),
            mimeType: files.governmentIdBack.mimetype,
          };
        }

        documents['selfie'] = {
          s3Key: await this.storageService.upload(files.selfie, storagePath),
          mimeType: files.selfie.mimetype,
        };
      }

      if (targetTier === UserKycTier.ENHANCED) {
        if (!files.proofOfAddress) {
          throw new BadRequestException(
            'Proof of Address is required for ENHANCED tier.',
          );
        }
        if (!files.videoSelfie) {
          throw new BadRequestException(
            'Video Selfie is required for ENHANCED tier.',
          );
        }

        await scanBuffer(files.proofOfAddress.buffer);
        await scanBuffer(files.videoSelfie.buffer);
        await validateSelfieVideo(files.videoSelfie.buffer);

        documents['proofOfAddress'] = {
          s3Key: await this.storageService.upload(
            files.proofOfAddress,
            storagePath,
          ),
          mimeType: files.proofOfAddress.mimetype,
        };

        documents['videoSelfie'] = {
          s3Key: await this.storageService.upload(
            files.videoSelfie,
            storagePath,
          ),
          mimeType: files.videoSelfie.mimetype,
        };
      }

      const previousDocuments = { ...(existingKyc.documents ?? {}) };
      existingKyc.status = KycStatus.PENDING;
      // Merge instead of replace: a resubmission must never drop the documents
      // an approval for the stored tier relies on (ID and selfie).
      existingKyc.documents = { ...existingKyc.documents, ...documents };
      existingKyc.rejectionReason = null;
      existingKyc.reviewedBy = null;
      existingKyc.reviewedAt = null;
      existingKyc.submittedAt = new Date();

      await manager.save(existingKyc);

      const replacedKeys = Object.entries(documents)
        .map(([key, doc]) => previousDocuments[key]?.s3Key && previousDocuments[key]?.s3Key !== doc.s3Key ? previousDocuments[key].s3Key : null)
        .filter((v): v is string => Boolean(v));

      for (const key of replacedKeys) {
        try {
          await this.storageService.delete(key);
        } catch (err) {
          this.logger.warn(`Failed to delete replaced KYC document ${key}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      return {
        message: 'KYC resubmitted successfully',
        status: existingKyc.status,
        targetTier: existingKyc.targetTier,
      };
    });
  }

  /**
   * Short-lived signed URLs for every document stored on an application, so a
   * reviewer can open the files without a route that builds a filesystem path
   * out of user-supplied parameters.
   */
  async getDocumentUrls(applicationId: string) {
    const application = await this.kycRepository.findOne({
      where: { id: applicationId },
    });

    if (!application) {
      throw new NotFoundException('KYC application not found');
    }

    const documents = await Promise.all(
      Object.entries(application.documents ?? {}).map(
        async ([type, document]) => ({
          type,
          mimeType: document.mimeType,
          url: await this.storageService.getSignedUrl(document.s3Key, 300),
        }),
      ),
    );

    return { applicationId, documents };
  }

  async getKycStatus(userId: string) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const latestKyc = await this.kycRepository.findOne({
      where: { userId },
      order: { createdAt: 'DESC' },
    });

    const nextTier = this.getNextTier(user.kycTier);
    const requiredDocuments = this.getRequiredDocuments(nextTier);

    if (!latestKyc) {
      return {
        currentTier: user.kycTier,
        application: null,
        nextTier: nextTier ?? null,
        requiredDocuments: nextTier ? requiredDocuments : [],
      };
    }

    return {
      currentTier: user.kycTier,
      application: {
        id: latestKyc.id,
        targetTier: latestKyc.targetTier,
        status: latestKyc.status,
        rejectionReason: latestKyc.rejectionReason,
        createdAt: latestKyc.createdAt,
        reviewedAt: latestKyc.reviewedAt,
      },
      nextTier: nextTier ?? null,
      requiredDocuments: nextTier ? requiredDocuments : [],
    };
  }

  private getNextTier(currentTier: UserKycTier): UserKycTier | null {
    if (currentTier === UserKycTier.NONE) return UserKycTier.BASIC;
    if (currentTier === UserKycTier.BASIC) return UserKycTier.STANDARD;
    if (currentTier === UserKycTier.STANDARD) return UserKycTier.ENHANCED;
    return null;
  }

  private getRequiredDocuments(tier: UserKycTier | null): string[] {
    if (tier === UserKycTier.BASIC) {
      return ['emailVerification'];
    }
    if (tier === UserKycTier.STANDARD) {
      return ['governmentIdFront', 'governmentIdBack', 'selfie'];
    }
    if (tier === UserKycTier.ENHANCED) {
      return ['proofOfAddress', 'videoSelfie'];
    }
    return [];
  }

  async getKycQueue(
    tier?: UserKycTier.STANDARD | UserKycTier.ENHANCED,
    status?: KycStatus,
    page: number = 1,
    limit: number = 20,
  ) {
    const skip = (page - 1) * limit;
    const where: Record<string, unknown> = {};

    if (tier) {
      where.targetTier = tier;
    }
    if (status) {
      where.status = status;
    }

    const [records, total] = await this.kycRepository
      .createQueryBuilder('kyc')
      .leftJoinAndSelect('kyc.user', 'user')
      .leftJoinAndSelect('kyc.reviewer', 'reviewer')
      .where(where)
      .orderBy('kyc.createdAt', 'ASC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    return {
      data: records.map((r) => ({
        id: r.id,
        userId: r.userId,
        userEmail: r.user?.email ?? null,
        status: r.status,
        targetTier: r.targetTier,
        createdAt: r.createdAt,
        reviewedBy: r.reviewedBy,
        reviewedAt: r.reviewedAt,
        rejectionReason: r.rejectionReason,
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async approveKyc(kycId: string, reviewerId: string) {
    return this.dataSource.transaction(async (manager) => {
      const kyc = await manager.findOne(KYCApplication, {
        where: { id: kycId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!kyc) throw new NotFoundException('KYC application not found');

      if (kyc.status !== KycStatus.PENDING) {
        throw new BadRequestException(
          'Only pending submissions can be approved',
        );
      }

      const user = await manager.findOne(User, { where: { id: kyc.userId } });
      if (!user) throw new NotFoundException('User not found');

      // Screen before the tier is granted: a sanctions hit has to block the
      // approval instead of being recorded after the user already has access.
      const screening = await this.sanctionsService.screenUser(user.id);
      if (screening?.status === ScreeningStatus.WARNING) {
        throw new ConflictException(
          'Approval refused: this applicant requires manual sanctions review.',
        );
      }
      if (screening?.status === ScreeningStatus.ERROR) {
        throw new ConflictException(
          'Approval refused: sanctions screening could not be completed.',
        );
      }
      if (screening?.status !== ScreeningStatus.CLEAR) {
        throw new ConflictException(
          'Approval refused: this applicant is not cleared by sanctions screening.',
        );
      }

      kyc.status = KycStatus.APPROVED;
      kyc.reviewedBy = reviewerId;
      kyc.reviewedAt = new Date();

      user.kycTier = kyc.targetTier;

      await manager.save(kyc);
      await manager.save(user);

      const notificationPayload: any = {
        userId: user.id,
        type: NotificationType.SECURITY_ALERT,
        title: 'KYC Approved',
        body: `Your identity verification for ${kyc.targetTier} tier has been approved.`,
        isRead: false,
        data: {
          relatedId: kyc.id,
          entity: 'KYC',
          kycStatus: 'approved',
          tier: kyc.targetTier,
        },
      };
      await manager.save(Notification, notificationPayload);

      return { kyc, user, notificationPayload };
    }).then(async ({ kyc, user, notificationPayload }) => {
      // Route through NotificationsService so pushEnabled preference is honoured
      // and the push is not duplicated (the in-transaction Notification row is
      // the persisted record; dispatch only sends the FCM push + email).
      this.notificationsService
        .dispatch(
          user.id,
          NotificationType.KYC_APPROVED,
          'KYC Approved',
          `Your identity verification for ${kyc.targetTier} tier has been approved.`,
          {
            relatedId: kyc.id,
            entity: 'KYC',
            kycStatus: 'approved',
            tier: kyc.targetTier,
            notificationId: notificationPayload.id ?? '',
          },
        )
        .catch((err: Error) =>
          this.logger.error(`Failed to dispatch KYC approved notification: ${err.message}`),
        );

      this.webhookService
        .dispatch('kyc.approved', kyc, user.id)
        .catch((err: Error) =>
          this.logger.error(`Webhook dispatch failed: ${err.message}`),
        );

      this.activityFeedService
        .append(
          kyc.userId,
          ActivityFeedType.KYC_DECISION,
          kyc.id,
          'KYCApplication',
        )
        .catch((err: Error) =>
          this.logger.error(`Failed to append KYC activity: ${err.message}`),
        );

      this.kycEmailService
        .sendApprovalEmail(user.email, user.firstName || user.email)
        .catch((err: Error) =>
          this.logger.error(`Failed to send KYC approval email: ${err.message}`),
        );

      return { message: 'KYC approved successfully' };
    });
  }

  async rejectKyc(
    kycId: string,
    reviewerId: string,
    reason: string,
    requireResubmission: boolean = false,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const kyc = await manager.findOne(KYCApplication, {
        where: { id: kycId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!kyc) throw new BadRequestException('KYC application not found');

      if (kyc.status !== KycStatus.PENDING) {
        throw new BadRequestException('KYC already reviewed');
      }

      const user = await manager.findOne(User, { where: { id: kyc.userId } });
      if (!user) throw new BadRequestException('User not found');

      const newStatus = requireResubmission
        ? KycStatus.RESUBMISSION_REQUIRED
        : KycStatus.REJECTED;

      kyc.status = newStatus;
      kyc.rejectionReason = reason || 'KYC rejected';
      kyc.reviewedBy = reviewerId;
      kyc.reviewedAt = new Date();

      await manager.save(kyc);

      const notificationMessage =
        newStatus === KycStatus.RESUBMISSION_REQUIRED
          ? `Your KYC submission requires changes. Reason: ${reason}`
          : `Your KYC submission was rejected. Reason: ${reason}`;

      const notificationPayload: any = {
        userId: user.id,
        type: NotificationType.SECURITY_ALERT,
        title:
          newStatus === KycStatus.RESUBMISSION_REQUIRED
            ? 'KYC Resubmission Required'
            : 'KYC Rejected',
        body: notificationMessage,
        isRead: false,
        data: {
          relatedId: kyc.id,
          entity: 'KYC',
          kycStatus: newStatus,
          reason,
        },
      };
      await manager.save(Notification, notificationPayload);

      return { kyc, user, notificationPayload, newStatus, reason };
    }).then(async ({ kyc, user, notificationPayload, newStatus, reason }) => {
      // Route through NotificationsService so pushEnabled preference is honoured.
      const kycNotifType =
        newStatus === KycStatus.RESUBMISSION_REQUIRED
          ? NotificationType.KYC_REJECTED
          : NotificationType.KYC_REJECTED;
      this.notificationsService
        .dispatch(
          user.id,
          kycNotifType,
          notificationPayload.title,
          notificationPayload.body,
          {
            relatedId: kyc.id,
            entity: 'KYC',
            kycStatus: newStatus.toLowerCase(),
            reason,
            notificationId: notificationPayload.id ?? '',
          },
        )
        .catch((err: Error) =>
          this.logger.error(`Failed to dispatch KYC rejected notification: ${err.message}`),
        );

      const webhookEvent =
        newStatus === KycStatus.RESUBMISSION_REQUIRED
          ? 'kyc.resubmission_required'
          : 'kyc.rejected';
      this.webhookService
        .dispatch(webhookEvent, kyc, user.id)
        .catch((err: Error) =>
          this.logger.error(`Webhook dispatch failed: ${err.message}`),
        );

      this.activityFeedService
        .append(
          kyc.userId,
          ActivityFeedType.KYC_DECISION,
          kyc.id,
          'KYCApplication',
        )
        .catch((err: Error) =>
          this.logger.error(`Failed to append KYC activity: ${err.message}`),
        );

      this.kycEmailService
        .sendRejectionEmail(
          user.email,
          user.firstName || user.email,
          reason,
          newStatus === KycStatus.RESUBMISSION_REQUIRED,
        )
        .catch((err: Error) =>
          this.logger.error(`Failed to send KYC rejection email: ${err.message}`),
        );

      return {
        message:
          newStatus === KycStatus.RESUBMISSION_REQUIRED
            ? 'KYC resubmission requested successfully'
            : 'KYC rejected successfully',
      };
    });
  }
}
