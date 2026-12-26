# Mine YouTube Cross-Device Sync — Security Specification

## 1. Data Invariants
1. **Strict Account Isolation**: Every user document lives under `/users/{userId}` and every record lives under `/users/{userId}/{subcollection}/{docId}`. Both `request.auth.uid == userId`, `request.auth.token.email_verified == true`, and `data.ownerId == request.auth.uid` are required for reads and writes.
2. **Master Gate**: Every subcollection write (`create`, `update`) verifies that the parent `/users/{userId}` document exists and belongs to `request.auth.uid`.
3. **Immutable Ownership & Timestamps**: `ownerId`, `createdAt`, and entity document keys (`videoId`, `channelId`, `kind`, `value`) cannot change after creation. `createdAt == request.time` on create and `updatedAt == request.time` on create/update.
4. **Strict Schemas & Bounds**: Every document enforces exact `keys().hasAll(...) && keys().hasOnly(...)` on create, `affectedKeys().hasOnly(...)` on update, explicit type checks, `.size()` bounds on every string and array, and regex guards on IDs (`^[a-zA-Z0-9_\-]+$`).
5. **No PII Stored**: No email address, phone number, OAuth token, or API key is stored in Firestore.
6. **Guest Isolation**: Guest sessions stay exclusively in browser `localStorage` under `guest_<uuid>` and are never allowed to read or write Firestore.
7. **Default-Deny Catch-All**: Any unmatched path (including `test/connection`) denies all reads and writes.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return `PERMISSION_DENIED`)
1. **Cross-account read**: User B attempts `get` on `/users/{userA}/history/{videoId}` or `list` on `/users/{userA}/interests`.
2. **Unauthenticated write**: Guest (null auth) attempts `setDoc` on `/users/guest_123/history/abc12345678`.
3. **Identity spoofing**: User A creates `/users/{userA}/history/{videoId}` with `ownerId: userB`.
4. **Unverified email write**: Auth token with `email_verified: false` attempts to create `/users/{uid}`.
5. **Shadow/ghost field injection**: User A creates `/users/{userA}` with extra field `isAdmin: true`.
6. **Shadow update**: User A updates `/users/{userA}` adding unexpected field `role: "admin"`.
7. **Immortal field mutation**: User A updates `/users/{userA}/history/{videoId}` modifying `ownerId` or `createdAt`.
8. **Forged client timestamp**: User A creates `/users/{userA}/interests/{id}` with `createdAt` not equal to `request.time`.
9. **ID poisoning**: User A writes to `/users/{userA}/history/` with a 200-char or invalid-character `videoId`.
10. **Oversized string poisoning**: User A writes a 5,000-character `title` on a watch history item.
11. **Unbounded array poisoning**: User A writes `tags` with 50 items (max allowed is 10) or `tags: [123]`.
12. **Orphaned subcollection write**: User A writes `/users/{userA}/history/{videoId}` before parent `/users/{userA}` exists.

## 3. Rules Verification Plan
- Lint `DRAFT_firestore.rules` with `@firebase/eslint-plugin-security-rules` (zero errors).
- Audit every rule block against all Eight Pillars (Master Gate, Validation Blueprints, Path Hardening, Action-Based Updates, Array Guarding, PII Isolation, Temporal Integrity, Secure List Queries).
- Promote verified rules to `firestore.rules` and deploy via `DeployRules` RPC.
- Exercise live cross-device account isolation & sync behavior in `firestore.rules.test.ts` and against the running app endpoints.
