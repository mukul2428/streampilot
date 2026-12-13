"""HTTP client for the catalog service (the source of truth for titles and playback analytics).

Every request carries a fresh short-lived internal token. Background jobs (the embedding
backfill) sign it as this service; copilot tools sign it as the person asking, so the
catalog applies that person's role, exactly as if the BFF had called it.
"""

from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.auth import INTERNAL_TOKEN_HEADER, SERVICE_PRINCIPAL, Principal, sign_internal_token

PAGE_SIZE = 100  # the catalog's maximum


class CatalogUnavailableError(RuntimeError):
    pass


class CatalogRequestError(RuntimeError):
    """The catalog answered with an error (404, 403, 400...). `code` is its stable code."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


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
            page = await self._request("GET", "/titles", params=params)
            yield list(page["items"])
            cursor = page.get("nextCursor")
            if not cursor:
                return

    async def title(self, title_id: str, *, as_user: Principal) -> dict[str, Any]:
        return await self._request("GET", f"/titles/{title_id}", principal=as_user)

    async def titles_by_ids(
        self, title_ids: list[str], *, as_user: Principal
    ) -> list[dict[str, Any]]:
        if not title_ids:
            return []
        page = await self._request(
            "GET", "/titles", params={"ids": ",".join(title_ids)}, principal=as_user
        )
        return list(page["items"])

    async def title_analytics(
        self, title_id: str, days: int, *, as_user: Principal
    ) -> dict[str, Any]:
        return await self._request(
            "GET", f"/analytics/titles/{title_id}", params={"days": days}, principal=as_user
        )

    async def top_errors(self, days: int, limit: int, *, as_user: Principal) -> dict[str, Any]:
        return await self._request(
            "GET", "/analytics/top-errors", params={"days": days, "limit": limit}, principal=as_user
        )

    async def update_tags(
        self, title_id: str, tags: list[str], *, as_user: Principal
    ) -> dict[str, Any]:
        """A write: the catalog itself checks that `as_user` is an editor or admin."""
        return await self._request(
            "PATCH", f"/titles/{title_id}", json={"tags": tags}, principal=as_user
        )

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, str | int] | None = None,
        json: dict[str, Any] | None = None,
        principal: Principal = SERVICE_PRINCIPAL,
    ) -> dict[str, Any]:
        # A fresh short-lived token per request: it is cheap and never goes stale mid-backfill.
        token = sign_internal_token(principal, self._secret)
        try:
            response = await self._http.request(
                method,
                f"{self._base_url}{path}",
                params=params,
                json=json,
                headers={INTERNAL_TOKEN_HEADER: token},
                timeout=10,
            )
        except httpx.HTTPError as error:
            raise CatalogUnavailableError(f"catalog request {path} failed: {error}") from error
        if response.status_code >= 500:
            raise CatalogUnavailableError(f"catalog request {path} failed: {response.status_code}")
        if response.status_code >= 400:
            body = _json_or_empty(response)
            raise CatalogRequestError(
                response.status_code,
                str(body.get("code") or "CATALOG_ERROR"),
                str(body.get("message") or f"catalog returned {response.status_code}"),
            )
        result: dict[str, Any] = response.json()
        return result


def _json_or_empty(response: httpx.Response) -> dict[str, Any]:
    try:
        body = response.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}
