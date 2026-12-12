import { unwrapResolverError } from '@apollo/server/errors';
import { Logger } from '@nestjs/common';
import { toErrorBody } from '@streampilot/nest-kit';
import { GraphQLError, type GraphQLFormattedError } from 'graphql';

const logger = new Logger('GraphQL');

/** Errors from GraphQL itself (parse, validation, limits) already carry a code. */
const GRAPHQL_CODES = new Set([
  'GRAPHQL_PARSE_FAILED',
  'GRAPHQL_VALIDATION_FAILED',
  'BAD_USER_INPUT',
  'PERSISTED_QUERY_NOT_FOUND',
  'PERSISTED_QUERY_NOT_SUPPORTED',
  'OPERATION_RESOLUTION_FAILURE',
  'BAD_REQUEST',
  'QUERY_TOO_DEEP',
  'QUERY_TOO_COMPLEX',
]);

/** Codes set by this BFF's own validation rules (see limits.ts). */
const OWN_RULE_CODES = new Set(['QUERY_TOO_DEEP']);

/**
 * The code of an error raised by GraphQL or Apollo, or undefined for resolver errors.
 * Apollo re-wraps validation-rule errors as GRAPHQL_VALIDATION_FAILED; the code our
 * own rules set survives on the wrapped original, so prefer that.
 */
function graphqlCode(formatted: GraphQLFormattedError, error: unknown): string | undefined {
  if (error instanceof GraphQLError && error.originalError instanceof GraphQLError) {
    const own = error.originalError.extensions.code;
    if (typeof own === 'string' && OWN_RULE_CODES.has(own)) return own;
  }
  const code = formatted.extensions?.code;
  return typeof code === 'string' && GRAPHQL_CODES.has(code) ? code : undefined;
}

/**
 * One error shape for every client: `extensions.code` is stable (e.g.
 * CONCURRENCY_LIMIT_REACHED, NOT_ENTITLED), `extensions.details` carries the
 * data a UI needs, and internals of 5xx errors never leave the BFF.
 */
export function formatError(
  formatted: GraphQLFormattedError,
  error: unknown,
): GraphQLFormattedError {
  const code = graphqlCode(formatted, error);
  if (code !== undefined) {
    return {
      message: formatted.message,
      ...(formatted.locations ? { locations: formatted.locations } : {}),
      extensions: { code },
    };
  }

  const original = unwrapResolverError(error);
  const body = toErrorBody(original);
  if (body.statusCode >= 500) {
    logger.error({ err: original, code: body.code }, 'Resolver failed');
  }
  return {
    message: body.message,
    ...(formatted.path ? { path: formatted.path } : {}),
    extensions: {
      code: body.code,
      statusCode: body.statusCode,
      ...(body.details === undefined ? {} : { details: body.details }),
    },
  };
}
