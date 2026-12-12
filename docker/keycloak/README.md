# Keycloak (local OIDC provider)

`streampilot-realm.json` is imported on first start. Local development only; AWS uses Cognito.
After changing the file, re-import it with
`docker compose -f docker/docker-compose.yml up -d --force-recreate keycloak`.

| Item                        | Value                                                                         |
| --------------------------- | ----------------------------------------------------------------------------- |
| Admin console               | http://localhost:8080/admin (admin / admin)                                   |
| Issuer                      | `http://localhost:8080/realms/streampilot`                                    |
| Groups → `groups` claim     | `viewer`, `editor`, `admin`                                                   |
| Access-token audience       | `streampilot-api`                                                             |
| Clients                     | `streampilot-web` (:3000), `streampilot-ops` (:3001): auth code + PKCE (S256) |
| Dev-only client             | `streampilot-dev-cli`: password grant, for curl and integration tests         |
| Users (password = username) | `viewer`, `editor` (viewer+editor), `admin` (all groups), `free` (viewer)     |
| User ids                    | fixed (`1111…`, `2222…`, `3333…`, `4444…`), so seeded plans match: see below  |

Get a token from the command line:

```bash
curl -s http://localhost:8080/realms/streampilot/protocol/openid-connect/token \
  -d grant_type=password -d client_id=streampilot-dev-cli \
  -d username=editor -d password=editor | jq -r .access_token
```

The entitlement seed (`pnpm --filter @streampilot/entitlement db:seed`) gives each user a plan,
keyed by these fixed ids: `viewer` BASIC (2 streams), `editor` and `admin` PREMIUM (4), `free`
FREE (1 stream, 8 promo titles). Any other user starts on FREE.

Google SSO as an identity provider is optional and not configured: it needs a Google OAuth
client id and secret, which cannot be committed.
