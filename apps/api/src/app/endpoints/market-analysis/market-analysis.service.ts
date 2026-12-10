import { PrismaService } from '@ghostfolio/api/services/prisma/prisma.service';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { validateAnalysisContent } from './market-analysis-validation';
import { SaveAnalysisDocumentDto } from './market-analysis.dto';

@Injectable()
export class MarketAnalysisService {
  public constructor(private readonly prisma: PrismaService) {}

  public list(userId: string) {
    return this.prisma.marketAnalysisDocument.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        kind: true,
        name: true,
        version: true,
        updatedAt: true
      }
    });
  }

  public async get(userId: string, id: string) {
    const document = await this.prisma.marketAnalysisDocument.findFirst({
      where: { id, userId }
    });
    if (!document) throw new NotFoundException();
    return document;
  }

  public async save(
    userId: string,
    data: SaveAnalysisDocumentDto,
    id?: string
  ) {
    const name = data.name.trim();
    if (!name) throw new BadRequestException('Enter a document name');
    try {
      validateAnalysisContent(data.kind, data.content);
    } catch {
      throw new BadRequestException(
        'Invalid document, unsupported layout version, or size limit exceeded (1 MiB layout / 64 KiB source)'
      );
    }
    const content = data.content as Prisma.InputJsonObject;
    if (id) {
      await this.get(userId, id);
      if (!data.version)
        throw new BadRequestException('Document version is required');
      const updated =
        await this.prisma.marketAnalysisDocument.updateManyAndReturn({
          where: { id, userId, kind: data.kind, version: data.version },
          data: { name, content, version: { increment: 1 } }
        });
      if (updated.length !== 1)
        throw new ConflictException(
          'This document changed in another session. Reopen it or save a copy.'
        );
      return updated[0];
    }
    if (
      (await this.prisma.marketAnalysisDocument.count({ where: { userId } })) >=
      200
    )
      throw new BadRequestException(
        'Document library limit reached (200). Delete unused documents.'
      );
    return this.prisma.marketAnalysisDocument.create({
      data: { userId, kind: data.kind, name, content }
    });
  }

  public async delete(userId: string, id: string) {
    const { count } = await this.prisma.marketAnalysisDocument.deleteMany({
      where: { id, userId }
    });
    if (!count) throw new NotFoundException();
  }
}
