// Runs once when the server starts, before it takes requests: the database schema is
// brought up to date. A failed migration stops the server (the deploy then rolls back).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { migrate } = await import("./lib/db");
  await migrate();
}
