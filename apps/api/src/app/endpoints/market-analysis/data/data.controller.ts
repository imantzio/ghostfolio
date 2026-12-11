import { HasPermission } from '@ghostfolio/api/decorators/has-permission.decorator';
import { HasPermissionGuard } from '@ghostfolio/api/guards/has-permission.guard';
import { permissions } from '@ghostfolio/common/permissions';
import type { RequestWithUser } from '@ghostfolio/common/types';

import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Query,
  UseGuards
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  Matches
} from 'class-validator';

import { validateSeriesQuery } from './data.helpers';
import { MarketAnalysisDataService } from './data.service';

class CredentialDto {
  @IsString() @Length(8, 1024) public key: string;
  @IsOptional() @IsString() @Length(8, 1024) public secret?: string;
}
class ImportCsvDto {
  @IsString() @Length(1, 120) public name: string;
  @IsString() @MaxLength(1024 * 1024) public csv: string;
  @IsOptional() @IsString() @Matches(/^[A-Z]{3}$/) public currency?: string;
  @IsOptional() @IsString() @MaxLength(120) public unit?: string;
  @IsOptional()
  @IsIn(['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'irregular'])
  public frequency?: string;
}
@Controller('market-analysis/data')
@UseGuards(AuthGuard('jwt'), HasPermissionGuard)
export class MarketAnalysisDataController {
  public constructor(
    @Inject(REQUEST) private readonly request: RequestWithUser,
    private readonly data: MarketAnalysisDataService
  ) {}
  @Get('catalog')
  @HasPermission(permissions.updateUserSettings)
  public catalog(@Query('query') query?: string) {
    return this.data.catalog(this.request.user.id, query);
  }
  @Get('series')
  @HasPermission(permissions.updateUserSettings)
  public series(@Query() query: Record<string, unknown>) {
    return this.data.series(this.request.user.id, validateSeriesQuery(query));
  }
  @Get('credentials')
  @HasPermission(permissions.updateUserSettings)
  public credentials() {
    return this.data.credentialsStatus(this.request.user.id);
  }
  @Put('credentials/:provider')
  @HasPermission(permissions.updateUserSettings)
  public saveCredential(
    @Param('provider') provider: string,
    @Body() body: CredentialDto
  ) {
    return this.data.saveCredential(this.request.user.id, provider, body);
  }
  @Delete('credentials/:provider')
  @HasPermission(permissions.updateUserSettings)
  public deleteCredential(@Param('provider') provider: string) {
    return this.data.deleteCredential(this.request.user.id, provider);
  }
  @Post('import')
  @HasPermission(permissions.updateUserSettings)
  public importCsv(@Body() body: ImportCsvDto) {
    return this.data.importCsv(this.request.user.id, body);
  }
  @Delete('import/:id')
  @HasPermission(permissions.updateUserSettings)
  public deleteImport(@Param('id') id: string) {
    return this.data.deleteImport(this.request.user.id, id);
  }
}
