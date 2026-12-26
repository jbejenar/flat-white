import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  WardRegistrySchema,
  WardLockSchema,
  parseWardFeatures,
  loadWardLock,
  registryIdentity,
  readWardRegistry,
  acquireWardSources,
  checkWardSourceDate,
} from "../../src/ward-sources.js";

const root = "fixtures/ward-sources/";
const registry = WardRegistrySchema.parse(JSON.parse(readFileSync(root + "registry.json", "utf8")));
const bytes = readFileSync(root + "wards-fixture.json");
const directories: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
describe("qualified ward source integrity", () => {
  it("selects the reviewed November registry while retaining the exact August identity", async () => {
    expect((await readWardRegistry(false, "2026-11-30")).referenceDate).toBe("2026-11-30");
    const august = await readWardRegistry(false, "2026-08-31");
    expect(august.referenceDate).toBe("2026-08-31");
    expect(registryIdentity(august)).toBe(
      "738932c3fea64bd8ad73f72691d24f9d00e7748e9b2fb799709da965f9452869",
    );
  });
  it("rejects an unreviewed quarter before downloading or deleting an existing lock", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ward-acquisition-"));
    directories.push(directory);
    const lock = join(directory, "ward-source-lock.json");
    writeFileSync(lock, "previous lock");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(acquireWardSources(directory, "2027-02-28")).rejects.toThrow(/qualified/);
    expect(fetcher).not.toHaveBeenCalled();
    expect(readFileSync(lock, "utf8")).toBe("previous lock");
  });
  it.each(["2027-02-28", "2026-11-29", "2026-02-28"])(
    "does not substitute the latest production registry for unreviewed date %s",
    async (date) => {
      await expect(readWardRegistry(false, date)).rejects.toThrow(/No qualified ward sources/);
    },
  );
  it.each(["2026-11-31", "../2026-08-31", ""])(
    "rejects unsafe or invalid date %s",
    async (date) => {
      await expect(readWardRegistry(false, date)).rejects.toThrow(
        /Invalid boundary reference date/,
      );
    },
  );
  it("replays a historical production lock without replacing its identity", async () => {
    const directory = mkdtempSync(join(tmpdir(), "historical-ward-lock-"));
    directories.push(directory);
    const registry = await readWardRegistry(false, "2026-08-31");
    const lock = {
      formatVersion: 1,
      acquiredAt: "2026-10-12T00:00:00.000Z",
      identity: registryIdentity(registry),
      registry,
    };
    const path = join(directory, "ward-source-lock.json");
    writeFileSync(path, JSON.stringify(lock));
    expect(await loadWardLock(path, "2026-08-31")).toEqual(lock);
    await expect(loadWardLock(path, "2026-11-30")).rejects.toThrow(/reviewed registry/);
    const changed = { ...registry, qualificationDate: "2026-12-26" };
    writeFileSync(
      path,
      JSON.stringify({ ...lock, registry: changed, identity: registryIdentity(changed) }),
    );
    await expect(loadWardLock(path, "2026-08-31")).rejects.toThrow(/reviewed registry/);
  });
  it("checks the boundary quarter independently of the G-NAF quarter without fetching", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect((await checkWardSourceDate({ GNAF_VERSION: "2026.11" })).referenceDate).toBe(
      "2026-11-30",
    );
    expect(
      (await checkWardSourceDate({ GNAF_VERSION: "2026.11", ADMIN_BDYS_VERSION: "2026.08" }))
        .referenceDate,
    ).toBe("2026-08-31");
    expect(
      (await checkWardSourceDate({ BOUNDARY_REFERENCE_DATE: "2026-11-30" })).referenceDate,
    ).toBe("2026-11-30");
    await expect(checkWardSourceDate({ GNAF_VERSION: "2027.02" })).rejects.toThrow(/No qualified/);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("uses the validated pinned boundary date and rejects conflicting manual dates", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pinned-boundary-date-"));
    directories.push(directory);
    const path = join(directory, "source-lock.json");
    const lock = {
      formatVersion: 1,
      gnafVersion: "2026.11",
      adminVersion: "2026.08",
      boundaryReferenceDate: "2026-08-31",
      acquiredAt: "2026-12-26T00:00:00.000Z",
      acquiredWith: {
        loaderCommit: "a".repeat(40),
        preparationFingerprint: "b".repeat(64),
        node: "v22.22.1",
      },
      sources: ["gnaf", "admin"].map((kind) => ({
        kind,
        name: kind,
        url: `https://fixture.invalid/${kind}.zip`,
        resourceId: null,
        edition: kind === "gnaf" ? "2026.11" : "2026.08",
        archive: `${kind}.zip`,
        bytes: 1,
        sha256: "c".repeat(64),
        extractedDir: kind,
        sentinelPaths: ["fixture"],
        inventory: [{ path: "fixture", bytes: 1, crc32: 0 }],
      })),
    };
    writeFileSync(path, JSON.stringify(lock));
    const env = { PINNED_SOURCE_LOCK: path, GNAF_VERSION: "2026.11" };
    expect((await checkWardSourceDate(env)).referenceDate).toBe("2026-08-31");
    await expect(
      checkWardSourceDate({ ...env, BOUNDARY_REFERENCE_DATE: "2026-11-30" }),
    ).rejects.toThrow(/disagrees/);
    writeFileSync(path, JSON.stringify({ ...lock, boundaryReferenceDate: "2026-11-30" }));
    await expect(checkWardSourceDate(env)).rejects.toThrow(/Invalid administrative package/);
  });
  it("preserves duplicate polygon parts under one logical ward identity", () => {
    const features = parseWardFeatures(bytes, registry.councils[0]);
    expect(features).toHaveLength(4);
    expect(new Set(features.map((f) => f.id)).size).toBe(3);
  });
  it("rejects changed bytes, absent logical wards and changed feature inventories", () => {
    expect(() =>
      parseWardFeatures(Buffer.concat([bytes, Buffer.from(" ")]), registry.councils[0]),
    ).toThrow(/bytes changed/);
    const source = registry.councils[0].source!;
    expect(() =>
      parseWardFeatures(bytes, { ...registry.councils[0], source: { ...source, featureCount: 5 } }),
    ).toThrow(/feature count/);
    expect(() =>
      parseWardFeatures(bytes, {
        ...registry.councils[0],
        source: { ...source, wards: [...source.wards, { id: "missing", name: "Missing Ward" }] },
      }),
    ).toThrow(/Missing logical wards/);
  });
  it("rejects approximate/unknown precision, duplicate crosswalks, future boundaries and unsafe paths", () => {
    for (const code of ["STL", "LOC", "GG", "UNK", "FUTURE"])
      expect(
        WardRegistrySchema.safeParse({ ...registry, preciseSiteTypes: [{ code, name: code }] })
          .success,
      ).toBe(false);
    expect(
      WardRegistrySchema.safeParse({
        ...registry,
        councils: [registry.councils[0], registry.councils[0]],
      }).success,
    ).toBe(false);
    expect(WardRegistrySchema.safeParse({ ...registry, referenceDate: "2025-02-28" }).success).toBe(
      false,
    );
    expect(WardRegistrySchema.safeParse({ ...registry, referenceDate: "2026-02-30" }).success).toBe(
      false,
    );
    const council = registry.councils[0];
    expect(
      WardRegistrySchema.safeParse({
        ...registry,
        councils: [{ ...council, source: { ...council.source, file: "../wards-escape.json" } }],
      }).success,
    ).toBe(false);
    expect(
      WardRegistrySchema.safeParse({ ...registry, councils: [{ ...council, source: null }] })
        .success,
    ).toBe(false);
  });
  it("cannot reuse a fixture lock in production, change the date, or silently drop the enabled source", async () => {
    const path = root + "ward-source-lock.json";
    const lock = await loadWardLock(path, "2026-02-28", true);
    expect(lock.identity).toBe(registryIdentity(registry));
    await expect(loadWardLock(path, "2026-02-28")).rejects.toThrow(/reviewed registry/);
    await expect(loadWardLock(path, "2026-08-31", true)).rejects.toThrow(/reviewed registry/);
    await expect(loadWardLock(root + "missing.json", "2026-02-28", true)).rejects.toThrow();
    expect(
      WardLockSchema.safeParse({
        ...lock,
        registry: { ...registry, councils: [registry.councils[1]] },
      }).success,
    ).toBe(false);
    expect(WardLockSchema.safeParse({ ...lock, identity: "0".repeat(64) }).success).toBe(false);
  });
});
