import { ConfigurationModule } from '@ghostfolio/api/services/configuration/configuration.module';
import { DataProviderModule } from '@ghostfolio/api/services/data-provider/data-provider.module';
import { PrismaModule } from '@ghostfolio/api/services/prisma/prisma.module';
import { RedisCacheModule } from '@ghostfolio/api/services/redis-cache/redis-cache.module';

import { Module } from '@nestjs/common';

import { MarketAnalysisDataController } from './data/data.controller';
import { MarketAnalysisDataProviders } from './data/data.providers';
import { MarketAnalysisDataService } from './data/data.service';
import { MarketAnalysisController } from './market-analysis.controller';
import { MarketAnalysisService } from './market-analysis.service';

@Module({
  imports: [
    PrismaModule,
    ConfigurationModule,
    DataProviderModule,
    RedisCacheModule
  ],
  controllers: [MarketAnalysisController, MarketAnalysisDataController],
  providers: [
    MarketAnalysisService,
    MarketAnalysisDataService,
    MarketAnalysisDataProviders
  ]
})
export class MarketAnalysisModule {}
