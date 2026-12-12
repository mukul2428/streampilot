"""One error body for every response, the same shape the Node services use:
{"statusCode": 404, "code": "TITLE_NOT_FOUND", "message": "...", "details": ...}.
The BFF passes `code` and `details` through to clients, so codes are stable.
"""

from typing import Any

import structlog
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

log = structlog.get_logger(__name__)

CODE_BY_STATUS = {
    400: "BAD_REQUEST",
    401: "UNAUTHENTICATED",
    403: "FORBIDDEN",
    404: "NOT_FOUND",
    409: "CONFLICT",
    422: "UNPROCESSABLE",
    429: "RATE_LIMITED",
    503: "DEPENDENCY_UNAVAILABLE",
}


class DomainError(Exception):
    """An expected failure with a stable code, e.g. DomainError("TITLE_NOT_FOUND", "...", 404)."""

    def __init__(self, code: str, message: str, status: int, details: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details


def error_body(status: int, code: str, message: str, details: Any = None) -> dict[str, Any]:
    body: dict[str, Any] = {"statusCode": status, "code": code, "message": message}
    if details is not None:
        body["details"] = details
    return body


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(DomainError)
    async def on_domain_error(_: Request, error: DomainError) -> JSONResponse:
        body = error_body(error.status, error.code, error.message, error.details)
        return JSONResponse(body, status_code=error.status)

    @app.exception_handler(RequestValidationError)
    async def on_validation_error(_: Request, error: RequestValidationError) -> JSONResponse:
        details = [
            {"field": ".".join(str(part) for part in e["loc"][1:]), "message": e["msg"]}
            for e in error.errors()
        ]
        return JSONResponse(
            error_body(400, "BAD_REQUEST", "Validation failed", details), status_code=400
        )

    @app.exception_handler(StarletteHTTPException)
    async def on_http_error(_: Request, error: StarletteHTTPException) -> JSONResponse:
        code = CODE_BY_STATUS.get(error.status_code, "ERROR")
        return JSONResponse(
            error_body(error.status_code, code, str(error.detail)), status_code=error.status_code
        )

    @app.exception_handler(Exception)
    async def on_unexpected(_: Request, error: Exception) -> JSONResponse:
        log.exception("unhandled_error", error=str(error))
        return JSONResponse(error_body(500, "INTERNAL", "Internal server error"), status_code=500)
