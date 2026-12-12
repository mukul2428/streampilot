"""Service-to-service authentication, compatible with @streampilot/auth (TypeScript).

The BFF verifies the user's OIDC token and calls services with a short-lived HS256
"internal token" in the `x-internal-token` header. This service trusts only that token.
It signs its own internal token (as a service principal) to call the catalog.
"""

import time
from dataclasses import dataclass
from typing import Annotated, Any, Literal

import jwt
from fastapi import Depends, Header, Request

from app.errors import DomainError

INTERNAL_TOKEN_HEADER = "x-internal-token"  # noqa: S105 (a header name, not a secret)
AUDIENCE = "streampilot-internal"
ALGORITHM = "HS256"

Role = Literal["viewer", "editor", "admin"]
ROLES: tuple[Role, ...] = ("viewer", "editor", "admin")


@dataclass(frozen=True)
class Principal:
    user_id: str
    username: str
    roles: tuple[Role, ...]

    def has_role(self, *roles: Role) -> bool:
        return any(role in self.roles for role in roles)


def roles_from_groups(groups: Any) -> tuple[Role, ...]:
    """Same rule as the TypeScript package: strip a leading '/', keep known roles only."""
    if not isinstance(groups, list):
        return ()
    found: list[Role] = []
    for group in groups:
        if not isinstance(group, str):
            continue
        name = group.lstrip("/").lower()
        for role in ROLES:
            if name == role and role not in found:
                found.append(role)
    return tuple(found)


def verify_internal_token(token: str, secret: str) -> Principal:
    try:
        claims = jwt.decode(
            token,
            secret,
            algorithms=[ALGORITHM],
            audience=AUDIENCE,
            options={"require": ["exp", "sub"]},
        )
    except jwt.PyJWTError as error:
        raise DomainError("UNAUTHENTICATED", f"Invalid internal token ({error})", 401) from error
    username = claims.get("username")
    return Principal(
        user_id=str(claims["sub"]),
        username=username if isinstance(username, str) else str(claims["sub"]),
        roles=roles_from_groups(claims.get("groups")),
    )


def sign_internal_token(
    principal: Principal, secret: str, *, issuer: str = "streampilot-ai", ttl_sec: int = 60
) -> str:
    now = int(time.time())
    claims = {
        "sub": principal.user_id,
        "username": principal.username,
        "groups": list(principal.roles),
        "iss": issuer,
        "aud": AUDIENCE,
        "iat": now,
        "exp": now + ttl_sec,
    }
    return jwt.encode(claims, secret, algorithm=ALGORITHM)


# The identity this service uses when it calls other services (read-only, published content).
SERVICE_PRINCIPAL = Principal(user_id="service:ai", username="ai-service", roles=("viewer",))


def current_principal(
    request: Request,
    token: Annotated[str | None, Header(alias=INTERNAL_TOKEN_HEADER)] = None,
) -> Principal:
    """FastAPI dependency: the caller, from the internal token. 401 without one."""
    if not token:
        raise DomainError("UNAUTHENTICATED", "Missing internal token", 401)
    secret: str = request.app.state.services.settings.internal_token_secret.get_secret_value()
    return verify_internal_token(token, secret)


CurrentPrincipal = Annotated[Principal, Depends(current_principal)]


def require_role(principal: Principal, *roles: Role) -> None:
    if not principal.has_role(*roles):
        raise DomainError("FORBIDDEN", f"Requires role: {' or '.join(roles)}", 403)
