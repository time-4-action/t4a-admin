// Vitest setup file: a test run can never reach a real service. Creating an Auth0
// user or resetting a password emails a person, and submitting a preorder creates a
// Metakocka order, so the settings are removed and every non-loopback connection is
// refused, whatever the environment the tests were started from holds.
import net from "node:net";

const SERVICE_ENV = /^(AUTH0_|MK_|PARTNER_API_|WARRANTY_|INTERNAL_|PRODUCT_API_|S3_|AGENT_)/;
for (const key of Object.keys(process.env)) if (SERVICE_ENV.test(key)) delete process.env[key];

const isLoopback = (host: string) => host === "localhost" || host === "::1" || /^127\./.test(host);

function blocked(host: string): Error {
  return new Error(`outbound connection blocked in tests: ${host}`);
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
  if (!isLoopback(host.replace(/^\[|\]$/g, ""))) throw blocked(host);
  return realFetch(input, init);
};

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  // net.connect() passes its already normalised arguments as one array.
  const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  const opts = (first && typeof first === "object" ? first : {}) as { host?: string; path?: string };
  const host = opts.host ?? (typeof first === "number" && typeof args[1] === "string" ? args[1] : "localhost");
  if (!opts.path && !isLoopback(host)) throw blocked(host);
  return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof realConnect;
