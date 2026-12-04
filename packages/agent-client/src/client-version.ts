/**
 * This package's own published version, sent on every invoke (guuey#4289): shape 1 as a top-level `clientVersion`,
 * shape 2 as `metadata["guuey/clientVersion"]`. It lets a runtime tell an older client from a newer one, so a later
 * update floor (guuey#4298) can ask a store build to update instead of failing it.
 *
 * It lives in `src/` because React Native consumers read this package's source, not `dist/`. The cut's version bump
 * writes the line below (oss owns every version move); `client-version.test.ts` fails CI when it and `package.json`
 * disagree. Between cuts it names the LAST published cohort, never a main sha. Internal: not exported from the index.
 */
export const AGENT_CLIENT_VERSION = "0.38.0";
