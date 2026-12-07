import { afterEach, describe, expect, it, vi } from "vitest";
import { commands, firewallCheck } from "./cli.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("firewallCheck", () => {
  it("adds no check off Windows or when detection could not run", () => {
    expect(firewallCheck(undefined)).toBeUndefined();
  });

  it("is an optional check, ok when the rules are present", () => {
    expect(firewallCheck(true)).toMatchObject({ name: "firewall", level: "optional", ok: true, detail: "Windows Firewall rules for the Bedrock Dedicated Server are in place" });
    expect(firewallCheck(false)).toEqual({
      name: "firewall",
      level: "optional",
      ok: false,
      detail: "no Windows Firewall rules for the Bedrock Dedicated Server, Windows asks once for each server folder (bds-instances\\slot-0 and up)",
      fix: "sculk setup",
    });
  });
});

describe("setup and doctor --help", () => {
  it.each(["setup", "doctor"])("%s prints usage and exits 0 on -h and --help", async (name) => {
    const cmd = commands.find((c) => c.name === name)!;
    for (const flag of ["-h", "--help"]) {
      const out: string[] = [];
      const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        out.push(String(chunk));
        return true;
      });
      try {
        expect(await cmd.run([flag])).toBe(0);
        expect(out.join("")).toContain(`usage: sculk ${name}`);
      } finally {
        spy.mockRestore();
      }
    }
  });
});
