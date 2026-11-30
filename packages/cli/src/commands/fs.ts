import { Command } from "commander";
import { AgfsClient } from "../lib/client";
import { renderAccountSummary, renderEntries, renderTree } from "../lib/format";

export function registerFsCommands(program: Command) {
  for (const reason of ["trash", "version"]) {
    program.command(reason === "trash" ? "trash" : "versions").description("List retained files").argument("[path]", "Remote path", "/")
      .action(async (p: string) => console.log(JSON.stringify(await (await AgfsClient.fromConfig()).json(`/api/v1/recovery?reason=${reason}&path=${encodeURIComponent(p)}`), null, 2)));
  }
  program.command("restore").description("Restore a retained item to a vacant path").argument("<id>").argument("[path]")
    .action(async (id: string, p?: string) => console.log(await (await AgfsClient.fromConfig()).json("/api/v1/recovery/restore", undefined, { id, path: p })));
  program.command("preview").description("Create an isolated five-minute preview").argument("<path>")
    .action(async (p: string) => console.log((await (await AgfsClient.fromConfig()).json("/api/v1/fs/preview", undefined, { path: p })).url));
  program.command("activity").description("List recent activity").option("--cursor <cursor>", "Older activity cursor")
    .action(async (o: { cursor?: string }) => console.log(JSON.stringify(await (await AgfsClient.fromConfig()).json(`/api/v1/activity${o.cursor ? `?cursor=${encodeURIComponent(o.cursor)}` : ""}`), null, 2)));

  program.command("ls").description("List the direct children at a remote path").argument("[path]", "Remote path", "/")
    .action(async (p: string) => console.log(renderEntries((await (await AgfsClient.fromConfig()).list(p)).entries)));
  program.command("tree").description("Render a tree view of a remote folder").argument("[path]", "Remote path", "/")
    .action(async (p: string) => console.log(renderTree((await (await AgfsClient.fromConfig()).tree(p)).tree)));
  program.command("usage").description("Show the current plan, storage usage, and remaining quota")
    .action(async () => console.log(renderAccountSummary(await (await AgfsClient.fromConfig()).account())));
  program.command("mkdir").description("Create a folder path").argument("<path>", "Remote path")
    .action(async (p: string) => { await (await AgfsClient.fromConfig()).mkdir(p); console.log(`Created ${p}`); });
  program.command("mv").description("Move or rename a file or folder").argument("<from>", "Current path").argument("<to>", "Destination path")
    .action(async (from: string, to: string) => { await (await AgfsClient.fromConfig()).move(from, to); console.log(`Moved ${from} -> ${to}`); });
  program.command("rm").description("Delete a file or folder").argument("<path>", "Remote path").option("--recursive", "Delete folders recursively")
    .action(async (p: string, o: { recursive?: boolean }) => { await (await AgfsClient.fromConfig()).remove(p, Boolean(o.recursive)); console.log(`Removed ${p}`); });

  program.command("upload").description("Upload a local file into AGFS").argument("<localPath>", "Local file path").argument("[remotePath]", "Remote destination path")
    .option("--share <ttl>", "Create a download link after upload")
    .action(async (localPath: string, remotePath: string | undefined, o: { share?: string }) => {
      const client = await AgfsClient.fromConfig();
      const destination = remotePath ?? `/${localPath.split("/").at(-1)}`;
      await client.upload(localPath, destination);
      console.log(`Uploaded ${destination}`);
      if (o.share) console.log(`Share URL: ${(await client.share(destination, o.share)).share.url}`);
    });
  program.command("download").description("Download a file or folder from AGFS").argument("<remotePath>", "Remote file or folder path").argument("[localPath]", "Destination path on disk")
    .option("--concurrency <count>", "Parallel folder downloads (1–8)", "4")
    .action(async (remotePath: string, localPath: string | undefined, o: { concurrency: string }) => {
      const destination = await (await AgfsClient.fromConfig()).download(remotePath, localPath, { concurrency: Number(o.concurrency) });
      console.log(`Saved ${destination}`);
    });
  program.command("share").description("Generate a download URL for a file").argument("<remotePath>", "Remote file path").option("--ttl <ttl>", "Link lifetime", "15m")
    .action(async (remotePath: string, o: { ttl: string }) => console.log((await (await AgfsClient.fromConfig()).share(remotePath, o.ttl)).share.url));
}
