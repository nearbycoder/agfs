import { Command } from "commander";
import { AgfsClient, readConfig, writeConfig } from "../lib/client";

export function registerAuthCommands(program: Command) {
  const tokens = program.command("tokens").description("Manage agent credentials (requires account management access)");
  tokens.command("list").action(async () => {
    console.log(JSON.stringify(await (await AgfsClient.fromConfig()).listTokens(), null, 2));
  });
  tokens.command("create").argument("<label>")
    .option("--ttl <ttl>", "Token lifetime, at most 90d", "30d")
    .option("--path <path>", "Allowed folder", "/")
    .option("--permissions <permissions>", "Comma-separated read,write,delete,share", "read")
    .action(async (label: string, o: { ttl: string; path: string; permissions: string }) => {
      const client = await AgfsClient.fromConfig();
      console.log(JSON.stringify(await client.createToken(label, o.ttl, o.path, o.permissions.split(",")), null, 2));
    });
  tokens.command("revoke").argument("<id>").action(async (id: string) => {
    await (await AgfsClient.fromConfig()).request(`/api/v1/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
    console.log("Token revoked.");
  });

  program.command("login").description("Authenticate the CLI with device flow or a provided API token")
    .option("--token <token>", "Persist an existing AGFS API token")
    .option("--base-url <url>", "Override the AGFS base URL for this machine")
    .action(async (options: { token?: string; baseUrl?: string }) => {
      const config = await readConfig();
      const baseUrl = options.baseUrl ?? config.baseUrl ?? process.env.AGFS_BASE_URL ?? "https://agfs.dev";
      if (options.token) {
        await writeConfig({ ...config, baseUrl, token: options.token });
        console.log(`Stored AGFS token for ${baseUrl}`);
        return;
      }
      const client = new AgfsClient(baseUrl.replace(/\/+$/, ""), null);
      const start = await client.startDeviceLogin("agfs cli");
      console.log(`Open ${start.verificationUriComplete}\nCode: ${start.userCode}`);
      for (;;) {
        const result = await client.pollDeviceLogin(start.deviceCode);
        if (result.status === "approved") {
          await writeConfig({ ...config, baseUrl, token: result.accessToken });
          console.log("Login approved and token stored.");
          return;
        }
        if (result.status === "expired") throw new Error("Device login expired before approval");
        await new Promise((r) => setTimeout(r, result.intervalSeconds * 1000));
      }
    });

  program.command("logout").description("Clear the locally stored AGFS token").action(async () => {
    await writeConfig({ ...(await readConfig()), token: undefined });
    console.log("Removed local AGFS token.");
  });

  program.command("whoami").description("Show the current authenticated user").action(async () => {
    const result = await (await AgfsClient.fromConfig()).whoAmI();
    console.log(`${result.user.email} (${result.authSource})`);
  });
}
