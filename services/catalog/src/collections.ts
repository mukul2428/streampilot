import { Controller, Get, Injectable, Query } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsEnum, IsOptional } from 'class-validator';
import { DeviceType } from './generated/prisma/enums';
import { PrismaService } from './prisma.service';

export class CollectionDto {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty() slug: string;
  @ApiProperty() name: string;
  @ApiProperty() sortOrder: number;
  @ApiProperty({ type: [String], description: 'Rail items in display order' }) titleIds: string[];
  @ApiProperty({ enum: DeviceType, isArray: true }) deviceTargets: DeviceType[];
}

export class CollectionsQuery {
  @ApiPropertyOptional({ enum: DeviceType, description: 'Only rails targeted at this device' })
  @IsOptional()
  @IsEnum(DeviceType)
  device?: DeviceType;
}

@Injectable()
export class CollectionsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(device: DeviceType | undefined): Promise<CollectionDto[]> {
    const rows = await this.prisma.collection.findMany({
      where: device ? { deviceTargets: { has: device } } : {},
      orderBy: { sortOrder: 'asc' },
    });
    return rows.map(({ id, slug, name, sortOrder, titleIds, deviceTargets }) => ({
      id,
      slug,
      name,
      sortOrder,
      titleIds,
      deviceTargets,
    }));
  }
}

/** Home-page rails. Titles are not embedded: the BFF batch-loads the ones it shows. */
@ApiTags('collections')
@Controller('collections')
export class CollectionsController {
  constructor(private readonly collections: CollectionsService) {}

  @Get()
  @ApiOkResponse({ type: [CollectionDto] })
  list(@Query() query: CollectionsQuery): Promise<CollectionDto[]> {
    return this.collections.list(query.device);
  }
}
