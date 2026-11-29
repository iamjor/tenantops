# ADR 0002: Authentication on maintained primitives instead of Better Auth

Status: accepted (v0.1.0)

## Context

The brief proposed Better Auth if the current stable version met the security requirements, and asked for an explanation if a maintained alternative was needed. Better Auth 1.7.26 was inspected in source on 2026-11-18.

Findings:

- The two-factor plugin stores backup codes encrypted (`storeBackupCodes: "encrypted"` or a custom encrypt/decrypt pair) and verifies them by decrypting. The brief requires non-recoverable verifiers.
- Social sign-in creates users on first login unless sign-up is disabled, and links accounts by email when linking is enabled. The brief requires access only through a pre-provisioned invitation bound to the immutable Entra tenant and object IDs, or an explicit app-role mapping, and never linking by email.
- Its Microsoft provider does validate ID tokens against the tenant JWKS, so token validation was not the problem.
- Admin MFA gating, recent strong reauthentication, the separation of SSO step-up from login, and approval revocation on demotion would be custom code either way.

## Decision

Use small, tested modules built on maintained libraries:

- `openid-client` 6 (an OpenID Certified relying party) for Entra authorization code flow with PKCE (S256), state, nonce, and ID token validation (signature, issuer, audience, expiry, nonce, max_age).
- `@node-rs/argon2` with Argon2id (m=19 MiB, t=2, p=1, the OWASP minimum) for passwords and recovery-code verifiers.
- `otpauth` for RFC 6238 TOTP with replay rejection (`afterCounter`).
- `node:crypto` for random tokens, SHA-256 token verifiers and AES-256-GCM envelopes.

Sessions are random 256-bit tokens in an HttpOnly cookie, stored server-side only as SHA-256 hashes with idle and absolute expiry. No custom cryptographic algorithm is implemented.

## Identity model

- Local accounts: password plus optional or required TOTP. Admins must enroll before any app access beyond enrollment. Password reset never disables MFA.
- Entra accounts: no local password. Bound by (tid, oid). Access requires an invitation or an app-role mapping, and mappings never grant admin. Guests are denied unless invited. An SSO login is not treated as MFA. Privileged actions need a step-up that returns the configured authentication context in `acrs`. Without one, SSO users cannot perform privileged actions.
- SSO login grants no Graph authority. Tenant collection uses separate app registrations with certificates.

## Consequences

- More code owned by the project. It is covered by integration tests for replay, expiry, wrong issuer, audience, tenant and nonce, unassigned identities, email linking attempts and step-up.
- Revisit if Better Auth adds hashed backup codes and identifier-bound pre-provisioning.
