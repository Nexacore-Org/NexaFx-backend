import * as net from 'net';
import {
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

const logger = new Logger('VirusScannerHelper');

/**
 * Whether an unavailable or erroring scanner may pass a file through.
 *
 * Production fails closed: a KYC upload nobody scanned is worse than one that
 * is rejected. Development keeps the permissive behaviour so a machine
 * without ClamAV can still run the suite, and CLAMAV_FAIL_OPEN=true|false
 * overrides the default either way.
 */
function isFailOpenAllowed(): boolean {
  const override = process.env.CLAMAV_FAIL_OPEN;
  if (override === 'true') return true;
  if (override === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

function scannerUnavailable(reason: string): void {
  if (isFailOpenAllowed()) {
    logger.warn(`${reason} Allowing the file through (fail-open).`);
    return;
  }
  throw new ServiceUnavailableException(
    'Malware scanning is unavailable, the upload was rejected',
  );
}

export async function scanBuffer(buffer: Buffer): Promise<void> {
  const host = process.env.CLAMAV_HOST;
  if (!host) {
    scannerUnavailable('CLAMAV_HOST is not configured.');
    return;
  }

  const port = parseInt(process.env.CLAMAV_PORT || '3310', 10);
  logger.log(`Scanning buffer with ClamAV at ${host}:${port}...`);

  return new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let response = '';
    let settled = false;
    const timeoutMs = parseInt(process.env.CLAMAV_TIMEOUT_MS || '30000', 10);
    socket.setTimeout(Number.isFinite(timeoutMs) ? timeoutMs : 30000);

    const settle = (reason: string): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (isFailOpenAllowed()) {
        logger.error(`${reason} Allowing the file through (fail-open).`);
        resolve();
        return;
      }
      reject(
        new ServiceUnavailableException(
          'Malware scanning is unavailable, the upload was rejected',
        ),
      );
    };

    socket.on('connect', () => {
      try {
        socket.write('zINSTREAM\0');
        for (let offset = 0; offset < buffer.length; offset += 16 * 1024) {
          const chunk = buffer.subarray(offset, offset + 16 * 1024);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length, 0);
          socket.write(len);
          socket.write(chunk);
        }
        // 4-byte zero terminator ends the INSTREAM payload.
        socket.write(Buffer.alloc(4));
        socket.end();
      } catch (err) {
        settle(`ClamAV scan write failed: ${(err as Error).message}`);
      }
    });

    socket.on('data', (data) => {
      response += data.toString();
    });

    socket.on('end', () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const reply = response.trim();

      if (reply.includes('FOUND')) {
        logger.warn(`Virus detected! ClamAV response: ${reply}`);
        reject(new UnprocessableEntityException('File failed virus scan'));
        return;
      }

      if (reply === 'stream: OK') {
        logger.log('ClamAV scan completed. File is clean.');
        resolve();
        return;
      }

      if (reply.includes('ERROR')) {
        logger.error(`ClamAV error reply: ${reply}`);
        reject(
          new UnprocessableEntityException(
            'File could not be scanned and was rejected',
          ),
        );
        return;
      }

      // Empty/unknown replies (including dropped connections) are not clean.
      settle(reply ? `ClamAV unexpected reply: ${reply}` : 'ClamAV returned an empty reply.');
    });

    socket.on('timeout', () => {
      settle('ClamAV scan request timed out.');
    });

    socket.on('error', (err) => {
      settle(`ClamAV scan connection error: ${err.message}`);
    });
  });
}
