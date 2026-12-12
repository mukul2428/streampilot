# ADR 0005: Enforcing stream and device limits with DynamoDB conditional writes

- Status: accepted
- Date: 2026-12-12

## Context

Plans limit concurrent streams (FREE 1, BASIC 2, PREMIUM 4) and registered devices (5).
Two devices pressing play at the same moment must not both get the last stream. Players crash
and lose connection, so a stream that stops heartbeating must free its place on its own.

## Decision

- **Single-table design.** One partition per user holds the profile, grants, devices and
  stream slots, so one `Query` loads everything an entitlement decision needs.
- **Stream slots.** A plan with N streams has slots `SESSION#00` to `SESSION#(N-1)`. Starting
  playback claims a free slot with a conditional `PutItem`
  (`attribute_not_exists(PK) OR ttl < :now`), so of two racing requests exactly one wins.
  Each slot has a TTL. Heartbeats (every 30 s) extend it to 90 s, so a crashed player's slot
  frees itself within 90 s. A device that is already streaming reuses its own slot.
- **Device limit.** Registering a device is a `TransactWriteItems`: put the device and
  increment `PROFILE.deviceCount` on condition `deviceCount < 5`. Removing does the reverse.
- **Series rights.** A grant on a series covers its episodes. The BFF checks an episode
  against its series, and playback passes the episode's `parentTitleId`, so the page and the
  player always agree.
- **Web device identity.** The browser has a random id in a cookie. The id sent to the API is
  derived from (browser id, user id), so two people on one browser are two devices, while one
  user's id never changes.

## Consequences

- Tests prove the guarantees: 5 concurrent starts on a BASIC plan give exactly 2 sessions, and
  8 concurrent device registrations give exactly 5 devices.
- After a crash, a stream slot can stay taken for up to 90 s. The error lists the active
  streams by device name, so the viewer knows why.
- Considered and rejected: counting live sessions with a query, then writing. Two requests can
  both see "1 of 2 used" (a race). A Redis counter would be a second source of truth beside
  DynamoDB.
