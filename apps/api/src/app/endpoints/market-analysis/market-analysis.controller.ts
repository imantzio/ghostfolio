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
  UseGuards
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';

import { SaveAnalysisDocumentDto } from './market-analysis.dto';
import { MarketAnalysisService } from './market-analysis.service';

@Controller('market-analysis/documents')
@UseGuards(AuthGuard('jwt'), HasPermissionGuard)
export class MarketAnalysisController {
  public constructor(
    @Inject(REQUEST) private readonly request: RequestWithUser,
    private readonly analysis: MarketAnalysisService
  ) {}

  @Get()
  @HasPermission(permissions.updateUserSettings)
  public list() {
    return this.analysis.list(this.request.user.id);
  }

  @Get(':id')
  @HasPermission(permissions.updateUserSettings)
  public get(@Param('id') id: string) {
    return this.analysis.get(this.request.user.id, id);
  }

  @Post()
  @HasPermission(permissions.updateUserSettings)
  public create(@Body() data: SaveAnalysisDocumentDto) {
    return this.analysis.save(this.request.user.id, data);
  }

  @Put(':id')
  @HasPermission(permissions.updateUserSettings)
  public update(
    @Param('id') id: string,
    @Body() data: SaveAnalysisDocumentDto
  ) {
    return this.analysis.save(this.request.user.id, data, id);
  }

  @Delete(':id')
  @HasPermission(permissions.updateUserSettings)
  public delete(@Param('id') id: string) {
    return this.analysis.delete(this.request.user.id, id);
  }
}
