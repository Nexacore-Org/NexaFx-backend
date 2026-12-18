import { Injectable, BadRequestException, NotFoundException, UnauthorizedException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import axios from 'axios';
import * as crypto from 'crypto';
import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as ipaddr from 'ipaddr.js';
import { WebhookEndpoint } from '../entities/webhook-endpoint.entity';
import { WebhookDelivery } from '../entities/webhook-delivery.entity';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import { WebhookSchemaTransformer } from '../../modules/webhooks/schemas';
import { buildSchemaHeaders } from '../../modules/webhooks/schemas/webhook-schema-version';

const BLOCKED_HOSTNAMES = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|::1)$/i;

const SUPPORTED_SCHEMA_VERSIONS = ['1.0', '2.0'];
const WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BODY_LENGTH = 4_000;

/**
 * Ranges that must never be reachable from the webhook worker.
 * Covers loopback, private, link-local, CGNAT, unique-local, multicast and
 * unspecified addresses for both IPv4 and IPv6 (including IPv4-mapped IPv6).
 */
const BLOCKED_IP_RANGES = [
  'unspecified',
  'broadcast',
  'multicast',
  'linkLocal',
  'loopback',
  'private',
  'carrierGradeNat',
  'uniqueLocal',
  'reserved',
];

/**
 * Relation keys that must never be serialised into an outbound webhook body.
 * Reconciliation loads transactions with `relations: ['user']`, and the frozen
 * v1 builder is a shallow spread, so nested entities (and their credential
 * columns) would otherwise leak to third-party URLs and into
 * webhook_deliveries.payload.
 */
const STRIPPED_RELATION_KEYS = [
  'user',
  'category',
  'account',
  'wallet',
  'budget',
  'tags',
  'attachments',
  'transactions',
];

/**
 * Sensitive scalar columns that must never appear in a webhook payload even if
 * a caller passes a flattened object. Kept in sync with User entity columns.
 */
const SENSITIVE_PAYLOAD_KEYS = [
  'password',
  'passwordHash',
  'walletSecretKeyEncrypted',
  'walletSecretKey',
  'twoFactorSecret',
  'twoFactorRecoveryCodes',
  'refreshTokenHash',
  'phone',
  'balances',
];

/**
 * Produces a plain-object snapshot of a transaction (or any entity) that is
 * safe to hand to a schema transformer: relation objects are dropped and
 * sensitive scalar columns are removed. Only own enumerable properties are
 * copied, so class prototypes and getters are not serialised.
 */
export function toSafeWebhookSnapshot(data: any): any {
  if (data === null || typeof data !== 'object') {
    return data;
  }

  const snapshot: Record<string, any> = {};
  for (const key of Object.keys(data)) {
    if (STRIPPED_RELATION_KEYS.includes(key)) {
      continue;
    }
    if (SENSITIVE_PAYLOAD_KEYS.includes(key)) {
      continue;
    }
    const value = data[key];
    if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
      // Drop any remaining nested object/array (unloaded or unexpected
      // relations) rather than risk serialising credential material.
      continue;
    }
    snapshot[key] = value;
  }

  return snapshot;
}

export function isBlockedAddress(address: string): boolean {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
      parsed = (parsed as ipaddr.IPv6).toIPv4Address();
    }
    return BLOCKED_IP_RANGES.includes(parsed.range());
  } catch {
    // Unparseable addresses are treated as unsafe.
    return true;
  }
}

/**
 * Builds an http(s).Agent whose `lookup` validates every resolved address
 * before it is used for the connection. This pins the validated IP to the
 * actual socket, preventing DNS rebinding between validation and connect.
 */
export function createSsrfSafeAgent(): { http: http.Agent; https: https.Agent } {
  const lookup: http.AgentOptions['lookup'] = (hostname, _options, callback) => {
    dns.lookup(hostname, { all: true }, (err, addresses) => {
      if (err) {
        return callback(err, '', 0);
      }
      const list = Array.isArray(addresses) ? addresses : [addresses as any];
      for (const entry of list) {
        if (isBlockedAddress((entry as any).address)) {
          return callback(
            new Error(`Blocked address resolved for host ${hostname}`),
            '',
            0,
          );
        }
      }
      const first = list[0] as any;
      if (!first) {
        return callback(new Error(`No address resolved for host ${hostname}`), '', 0);
      }
      return callback(null, first.address, first.family);
    });
  };

  return {
    http: new http.Agent({ lookup } as http.AgentOptions),
    https: new https.Agent({ lookup } as https.AgentOptions),
  };
}

export function buildWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `v1=${digest}`;
}

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    @InjectRepository(WebhookEndpoint)
    private readonly endpointRepo: Repository<WebhookEndpoint>,
    @InjectRepository(WebhookDelivery)
    private readonly deliveryRepo: Repository<WebhookDelivery>,
    @InjectQueue('webhook-queue') private readonly webhookQueue: Queue,
    private readonly auditLogsService: AuditLogsService,
  ) {}

  /**
   * Guards every public method against an undefined/empty userId. Without this
   * TypeORM 0.3 silently drops the undefined key from where-objects, turning
   * owner-scoped queries into cross-tenant lookups.
   */
  private assertUserId(userId: string): void {
    if (typeof userId !== 'string' || userId.trim().length === 0) {
      throw new UnauthorizedException('Authenticated user is required');
    }
  }

  private async validateWebhookUrl(url: string): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new BadRequestException('Invalid webhook URL');
    }

    if (parsed.protocol !== 'https:') {
      throw new BadRequestException('Webhook URL must use HTTPS');
    }

    // Node keeps the brackets on IPv6 hosts (e.g. "[::1]").
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');

    if (BLOCKED_HOSTNAMES.test(hostname)) {
      throw new BadRequestException('Webhook URL points to a blocked host');
    }

    // If the host is already an IP literal, validate it directly.
    if (ipaddr.isValid(hostname)) {
      if (isBlockedAddress(hostname)) {
        throw new BadRequestException('Webhook URL points to a blocked address');
      }
      return;
    }

    // Otherwise resolve the hostname and reject if any address is unsafe.
    const addresses = await new Promise<dns.LookupAddress[]>((resolve, reject) => {
      dns.lookup(hostname, { all: true }, (err, result) => {
        if (err) {
          return reject(
            new BadRequestException('Webhook URL host could not be resolved'),
          );
        }
        resolve(Array.isArray(result) ? result : [result]);
      });
    });

    if (addresses.length === 0) {
      throw new BadRequestException('Webhook URL host could not be resolved');
    }

    for (const entry of addresses) {
      if (isBlockedAddress(entry.address)) {
        throw new BadRequestException('Webhook URL points to a blocked address');
      }
    }
  }

  async createEndpoint(
    userId: string,
    url: string,
    events: string[],
    preferredSchemaVersion?: string,
  ): Promise<WebhookEndpoint> {
    this.assertUserId(userId);
    await this.validateWebhookUrl(url);

    if (
      preferredSchemaVersion !== undefined &&
      !SUPPORTED_SCHEMA_VERSIONS.includes(preferredSchemaVersion)
    ) {
      throw new BadRequestException('Unsupported schema version');
    }

    const secret = crypto.randomBytes(32).toString('hex');

    const endpoint = this.endpointRepo.create({
      userId,
      url,
      events,
      secret,
      isActive: true,
      ...(preferredSchemaVersion !== undefined
        ? { preferredSchemaVersion }
        : {}),
    });

    return this.endpointRepo.save(endpoint);
  }

  async updateEndpoint(
    userId: string,
    endpointId: string,
    updates: Partial<WebhookEndpoint>,
  ): Promise<WebhookEndpoint> {
    this.assertUserId(userId);
    const endpoint = await this.endpointRepo.findOne({
      where: { id: endpointId, userId },
    });

    if (!endpoint) {
      throw new NotFoundException('Webhook endpoint not found');
    }

    if (updates.url !== undefined) {
      await this.validateWebhookUrl(updates.url);
    }

    if (
      updates.preferredSchemaVersion !== undefined &&
      !SUPPORTED_SCHEMA_VERSIONS.includes(updates.preferredSchemaVersion)
    ) {
      throw new BadRequestException('Unsupported schema version');
    }

    Object.assign(endpoint, updates);
    return this.endpointRepo.save(endpoint);
  }

  /**
   * Rotates the signing secret for an endpoint. The new secret is returned
   * exactly once; the previous secret is retained so in-flight consumers can
   * still verify deliveries during the grace window.
   * exactly once; the previous secret is kept for a configurable grace window
   * (default 24 h) so in-flight consumers can still verify deliveries.
   * The plain-text previous secret is never returned by the list/update
   * endpoints — only `previousSecretExpiresAt` is exposed.
   */
  async rotateSecret(
    userId: string,
    endpointId: string,
  ): Promise<{ secret: string }> {
    this.assertUserId(userId);
    const endpoint = await this.endpointRepo.findOne({
      where: { id: endpointId, userId },
    });

    if (!endpoint) {
      throw new NotFoundException('Webhook endpoint not found');
    }

    const graceWindowHours = 24;
    const expiresAt = new Date(Date.now() + graceWindowHours * 60 * 60 * 1000);

    const secret = crypto.randomBytes(32).toString('hex');
    endpoint.previousSecret = endpoint.secret;
    endpoint.previousSecretExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    endpoint.previousSecretExpiresAt = expiresAt;
    endpoint.secret = secret;

    await this.endpointRepo.save(endpoint);

    return { secret };
  }

  async dispatch(
    event: string,
    rawTransaction: any,
    userId: string,
  ): Promise<void> {
    this.assertUserId(userId);
    const endpoints = await this.endpointRepo.find({
      where: { userId, isActive: true },
    });

    const now = new Date();

    // Clear any expired previous secrets on read to avoid stale secrets
    // lingering in the database beyond the grace window.
    for (const ep of endpoints) {
      if (
        ep.previousSecret !== null &&
        ep.previousSecretExpiresAt !== null &&
        ep.previousSecretExpiresAt <= now
      ) {
        ep.previousSecret = null;
        ep.previousSecretExpiresAt = null;
        await this.endpointRepo.save(ep);
      }
    }

    const eventId = crypto.randomUUID();
    const timestamp = new Date().toISOString();

    // Snapshot the entity into a plain object before it reaches any schema
    // transformer. This strips loaded relations (e.g. `user`) and sensitive
    // scalar columns so credential material can never be serialised into the
    // outbound body or persisted in webhook_deliveries.payload.
    const transaction = toSafeWebhookSnapshot(rawTransaction);

    for (const endpoint of endpoints) {
      if (!endpoint.events.includes('*') && !endpoint.events.includes(event)) {
        continue;
      }

      const delivery = this.deliveryRepo.create({
        endpointId: endpoint.id,
        eventType: event,
        payload: {
          eventId,
          timestamp,
          data: transaction,
        },
        attemptCount: 0,
      });

      const saved = await this.deliveryRepo.save(delivery);

      await this.webhookQueue.add('deliver', {
        deliveryId: saved.id,
      });
    }
  }

  async processDeliveryJob(deliveryId: string): Promise<void> {
    const delivery = await this.deliveryRepo.findOne({ where: { id: deliveryId } });
    if (!delivery) {
      this.logger.warn(`Webhook delivery ${deliveryId} not found; skipping`);
      return;
    }

    if (delivery.deliveredAt) {
      return;
    }

    const endpoint = await this.endpointRepo.findOne({
      where: { id: delivery.endpointId },
    });
    if (!endpoint || !endpoint.isActive) {
      this.logger.warn(
        `Webhook endpoint ${delivery.endpointId} missing or inactive; skipping delivery ${deliveryId}`,
      );
      return;
    }

    const payload = (delivery.payload ?? {}) as Record<string, any>;
    const envelope = WebhookSchemaTransformer.transform(
      delivery.eventType,
      payload.data ?? payload,
      endpoint.preferredSchemaVersion,
      {
        id: typeof payload.eventId === 'string' ? payload.eventId : delivery.id,
        timestamp:
          typeof payload.timestamp === 'string'
            ? payload.timestamp
            : delivery.createdAt?.toISOString(),
      },
    );

    const rawBody = JSON.stringify(envelope);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = buildWebhookSignature(endpoint.secret, timestamp, rawBody);
    const agents = createSsrfSafeAgent();

    delivery.attemptCount = (delivery.attemptCount ?? 0) + 1;

    try {
      const response = await axios.post(endpoint.url, rawBody, {
        timeout: WEBHOOK_DELIVERY_TIMEOUT_MS,
        httpAgent: agents.http,
        httpsAgent: agents.https,
        headers: {
          'Content-Type': 'application/json',
          'X-NexaFx-Timestamp': timestamp,
          'X-NexaFx-Signature': signature,
          'X-NexaFx-Event': delivery.eventType,
          'X-NexaFx-Delivery-Id': delivery.id,
          ...buildSchemaHeaders(envelope.schemaVersion),
        },
        // Validate status manually so we persist the response before throwing.
        validateStatus: () => true,
        transformRequest: [(data) => data],
        maxRedirects: 0,
      });

      delivery.responseStatus = response.status;
      delivery.responseBody = this.truncateResponseBody(response.data);

      if (response.status >= 200 && response.status < 300) {
        delivery.deliveredAt = new Date();
        delivery.nextRetryAt = null;
        await this.deliveryRepo.save(delivery);
        return;
      }

      const error = new Error(`Webhook endpoint responded with status ${response.status}`);
      (error as any).status = response.status;
      throw error;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      delivery.responseBody = this.truncateResponseBody(
        delivery.responseBody ?? message,
      );
      if (!delivery.responseStatus && (error as any)?.status) {
        delivery.responseStatus = (error as any).status;
      }
      delivery.nextRetryAt = new Date(Date.now() + 60_000);
      await this.deliveryRepo.save(delivery);
      throw error;
    }
  }

  private truncateResponseBody(value: unknown): string {
    const text =
      typeof value === 'string'
        ? value
        : value === undefined || value === null
          ? ''
          : JSON.stringify(value);
    return text.length > MAX_RESPONSE_BODY_LENGTH
      ? text.slice(0, MAX_RESPONSE_BODY_LENGTH)
      : text;
  }
}