import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentPrincipal, Roles, type Principal } from '@streampilot/auth';
import {
  ChangeStatusDto,
  CreateTitleDto,
  EpisodesQuery,
  ListTitlesQuery,
  SearchQuery,
  SearchResultDto,
  TitleDto,
  TitlePageDto,
  UpdateTitleDto,
} from './titles.dto';
import { TitlesService } from './titles.service';

@ApiTags('titles')
@Controller('titles')
export class TitlesController {
  constructor(private readonly titles: TitlesService) {}

  @Get()
  @ApiOperation({ summary: 'List titles (cursor-paginated), or batch-fetch by ids' })
  @ApiOkResponse({ type: TitlePageDto })
  list(
    @Query() query: ListTitlesQuery,
    @CurrentPrincipal() principal: Principal,
  ): Promise<TitlePageDto> {
    return this.titles.list(query, principal);
  }

  @Get('search')
  @ApiOperation({ summary: 'Keyword search over published movies and series' })
  @ApiOkResponse({ type: SearchResultDto })
  search(@Query() query: SearchQuery): Promise<SearchResultDto> {
    return this.titles.search(query);
  }

  @Get('by-slug/:slug')
  @ApiOkResponse({ type: TitleDto })
  bySlug(@Param('slug') slug: string, @CurrentPrincipal() principal: Principal): Promise<TitleDto> {
    return this.titles.getBySlug(slug, principal);
  }

  @Get(':id')
  @ApiOkResponse({ type: TitleDto })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<TitleDto> {
    return this.titles.get(id, principal);
  }

  @Get(':id/seasons')
  @ApiOperation({ summary: 'Season numbers of a series' })
  @ApiOkResponse({ type: [Number] })
  seasons(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<number[]> {
    return this.titles.seasons(id, principal);
  }

  @Get(':id/episodes')
  @ApiOkResponse({ type: [TitleDto] })
  episodes(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: EpisodesQuery,
    @CurrentPrincipal() principal: Principal,
  ): Promise<TitleDto[]> {
    return this.titles.episodes(id, query.season, principal);
  }

  @Post()
  @Roles('editor', 'admin')
  @ApiOperation({ summary: 'Create a title (starts as DRAFT)' })
  @ApiOkResponse({ type: TitleDto })
  create(@Body() dto: CreateTitleDto): Promise<TitleDto> {
    return this.titles.create(dto);
  }

  @Patch(':id')
  @Roles('editor', 'admin')
  @ApiOkResponse({ type: TitleDto })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTitleDto): Promise<TitleDto> {
    return this.titles.update(id, dto);
  }

  @Post(':id/status')
  @Roles('editor', 'admin')
  @ApiOperation({ summary: 'Move a title through its lifecycle (validated transitions)' })
  @ApiOkResponse({ type: TitleDto })
  changeStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeStatusDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<TitleDto> {
    return this.titles.changeStatus(id, dto.status, principal);
  }
}
