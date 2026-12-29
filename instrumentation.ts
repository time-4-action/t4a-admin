// Runs once when the server starts, before it takes requests: the database schema is
// brought up to date. When that fails the process ends, so that Docker starts it again
// (Postgres may still be coming up after a reboot) and a deploy fails its health check.
// Next.js on its own would stay up and answer every request with a 500.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { errorText, keepNotingRunning, migrate } = await import("./lib/db");
    try {
      await migrate();
    } catch (err) {
      console.error("[start] The database is not ready, stopping:", errorText(err));
      process.exit(1);
    }
    keepNotingRunning();
  }
}
