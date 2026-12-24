# VidoMax Security Specification (Phase 0 TDD)

## 1. Core Data Invariants
1. **PII Isolation**: `users/{userId}` contains `email` and privacy preferences and is strictly readable only by `isOwner(userId)` or `isAdmin()`. Public profile display uses `channels/{channelId}` with zero PII.
2. **No Self-Assigned Admin**: Users cannot set `role: "admin"` on create or update their own `role`. Admins are verified via `admins/{uid}` or the verified bootstrapped admin email (`abdulrehman6765654@gmail.com` with `email_verified == true`).
3. **Strict Ownership**: Only the owner of a `channel`, `video`, `playlist`, `communityPost`, `liveStream`, or `comment` (or an admin) can edit or delete it. `ownerId` and `createdAt` are immutable.
4. **Visibility Enforcement**: `private` videos and playlists can only be read by their owner or an admin. `public` videos with `status == "published"` are readable by all; `draft`, `scheduled`, and `removed` videos are restricted to owner or admin.
5. **Verified Identity & Strict Timestamps**: Write operations validate `request.auth != null`, `ownerId == request.auth.uid`, valid ID format (`^[a-zA-Z0-9_-]+$`), strict key allowlists (`hasOnly`), size bounds on every string and array, and `request.time` checks on `createdAt`/`updatedAt` where server timestamps are used.
6. **Admin-Only Controls**: `categories`, `platformSettings`, `admins`, and resolving `reports` are strictly restricted to `isAdmin()`.
7. **Scoped List Queries**: Every private collection (`users/{uid}/watchHistory`, `users/{uid}/downloads`, `notifications`, `subscriptions`, `reports`) enforces `resource.data` ownership on `list`.

## 2. The "Dirty Dozen" Attack Payloads (All Must Fail with `PERMISSION_DENIED`)
1. **Role Escalation on Registration**: `POST /users/attacker` with `{ role: "admin", ... }` -> DENIED.
2. **PII Snooping**: User B attempts `GET /users/userA` -> DENIED.
3. **Spoofed Email Admin**: Auth token `{ email: "abdulrehman6765654@gmail.com", email_verified: false }` attempts `DELETE /videos/v1` -> DENIED.
4. **Channel Hijack**: User B attempts `PATCH /channels/chA` changing `ownerId` -> DENIED.
5. **Shadow Field Injection**: User A attempts `POST /videos/v2` with `{ isVerified: true, extraShadow: "hack" }` -> DENIED by `hasOnly`.
6. **Value Poisoning**: User A updates `videos/v1` with `{ title: 12345 }` or 50KB title -> DENIED by `isValidVideo()`.
7. **ID Poisoning**: User A attempts `POST /videos/${"a".repeat(300)}` -> DENIED by `isValidId()`.
8. **Private Video Scraping**: User B queries `videos` where `visibility == "private"` -> DENIED.
9. **Unauthorized Report Resolution**: Non-admin attempts `PATCH /reports/r1` setting `status: "resolved"` -> DENIED.
10. **Forged Notification**: User A creates notification targeting `recipientId: "other"` without valid `actorId == request.auth.uid` or invalid `type` -> DENIED.
11. **Comment Impersonation**: User B creates comment with `ownerId: userA` -> DENIED.
12. **Platform Settings Tamper**: Non-admin attempts `PUT /platformSettings/global` -> DENIED.
