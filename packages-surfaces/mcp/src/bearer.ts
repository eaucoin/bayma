/** The token that requests carry, where the server is given one. */
import { readTokenFile } from "@bayma/core/token-file";
import { Effect } from "effect";
// eslint-disable-next-line no-restricted-imports -- a comparison that takes the same time whatever it finds is node:crypto's alone
import { timingSafeEqual } from "node:crypto";

const digest = (value: string): Uint8Array =>
  new Bun.CryptoHasher("sha256").update(value).digest();

/**
 * Whether a request's `Authorization` carries the token `file` holds. Digests are compared, so that
 * the comparison takes the same time whatever the token's length or contents.
 */
export const bearerOf = (file: string) =>
  Effect.map(readTokenFile(file, "MCP HTTP bearer token"), (token) => {
    const expected = digest(`Bearer ${token}`);
    return (authorization: string | null): boolean =>
      authorization !== null &&
      timingSafeEqual(digest(authorization), expected);
  });
