# ADR 0017: Device profiles in the BFF, named once per request

- Status: accepted
- Date: 2026-12-17

## Context

The BFF serves web browsers, phones, smart TVs and set-top boxes (spec Phase 8). They differ
in what they can show and carry:

- a TV shows a few big rails of large artwork and has little room for text;
- a set-top box has little memory and a slow CPU, so every kilobyte and every tile costs;
- a phone pays for bandwidth.

Since Phase 1, `home(device:)` picked rails per device and `poster(device:)` and
`backdrop(device:)` took a device argument, but every client had to repeat its device on each
field. Nothing capped the number of rails or similar titles, and the synopsis was FULL unless
asked otherwise.

The usual options:

1. **One endpoint or schema per device** (a BFF per client). Clear, but four schemas to keep
   in step.
2. **Device arguments on every field.** Explicit, but verbose, and a forgotten argument gives a
   TV web-sized artwork.
3. **The client names its device class once**, and the server applies a profile.

## Decision

Option 3, keeping the arguments from option 2 as overrides.

- `services/bff/src/devices.ts` holds one profile per device class: poster and backdrop sizes,
  the most rails, rail items and similar titles, and the default synopsis length.
- A client sends `x-device-type: WEB | MOBILE | SMART_TV | STB` with each request. A missing
  or unknown value means WEB, so older clients see no change.
- `poster`, `backdrop` and `synopsis` use the profile when their argument is left out. An
  explicit argument always wins.
- `home(device:)` keeps its required argument (it is also the cache key), and its rails are
  cut to the profile's maximum.
- The header only shapes the response. It grants nothing, so a client that lies about its
  class only gets a less suitable payload.

The `/tv` screens in `apps/web` send `SMART_TV` and select fields without arguments, which
shows the profile at work.

## Consequences

The same home query (titles, synopsis, artwork, entitlement), measured against the seeded
catalog:

| Device   | Rails | Titles | Poster  | Synopsis | Response |
| -------- | ----- | ------ | ------- | -------- | -------- |
| WEB      | 8     | 152    | 300×450 | full     | 68.5 KB  |
| MOBILE   | 8     | 96     | 200×300 | short    | 37.8 KB  |
| SMART_TV | 6     | 87     | 400×600 | short    | 34.4 KB  |
| STB      | 4     | 40     | 240×360 | short    | 15.7 KB  |

- A set-top box gets less than a quarter of the web's payload, and the BFF resolves a quarter
  of the fields for it.
- Response caching is unchanged: cached rails hold ids only, and sizes are applied per request.
- The device is request state, so a field's result can depend on a header and not only on its
  arguments. The schema descriptions say so.
