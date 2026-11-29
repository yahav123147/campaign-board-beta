import fs from "node:fs/promises";
import { expect, it } from "vitest";

it("keeps installer ignore rules in both source and client checkouts", async () => {
  const client = await fs.readFile("client/gitignore.install.txt", "utf8");
  const privateIgnore = await fs.readFile(".gitignore", "utf8");
  for (const line of ["/AGENTS.md", "/CLAUDE.md", "/.claude/settings.local.json"]) {
    expect(client.split("\n")).toContain(line);
  }
  for (const line of ["/AGENTS.md", "/CLAUDE.md"]) {
    expect(privateIgnore.split("\n")).toContain(line);
  }
});
