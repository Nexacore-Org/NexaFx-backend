import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { QrService } from './qr.service';
import { GenerateDynamicQrDto, ScanQrDto } from './dto/qr.dto';

@Controller('qr')
export class QrController {
  constructor(private readonly qrService: QrService) {}

  @Get('static/:merchantId')
  async getStaticQr(@Param('merchantId') merchantId: string) {
    const qrCode = await this.qrService.generateStaticQr(merchantId);
    return { qrCode, type: 'STATIC' };
  }

  @Post('dynamic')
  async getDynamicQr(@Body() body: GenerateDynamicQrDto) {
    const qrCode = await this.qrService.generateDynamicQr(body);
    return { qrCode, type: 'DYNAMIC' };
  }

  @Post('scan')
  async scanQr(@Body() body: ScanQrDto) {
    const session = await this.qrService.processScan(body.payload);
    return {
      message: 'QR Code processed successfully',
      session,
    };
  }
}
