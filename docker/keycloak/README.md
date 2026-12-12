# Keycloak (local OIDC provider)

`streampilot-realm.json` is imported on first start. Local development only; AWS uses Cognito.

| Item                        | Value                                                                         |
| --------------------------- | ----------------------------------------------------------------------------- |
| Admin console               | http://localhost:8080/admin (admin / admin)                                   |
| Issuer                      | `http://localhost:8080/realms/streampilot`                                    |
| Groups → `groups` claim     | `viewer`, `editor`, `admin`                                                   |
| Access-token audience       | `streampilot-api`                                                             |
| Clients                     | `streampilot-web` (:3000), `streampilot-ops` (:3001): auth code + PKCE (S256) |
| Dev-only client             | `streampilot-dev-cli`: password grant, for curl and integration tests         |
| Users (password = username) | `viewer`, `editor` (viewer+editor), `admin` (all groups)                      |

Get a token from the command line:

```bash
curl -s http://localhost:8080/realms/streampilot/protocol/openid-connect/token \
  -d grant_type=password -d client_id=streampilot-dev-cli \
  -d username=editor -d password=editor | jq -r .access_token
```

Google SSO is added as an identity provider in Phase 1 (needs a Google OAuth client id and secret in `docker/.env`).
