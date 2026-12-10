import { PrismaModule } from '@ghostfolio/api/services/prisma/prisma.module';

import { Module } from '@nestjs/common';

import { MarketAnalysisController } from './market-analysis.controller';
import { MarketAnalysisService } from './market-analysis.service';

@Module({
  imports: [PrismaModule],
  controllers: [MarketAnalysisController],
  providers: [MarketAnalysisService]
})
export class MarketAnalysisModule {}
