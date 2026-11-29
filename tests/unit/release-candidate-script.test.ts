import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// scripts/release/build-candidate.sh against a throwaway repository with synthetic content.
const script = resolve(__dirname, "../../scripts/release/build-candidate.sh");

function sourceRepo(claude: string) {
  const dir = mkdtempSync(join(tmpdir(), "tenantops-rc-src-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Example Maintainer");
  git("config", "user.email", "maintainer@example.com");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "CLAUDE.md"), claude);
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "guide.md"), "# Guide\n\nUnchanged.\n");
  writeFileSync(join(dir, ".gitignore"), ".env.local\n");
  writeFileSync(join(dir, ".env.local"), "SYNTHETIC_LOCAL_ONLY=1\n");
  git("add", "-A");
  git("commit", "-q", "-m", "synthetic source");
  return { dir, head: git("rev-parse", "HEAD") };
}
const build = (src: string, commit: string, out: string) =>
  spawnSync("bash", [script, commit, out], { cwd: src, encoding: "utf8" });

describe("release candidate build script", () => {
  it("exports the committed tree, removes private blocks and makes one reproducible root commit", () => {
    const { dir, head } = sourceRepo(
      "# Rules\n\nScope applies here<!-- private:start -->, including a private mirror<!-- private:end -->.\n\n## 1. Build\n\nRun tests.\n<!-- private:start -->\n\n## 2. Mirror\n\nPrivate step.\n<!-- private:end -->\n",
    );
    const outA = join(dir, "..", `${dir.split("/").pop()}-a`);
    const outB = join(dir, "..", `${dir.split("/").pop()}-b`);
    try {
      const a = build(dir, head, outA);
      expect(a.status).toBe(0);
      expect(a.stdout).toContain("adapted: CLAUDE.md (2 private block(s) removed)");
      const claude = readFileSync(join(outA, "CLAUDE.md"), "utf8");
      expect(claude).toBe("# Rules\n\nScope applies here.\n\n## 1. Build\n\nRun tests.\n");
      expect(readFileSync(join(outA, "docs", "guide.md"), "utf8")).toBe("# Guide\n\nUnchanged.\n");
      const git = (...x: string[]) => execFileSync("git", x, { cwd: outA, encoding: "utf8" }).trim();
      expect(git("rev-list", "--count", "HEAD")).toBe("1");
      expect(git("branch", "--show-current")).toBe("main");
      expect(git("remote")).toBe("");
      expect(git("ls-files").split("\n").sort()).toEqual([".gitignore", "CLAUDE.md", "docs/guide.md"]);
      expect(git("log", "-1", "--format=%an <%ae>")).toBe("Example Maintainer <maintainer@example.com>");
      expect(git("log", "-1", "--format=%B")).toBe("TenantOps 0.1.0 release candidate");

      // Same source commit, same candidate commit.
      const b = build(dir, head, outB);
      expect(b.status).toBe(0);
      const commit = (o: string) => /candidate_commit=(\w+)/.exec(o)![1];
      expect(commit(b.stdout)).toBe(commit(a.stdout));

      // Never overwrites an existing directory.
      const again = build(dir, head, outA);
      expect(again.status).toBe(1);
      expect(again.stderr).toContain("already exists");
    } finally {
      for (const p of [dir, outA, outB]) rmSync(p, { recursive: true, force: true });
    }
  });

  it("no Markdown file other than CLAUDE.md carries private markers", () => {
    const tracked = execFileSync("git", ["ls-files", "*.md"], {
      cwd: resolve(__dirname, "../.."),
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
    const marked = tracked.filter((f) =>
      readFileSync(resolve(__dirname, "../..", f), "utf8").includes("<!-- private:" + "start -->"),
    );
    // The candidate itself has none left; the development repository has them in CLAUDE.md only.
    expect(marked.filter((f) => f !== "CLAUDE.md")).toEqual([]);
  });

  it("stops on unbalanced private markers", () => {
    const { dir, head } = sourceRepo("# Rules\n<!-- private:start -->\nUnclosed.\n");
    const out = join(dir, "..", `${dir.split("/").pop()}-u`);
    try {
      const r = build(dir, head, out);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("unbalanced private markers in CLAUDE.md");
    } finally {
      for (const p of [dir, out]) rmSync(p, { recursive: true, force: true });
    }
  });
});
