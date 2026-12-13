import { describe, expect, it } from "vitest";

import {
  createReport,
  scanText
} from "../../../tools/config-scanner.ts";
const canned1 = "a";




const scanKey: any = Buffer.alloc(32, 7);

it("excludes the 6to4 relay anycast block but reports public neighbors and private service URLs", () => {
  const path = "ops/private-production/config.json";
  for (const address of ["192.88.99.0", "192.88.99.255"]) {
    expect(scanText(path, address, scanKey)).toEqual([]);
  }
  for (const [subnet, host] of [[98, 255], [100, 0]]) {
    expect(scanText(path, `192.88.${subnet}.${host}`, scanKey)).toMatchObject([{ rule: "public-ipv4-literal" }]);
  }
  const privateHost = "10.1.2.3";
  expect(scanText(path, `https://${privateHost}/`, scanKey)).toMatchObject([{ rule: "private-network-service-url" }]);
});

it("distinguishes four-part source revisions from routable hosts and path literals", () => {
  const value = [11, 22, 33, 44].join(".");
  expect(scanText("docs/source.md", `https://github.com/example/project/blob/release-${value}/src/main.c`, scanKey)).toEqual([]);
  expect(scanText("docs/source.md", `https://${value}/source`, scanKey)).toMatchObject([{ rule: "public-ipv4-literal" }]);
  expect(scanText("docs/source.md", `https://github.com/example/project/blob/main/config/${value}`, scanKey)).toMatchObject([{ rule: "public-ipv4-literal" }]);
  for (const text of [
    `https://github.com/example/project/blob/main?host=${value}`,
    `https://github.com/example/project/blob/main#host=${value}`,
    `{"source":"https://github.com/example/project/blob/main","host":"${value}"}`
  ]) {
    expect(scanText("docs/source.md", text, scanKey)).toMatchObject([{ rule: "public-ipv4-literal" }]);
  }
  expect(scanText("docs/source.md", value, scanKey)).toMatchObject([{ rule: "public-ipv4-literal" }]);
});

function macosHome(username: any, ...parts: any[]) : any {
  return ["", "Users", username, ...parts].join("/");
}

function linuxHome(username: any, ...parts: any[]) : any {
  return ["", "home", username, ...parts].join("/");
}

function windowsHome(username: any, ...parts: any[]) : any {
  return ["C:", "Users", username, ...parts].join("\\");
}

describe("repository local-info hygiene report redaction", () : any => {
  it("records only location, category, length, and an irreversible fingerprint", () : any => {
    const sensitiveValue: any = ["/", "Users", "/", "fixture-account", "/", "private-project"].join("");
    const findings: any = scanText("fixtures/local-path.txt", sensitiveValue, scanKey);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      category: "developer-macos-home-path",
      rule: "developer-macos-home-path",
      file: "fixtures/local-path.txt",
      line: 1,
      column: 1,
      matchLength: Buffer.byteLength(sensitiveValue, "utf8")
    });
    expect(findings[0].fingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(findings[0]).not.toHaveProperty("match");
    expect(JSON.stringify(findings)).not.toContain(sensitiveValue);

    const report: any = createReport(findings, "2026-07-10T00:00:00.000Z");
    expect(report.summary.reportLeakScan).toBe(true);
    expect(JSON.stringify(report)).not.toContain(sensitiveValue);
  });

  it("uses a keyed fingerprint so identical values cannot be correlated across scan keys", () : any => {
    const sensitiveValue: any = ["/", "home", "/", "fixture-account", "/", "private-project"].join("");
    const first: any = scanText("fixture.txt", sensitiveValue, Buffer.alloc(32, 1));
    const second: any = scanText("fixture.txt", sensitiveValue, Buffer.alloc(32, 2));

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0].fingerprint).not.toBe(second[0].fingerprint);
  });

  it("fails closed when report metadata itself contains local information", () : any => {
    const unsafeFile: any = ["/", "Users", "/", "fixture-account", "/", "finding.txt"].join("");
    let thrown: any;
    try {
      createReport([{
        severity: "warning",
        rule: "developer-macos-home-path",
        category: "developer-macos-home-path",
        file: unsafeFile,
        line: 1,
        column: 1,
        matchLength: 1,
        fingerprint: canned1.repeat(64),
        message: "Use a placeholder."
      }]);
    } catch (error: any) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).not.toContain(unsafeFile);
  });
});

describe("repository local-info hygiene home-path classification", () : any => {
  it("allows syntactic username placeholders on macOS, Linux, and Windows", () : any => {
    const placeholderPaths: any[] = [
      macosHome("<user>", "project"),
      macosHome("$USER", "project"),
      macosHome("${USER}", "project"),
      macosHome("{{user}}", "project"),
      linuxHome("<user>", "project"),
      linuxHome("$USER", "project"),
      linuxHome("${USER}", "project"),
      linuxHome("{{user}}", "project"),
      windowsHome("<user>", "project"),
      windowsHome("%USERNAME%", "project"),
      windowsHome("${USERNAME}", "project"),
      windowsHome("{{user}}", "project")
    ];

    for (const [index, placeholderPath] of placeholderPaths.entries()) {
      expect(scanText(`fixtures/placeholder-home-${index}.txt`, placeholderPath, scanKey)).toEqual([]);
    }
  });

  it("reports realistic ASCII account names, including bare user and example", () : any => {
    const realisticPaths: any[] = [
      ["developer-macos-home-path", macosHome("user", "project")],
      ["developer-macos-home-path", macosHome("example", "project")],
      ["developer-macos-home-path", macosHome("_service", "project")],
      ["developer-linux-home-path", linuxHome("user", "project")],
      ["developer-linux-home-path", linuxHome("example", "project")],
      ["developer-linux-home-path", linuxHome("daemon$", "project")],
      ["windows-user-profile-path", windowsHome("user", "project")],
      ["windows-user-profile-path", windowsHome("service.name", "project")],
      ["windows-user-profile-path", windowsHome("example", "project")]
    ];

    for (const [expectedRule, realisticPath] of realisticPaths) {
      expect(scanText("fixtures/real-home.txt", realisticPath, scanKey)).toMatchObject([
        { rule: expectedRule }
      ]);
    }
  });

  it("still reports a real account when a later path component is a placeholder", () : any => {
    const realisticPaths: any[] = [
      ["developer-macos-home-path", macosHome("fixture-account", "<repo-root>")],
      ["developer-linux-home-path", linuxHome("fixture-account", "<repo-root>")],
      ["windows-user-profile-path", windowsHome("fixture-account", "<repo-root>")]
    ];

    for (const [expectedRule, realisticPath] of realisticPaths) {
      expect(scanText("fixtures/real-home-placeholder-tail.txt", realisticPath, scanKey)).toMatchObject([
        { rule: expectedRule }
      ]);
    }
  });

  it("does not partially match invalid account components", () : any => {
    const invalidUsernames: any[] = [
      ".hidden",
      "-prefixed",
      "trailing.",
      "name@placeholder"
    ];

    for (const invalidUsername of invalidUsernames) {
      expect(scanText("fixtures/invalid-home.txt", macosHome(invalidUsername), scanKey)).toEqual([]);
      expect(scanText("fixtures/invalid-home.txt", linuxHome(invalidUsername), scanKey)).toEqual([]);
      expect(scanText("fixtures/invalid-home.txt", windowsHome(invalidUsername), scanKey)).toEqual([]);
    }
  });
});
