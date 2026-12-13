# StreamPilot MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server. Any MCP client
(a desktop assistant, an IDE agent, the MCP Inspector) can use it to search the
catalog, read titles and editorial guidelines, check playback analytics and see the
content review queue.

It only reads, and it reads through the services' REST APIs (catalog, AI, workflow), never a database. Every
call carries an internal token for the caller, so the catalog and AI service apply
their usual role checks.

## Tools

| Tool                      | What it does                                                      | Who      |
| ------------------------- | ----------------------------------------------------------------- | -------- |
| `search_catalog`          | Keyword search over published movies and series                   | everyone |
| `get_title`               | Full metadata of one title                                        | everyone |
| `semantic_search`         | Search by meaning; each hit says why it matched                   | everyone |
| `get_title_analytics`     | Daily starts, completions, watch time and errors for one title    | editors  |
| `get_top_playback_errors` | Most frequent error codes vs the previous window, with top titles | editors  |
| `list_review_queue`       | Titles waiting for an editor in content approval, oldest first    | editors  |

Viewers are not shown the analytics and review tools at all. The catalog and workflow
services refuse those calls for viewers anyway. Every tool is marked `readOnlyHint`.

A failing call comes back as a tool result with `isError: true` and a message the
model can act on, such as `TITLE_NOT_FOUND: No such title` or
`DEPENDENCY_UNAVAILABLE: The catalog service is unavailable`. Internal details are
never included.

## Resources

| URI template                      | Content                                                   |
| --------------------------------- | --------------------------------------------------------- |
| `streampilot://titles/{id}`       | One title as JSON (read by id; not listed)                |
| `streampilot://guidelines/{name}` | An editorial guideline (markdown; listed, names complete) |

## Transports and identity

| Transport           | Start                                       | Who the caller is                                                      |
| ------------------- | ------------------------------------------- | ---------------------------------------------------------------------- |
| **stdio**           | `node dist/stdio.js`, started by the client | A local service identity with role `MCP_STDIO_ROLE` (default `editor`) |
| **Streamable HTTP** | `pnpm dev` / `pnpm start`, on port 4005     | The user named by a Keycloak access token (`Authorization: Bearer`)    |

- **stdio** runs on your machine and has no sign-in. Starting it already requires the
  internal token secret, so it is for trusted local use. Logs go to stderr, because
  stdout carries the protocol.
- **HTTP** is stateless. Every POST to `/mcp` builds a fresh server for the caller its
  token names, so there are no sessions to store and any replica can answer. It does
  not support server-to-client streams, and these tools do not need them.
- **HTTP protections:**
  - A missing or invalid token gets a `401` with a `WWW-Authenticate: Bearer` challenge.
  - `Host` and `Origin` must be in `MCP_ALLOWED_HOSTS`, which protects against DNS rebinding.
  - The server binds to `127.0.0.1` by default. Put a TLS gateway in front before exposing it.

## Run it

Start the platform first (`pnpm dev:up` from the repository root). It also starts this
server on port 4005. Then build the server once:

```bash
pnpm --filter @streampilot/mcp-server build
```

### Connect a desktop or IDE client (stdio)

Most MCP clients take a JSON config like this one. Use absolute paths.

```json
{
  "mcpServers": {
    "streampilot": {
      "command": "node",
      "args": [
        "--env-file=/path/to/streampilot/services/mcp-server/.env",
        "/path/to/streampilot/services/mcp-server/dist/stdio.js"
      ]
    }
  }
}
```

`.env` is created from `.env.example` by `pnpm dev:up`. Set `MCP_STDIO_ROLE=viewer` to
see what a viewer gets.

### Try it with the MCP Inspector

```bash
cd services/mcp-server
npx @modelcontextprotocol/inspector node --env-file=.env dist/stdio.js
```

For HTTP, choose "Streamable HTTP" with URL `http://localhost:4005/mcp`, and add an
`Authorization` header holding a token from the step below.

### Call the HTTP endpoint with curl

```bash
# A token for the demo editor, from the dev-only CLI client in the local realm.
TOKEN=$(curl -s -d grant_type=password -d client_id=streampilot-dev-cli \
  -d username=editor -d password=editor \
  http://localhost:8080/realms/streampilot/protocol/openid-connect/token | jq -r .access_token)

curl -s http://localhost:4005/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H "authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"get_top_playback_errors","arguments":{"days":3}}}' | jq
```

## Configuration

| Variable                           | Default                     | Used by |
| ---------------------------------- | --------------------------- | ------- |
| `CATALOG_URL`, `AI_URL`            | required                    | both    |
| `INTERNAL_TOKEN_SECRET`            | required, at least 32 chars | both    |
| `REQUEST_TIMEOUT_MS`               | `10000`                     | both    |
| `MCP_STDIO_ROLE`                   | `editor`                    | stdio   |
| `PORT`, `HOST`                     | `4005`, `127.0.0.1`         | HTTP    |
| `OIDC_ISSUER_URL`, `OIDC_AUDIENCE` | required                    | HTTP    |
| `MCP_ALLOWED_HOSTS`                | `localhost,127.0.0.1,[::1]` | HTTP    |

## Code map

| File            | Role                                                                       |
| --------------- | -------------------------------------------------------------------------- |
| `src/server.ts` | Tools and resources, built for one caller (`createMcpServer`)              |
| `src/api.ts`    | REST client for the catalog and AI service; signs the internal token       |
| `src/http.ts`   | Streamable HTTP endpoint: auth, host/origin checks, one server per request |
| `src/stdio.ts`  | stdio entry point                                                          |
| `src/main.ts`   | HTTP entry point                                                           |

The tests (`pnpm test`) connect a real MCP client to the server, both in memory and
over HTTP. Fakes of the catalog and AI service verify the internal token the way the
real services do.

The server uses version 2 of the TypeScript MCP SDK (`@modelcontextprotocol/server`
with the `@modelcontextprotocol/node` adapter). See ADR 0008.
