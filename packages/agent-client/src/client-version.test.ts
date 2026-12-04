/**
 * guuey#4289: the version the client sends is the version it was published as. The cut's version bump writes both;
 * a cut that moves `package.json` and not the constant goes red here, never ships a wrong number.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AGENT_CLIENT_VERSION } from "./client-version.js";

interface PackageManifest {
  version: string;
}

function isManifest(value: unknown): value is PackageManifest {
  return typeof value === "object" && value !== null && "version" in value && typeof value.version === "string";
}

describe("the client's own version (guuey#4289)", () => {
  it("equals package.json's version", () => {
    const manifest: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(isManifest(manifest)).toBe(true);
    if (isManifest(manifest)) expect(AGENT_CLIENT_VERSION).toBe(manifest.version);
  });

  it("is a short semver string the runtime keeps (64 characters at most, its charset)", () => {
    expect(AGENT_CLIENT_VERSION.length).toBeLessThanOrEqual(64);
    expect(AGENT_CLIENT_VERSION).toMatch(/^[0-9A-Za-z.+-]+$/);
  });
});
