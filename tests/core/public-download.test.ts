import { expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import http from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { downloadPublicBytes, isPublicAddress } from "../../src/core/public-download.ts";
import { tempFixture } from "../helpers/temp.ts";

test("attachment policy accepts global addresses and rejects non-public and transition ranges", () => {
  for (const address of ["1.1.1.1", "8.8.8.8", "93.184.215.14", "2606:4700:4700::1111", "2001:4860:4860::8888"]) expect(isPublicAddress(address), address).toBe(true);
  for (const address of ["127.0.0.1", "0.0.0.0", "10.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1",
    "192.168.1.1", "192.0.0.9", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "fe80::1", "fe80::1%eth0", "fc00::1", "ff02::1",
    "64:ff9b::a00:1", "2001::1", "2001:db8::1", "2002:7f00:1::", "3fff::1", "invalid"]) expect(isPublicAddress(address), address).toBe(false);
});

test("normalized numeric URLs and credentials cannot bypass the policy", async () => {
  for (const url of ["http://2130706433/", "http://0x7f000001/", "http://127.1/", "http://[::ffff:127.0.0.1]/",
    "http://169.254.169.254/latest/meta-data", "https://user:secret@1.1.1.1/", "file:///etc/passwd"]) {
    await expect(downloadPublicBytes(url, 1024, AbortSignal.timeout(1000)), url).rejects.toThrow();
  }
});

test("public downloads pin DNS and enforce redirects, peer, size and cancellation", async () => {
  const fixture = await tempFixture("public-download-");
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("../helpers/public-download.ts", import.meta.url))], {
    cwd: fixture.root, env: process.env, stdout: "pipe", stderr: "pipe", windowsHide: true,
  });
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, out + err).toBe(0); expect(out).toContain("PUBLIC_DOWNLOAD_PASSED");
  } finally { clearTimeout(timer); child.kill(); await child.exited; await fixture.cleanup(); }
}, 20000);

test("falls back to the next vetted public IP on pre-header connect error, never after headers or when any resolved IP is non-public", async () => {
  let answers = [{ address: "2606:4700:4700::1111", family: 6 }, { address: "93.184.215.14", family: 4 }];
  let mode: "fallback" | "http-error" = "fallback";
  const tried: string[] = [];
  const lookupSpy = spyOn(dns, "lookup").mockImplementation((async () => answers) as unknown as typeof dns.lookup);
  const requestSpy = spyOn(http, "request").mockImplementation(((url: URL, options: any, respond: (response: any) => void) => {
    let pinned = "";
    options.lookup(url.hostname, { all: false }, (_err: unknown, address: string) => { pinned = address; });
    tried.push(pinned);
    const req: any = new EventEmitter();
    req.destroy = (error: Error) => req.emit("error", error);
    req.end = () => {
      const response: any = Readable.from([Buffer.from("fallback-ok")]);
      response.statusCode = mode === "http-error" ? 502 : 200;
      response.headers = {};
      respond(response);
    };
    queueMicrotask(() => {
      if (mode === "fallback" && pinned === "2606:4700:4700::1111") {
        req.emit("error", Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }));
        return;
      }
      const socket: any = new EventEmitter();
      socket.remoteAddress = pinned;
      req.emit("socket", socket);
      socket.emit("connect");
    });
    return req;
  }) as unknown as typeof http.request);
  try {
    const bytes = await downloadPublicBytes("http://dualstack.example/file", 100, AbortSignal.timeout(2000));
    expect(Buffer.from(bytes).toString()).toBe("fallback-ok");
    expect(tried).toEqual(["2606:4700:4700::1111", "93.184.215.14"]);

    // Once headers arrive, HTTP errors do not retry on the next IP.
    tried.length = 0; mode = "http-error";
    await expect(downloadPublicBytes("http://dualstack.example/file", 100, AbortSignal.timeout(2000))).rejects.toThrow("HTTP 502");
    expect(tried).toEqual(["2606:4700:4700::1111"]);

    // If any resolved IP is private, reject upfront before attempting any connection.
    tried.length = 0; mode = "fallback";
    answers = [{ address: "93.184.215.14", family: 4 }, { address: "10.0.0.1", family: 4 }];
    await expect(downloadPublicBytes("http://dualstack.example/file", 100, AbortSignal.timeout(2000))).rejects.toThrow(/非公网/);
    expect(tried).toEqual([]);
  } finally {
    requestSpy.mockRestore();
    lookupSpy.mockRestore();
  }
});
