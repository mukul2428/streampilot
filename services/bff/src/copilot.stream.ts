import { Readable } from 'node:stream';
import { type ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import {
  CurrentPrincipal,
  INTERNAL_TOKEN_HEADER,
  Roles,
  signInternalToken,
  type Principal,
} from '@streampilot/auth';
import { IsBoolean, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { type Response } from 'express';
import { BFF_ENV, type BffEnv } from './env';

export class CopilotStreamBody {
  @ApiProperty({ example: 'Which titles had the most playback errors this week?' })
  @IsString()
  @Length(1, 4000)
  message: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Continue this conversation' })
  @IsOptional()
  @IsUUID()
  threadId?: string;
}

export class CopilotConfirmBody {
  @ApiProperty() @IsBoolean() approved: boolean;
}

/**
 * Server-Sent Events for the ops copilot: the BFF authenticates the user, then streams the
 * AI service's events through unchanged (thread, route, tool_call, tool_result, token,
 * confirmation_required, blocked, answer, citations, done, error).
 *
 * POST rather than GET (the spec suggests GET): the question goes in a JSON body instead of
 * a URL that proxies and logs would record. Clients read the stream with fetch(), not
 * EventSource. See ADR 0008.
 */
@ApiTags('copilot')
@Controller('copilot')
@Roles('editor', 'admin')
export class CopilotStreamController {
  private readonly logger = new Logger(CopilotStreamController.name);

  constructor(@Inject(BFF_ENV) private readonly env: BffEnv) {}

  @Post('stream')
  @HttpCode(200)
  @ApiOperation({ summary: 'Ask the copilot; the answer streams as text/event-stream' })
  async stream(
    @Body() body: CopilotStreamBody,
    @CurrentPrincipal() principal: Principal,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxy(
      '/copilot/chat',
      { message: body.message, threadId: body.threadId, stream: true },
      principal,
      res,
    );
  }

  @Post('threads/:id/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve or decline a pending change; the rest of the run streams' })
  async confirm(
    @Param('id', ParseUUIDPipe) threadId: string,
    @Body() body: CopilotConfirmBody,
    @CurrentPrincipal() principal: Principal,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxy(
      `/copilot/threads/${threadId}/confirm`,
      { approved: body.approved, stream: true },
      principal,
      res,
    );
  }

  private async proxy(
    path: string,
    payload: Record<string, unknown>,
    principal: Principal,
    res: Response,
  ): Promise<void> {
    const token = await signInternalToken(principal, {
      secret: this.env.INTERNAL_TOKEN_SECRET,
      ttlSec: 60,
    });
    // Stop the agent run when the user goes away (closes the tab, presses stop).
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });

    let upstream: globalThis.Response;
    try {
      upstream = await fetch(`${this.env.AI_URL}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          [INTERNAL_TOKEN_HEADER]: token,
        },
        body: JSON.stringify(payload),
        signal: abort.signal,
      });
    } catch (error) {
      this.logger.warn({ err: error }, 'AI service unreachable');
      res.status(503).json({
        statusCode: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'The AI service is not reachable',
      });
      return;
    }

    if (!upstream.ok || upstream.body === null) {
      // An error before the stream started (403, 404, 409, 503...): pass it through as JSON.
      const text = await upstream.text();
      res.status(upstream.status).type('application/json').send(text);
      return;
    }

    res.status(200).set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no', // tell proxies such as nginx not to buffer the stream
    });
    res.flushHeaders();
    const events = Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>);
    events.on('error', (error: Error) => {
      if (error.name !== 'AbortError') this.logger.warn({ err: error }, 'Copilot stream failed');
      res.end();
    });
    events.pipe(res);
  }
}
