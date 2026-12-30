// npm run copy-from-mongo -- [--dry-run] [--overwrite]
//   MONGODB_URI   the old database (read only)
//   DATABASE_URL  the new one
//   --dry-run     do everything, then roll back
//   --overwrite   also when the app has used this Postgres; what it wrote there is lost.
//                 Only for a new try after going back to MongoDB. Refused while the new app
//                 runs, and for 3 minutes after.
// Exit code 0 when every document is in Postgres, 1 when not (nothing is written then).
import { MongoClient } from "mongodb";
import { connect, errorText } from "@/lib/db";
import { copyFromMongo, report } from "./copy";

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const unknown = args.filter((a) => a !== "--dry-run" && a !== "--overwrite");
  const { MONGODB_URI, DATABASE_URL } = process.env;
  if (unknown.length || !MONGODB_URI || !DATABASE_URL) {
    console.error("usage: MONGODB_URI=… DATABASE_URL=… copy-from-mongo [--dry-run] [--overwrite]");
    return 2;
  }
  const mongo = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });
  const sql = connect(DATABASE_URL, { max: 1, statementSeconds: 600 });
  try {
    await mongo.connect();
    const result = await copyFromMongo(mongo.db(), sql, { dryRun, overwrite: args.includes("--overwrite") });
    console.log(report(result, { dryRun }));
    return result.ok ? 0 : 1;
  } finally {
    await mongo.close();
    await sql.end({ timeout: 5 });
  }
}

main().then(
  (code) => (process.exitCode = code),
  (err) => {
    console.error(`copy failed, nothing was written: ${errorText(err)}`);
    process.exitCode = 1;
  },
);
