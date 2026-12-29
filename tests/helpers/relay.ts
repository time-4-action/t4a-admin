// A TCP relay in front of the test Postgres, to break connections at a chosen moment.
import net from "node:net";
import type { AddressInfo } from "node:net";

/** What happens to one piece of traffic. "cut" ends every connection at that point. */
export type Verdict = "pass" | "drop" | "cut-before" | "cut-after";

export class Relay {
  /** Decides over each piece of traffic; `toServer` is the direction. */
  rule: (toServer: boolean, data: Buffer) => Verdict = () => "pass";
  /** Refuse new connections, like a server that is down. */
  down = false;
  private pairs = new Set<[net.Socket, net.Socket]>();
  private server: net.Server;

  constructor(private readonly target: string) {
    const to = new URL(target);
    this.server = net.createServer((client) => {
      if (this.down) return void client.destroy();
      const server = net.connect(Number(to.port || 5432), to.hostname);
      const pair: [net.Socket, net.Socket] = [client, server];
      this.pairs.add(pair);
      let muted = false;
      for (const [from, other, toServer] of [[client, server, true], [server, client, false]] as const) {
        from.on("error", () => {});
        from.on("close", () => { other.destroy(); this.pairs.delete(pair); });
        from.on("data", (d) => {
          if (muted) return;
          const v = this.rule(toServer, d);
          if (v === "cut-before") return this.cut();
          if (v === "drop") return;
          if (v === "pass") return void other.write(d);
          // Delivered, and nothing after it: a statement runs, but its answer is lost.
          muted = true;
          other.write(d, () => setTimeout(() => this.cut(), 20));
        });
      }
    });
  }

  cut(): void {
    for (const [client, server] of this.pairs) { client.destroy(); server.destroy(); }
  }

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const url = new URL(this.target);
    url.host = `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return url.href;
  }

  async stop(): Promise<void> {
    this.cut();
    await new Promise((r) => this.server.close(r));
  }
}
