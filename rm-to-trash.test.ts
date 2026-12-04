import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FALLBACK_TRASH, findBlockedCommand, resolvePatchDeletePaths, rewriteRmCommand, splitPatchDeletes } from "./rm-to-trash.ts"

describe("rewriteRmCommand", () => {
  test("rewrites a leading rm and drops its flags", () => {
    expect(rewriteRmCommand("rm -rf node_modules")).toBe("trash node_modules")
    expect(rewriteRmCommand("rm a.txt b.txt")).toBe("trash a.txt b.txt")
    expect(rewriteRmCommand("rm -r -f dist")).toBe("trash dist")
  })

  test("rewrites rm after separators and prefix commands", () => {
    expect(rewriteRmCommand("cd build && rm -rf out")).toBe("cd build && trash out")
    expect(rewriteRmCommand("echo x | xargs rm -f {}")).toBe("echo x | xargs trash {}")
    expect(rewriteRmCommand("find . -name '*.tmp' -exec rm {} +")).toBe(
      "find . -name '*.tmp' -exec trash {} +",
    )
  })

  test("ignores rm as an argument, inside quotes, or as part of a word", () => {
    expect(rewriteRmCommand("echo rm foo")).toBe("echo rm foo")
    expect(rewriteRmCommand("echo 'rm foo'")).toBe("echo 'rm foo'")
    expect(rewriteRmCommand('echo "rm foo"')).toBe('echo "rm foo"')
    expect(rewriteRmCommand("confirm foo")).toBe("confirm foo")
    expect(rewriteRmCommand("rm")).toBe("rm")
  })

  test("leaves sudo rm untouched", () => {
    expect(rewriteRmCommand("sudo rm -rf /tmp/x")).toBe("sudo rm -rf /tmp/x")
  })
})

describe("splitPatchDeletes", () => {
  test("removes Delete File lines and collects their paths", () => {
    const patch = [
      "*** Begin Patch",
      "*** Delete File: a.txt",
      "*** Update File: b.txt",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n")

    const { text, paths } = splitPatchDeletes(patch)

    expect(paths).toEqual(["a.txt"])
    expect(text).not.toContain("Delete File")
    expect(text).toContain("*** Update File: b.txt")
  })

  test("returns an empty path list when nothing is deleted", () => {
    const patch = "*** Add File: c.txt\n+hi"
    const { text, paths } = splitPatchDeletes(patch)

    expect(paths).toEqual([])
    expect(text).toBe(patch)
  })
})

describe("built-in fallback trash script", () => {
  test("moves files into $HOME/.Trash on macOS", () => {
    if (process.platform !== "darwin") return

    const home = mkdtempSync(join(tmpdir(), "rm-to-trash-"))
    const script = join(home, "trash")
    writeFileSync(script, FALLBACK_TRASH)
    chmodSync(script, 0o755)

    const victim = join(home, "victim.txt")
    writeFileSync(victim, "bye")

    const res = Bun.spawnSync(["/bin/sh", script, victim], {
      env: { ...process.env, HOME: home },
    })

    expect(res.exitCode).toBe(0)
    expect(existsSync(victim)).toBe(false)
    expect(existsSync(join(home, ".Trash", "victim.txt"))).toBe(true)
  })

  test("avoids name collisions in the Trash", () => {
    if (process.platform !== "darwin") return

    const home = mkdtempSync(join(tmpdir(), "rm-to-trash-"))
    const script = join(home, "trash")
    writeFileSync(script, FALLBACK_TRASH)
    chmodSync(script, 0o755)

    const env = { ...process.env, HOME: home }
    const a = join(home, "a", "dup.txt")
    const b = join(home, "b", "dup.txt")
    for (const dir of [join(home, "a"), join(home, "b")]) {
      Bun.spawnSync(["mkdir", "-p", dir])
    }
    writeFileSync(a, "1")
    writeFileSync(b, "2")

    Bun.spawnSync(["/bin/sh", script, a], { env })
    Bun.spawnSync(["/bin/sh", script, b], { env })

    expect(existsSync(join(home, ".Trash", "dup.txt"))).toBe(true)
    expect(existsSync(join(home, ".Trash", "dup.txt 1"))).toBe(true)
  })
})

describe("findBlockedCommand", () => {
  test("blocks emptying or deleting the Trash", () => {
    expect(
      findBlockedCommand(`osascript -e 'tell application "Finder" to empty trash'`),
    ).toBeDefined()
    expect(findBlockedCommand("trash-empty")).toBeDefined()
    expect(findBlockedCommand("gio trash --empty")).toBeDefined()
    expect(findBlockedCommand("rm -rf ~/.Trash")).toBeDefined()
    expect(findBlockedCommand("rm -rf ~/.local/share/Trash/files")).toBeDefined()
  })

  test("blocks deletion bypasses that cannot be rewritten", () => {
    expect(findBlockedCommand("/bin/rm -rf x")).toBeDefined()
    expect(findBlockedCommand("busybox rm x")).toBeDefined()
    expect(findBlockedCommand("unlink x")).toBeDefined()
    expect(findBlockedCommand("shred -u secret.txt")).toBeDefined()
    expect(findBlockedCommand("find . -name '*.tmp' -delete")).toBeDefined()
    expect(findBlockedCommand("sudo rm -rf x")).toBeDefined()
    expect(findBlockedCommand(`bash -c "rm -rf x"`)).toBeDefined()
    expect(findBlockedCommand(`python -c "import shutil; shutil.rmtree('x')"`)).toBeDefined()
  })

  test("allows reversible and unrelated commands", () => {
    expect(findBlockedCommand("rm -rf node_modules")).toBeUndefined()
    expect(findBlockedCommand("trash node_modules")).toBeUndefined()
    expect(findBlockedCommand("find . -name '*.tmp' -exec rm {} +")).toBeUndefined()
    expect(findBlockedCommand("ls ~/.Trash")).toBeUndefined()
    expect(findBlockedCommand("echo empty trash")).toBeUndefined()
  })

  test("does not treat quoted text as a command", () => {
    expect(findBlockedCommand(`git commit -m "osascript empty trash"`)).toBeUndefined()
    expect(findBlockedCommand(`echo "rm -rf ~/.Trash"`)).toBeUndefined()
    expect(findBlockedCommand(`grep -r "unlink" src`)).toBeUndefined()
  })
})


describe("security regression coverage", () => {
  test("rewrites shell command-position variants", () => {
    const cases: Array<[string, string]> = [
      ["! rm -rf victim", "! trash victim"],
      ["{ rm -rf victim; }", "{ trash victim; }"],
      ["FOO=1 rm -rf victim", "FOO=1 trash victim"],
      ["cd build && rm -rf out", "cd build && trash out"],
      ["xargs rm -f {}", "xargs trash {}"],
      ["find . -exec rm -rf {} +", "find . -exec trash {} +"],
      ["find . -execdir rm -rf {} \\;", "find . -execdir trash {} \\;"],
      ["command rm -rf victim", "command trash victim"],
      ["env rm -rf victim", "env trash victim"],
      ["time rm -rf victim", "time trash victim"],
      ["nohup rm -rf victim", "nohup trash victim"],
      ["nice rm -rf victim", "nice trash victim"],
      ["then rm -rf victim", "then trash victim"],
      ["else rm -rf victim", "else trash victim"],
    ]
    for (const [input, expected] of cases) {
      expect(rewriteRmCommand(input)).toBe(expected)
    }
  })

  test("keeps end-of-options marker and option-like filenames", () => {
    expect(rewriteRmCommand("rm -- -danger")).toBe("trash -- -danger")
    expect(rewriteRmCommand("rm -rf -- -danger")).toBe("trash -- -danger")
  })

  test("blocks shell syntax and command-name obfuscation", () => {
    const commands = [
      "r''m -rf victim",
      "r\\m -rf victim",
      "/bin/rm -rf victim",
      "/usr/bin/rm -rf victim",
      "FOO=1 /bin/rm -rf victim",
      "eval 'rm -rf victim'",
      "eval 'echo safe; rm -rf victim'",
      "env -S 'rm -rf victim'",
      "bash -c 'rm -rf victim'",
      "sh -c 'rm -rf victim'",
      "zsh -c 'rm -rf victim'",
      "find . -exec /bin/rm -rf {} \\;",
      "find . -execdir /usr/bin/rm -rf {} +",
      "$(rm -rf victim)",
      "echo $(rm -rf victim)",
      "echo $(rm -rf victim)",
      "{ /bin/rm -rf victim; }",
      "! /bin/rm -rf victim",
      "sudo rm -rf victim",
      "doas rm -rf victim",
      "busybox rm -rf victim",
      "toybox rm -rf victim",
      "git clean -fdx",
      "git reset --hard",
      "rsync -a --delete source/ target/",
      "python -c 'import os; os.remove(\"victim\")'",
      "python -c 'import shutil; shutil.rmtree(\"victim\")'",
      "node -e 'require(\"fs\").promises.rm(\"victim\", {recursive:true})'",
      "node -e 'require(\"fs\").unlinkSync(\"victim\")'",
      "ruby -e 'FileUtils.rm_rf(\"victim\")'",
      "perl -e 'unlink \"victim\"'",
      "php -r 'unlink(\"victim\");'",
      "pwsh -Command 'Remove-Item victim -Recurse'",
      "gio trash --empty",
      "trash-empty",
      "find . -delete",
    ]
    for (const command of commands) {
      expect(findBlockedCommand(command), command).toBeDefined()
    }
  })

  test("does not block ordinary text mentioning deletion commands", () => {
    const commands = [
      "echo rm -rf victim",
      "echo 'rm -rf victim'",
      "git commit -m 'remove old rm implementation'",
      "grep -r 'unlink' src",
      "printf '%s' 'git clean -fdx'",
      "ls ~/.Trash",
      "find . -name '*.tmp' -print",
      "trash node_modules",
      "rm -rf node_modules",
    ]
    for (const command of commands) {
      expect(findBlockedCommand(command), command).toBeUndefined()
    }
  })

  test("validates patch deletion paths stay inside workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "rm-to-trash-paths-"))
    mkdirSync(join(root, "src"))
    writeFileSync(join(root, "src", "file.ts"), "content")
    expect(resolvePatchDeletePaths(["src/file.ts"], root)).toEqual([join(realpathSync(root), "src", "file.ts")])
    expect(() => resolvePatchDeletePaths(["../outside.txt"], root)).toThrow()
    expect(() => resolvePatchDeletePaths([join(root, "src", "file.ts")], root)).toThrow()
    expect(() => resolvePatchDeletePaths(["."], root)).toThrow()
  })

  test("rejects patch paths whose parent symlink escapes workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "rm-to-trash-symlink-"))
    const outside = mkdtempSync(join(tmpdir(), "rm-to-trash-outside-"))
    symlinkSync(outside, join(root, "escape"), "dir")
    expect(() => resolvePatchDeletePaths(["escape/secret.txt"], root)).toThrow()
  })

  test("fallback handles XDG defaults and option terminator", () => {
    expect(FALLBACK_TRASH).toContain('data=${XDG_DATA_HOME:-}')
    expect(FALLBACK_TRASH).toContain('if [ "$#" -gt 0 ] && [ "$1" = "--" ]; then shift; fi')
    expect(FALLBACK_TRASH).toContain("mv -n --")
  })
})

