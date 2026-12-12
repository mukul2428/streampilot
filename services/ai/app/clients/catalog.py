"""HTTP client for the catalog service (the source of truth for titles)."""

from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.auth import INTERNAL_TOKEN_HEADER, SERVICE_PRINCIPAL, sign_internal_token

PAGE_SIZE = 100  # the catalog's maximum


class CatalogUnavailableError(RuntimeError):
    pass


class CatalogClient:
    def __init__(self, base_url: str, token_secret: str, http: httpx.AsyncClient) -> None:
        self._base_url = base_url.rstrip("/")
        self._secret = token_secret
        self._http = http

    async def published_titles(self, title_type: str) -> AsyncIterator[list[dict[str, Any]]]:
        """Pages of published titles of one type. As a viewer, the catalog returns only
        published titles."""
        cursor: str | None = None
        while True:
            params: dict[str, str | int] = {"type": title_type, "limit": PAGE_SIZE}
            if cursor:
                params["cursor"] = cursor
            page = await self._get("/titles", params)
            yield list(page["items"])
            cursor = page.get("nextCursor")
            if not cursor:
                return

    async def _get(self, path: str, params: dict[str, str | int]) -> dict[str, Any]:
        # A fresh short-lived token per request: it is cheap and never goes stale mid-backfill.
        token = sign_internal_token(SERVICE_PRINCIPAL, self._secret)
        try:
            response = await self._http.get(
                f"{self._base_url}{path}",
                params=params,
                headers={INTERNAL_TOKEN_HEADER: token},
                timeout=10,
            )
            response.raise_for_status()
        except httpx.HTTPError as error:
            raise CatalogUnavailableError(f"catalog request {path} failed: {error}") from error
        body: dict[str, Any] = response.json()
        return body
