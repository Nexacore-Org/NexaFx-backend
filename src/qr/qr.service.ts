import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import * as QRCode from 'qrcode';

export interface QrCodeData {
  merchantId: string;
  amount?: number;
  currency?: string;
  reference?: string;
}

interface SignedQrPayload {
  type: 'STATIC' | 'DYNAMIC';
  merchantId: string;
  amount?: number;
  currency?: string;
  reference?: string;
  issuedAt: number;
  expiry: number;
  sig: string;
}

@Injectable()
export class QrService {
  constructor(private readonly configService: ConfigService) {}

  private getSecret(): string {
    const secret =
      this.configService.get<string>('QR_SIGNING_SECRET') ||
      this.configService.get<string>('JWT_SECRET');
    if (!secret) {
      throw new BadRequestException('QR signing secret is not configured');
    }
    return secret;
  }

  private signPayload(payload: Omit<SignedQrPayload, 'sig'>): string {
    const canonical = JSON.stringify({
      type: payload.type,
      merchantId: payload.merchantId,
      amount: payload.amount ?? null,
      currency: payload.currency ?? null,
      reference: payload.reference ?? null,
      issuedAt: payload.issuedAt,
      expiry: payload.expiry,
    });
    return createHmac('sha256', this.getSecret()).update(canonical).digest('hex');
  }

  private verifyPayload(payload: SignedQrPayload): void {
    const expected = this.signPayload({ ...payload, sig: undefined as never });
    const provided = payload.sig || '';
    const a = Buffer.from(expected);
    const b = Buffer.from(provided);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new BadRequestException('Invalid QR signature');
    }
    if (!payload.expiry || Date.now() > payload.expiry) {
      throw new BadRequestException('QR code has expired');
    }
  }

  /**
   * Generates a static QR code for a merchant.
   * Useful for counter top standees where the user enters the amount.
   */
  async generateStaticQr(merchantId: string): Promise<string> {
    if (!merchantId) {
      throw new BadRequestException('Merchant ID is required');
    }
    const issuedAt = Date.now();
    const payload: Omit<SignedQrPayload, 'sig'> = {
      type: 'STATIC',
      merchantId,
      issuedAt,
      expiry: issuedAt + 1000 * 60 * 60 * 24 * 365, // 1 year
    };
    const signed: SignedQrPayload = { ...payload, sig: this.signPayload(payload) };
    return this.generateQrCodeImage(JSON.stringify(signed));
  }

  /**
   * Generates a dynamic QR code for a specific checkout session.
   * Contains the amount and reference to link the payment.
   */
  async generateDynamicQr(data: QrCodeData): Promise<string> {
    if (!data.merchantId || !data.amount || !data.reference) {
      throw new BadRequestException(
        'Merchant ID, Amount, and Reference are required for dynamic QR',
      );
    }
    if (!Number.isFinite(data.amount) || data.amount <= 0) {
      throw new BadRequestException('Amount must be greater than 0');
    }
    const issuedAt = Date.now();
    const payload: Omit<SignedQrPayload, 'sig'> = {
      type: 'DYNAMIC',
      merchantId: data.merchantId,
      amount: data.amount,
      currency: data.currency || 'USD',
      reference: data.reference,
      issuedAt,
      expiry: issuedAt + 1000 * 60 * 15, // 15 minutes
    };
    const signed: SignedQrPayload = { ...payload, sig: this.signPayload(payload) };
    return this.generateQrCodeImage(JSON.stringify(signed));
  }

  /**
   * Helper method to generate base64 image of the QR code
   */
  private async generateQrCodeImage(text: string): Promise<string> {
    return QRCode.toDataURL(text);
  }

  /**
   * Processes a scanned QR code payload and returns checkout session info.
   */
  async processScan(payload: string): Promise<any> {
    let data: SignedQrPayload;
    try {
      data = JSON.parse(payload);
    } catch {
      throw new BadRequestException('Invalid QR code data format');
    }

    if (!data || (data.type !== 'STATIC' && data.type !== 'DYNAMIC')) {
      throw new BadRequestException('Invalid QR type');
    }
    if (typeof data.merchantId !== 'string' || !data.merchantId) {
      throw new BadRequestException('Invalid QR payload');
    }
    if (typeof data.issuedAt !== 'number' || typeof data.expiry !== 'number' || typeof data.sig !== 'string') {
      throw new BadRequestException('Invalid QR payload');
    }

    this.verifyPayload(data);

    if (data.type === 'STATIC') {
      return {
        status: 'pending',
        merchantId: data.merchantId,
        requiresAmount: true,
      };
    }

    if (typeof data.amount !== 'number' || !Number.isFinite(data.amount) || data.amount <= 0) {
      throw new BadRequestException('Invalid QR amount');
    }
    if (typeof data.reference !== 'string' || !data.reference) {
      throw new BadRequestException('Invalid QR reference');
    }

    return {
      status: 'ready',
      merchantId: data.merchantId,
      amount: data.amount,
      currency: data.currency || 'USD',
      reference: data.reference,
      requiresAmount: false,
    };
  }
}
