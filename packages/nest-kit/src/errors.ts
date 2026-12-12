import {
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { CircuitOpenError, HttpError, NetworkError, TimeoutError } from '@streampilot/resilience';
import { type Response } from 'express';

/** The JSON body of every error response. `code` is stable and safe to branch on in clients. */
export interface ErrorBody {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
}

/**
 * A business rule said no, e.g. CONCURRENCY_LIMIT_REACHED. The code survives
 * service hops: a 409 from entitlement reaches the BFF with the same code.
 */
export class DomainError extends HttpException {
  constructor(
    readonly code: string,
    message: string,
    status: HttpStatus,
    readonly details?: unknown,
  ) {
    super({ statusCode: status, code, message, details } satisfies ErrorBody, status);
  }
}

function isErrorBody(value: unknown): value is ErrorBody {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ErrorBody).code === 'string' &&
    typeof (value as ErrorBody).message === 'string'
  );
}

const CODE_BY_STATUS: Partial<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'UNPROCESSABLE',
  429: 'RATE_LIMITED',
};

/** Map any thrown error to a status and ErrorBody. Shared by REST and the GraphQL formatter. */
export function toErrorBody(error: unknown): ErrorBody {
  if (error instanceof HttpException) {
    const status = error.getStatus();
    const response = error.getResponse();
    if (isErrorBody(response)) {
      return { ...response, statusCode: status };
    }
    const raw = typeof response === 'object' && 'message' in response ? response.message : response;
    // ValidationPipe returns a list of messages; keep them as details.
    const message = Array.isArray(raw) ? 'Validation failed' : String(raw);
    return {
      statusCode: status,
      code: CODE_BY_STATUS[status] ?? (status >= 500 ? 'INTERNAL' : 'ERROR'),
      message,
      ...(Array.isArray(raw) ? { details: raw } : {}),
    };
  }
  if (error instanceof HttpError) {
    // A downstream 4xx is the caller's problem: pass its status and code through.
    if (error.status < 500 && isErrorBody(error.body)) {
      return { ...error.body, statusCode: error.status };
    }
    if (error.status < 500) {
      return {
        statusCode: error.status,
        code: CODE_BY_STATUS[error.status] ?? 'ERROR',
        message: `Downstream request failed with ${error.status}`,
      };
    }
    return { statusCode: 502, code: 'BAD_GATEWAY', message: 'A dependency returned an error' };
  }
  if (
    error instanceof CircuitOpenError ||
    error instanceof TimeoutError ||
    error instanceof NetworkError
  ) {
    return {
      statusCode: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      message: 'A dependency is unavailable, try again shortly',
    };
  }
  return { statusCode: 500, code: 'INTERNAL', message: 'Internal server error' };
}

/** Global REST exception filter: consistent ErrorBody, internals never leak, 5xx are logged. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  catch(error: unknown, host: ArgumentsHost): void {
    if (host.getType<string>() !== 'http') {
      // GraphQL errors are formatted by the BFF's formatError, not here.
      throw error;
    }
    const body = toErrorBody(error);
    if (body.statusCode >= 500) {
      this.logger.error({ err: error, code: body.code }, 'Request failed');
    }
    host.switchToHttp().getResponse<Response>().status(body.statusCode).json(body);
  }
}
