/** Entry point: `tsx src/job/main.ts <dry-run|migrate-check|migrate|weekly>`. Configuration comes from the environment. */
import { cli, describe, need } from "./cli.js";
import { NotionClient } from "./notion.js";

async function main(): Promise<boolean> {
  return cli(process.argv[2], process.env, new NotionClient(need(process.env, "NOTION_TOKEN")));
}

main().then(
  (ok) => {
    process.exitCode = ok ? 0 : 1;
  },
  (e: unknown) => {
    console.log(`stopped: ${describe(e)}`);
    process.exitCode = 1;
  },
);
