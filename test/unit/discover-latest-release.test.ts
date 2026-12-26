import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const scriptPath = resolve("scripts/discover_latest_release.py");

function checkLookupPolicy(assertions: string): void {
  execFileSync(
    "python3",
    [
      "-c",
      `
import importlib.util
import io
import json
import errno
import http.client
import socket
import ssl
from urllib.error import HTTPError, URLError
from unittest.mock import patch
spec = importlib.util.spec_from_file_location("discover_latest_release", ${JSON.stringify(scriptPath)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

def response():
    return io.BytesIO(b'{"success":true,"result":{"resources":[{"name":"NOV26"}]}}')

def exercise(effects):
    with patch.object(module.urllib.request, "urlopen", side_effect=effects) as request, patch("time.sleep") as sleep:
        try:
            result, error = module.fetch_resources("fixture-package"), None
        except Exception as exc:
            result, error = None, exc
        assert all(call.kwargs == {"timeout": 30} for call in request.call_args_list)
        return result, error, request.call_count, [call.args[0] for call in sleep.call_args_list]

${assertions}
`,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

function resolveLatest(
  gnafVersions: string[],
  adminVersions: string[],
): {
  gnaf_version: string;
  admin_bdys_version: string;
} {
  const code = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location("discover_latest_release", ${JSON.stringify(scriptPath)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
print(json.dumps(module.resolve_latest_release_versions(set(${JSON.stringify(gnafVersions)}), set(${JSON.stringify(adminVersions)}))))
`;

  return JSON.parse(execFileSync("python3", ["-c", code], { encoding: "utf8" }).trim()) as {
    gnaf_version: string;
    admin_bdys_version: string;
  };
}

function resolveLatestFailure(gnafVersions: string[], adminVersions: string[]): string {
  const code = `
import importlib.util
spec = importlib.util.spec_from_file_location("discover_latest_release", ${JSON.stringify(scriptPath)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.resolve_latest_release_versions(set(${JSON.stringify(gnafVersions)}), set(${JSON.stringify(adminVersions)}))
`;

  try {
    execFileSync("python3", ["-c", code], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    throw new Error("Expected resolver to fail");
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
    return stderr;
  }
}

describe("discover_latest_release.py", () => {
  it("recovers from CKAN 503 and closes the failed response before retrying", () => {
    checkLookupPolicy(`
body = io.BytesIO(b"unavailable")
result, error, count, waits = exercise([HTTPError("https://fixture.invalid", 503, "unavailable", {}, body), response()])
assert result == [{"name": "NOV26"}] and error is None
assert (count, waits) == (2, [1]), (count, waits)
assert body.closed
`);
  });

  it.each([408, 429, 500, 502, 503, 504])("limits transient HTTP %i to four requests", (status) => {
    checkLookupPolicy(`
errors = [HTTPError("https://fixture.invalid", ${status}, "unavailable", {}, io.BytesIO(b"error")) for _ in range(4)]
result, error, count, waits = exercise(errors + [response()])
assert result is None and isinstance(error, HTTPError)
assert (count, waits) == (4, [1, 2, 4]), (count, waits)
assert all(exc.fp.closed for exc in errors)
`);
  });

  it.each([400, 401, 403, 404, 410])("does not retry permanent HTTP %i", (status) => {
    checkLookupPolicy(`
body = io.BytesIO(b"error")
result, error, count, waits = exercise([HTTPError("https://fixture.invalid", ${status}, "permanent", {}, body), response()])
assert result is None and isinstance(error, HTTPError)
assert (count, waits) == (1, []), (count, waits)
assert body.closed
`);
  });

  it("retries timeouts and connection failures but rejects certificates and malformed payloads", () => {
    checkLookupPolicy(`
for failure in [TimeoutError("timeout"), URLError(TimeoutError("timeout")), URLError(ConnectionResetError(errno.ECONNRESET, "reset")), URLError(socket.gaierror(socket.EAI_AGAIN, "temporary DNS")), http.client.IncompleteRead(b"partial", 20)]:
    result, error, count, waits = exercise([failure, response()])
    assert result is not None and error is None, (failure, error)
    assert (count, waits) == (2, [1]), (failure, count, waits)
for failure in [URLError(ssl.SSLCertVerificationError("expired")), io.BytesIO(b"not json"), io.BytesIO(b'{"success":false}')]:
    result, error, count, waits = exercise([failure, response()])
    assert result is None and error is not None
    assert (count, waits) == (1, []), (count, waits)
`);
  });

  it("stops retrying when a transient lookup becomes a permanent failure", () => {
    checkLookupPolicy(`
result, error, count, waits = exercise([HTTPError("https://fixture.invalid", status, "failure", {}, io.BytesIO(b"error")) for status in [503, 403]] + [response()])
assert result is None and isinstance(error, HTTPError) and error.code == 403
assert (count, waits) == (2, [1]), (count, waits)
`);
  });

  it("keeps CLI JSON clean when discovery retries", () => {
    checkLookupPolicy(`
from contextlib import redirect_stdout
payload = {"success": True, "result": {"resources": [{"name": "NOV26 GDA2020 Shapefile", "format": "ZIP"}]}}
output = io.StringIO()
effects = [HTTPError("https://fixture.invalid", 503, "unavailable", {}, io.BytesIO(b"error"))] + [io.BytesIO(json.dumps(payload).encode()) for _ in range(2)]
with patch.object(module.urllib.request, "urlopen", side_effect=effects), patch("time.sleep"), patch.object(module.sys, "argv", ["discover_latest_release.py", "--json"]), redirect_stdout(output):
    assert module.main() == 0
assert json.loads(output.getvalue()) == {"gnaf_version": "2026.11", "admin_bdys_version": "2026.11"}
`);
  });

  it("selects the freshest G-NAF and freshest Admin Boundaries independently", () => {
    expect(resolveLatest(["2026.05"], ["2026.02"])).toEqual({
      gnaf_version: "2026.05",
      admin_bdys_version: "2026.02",
    });
  });

  it("does not mask a parser regression where no versions are discovered", () => {
    expect(resolveLatestFailure([], [])).toContain("No active G-NAF GDA2020 ZIP releases found");
  });

  it("does not mask a missing Admin Boundaries package", () => {
    expect(resolveLatestFailure(["2026.05"], [])).toContain(
      "No active Admin Boundaries GDA2020 shapefile ZIP releases found",
    );
  });

  it("selects the newest versions from each package", () => {
    expect(resolveLatest(["2026.05", "2026.08"], ["2026.05", "2026.02"])).toEqual({
      gnaf_version: "2026.08",
      admin_bdys_version: "2026.05",
    });
  });
});
