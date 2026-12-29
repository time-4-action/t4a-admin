import net from "node:net";
import { describe, expect, it } from "vitest";

describe("the test run cannot reach real services", () => {
  it("refuses fetch and raw sockets to anything but loopback", async () => {
    await expect(fetch("https://service.example.com/")).rejects.toThrow("outbound connection blocked");
    expect(() => net.connect(443, "service.example.com")).toThrow("outbound connection blocked");
    expect(() => net.connect({ host: "192.0.2.1", port: 443 })).toThrow("outbound connection blocked");
  });

  it("holds no Auth0 or Metakocka settings", () => {
    expect(Object.keys(process.env).filter((k) => /^(AUTH0_|MK_)/.test(k))).toEqual([]);
  });
});
